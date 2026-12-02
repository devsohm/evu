import type OpenAI from "openai";
import type {
	ChatCompletionMessageParam,
	ChatCompletionAssistantMessageParam,
	ChatCompletionContentPart,
} from "openai/resources/chat/completions.js";
import type { JsonValue, Model, ThinkingContent, Tool, ToolCall, TranscriptContext } from "../../types.ts";
import { shortHash } from "../../utils/hash.ts";
import { sanitizeSurrogates } from "../../utils/sanitize-unicode.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../../utils/text.ts";
import { resolveTranscript, resolveTranscriptTools } from "../../utils/transcript.ts";
import {
	getGrammarToolInput,
	getJsonSchemaToolParameters,
	resolveGrammarConstrainedSampling,
	resolveJsonSchemaStrictSampling,
} from "../shared/constrained-sampling.ts";
import type { CompletionsCompat } from "./completions-compat.ts";
import { transformMessages } from "../shared/transform-messages.ts";
import { createToolCallIdAllocator } from "../../internal/tool-call-ids.ts";

export interface ConvertCompletionsMessagesOptions {
	grammarToolInputProperties?: ReadonlyMap<string, string>;
}
type DetailBase = Record<string, JsonValue> & { id?: string | null; format?: string; index?: number };
export type ReasoningDetail = DetailBase &
	(
		| { type: "reasoning.text"; text: string; signature?: string | null }
		| { type: "reasoning.summary"; summary: string }
		| { type: "reasoning.encrypted"; data: string }
	);
function isReasoningDetail(value: unknown): value is ReasoningDetail {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const entry = value as Record<string, unknown>;
	if (entry.id != null && typeof entry.id !== "string") return false;
	if (entry.format !== undefined && typeof entry.format !== "string") return false;
	if (entry.index !== undefined && typeof entry.index !== "number") return false;
	switch (entry.type) {
		case "reasoning.text":
			return typeof entry.text === "string" && (entry.signature == null || typeof entry.signature === "string");
		case "reasoning.summary":
			return typeof entry.summary === "string";
		case "reasoning.encrypted":
			return typeof entry.data === "string";
		default:
			return false;
	}
}
export function parseReasoningDelta(value: unknown): ReasoningDetail | undefined {
	if (isReasoningDetail(value)) return value;
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const entry = value as Record<string, unknown>;
	if (
		entry.type !== "reasoning.text" ||
		entry.text != null ||
		typeof entry.signature !== "string" ||
		!entry.signature
	) {
		return undefined;
	}
	const normalized = { ...entry, text: "" };
	return isReasoningDetail(normalized) ? normalized : undefined;
}
export type ReasoningField = "reasoning_content" | "reasoning" | "reasoning_text";
export type ReasoningSignature =
	| { kind: "field"; field: ReasoningField }
	| { kind: "details"; details: ReasoningDetail[] }
	| { kind: "opaque"; field?: ReasoningField; opaque: string };
