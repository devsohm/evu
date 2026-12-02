import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { SseDecoder } from "../../utils/sse.ts";
import { getIdentityHeaders } from "../../utils/identity.ts";
import type {
	AssistantMessage,
	AssistantMessageEvent,
	JsonObject,
	JsonValue,
	Model,
	SimpleStreamOptions,
	StreamFunction,
	ToolCall,
} from "../../types.ts";
import { appendAssistantMessageDiagnostic, createAssistantMessageDiagnostic } from "../../utils/diagnostics.ts";
import { AssistantMessageEventStream } from "../../utils/event-stream.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { observeProviderResponse } from "../../internal/response.ts";
import { providerHeadersToRecord } from "../../utils/headers.ts";
import { ToolCallArgumentsStream } from "../../utils/streaming-json.ts";
import { getProviderEnvValue } from "../../utils/provider-env.ts";
import type { EvuMessagesOptions } from "../shared/options.ts";

export type { EvuMessagesOptions } from "../shared/options.ts";
const rewriteImpactSchema = Type.Object({
	policyId: Type.String(),
	policyVersion: Type.Number(),
	changed: Type.Boolean(),
	tokenCountChange: Type.Number(),
	messageCountChange: Type.Number(),
	systemPromptChanged: Type.Boolean(),
});
const usageComponents = {
	input: Type.Number(),
	output: Type.Number(),
	cacheRead: Type.Number(),
	cacheWrite: Type.Number(),
};
const terminalFields = {
	usage: Type.Object({
		...usageComponents,
		cacheWrite1h: Type.Optional(Type.Number()),
		reasoning: Type.Optional(Type.Number()),
		imageOutput: Type.Optional(Type.Number()),
		totalTokens: Type.Number(),
		cost: Type.Object({
			...usageComponents,
			total: Type.Number(),
			totalFromProvider: Type.Optional(Type.Boolean()),
		}),
	}),
	responseId: Type.Optional(Type.String()),
	responseModel: Type.Optional(Type.String()),
	providerThinkingLevel: Type.Optional(Type.String()),
	rewrite: Type.Optional(rewriteImpactSchema),
};
const blockAddress = { contentIndex: Type.Number() };
const blockDelta = { ...blockAddress, delta: Type.String() };
const blockEnd = { ...blockAddress, content: Type.String(), contentSignature: Type.Optional(Type.String()) };
const eventSchemas = {
	start: Type.Object({ type: Type.Literal("start") }),
	text_start: Type.Object({ type: Type.Literal("text_start"), ...blockAddress }),
	thinking_start: Type.Object({ type: Type.Literal("thinking_start"), ...blockAddress }),
	text_delta: Type.Object({ type: Type.Literal("text_delta"), ...blockDelta }),
	thinking_delta: Type.Object({ type: Type.Literal("thinking_delta"), ...blockDelta }),
	toolcall_delta: Type.Object({ type: Type.Literal("toolcall_delta"), ...blockDelta }),
	text_end: Type.Object({ type: Type.Literal("text_end"), ...blockEnd }),
	thinking_end: Type.Object({
		type: Type.Literal("thinking_end"),
		...blockEnd,
		redacted: Type.Optional(Type.Boolean()),
	}),
	toolcall_start: Type.Object({
		type: Type.Literal("toolcall_start"),
		...blockAddress,
		id: Type.String(),
		toolName: Type.String(),
	}),
	toolcall_end: Type.Object({
		type: Type.Literal("toolcall_end"),
		...blockAddress,
		toolCall: Type.Object({
			type: Type.Literal("toolCall"),
			id: Type.String(),
			name: Type.String(),
			arguments: Type.Unsafe<JsonObject>(Type.Record(Type.String(), Type.Unknown())),
			thoughtSignature: Type.Optional(Type.String()),
			namespace: Type.Optional(Type.String()),
			argumentsError: Type.Optional(Type.String()),
		}),
	}),
	done: Type.Object({
		type: Type.Literal("done"),
		reason: Type.Enum(["stop", "length", "toolUse"]),
		...terminalFields,
	}),
	error: Type.Object({
		type: Type.Literal("error"),
		reason: Type.Enum(["error", "aborted"]),
		errorMessage: Type.Optional(Type.String()),
		...terminalFields,
	}),
};
export type EvuMessagesRewriteImpact = Static<typeof rewriteImpactSchema>;
export type EvuMessagesEvent = Static<(typeof eventSchemas)[keyof typeof eventSchemas]>;
export class EvuMessagesResponseError extends Error {
	code?: string;
	readonly diagnosticDetails: JsonObject;
	constructor(message: string, code: string | undefined, details: JsonObject) {
		super(message);
		this.name = "EvuMessagesResponseError";
		this.code = code;
		this.diagnosticDetails = details;
	}
}
function empty(model: Model<"ark-messages">): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "pending",
		timestamp: Date.now(),
	};
}
function failure(model: Model<"ark-messages">, url: URL, response: Response, body: string): EvuMessagesResponseError {
	let details: Record<string, JsonValue> | undefined;
	try {
		const value = JSON.parse(body);
		if (value?.error && typeof value.error === "object" && !Array.isArray(value.error)) details = value.error;
	} catch {}
	const code = typeof details?.code === "string" ? details.code : undefined;
	return new EvuMessagesResponseError(
		`${response.status} ${response.statusText}: ${typeof details?.message === "string" ? details.message : body}${code ? ` (${code})` : ""}`,
		code,
		{
			version: 1,
			provider: model.provider,
			model: model.id,
			url: String(url),
			status: response.status,
			statusText: response.statusText,
			...(details ? { error: details } : { body: body.length > 8192 ? `${body.slice(0, 8192)}…` : body }),
			timestampMs: Date.now(),
		},
	);
}
function converter(partial: AssistantMessage): (event: unknown) => AssistantMessageEvent {
	const argumentsByIndex = new Map<number, ToolCallArgumentsStream>();
	return (event) => {
		if (!event || typeof event !== "object" || !("type" in event) || typeof event.type !== "string")
			throw new Error("Invalid ark-messages event");
		const type = event.type as keyof typeof eventSchemas;
		if (!Object.hasOwn(eventSchemas, type)) throw new Error(`Invalid ark-messages ${type} event`);
		if (type !== "start" && type !== "done" && type !== "error") {
			// Validate wire indexes before they can touch array prototypes or create sparse blocks.
			const index = "contentIndex" in event ? event.contentIndex : undefined;
			const count = partial.content.length;
			const starting = type.endsWith("_start");
			if (typeof index !== "number" || !Number.isInteger(index) || index < 0 || index >= count + (starting ? 1 : 0))
				throw new Error(`Invalid contentIndex ${JSON.stringify(index)} in ark-messages ${type} event`);
			const blockType = type.startsWith("toolcall_") ? "toolCall" : type.slice(0, type.indexOf("_"));
			if (!starting && partial.content[index]?.type !== blockType)
				throw new Error(`Invalid ark-messages ${type} event for contentIndex ${index}`);
		}
		if (!Value.Check(eventSchemas[type], event)) throw new Error(`Invalid ark-messages ${type} event`);
		switch (event.type) {
			case "done":
			case "error": {
				Object.assign(partial, {
					stopReason: event.reason,
					usage: event.usage,
					...(event.type === "error" ? { errorMessage: event.errorMessage } : {}),
					responseId: event.responseId,
				} satisfies Partial<AssistantMessage>);
				if (event.responseModel !== undefined) partial.responseModel = event.responseModel;
				if (event.providerThinkingLevel !== undefined) partial.providerThinkingLevel = event.providerThinkingLevel;
				if (event.rewrite)
					appendAssistantMessageDiagnostic(partial, {
						type: "evu_messages_rewrite",
						timestamp: Date.now(),
						details: { ...event.rewrite },
					});
				return event.type === "done"
					? { type: "done", reason: event.reason, message: partial }
					: { type: "error", reason: event.reason, error: partial };
			}
			case "start":
				break;
			case "text_start":
				partial.content[event.contentIndex] = { type: "text", text: "" };
				break;
			case "thinking_start":
				partial.content[event.contentIndex] = { type: "thinking", thinking: "" };
				break;
			case "text_delta":
				(partial.content[event.contentIndex] as { text: string }).text += event.delta;
				break;
			case "thinking_delta":
				(partial.content[event.contentIndex] as { thinking: string }).thinking += event.delta;
				break;
			case "text_end":
				Object.assign(partial.content[event.contentIndex]!, {
					text: event.content,
					textSignature: event.contentSignature,
				});
				break;
			case "thinking_end":
				Object.assign(partial.content[event.contentIndex]!, {
					thinking: event.content,
					thinkingSignature: event.contentSignature,
					redacted: event.redacted,
				});
				break;
			case "toolcall_start":
				partial.content[event.contentIndex] = { type: "toolCall", id: event.id, name: event.toolName, arguments: {} };
				argumentsByIndex.set(event.contentIndex, new ToolCallArgumentsStream());
				break;
			case "toolcall_delta": {
				const argumentsStream = argumentsByIndex.get(event.contentIndex);
				if (argumentsStream !== undefined)
					(partial.content[event.contentIndex] as ToolCall).arguments = argumentsStream.append(event.delta);
				break;
			}
			case "toolcall_end": {
				const call = partial.content[event.contentIndex] as ToolCall;
				Object.assign(call, event.toolCall);
				argumentsByIndex.delete(event.contentIndex);
				return { type: "toolcall_end", contentIndex: event.contentIndex, toolCall: call, partial };
			}
		}
		return { ...event, partial } as AssistantMessageEvent;
	};
}
async function* wireEvents(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<unknown> {
	const reader = body.getReader(),
		decoder = new SseDecoder();
	try {
		for (;;) {
			const next = signal ? await raceWithAbortSignal(reader.read(), signal) : await reader.read();
			for (const frame of next.done ? decoder.end() : decoder.push(next.value)) {
				const data = frame.data.trim();
				if (data && data !== "[DONE]") {
					const event: unknown = JSON.parse(data);
					if (event !== null) yield event;
				}
			}
			if (next.done) return;
		}
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
async function readErrorBody(response: Response, signal?: AbortSignal): Promise<string> {
	if (!signal) return response.text();
	if (!response.body) return raceWithAbortSignal(response.text(), signal);
	const reader = response.body.getReader(),
		decoder = new TextDecoder();
	let text = "";
	try {
		for (;;) {
			const { done, value } = await raceWithAbortSignal(reader.read(), signal);
			if (done) return text + decoder.decode();
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
export const stream: StreamFunction<"ark-messages", EvuMessagesOptions> = (model, context, options = {}) => {
	const output = new AssistantMessageEventStream(),
		partial = empty(model),
		convert = converter(partial);
	void (async () => {
		try {
			const apiKey = options.apiKey;
			if (!apiKey) throw new Error(`No API key provided for provider "${model.provider}"`);
			const url = new URL(`${model.baseUrl.replace(/\/+$/u, "")}/messages`);
			if (options.debug) url.searchParams.set("debug", "1");
			let payload: unknown = {
				model: model.id,
				context,
				options: {
					temperature: options.temperature,
					maxTokens: options.maxTokens,
					reasoning: options.reasoning,
					cacheRetention:
						options.cacheRetention ??
						(getProviderEnvValue("EVU_CACHE_RETENTION", options.env) === "long" ? "long" : undefined),
					sessionId: options.sessionId,
					toolChoice: options.toolChoice,
				},
			};
			const caller = options.signal;
			caller?.throwIfAborted();
			const observed = Promise.resolve(options.onPayload?.(payload, model));
			const replacement = await (caller ? raceWithAbortSignal(observed, caller) : observed);
			if (replacement !== undefined) payload = replacement;
			const timeout = options.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined;
			const signal =
				timeout && options.signal ? AbortSignal.any([options.signal, timeout]) : (options.signal ?? timeout);
			signal?.throwIfAborted();
			const fetch = options.fetch ?? globalThis.fetch;
			const request: RequestInit = {
				method: "POST",
				headers: providerHeadersToRecord(
					getIdentityHeaders(model, options.identity),
					{
						authorization: `Bearer ${apiKey}`,
						accept: "text/event-stream",
						"content-type": "application/json",
					},
					options.headers,
				),
				body: JSON.stringify(payload),
				signal,
			};
			signal?.throwIfAborted();
			const pending = fetch(url, request);
			const response = signal
				? await raceWithAbortSignal(
						pending.then((response) => {
							if (signal.aborted) void response.body?.cancel().catch(() => {});
							return response;
						}),
						signal,
					)
				: await pending;
			try {
				signal?.throwIfAborted();
				await observeProviderResponse(response, model, options, signal);
			} finally {
				if (signal?.aborted) void response.body?.cancel().catch(() => {});
			}
			signal?.throwIfAborted();
			if (!response.ok) throw failure(model, url, response, await readErrorBody(response, signal));
			if (!response.body) throw new Error(`${model.provider} response has no body`);
			for await (const raw of wireEvents(response.body, signal)) {
				const observation = options.onProviderStreamEvent?.(raw, model);
				if (signal && observation !== undefined) {
					const observed = Promise.resolve(observation);
					// If the observer cancelled synchronously, keep the frame before reporting cancellation.
					if (signal.aborted) void observed.catch(() => {});
					else await raceWithAbortSignal(observed, signal);
				} else await observation;
				const event = convert(raw);
				signal?.throwIfAborted();
				output.push(event);
				if (event.type === "done" || event.type === "error") return;
			}
			throw new Error(`${model.provider} stream ended without a terminal event`);
		} catch (error) {
			const reason = options.signal?.aborted ? "aborted" : "error";
			const { timestamp, ...message } = partial;
			const failed: AssistantMessage = {
				...message,
				stopReason: reason,
				errorMessage: error instanceof Error ? error.message : String(error),
				timestamp,
			};
			Object.assign(partial, failed);
			if (reason !== "aborted" && error instanceof EvuMessagesResponseError)
				appendAssistantMessageDiagnostic(
					failed,
					createAssistantMessageDiagnostic("evu_messages_response_failure", error, error.diagnosticDetails),
				);
			output.push({ type: "error", reason, error: failed });
		} finally {
			output.end();
		}
	})();
	return output;
};
export const streamSimple: StreamFunction<"ark-messages", SimpleStreamOptions> = (model, context, options) =>
	stream(model, context, {
		...options,
		reasoning: options?.reasoning,
		toolChoice: options?.toolChoice,
		debug: (options as EvuMessagesOptions | undefined)?.debug,
	});
