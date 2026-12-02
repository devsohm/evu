import OpenAI from "openai";
import { calculateCost, clampThinkingLevel } from "../../model-registry.ts";
import type {
	AssistantMessage,
	Model,
	ProviderHeaders,
	SimpleStreamOptions,
	StreamFunction,
	TextContent,
	ThinkingContent,
	ToolCall,
} from "../../types.ts";
import { formatProviderError, normalizeProviderError } from "../../utils/error-body.ts";
import { AssistantMessageEventStream } from "../../utils/event-stream.ts";
import { observeProviderPayload, observeProviderStreamEvent } from "../../internal/request-hooks.ts";
import { observeProviderResponse } from "../../internal/response.ts";
import { applyOpenRouterReportedCost, isOpenRouterModel } from "../../utils/openrouter-cost.ts";
import { ToolCallArgumentsStream } from "../../utils/streaming-json.ts";
import { getProviderEnvValue } from "../../utils/provider-env.ts";
import { retryProviderRequest } from "../../utils/provider-retry.ts";
import {
	applyOpenRouterNativeFinishReason,
	flagOpenRouterEmptyStop,
	readOpenRouterNativeFinishReason,
} from "../../utils/openrouter-finish-reason.ts";
import { getDeclaredTools, resolveTranscript } from "../../utils/transcript.ts";
import { getIdentityHeaders } from "../../utils/identity.ts";
import {
	appendGrammarToolInputJsonDelta,
	closeGrammarToolInputJson,
	createGrammarToolInputProperties,
	type GrammarToolInputJsonBuffer,
} from "../shared/constrained-sampling.ts";
import { buildCopilotDynamicHeaders, hasCopilotVisionInput } from "../github-copilot/headers.ts";
import { completionsCompat } from "./completions-compat.ts";
import {
	encodeReasoningSignature,
	parseReasoningDelta,
	type ReasoningDetail,
	type ReasoningField,
} from "./completions-messages.ts";
import { completionsRequest } from "./completions-request.ts";
import type { OpenAICompletionsOptions } from "../shared/options.ts";
import { buildBaseOptions } from "../shared/simple-options.ts";

export { type ConvertCompletionsMessagesOptions, convertMessages } from "./completions-messages.ts";
export type { OpenAICompletionsOptions } from "../shared/options.ts";

type RawUsage = {
	prompt_tokens?: number;
	completion_tokens?: number;
	cached_tokens?: number;
	prompt_cache_hit_tokens?: number;
	prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
	completion_tokens_details?: { reasoning_tokens?: number };
	reasoning_tokens?: number;
};
type StreamingTool = ToolCall;
type ToolInput =
	| { kind: "json"; arguments: ToolCallArgumentsStream }
	| { kind: "custom"; property: string; jsonBuffer: GrammarToolInputJsonBuffer };
