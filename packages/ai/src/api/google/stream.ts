import { observeProviderStreamEvent } from "../../internal/request-hooks.ts";
import { calculateCost } from "../../model-registry.ts";
import type { AssistantMessage, Model, TextContent, ThinkingContent, ToolCall } from "../../types.ts";
import { formatProviderError, normalizeProviderError } from "../../utils/error-body.ts";
import { AssistantMessageEventStream } from "../../utils/event-stream.ts";
import { combineAbortSignals } from "../../utils/abort-signals.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import {
	formatGooglePromptBlockError,
	type GoogleContentStream,
	isThinkingPart,
	mapStopReason,
	retainThoughtSignature,
} from "./shared.ts";
import type { GoogleOptions } from "../shared/options.ts";
export function googleStream(
	model: Model<"google-generative-ai" | "google-vertex">,
	options: GoogleOptions,
	setup: (signal: AbortSignal | undefined) => Promise<GoogleContentStream>,
	nextToolId: (name: string | undefined) => string,
): AssistantMessageEventStream {
	const events = new AssistantMessageEventStream();
	const output: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [],
		timestamp: Date.now(),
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
	void (async () => {
		const cancellation = new AbortController();
		let combined: ReturnType<typeof combineAbortSignals> | undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let timeout: Error | undefined;
		let body: GoogleContentStream["body"];
		let current: TextContent | ThinkingContent | undefined;
		const index = () => output.content.length - 1;
		const endBlock = () => {
			if (current?.type === "text")
				events.push({ type: "text_end", contentIndex: index(), content: current.text, partial: output });
			else if (current?.type === "thinking")
				events.push({ type: "thinking_end", contentIndex: index(), content: current.thinking, partial: output });
			current = undefined;
		};
		try {
			const timeoutMs = options.timeoutMs;
			if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs < 0))
				throw new Error(`Invalid timeoutMs: ${String(timeoutMs)}`);
			const caller = options.signal;
			combined = combineAbortSignals([caller, caller || timeoutMs !== undefined ? cancellation.signal : undefined]);
			if (timeoutMs !== undefined)
				timer = setTimeout(() => {
					timeout = new Error(`Request timed out after ${timeoutMs}ms`);
					cancellation.abort(timeout);
				}, timeoutMs);
			const pending = setup(combined.signal);
			const response =
				combined.signal && !combined.signal.aborted
					? await raceWithAbortSignal(pending, combined.signal)
					: await pending;
			body = response.body;
			const providerName = model.api === "google-vertex" ? "Google Vertex" : "Google";
			let received = 0;
			let blocked: string | undefined;
			events.push({ type: "start", partial: output });
			for await (const chunk of response.source) {
				await observeProviderStreamEvent(chunk, model, options, response.signal);
				received++;
				if (chunk.promptFeedback?.blockReason && blocked === undefined)
					blocked = formatGooglePromptBlockError(providerName, chunk.promptFeedback);
				output.responseId ||= chunk.responseId;
				const candidate = chunk.candidates?.[0];
				for (const part of candidate?.content?.parts ?? []) {
					if (part.text !== undefined) {
						const kind = isThinkingPart(part) ? "thinking" : "text";
						if (current?.type !== kind) {
							endBlock();
							current =
								kind === "thinking"
									? { type: "thinking", thinking: "", thinkingSignature: undefined }
									: { type: "text", text: "" };
							output.content.push(current);
							events.push({
								type: kind === "thinking" ? "thinking_start" : "text_start",
								contentIndex: index(),
								partial: output,
							});
						}
						if (current.type === "thinking") {
							current.thinking += part.text;
							current.thinkingSignature = retainThoughtSignature(current.thinkingSignature, part.thoughtSignature);
							events.push({ type: "thinking_delta", contentIndex: index(), delta: part.text, partial: output });
						} else {
							current.text += part.text;
							current.textSignature = retainThoughtSignature(current.textSignature, part.thoughtSignature);
							events.push({ type: "text_delta", contentIndex: index(), delta: part.text, partial: output });
						}
					}
					if (part.functionCall) {
						endBlock();
						const call = part.functionCall;
						const id =
							call.id && !output.content.some((block) => block.type === "toolCall" && block.id === call.id)
								? call.id
								: nextToolId(call.name);
						const toolCall: ToolCall = {
							type: "toolCall",
							id,
							name: call.name || "",
							arguments: (call.args ?? {}) as ToolCall["arguments"],
							...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
						};
						output.content.push(toolCall);
						events.push({ type: "toolcall_start", contentIndex: index(), partial: output });
						events.push({
							type: "toolcall_delta",
							contentIndex: index(),
							delta: JSON.stringify(toolCall.arguments),
							partial: output,
						});
						events.push({ type: "toolcall_end", contentIndex: index(), toolCall, partial: output });
					}
				}
				if (candidate?.finishReason) {
					output.rawStopReason = candidate.finishReason;
					output.stopReason = mapStopReason(candidate.finishReason);
					if (output.stopReason === "stop" && output.content.some((block) => block.type === "toolCall"))
						output.stopReason = "toolUse";
				}
				const usage = chunk.usageMetadata;
				if (usage) {
					output.usage = {
						input: (usage.promptTokenCount || 0) - (usage.cachedContentTokenCount || 0),
						output: (usage.candidatesTokenCount || 0) + (usage.thoughtsTokenCount || 0),
						cacheRead: usage.cachedContentTokenCount || 0,
						cacheWrite: 0,
						reasoning: usage.thoughtsTokenCount || 0,
						totalTokens: usage.totalTokenCount || 0,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					};
					calculateCost(model, output.usage);
				}
			}
			endBlock();
			if (combined.signal?.aborted) throw new Error("Request was aborted");
			response.signal?.throwIfAborted();
			if (output.stopReason === "pending") {
				if (blocked) throw new Error(blocked);
				throw new Error(
					`${providerName} stream ended without a finish reason after receiving ${received} ${received === 1 ? "chunk" : "chunks"}`,
				);
			}
			if (output.stopReason === "error" || output.stopReason === "aborted")
				throw new Error(
					output.rawStopReason ? `Provider stopped with: ${output.rawStopReason}` : "An unknown error occurred",
				);
			events.push({ type: "done", reason: output.stopReason, message: output });
		} catch (error) {
			output.stopReason = options.signal?.aborted ? "aborted" : "error";
			output.errorMessage = formatProviderError(
				normalizeProviderError(output.stopReason === "error" ? (timeout ?? error) : error),
			);
			events.push({ type: "error", reason: output.stopReason, error: output });
		} finally {
			clearTimeout(timer);
			cancellation.abort();
			// The SDK releases its reader on iterator return, leaving the underlying body open.
			void body?.cancel().catch(() => {});
			combined?.cleanup();
			events.end();
		}
	})();
	return events;
}