function reasoningField(value: unknown): value is ReasoningField {
	return value === "reasoning_content" || value === "reasoning" || value === "reasoning_text";
}
function signatureJson(signature?: string): unknown {
	if (!signature || (signature[0] !== "[" && signature[0] !== "{")) return undefined;
	try {
		return JSON.parse(signature);
	} catch {
		return undefined;
	}
}
export function decodeReasoningSignature(signature?: string): ReasoningSignature | undefined {
	if (reasoningField(signature)) return { kind: "field", field: signature };
	const value = signatureJson(signature);
	if (Array.isArray(value)) {
		return value.length > 0 && value.every(isReasoningDetail) ? { kind: "details", details: value } : undefined;
	}
	if (typeof value !== "object" || value === null) return undefined;
	const { field, reasoning_opaque: opaque } = value as Record<string, unknown>;
	if (typeof opaque !== "string" || opaque.length === 0) return undefined;
	if (field === undefined) return { kind: "opaque", opaque };
	return reasoningField(field) ? { kind: "opaque", field, opaque } : undefined;
}
export function encodeReasoningSignature(value: ReasoningSignature): string {
	if (value.kind === "field") return value.field;
	return JSON.stringify(
		value.kind === "details" ? value.details : { field: value.field, reasoning_opaque: value.opaque },
	);
}
export function parseLegacyReasoning(signature?: string): ReasoningDetail | undefined {
	if (!signature?.startsWith("{")) return undefined;
	const value = signatureJson(signature);
	return isReasoningDetail(value) && value.type === "reasoning.encrypted" && value.id && value.data ? value : undefined;
}
function reasoningReplay(thinking: ThinkingContent[], calls: ToolCall[]): ReasoningSignature | undefined {
	let opaque: ReasoningSignature | undefined, firstText: ReasoningSignature | undefined;
	let hasText = false;
	for (const block of thinking) {
		const signature = decodeReasoningSignature(block.thinkingSignature);
		if (signature?.kind === "details") return signature;
		if (signature?.kind === "opaque") opaque = signature;
		if (!hasText && block.thinking.trim()) {
			hasText = true;
			if (signature?.kind === "field") firstText = signature;
		}
	}
	const legacy = calls
		.map((call) => parseLegacyReasoning(call.thoughtSignature))
		.filter((value) => value !== undefined);
	if (legacy.length) return { kind: "details", details: legacy };
	return opaque ?? firstText;
}
function toolId(id: string, provider: string): string {
	const separator = id.indexOf("|");
	if (separator < 0) return provider === "openai" ? id.slice(0, 40) : id;
	const call = id.slice(0, separator).replace(/[^\w-]/g, "_");
	const item = id.slice(separator + 1).replace(/[^\w-]/g, "_");
	const combined = item ? `${call}_${item}` : call;
	return combined.length <= 40 ? combined : `${call.slice(0, 31)}_${shortHash(id).slice(0, 8)}`;
}
export function completionsTools(
	tools: Tool[],
	compat: CompletionsCompat,
): OpenAI.Chat.Completions.ChatCompletionTool[] {
	return tools.map((tool) => {
		const grammar = resolveGrammarConstrainedSampling(tool, compat.supportsOpenAIGrammarTools);
		if (grammar)
			return {
				type: "custom",
				custom: {
					name: tool.name,
					description: tool.description,
					format: { type: "grammar", grammar: { syntax: grammar.format, definition: grammar.definition } },
				},
			};
		const strict = resolveJsonSchemaStrictSampling(tool, compat.supportsStrictMode);
		return {
			type: "function",
			function: {
				name: tool.name,
				description: tool.description,
				parameters: getJsonSchemaToolParameters(tool, strict) as Record<string, unknown>,
				...(compat.supportsStrictMode ? { strict: strict ?? false } : {}),
			},
		};
	});
}
export function convertMessages(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	compat: CompletionsCompat,
	options?: ConvertCompletionsMessagesOptions,
): ChatCompletionMessageParam[] {
	const transcript = resolveTranscript(context, compat.supportsMidConvoSystemMessages);
	const tools = resolveTranscriptTools(
		transcript.messages,
		compat.supportsMidConvoSystemMessages === true && compat.supportsMidConvoToolAdditions === true
			? "additions"
			: "none",
	);
	const allocateId = createToolCallIdAllocator(transcript.messages, 40);
	const input = transformMessages(transcript.messages, model, (id) => allocateId(id, toolId(id, model.provider)));
	const output: ChatCompletionMessageParam[] = [];
	let previous = "";
	let systemIndex = 0;
	const bridge = () => output.push({ role: "assistant", content: "I have processed the tool results." });
	for (let index = 0; index < input.length; index++) {
		const message = input[index];
		if (compat.requiresAssistantAfterToolResult && previous === "toolResult" && message.role === "user") bridge();
		switch (message.role) {
			case "system": {
				if (systemIndex++ >= tools.foldedSystemMessages && message.toolsAdded?.length)
					output.push({
						role: "system",
						tools: completionsTools(message.toolsAdded, compat),
					} as unknown as ChatCompletionMessageParam);
				const text = index ? renderSystemMessageUpdate(message) : getSystemMessageText(message);
				if (text)
					output.push({
						role: model.reasoning && compat.supportsDeveloperRole ? "developer" : "system",
						content: sanitizeSurrogates(text),
					});
				break;
			}
			case "user": {
				if (typeof message.content === "string")
					output.push({ role: "user", content: sanitizeSurrogates(message.content) });
				else {
					const content: ChatCompletionContentPart[] = [];
					for (const block of message.content) {
						if (block.type === "image")
							content.push({ type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } });
						else if (block.text.length) content.push({ type: "text", text: sanitizeSurrogates(block.text) });
					}
					if (!content.length) continue;
					output.push({ role: "user", content });
				}
				break;
			}
			case "assistant": {
				const answer: ChatCompletionAssistantMessageParam & {
					reasoning_details?: ReasoningDetail[];
					reasoning_content?: string;
					reasoning?: string;
					reasoning_text?: string;
					reasoning_opaque?: string;
				} = {
					role: "assistant",
					content: compat.requiresAssistantAfterToolResult || compat.requiresNonNullAssistantContent ? "" : null,
				};
				const text = message.content
					.filter((block) => block.type === "text")
					.filter((block) => block.text.trim())
					.map((block) => ({ type: "text" as const, text: sanitizeSurrogates(block.text) }));
				const thinking = message.content.filter((block) => block.type === "thinking");
				const calls = message.content.filter((block) => block.type === "toolCall");
				const replay = reasoningReplay(thinking, calls);
				const nonempty = thinking.filter((block) => block.thinking.trim());
				const joined = text.map((part) => part.text).join("");
				if (nonempty.length && compat.requiresThinkingAsText) {
					answer.content = [
						{ type: "text", text: nonempty.map((block) => sanitizeSurrogates(block.thinking)).join("\n\n") },
						...text,
					];
				} else {
					if (joined) answer.content = joined;
					if (nonempty.length && replay?.kind !== "details") {
						let field = replay?.field;
						if (model.provider === "opencode-go" && field === "reasoning") field = "reasoning_content";
						if (field) answer[field] = nonempty.map((block) => block.thinking).join("\n");
					}
				}
				if (calls.length)
					answer.tool_calls = calls.map((call) => {
						const property = options?.grammarToolInputProperties?.get(call.name);
						return property === undefined
							? {
									type: "function",
									id: call.id,
									function: { name: call.name, arguments: JSON.stringify(call.arguments) },
								}
							: {
									type: "custom",
									id: call.id,
									custom: {
										name: call.name,
										input: sanitizeSurrogates(getGrammarToolInput(call.name, call.arguments, property)),
									},
								};
					});
				if (replay?.kind === "details") answer.reasoning_details = replay.details;
				else if (replay?.kind === "opaque") answer.reasoning_opaque = replay.opaque;
				if (compat.requiresReasoningContentOnAssistantMessages && model.reasoning) answer.reasoning_content ??= "";
				if (!answer.content?.length && !answer.tool_calls) continue;
				output.push(answer);
				break;
			}
			case "toolResult": {
				const images: ChatCompletionContentPart[] = [];
				do {
					const result = input[index];
					if (result.role !== "toolResult") break;
					const text = result.content
						.filter((block) => block.type === "text")
						.map((block) => block.text)
						.join("\n");
					const hasImage = result.content.some((block) => block.type === "image");
					output.push({
						role: "tool",
						tool_call_id: result.toolCallId,
						content: sanitizeSurrogates(text.trim() ? text : hasImage ? "(see attached image)" : "(no tool output)"),
						...(compat.requiresToolResultName && result.toolName ? { name: result.toolName } : {}),
					});
					if (model.input.includes("image"))
						for (const block of result.content)
							if (block.type === "image")
								images.push({ type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } });
					index++;
				} while (index < input.length && input[index].role === "toolResult");
				index--;
				if (images.length) {
					if (compat.requiresAssistantAfterToolResult) bridge();
					output.push({
						role: "user",
						content: [{ type: "text", text: "Attached image(s) from tool result:" }, ...images],
					});
				}
				previous = images.length ? "user" : "toolResult";
				continue;
			}
		}
		previous = message.role;
	}
	return output;
}