type ToolState = { streamIndex?: number; input: ToolInput };
function apiKey(model: Model<"openai-completions">, options: OpenAICompletionsOptions): string {
	const key = options.apiKey;
	if (key) return key;
	for (const [name, value] of Object.entries(options.headers ?? {}))
		if (["authorization", "cf-aig-authorization"].includes(name.toLowerCase()) && value?.trim()) return "unused";
	throw new Error(`No API key for provider: ${model.provider}`);
}
function readUsage(raw: RawUsage, model: Model<"openai-completions">): AssistantMessage["usage"] {
	const cacheRead = raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cached_tokens ?? 0;
	const cacheWrite = raw.prompt_tokens_details?.cache_write_tokens || 0;
	const input = Math.max(0, (raw.prompt_tokens || 0) - cacheRead - cacheWrite);
	const output = raw.completion_tokens || 0;
	const usage = {
		input,
		output,
		cacheRead,
		cacheWrite,
		reasoning: raw.completion_tokens_details?.reasoning_tokens || raw.reasoning_tokens || 0,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	calculateCost(model, usage);
	if (isOpenRouterModel(model)) applyOpenRouterReportedCost(usage, raw);
	return usage;
}
function mergeDetail(details: ReasoningDetail[], incoming: ReasoningDetail): void {
	const previous = details.at(-1);
	const differentIndex =
		previous?.index !== undefined && incoming.index !== undefined && previous.index !== incoming.index;
	if (!differentIndex && previous?.type === "reasoning.text" && incoming.type === "reasoning.text") {
		previous.text += incoming.text;
		previous.signature ||= incoming.signature;
	} else if (!differentIndex && previous?.type === "reasoning.summary" && incoming.type === "reasoning.summary") {
		previous.summary += incoming.summary;
	} else {
		details.push({ ...incoming });
		return;
	}
	previous.id ??= incoming.id;
	previous.index ??= incoming.index;
	previous.format ||= incoming.format;
}
export const stream: StreamFunction<"openai-completions", OpenAICompletionsOptions> = (
	model,
	context,
	options = {},
) => {
	const events = new AssistantMessageEventStream();
	const compat = completionsCompat(model);
	const transcript = resolveTranscript(context, compat.supportsMidConvoSystemMessages);
	const output: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		content: [],
		stopReason: "pending",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	let details: ReasoningDetail[] | undefined;
	let reasoningField: ReasoningField | undefined;
	let opaque: string | undefined;
	const saveSignature = (block: ThinkingContent) => {
		if (details) block.thinkingSignature = encodeReasoningSignature({ kind: "details", details });
		else if (opaque !== undefined)
			block.thinkingSignature = encodeReasoningSignature({ kind: "opaque", field: reasoningField, opaque });
	};
	void (async () => {
		try {
			const key = apiKey(model, options);
			const grammar = createGrammarToolInputProperties(
				getDeclaredTools(transcript.messages),
				compat.supportsOpenAIGrammarTools,
			);
			const retention =
				options.cacheRetention ??
				(getProviderEnvValue("EVU_CACHE_RETENTION", options.env) === "long" ? "long" : "short");
			const headers: ProviderHeaders = { ...getIdentityHeaders(model, options.identity), ...model.headers };
			if (model.provider === "github-copilot")
				Object.assign(
					headers,
					buildCopilotDynamicHeaders({
						messages: transcript.messages,
						hasImages: hasCopilotVisionInput(transcript.messages),
					}),
				);
			if (options.sessionId && retention !== "none" && compat.sendSessionAffinityHeaders) {
				if (compat.sessionAffinityFormat === "openrouter") headers["x-session-id"] = options.sessionId;
				else {
					if (compat.sessionAffinityFormat === "openai") headers.session_id = options.sessionId;
					headers["x-client-request-id"] = headers["x-session-affinity"] = options.sessionId;
				}
			}
			Object.assign(headers, options.headers);
			const client = new OpenAI({
				apiKey: key,
				baseURL: model.baseUrl,
				dangerouslyAllowBrowser: true,
				fetch: options.fetch,
				defaultHeaders: headers,
			});
			const body = completionsRequest({ model, context: transcript, options, compat, retention, grammar });
			const replacement = await observeProviderPayload(body, model, options);
			const params =
				replacement === undefined ? body : (replacement as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming);
			const requestOptions = {
				...(options.signal ? { signal: options.signal } : {}),
				...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
				maxRetries: 0,
			};
			const { data, response } = await retryProviderRequest(
				() => client.chat.completions.create(params, requestOptions).withResponse(),
				{
					maxRetries: options.maxRetries,
					maxRetryDelayMs: options.maxRetryDelayMs,
					signal: options.signal,
					onErrorResponse: (response) => options.onResponse?.(response, model),
				},
			);
			await observeProviderResponse(response, model, options);
			events.push({ type: "start", partial: output });
			let text: TextContent | undefined, thinking: ThinkingContent | undefined;
			let finished = false;
			const router = isOpenRouterModel(model);
			let nativeReason: string | undefined;
			// Parser state stays separate so partial messages contain only serializable tool calls.
			const states = new Map<StreamingTool, ToolState>();
			const byIndex = new Map<number, StreamingTool>(),
				byId = new Map<string, StreamingTool>();
			const blocks: (TextContent | ThinkingContent | StreamingTool)[] = output.content;
			const position = (block: AssistantMessage["content"][number]) => output.content.indexOf(block);
			const customDelta = (block: StreamingTool, value: string): string | undefined => {
				const input = states.get(block)?.input;
				if (input?.kind !== "custom") return undefined;
				const delta = appendGrammarToolInputJsonDelta(input.jsonBuffer, input.property, value);
				block.arguments = { [input.property]: input.jsonBuffer.input };
				return delta;
			};
			const thinkingBlock = (signature: string): ThinkingContent => {
				if (!thinking) {
					thinking = { type: "thinking", thinking: "", thinkingSignature: signature };
					output.content.push(thinking);
					events.push({ type: "thinking_start", contentIndex: position(thinking), partial: output });
				}
				return thinking;
			};
			for await (const chunk of data) {
				await observeProviderStreamEvent(chunk, model, options);
				if (!chunk || typeof chunk !== "object") continue;
				output.responseId ||= chunk.id;
				if (typeof chunk.model === "string" && chunk.model && chunk.model !== model.id)
					output.responseModel ||= chunk.model;
				if (chunk.usage) output.usage = readUsage(chunk.usage, model);
				const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : undefined;
				if (!choice) continue;
				if (!chunk.usage && "usage" in choice && choice.usage && typeof choice.usage === "object")
					output.usage = readUsage(choice.usage, model);
				if (router) {
					const reason = readOpenRouterNativeFinishReason(choice);
					if (reason !== undefined) nativeReason = reason;
				}
				if (choice.finish_reason) {
					finished = true;
					output.rawStopReason = choice.finish_reason;
					switch (choice.finish_reason as string) {
						case "stop":
						case "end":
							output.stopReason = "stop";
							break;
						case "length":
							output.stopReason = "length";
							break;
						case "tool_calls":
						case "function_call":
							output.stopReason = "toolUse";
							break;
						default:
							output.stopReason = "error";
							output.errorMessage = `Provider finish_reason: ${choice.finish_reason}`;
					}
					if (nativeReason) applyOpenRouterNativeFinishReason(output, choice.finish_reason, nativeReason);
				}
				const delta = choice.delta;
				if (!delta) continue;
				for (const field of ["reasoning_content", "reasoning", "reasoning_text"] as const) {
					if (!(field in delta)) continue;
					const value = (delta as Record<string, unknown>)[field];
					if (typeof value !== "string" || !value.length) continue;
					reasoningField = model.provider === "opencode-go" && field === "reasoning" ? "reasoning_content" : field;
					const block = thinkingBlock(reasoningField);
					block.thinking += value;
					events.push({ type: "thinking_delta", contentIndex: position(block), delta: value, partial: output });
					break;
				}
				const opaqueDelta = (delta as Record<string, unknown>).reasoning_opaque;
				if (typeof opaqueDelta === "string" && opaqueDelta.length > 0) {
					thinkingBlock("");
					opaque = opaqueDelta;
				}
				if ("reasoning_details" in delta && Array.isArray(delta.reasoning_details)) {
					for (const item of delta.reasoning_details) {
						const detail = parseReasoningDelta(item);
						if (!detail) continue;
						thinkingBlock("");
						details ??= [];
						mergeDetail(details, detail);
					}
				}
				if (delta.content?.length) {
					if (!text) {
						text = { type: "text", text: "" };
						output.content.push(text);
						events.push({ type: "text_start", contentIndex: position(text), partial: output });
					}
					text.text += delta.content;
					events.push({ type: "text_delta", contentIndex: position(text), delta: delta.content, partial: output });
				}
				for (const call of delta.tool_calls ?? []) {
					const index = typeof call.index === "number" ? call.index : undefined;
					const name = call.function?.name ?? call.custom?.name ?? "";
					let block =
						(index === undefined ? undefined : byIndex.get(index)) ?? (call.id ? byId.get(call.id) : undefined);
					if (!block) {
						const property = call.custom && !call.function ? (grammar.get(name) ?? "input") : undefined;
						block = {
							type: "toolCall",
							id: call.id || "",
							name,
							arguments: property === undefined ? {} : { [property]: "" },
						};
						states.set(block, {
							streamIndex: index,
							input:
								property === undefined
									? { kind: "json", arguments: new ToolCallArgumentsStream() }
									: { kind: "custom", property, jsonBuffer: { input: "", started: false, closed: false } },
						});
						if (index !== undefined) byIndex.set(index, block);
						if (call.id) byId.set(call.id, block);
						blocks.push(block);
						events.push({ type: "toolcall_start", contentIndex: position(block), partial: output });
					}
					const state = states.get(block)!;
					if (index !== undefined && state.streamIndex === undefined) {
						state.streamIndex = index;
						byIndex.set(index, block);
					}
					if (call.id) {
						byId.set(call.id, block);
						block.id ||= call.id;
					}
					block.name ||= name;
					if (call.custom && !call.function && state.input.kind !== "custom") {
						const property = grammar.get(block.name) ?? "input";
						state.input = {
							kind: "custom",
							property,
							jsonBuffer: { input: "", started: false, closed: false },
						};
						block.arguments = { [property]: "" };
					}
					let argumentDelta = "";
					if (call.function?.arguments && state.input.kind === "json") {
						argumentDelta = call.function.arguments;
						block.arguments = state.input.arguments.append(argumentDelta);
					} else if (call.custom?.input) {
						argumentDelta = customDelta(block, call.custom.input) ?? "";
					}
					events.push({
						type: "toolcall_delta",
						contentIndex: position(block),
						delta: argumentDelta,
						partial: output,
					});
				}
			}
			for (const block of blocks) {
				const contentIndex = position(block);
				if (block.type === "text")
					events.push({ type: "text_end", contentIndex, content: block.text, partial: output });
				else if (block.type === "thinking") {
					saveSignature(block);
					events.push({ type: "thinking_end", contentIndex, content: block.thinking, partial: output });
				} else if (block.type === "toolCall") {
					const input = states.get(block)!.input;
					states.delete(block);
					if (input.kind === "json") Object.assign(block, input.arguments.finish());
					else {
						const ending = closeGrammarToolInputJson(input.jsonBuffer, input.property, undefined);
						if (ending !== undefined)
							events.push({ type: "toolcall_delta", contentIndex, delta: ending, partial: output });
					}
					events.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: output });
				}
			}
			if (options.signal?.aborted || output.stopReason === "aborted") throw new Error("Request was aborted");
			if (!finished && !compat.supportsFinishReason)
				output.stopReason = output.content.some((block) => block.type === "toolCall") ? "toolUse" : "stop";
			if (nativeReason) flagOpenRouterEmptyStop(output, nativeReason);
			if (output.stopReason === "error")
				throw new Error(output.errorMessage || "Provider returned an error stop reason");
			if ((compat.supportsFinishReason && !finished) || output.stopReason === "pending")
				throw new Error("Stream ended without finish_reason");
			if (output.stopReason === "toolUse" && !blocks.some((block) => block.type === "toolCall"))
				throw new Error(`Provider finish_reason: ${output.rawStopReason} without a supported tool call`);
			events.push({ type: "done", reason: output.stopReason, message: output });
		} catch (error) {
			for (const block of output.content) {
				if (block.type === "thinking") saveSignature(block);
			}
			output.stopReason = options.signal?.aborted ? "aborted" : "error";
			output.errorMessage = formatProviderError(normalizeProviderError(error));
			if (typeof error === "object" && error !== null && "error" in error) {
				const body = error.error;
				if (typeof body === "object" && body !== null && "metadata" in body) {
					const metadata = body.metadata;
					if (
						typeof metadata === "object" &&
						metadata !== null &&
						"raw" in metadata &&
						metadata.raw &&
						!output.errorMessage.includes(String(metadata.raw))
					)
						output.errorMessage += `\n${metadata.raw}`;
				}
			}
			events.push({ type: "error", reason: output.stopReason, error: output });
		} finally {
			events.end();
		}
	})();
	return events;
};
export const streamSimple: StreamFunction<"openai-completions", SimpleStreamOptions> = (
	model,
	context,
	options = {},
) => {
	apiKey(model, options);
	const base = {
		...buildBaseOptions(model, context, options, options.apiKey),
		toolChoice: options.toolChoice,
	};
	const level = options.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined;
	return stream(model, context, {
		...base,
		reasoningEffort: level === "off" ? undefined : level,
		thinkingBudgets: options.thinkingBudgets,
	});
};
