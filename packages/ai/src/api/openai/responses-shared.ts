import type {
	ResponseCreateParamsStreaming,
	ResponseInput,
	ResponseInputContent,
	ResponseOutputItem,
	ResponseReasoningItem,
	ResponseStreamEvent,
	Tool as ResponseTool,
} from "openai/resources/responses/responses.js";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { calculateCost } from "../../model-registry.ts";
import type {
	Api,
	AssistantMessage,
	ImageContent,
	Model,
	StreamOptions,
	TextContent,
	ThinkingContent,
	Tool,
	ToolCall,
	TranscriptContext,
	Usage,
} from "../../types.ts";
import type { AssistantMessageEventStream } from "../../utils/event-stream.ts";
import { appendAssistantMessageDiagnostic } from "../../utils/diagnostics.ts";
import { shortHash } from "../../utils/hash.ts";
import { ToolCallArgumentsStream } from "../../utils/streaming-json.ts";
import { sanitizeSurrogates } from "../../utils/sanitize-unicode.ts";
import { getSystemMessageText, renderSystemMessageUpdate } from "../../utils/text.ts";
import { resolveTranscript, resolveTranscriptTools, type TranscriptToolSupport } from "../../utils/transcript.ts";
import {
	appendGrammarToolInputJsonDelta,
	closeGrammarToolInputJson,
	type GrammarToolInputJsonBuffer,
	getGrammarToolInput,
	getJsonSchemaToolParameters,
	resolveGrammarConstrainedSampling,
	resolveJsonSchemaStrictSampling,
} from "../shared/constrained-sampling.ts";
import { transformMessages } from "../shared/transform-messages.ts";
import { createToolCallIdAllocator } from "../../internal/tool-call-ids.ts";
import { observeProviderStreamEvent } from "../../internal/request-hooks.ts";

export interface OpenAIResponsesStreamOptions {
	onProviderStreamEvent?: StreamOptions["onProviderStreamEvent"];
	signal?: AbortSignal;
	serviceTier?: ResponseCreateParamsStreaming["service_tier"];
	grammarToolInputProperties?: ReadonlyMap<string, string>;
	resolveServiceTier?: (
		responseServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
		requestServiceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	) => ResponseCreateParamsStreaming["service_tier"] | undefined;
	applyServiceTierPricing?: (
		usage: Usage,
		serviceTier: ResponseCreateParamsStreaming["service_tier"] | undefined,
	) => void;
}
export interface ConvertResponsesToolsOptions {
	strict?: boolean | null;
	supportsStrictMode?: boolean;
	supportsOpenAIGrammarTools?: boolean;
	toolSearchResult?: boolean;
}
export interface ConvertResponsesMessagesOptions {
	grammarToolInputProperties?: ReadonlyMap<string, string>;
	supportsMidConvoSystemMessages?: boolean;
	supportsAdditionalTools?: boolean;
	supportsToolSearch?: boolean;
	toolOptions?: ConvertResponsesToolsOptions;
	configurationUpdateEffort?: string;
}

const signatureSchema = Type.Object({ v: Type.Literal(1), id: Type.String(), phase: Type.Optional(Type.Unknown()) });
function textSignature(
	signature: string | undefined,
): { id: string; phase?: "commentary" | "final_answer" } | undefined {
	if (!signature) return undefined;
	if (signature.startsWith("{")) {
		try {
			const parsed: unknown = JSON.parse(signature);
			if (Value.Check(signatureSchema, parsed))
				return {
					id: parsed.id,
					...(parsed.phase === "commentary" || parsed.phase === "final_answer" ? { phase: parsed.phase } : {}),
				};
		} catch {}
	}
	return { id: signature };
}
function image(image: ImageContent): Extract<ResponseInputContent, { type: "input_image" }> {
	return { type: "input_image", detail: "auto", image_url: `data:${image.mimeType};base64,${image.data}` };
}
function toolOutput(
	model: Model<Api>,
	blocks: readonly (TextContent | ImageContent)[],
): string | ResponseInputContent[] {
	const text = blocks
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
	const images = blocks.filter((block) => block.type === "image");
	if (!images.length || !model.input.includes("image"))
		return sanitizeSurrogates(text.trim() ? text : images.length ? "(see attached image)" : "(no tool output)");
	return [
		...(text.trim() ? [{ type: "input_text" as const, text: sanitizeSurrogates(text) }] : []),
		...images.map(image),
	];
}
export function convertResponsesTools(
	tools: readonly Tool[],
	options: ConvertResponsesToolsOptions = {},
): ResponseTool[] {
	return tools.map((tool): ResponseTool => {
		const deferred = options.toolSearchResult ? { defer_loading: true } : {};
		const grammar = resolveGrammarConstrainedSampling(tool, options.supportsOpenAIGrammarTools ?? false);
		if (grammar)
			return {
				type: "custom",
				name: tool.name,
				description: tool.description,
				format: { type: "grammar", syntax: grammar.format, definition: grammar.definition },
				...deferred,
			};
		const supported = options.supportsStrictMode ?? true;
		const strict =
			resolveJsonSchemaStrictSampling(tool, supported) ?? (options.strict === undefined ? false : options.strict);
		const converted = {
			type: "function",
			name: tool.name,
			description: tool.description,
			parameters: getJsonSchemaToolParameters(tool, strict === true),
			...(supported ? { strict } : {}),
			...deferred,
		};
		// Compatible servers can reject strict, although the SDK declares it required.
		return converted as ResponseTool;
	});
}
export function getResponsesToolSupport(options: {
	supportsMidConvoSystemMessages?: boolean;
	supportsAdditionalTools?: boolean;
	supportsToolSearch?: boolean;
}): TranscriptToolSupport {
	if (options.supportsMidConvoSystemMessages && options.supportsAdditionalTools) return "changes";
	return options.supportsToolSearch ? "additions" : "none";
}
export function convertResponsesMessages<A extends Api>(
	model: Model<A>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options: ConvertResponsesMessagesOptions = {},
): ResponseInput {
	return renderResponsesTranscript(model, context, allowedToolCallProviders, options).input;
}

export function prepareResponsesPrompt<A extends Api>(
	model: Model<A>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options: ConvertResponsesMessagesOptions & { effortBaseline?: "initial" } = {},
) {
	const rendered = renderResponsesTranscript(model, context, allowedToolCallProviders, options);
	return { ...rendered, requestTools: convertResponsesTools(rendered.requestTools, options.toolOptions) };
}

function renderResponsesTranscript<A extends Api>(
	model: Model<A>,
	context: TranscriptContext,
	allowedToolCallProviders: ReadonlySet<string>,
	options: ConvertResponsesMessagesOptions & { effortBaseline?: "initial" },
) {
	const transcript = resolveTranscript(context, options.supportsMidConvoSystemMessages);
	const bounded = (part: string) =>
		part
			.replace(/[^a-zA-Z0-9_-]/g, "_")
			.slice(0, 64)
			.replace(/_+$/, "");
	const allocateCallId = createToolCallIdAllocator(transcript.messages, 64, (id) => id.split("|")[0]);
	const allocateItemId = createToolCallIdAllocator(transcript.messages, 64, (id) => id.split("|")[1]);
	const messages = transformMessages(transcript.messages, model, (id, _target, source) => {
		if (!allowedToolCallProviders.has(model.provider) || !id.includes("|")) return allocateCallId(id, bounded(id));
		const [call = "", item = ""] = id.split("|");
		let replayId =
			source.api !== model.api || source.provider !== model.provider ? `fc_${shortHash(item)}` : bounded(item);
		if (!replayId.startsWith("fc_")) replayId = bounded(`fc_${replayId}`);
		return `${allocateCallId(id, bounded(call))}|${allocateItemId(id, replayId)}`;
	});
	const support = getResponsesToolSupport(options);
	const tools = resolveTranscriptTools(transcript.messages, support);
	const unavailable = new Set<string>();
	let declared = false,
		systemIndex = 0;
	const result: ResponseInput = [];
	let requestEffortBaseline: string | undefined;
	let previousEffort: string | undefined;
	const configuration = (effort: string) => {
		if (options.effortBaseline === "initial") {
			if (previousEffort === effort) return;
			previousEffort = effort;
			if (requestEffortBaseline === undefined) {
				requestEffortBaseline = effort;
				return;
			}
		}
		result.push({
			type: "configuration_update",
			reasoning: {
				effort: effort as NonNullable<ResponseCreateParamsStreaming["reasoning"]>["effort"],
			},
		});
	};
	const supportsDeveloper =
		!model.compat || !("supportsDeveloperRole" in model.compat) || model.compat.supportsDeveloperRole !== false;
	const role = model.reasoning && supportsDeveloper ? "developer" : "system";
	let ordinal = 0;
	for (const [sourceIndex, message] of messages.entries()) {
		const leading = sourceIndex === 0 && message.role === "system";
		switch (message.role) {
			case "system": {
				const anchored = systemIndex++ >= tools.foldedSystemMessages;
				const additions = anchored ? (message.toolsAdded ?? []) : [];
				for (const tool of additions) unavailable.delete(tool.name);
				if (additions.length && support === "changes") {
					if (declared)
						result.push({
							role,
							content:
								"This is an incremental tools update. Previously declared tools remain available unless explicitly marked unavailable. A tool declared again here is available again, and its latest definition replaces the earlier one." +
								(unavailable.size ? `\nStill unavailable: ${[...unavailable].join(", ")}.` : ""),
						});
					declared = true;
					result.push({
						type: "additional_tools",
						role: "developer",
						tools: convertResponsesTools(additions, options.toolOptions),
					});
				} else if (additions.length && support === "additions") {
					const names = additions.map((tool) => tool.name);
					const call_id = `ark_tool_load_${shortHash(`system:${ordinal}:${names.join(",")}`)}`;
					result.push(
						{
							type: "tool_search_call",
							call_id,
							execution: "client",
							status: "completed",
							arguments: { query: names.join(" "), limit: names.length },
						},
						{
							type: "tool_search_output",
							call_id,
							execution: "client",
							status: "completed",
							tools: convertResponsesTools(additions, { ...options.toolOptions, toolSearchResult: true }),
						},
					);
				}
				const parts = [leading ? getSystemMessageText(message) : renderSystemMessageUpdate(message)];
				if (anchored) {
					const names = new Set(additions.map((tool) => tool.name));
					const removed = (message.toolsRemoved ?? []).map((tool) => tool.name).filter((name) => !names.has(name));
					if (removed.length)
						parts.push(
							`The following tools are no longer available. Do not call them:\n${removed.map((name) => `- ${name}`).join("\n")}`,
						);
					for (const name of removed) unavailable.add(name);
				}
				const text = parts.filter((part) => part.length).join("\n\n");
				if (text.length) result.push({ role, content: sanitizeSurrogates(text) });
				break;
			}
			case "user": {
				const content: ResponseInputContent[] =
					typeof message.content === "string"
						? [{ type: "input_text", text: sanitizeSurrogates(message.content) }]
						: message.content.map((block) =>
								block.type === "image" ? image(block) : { type: "input_text", text: sanitizeSurrogates(block.text) },
							);
				if (!content.length) continue;
				result.push({ role: "user", content });
				break;
			}
			case "assistant": {
				const sameApi = model.provider === message.provider && model.api === message.api;
				const sameModel = sameApi && model.id === message.model;
				const items: ResponseInput = [];
				let texts = 0;
				for (const block of message.content) {
					if (block.type === "thinking") {
						if (block.thinkingSignature) items.push(JSON.parse(block.thinkingSignature));
					} else if (block.type === "text") {
						const signature = textSignature(block.textSignature);
						const fallback = `msg_evu_${ordinal}${texts ? `_${texts}` : ""}`;
						texts++;
						const id = signature?.id
							? signature.id.length > 64
								? `msg_${shortHash(signature.id)}`
								: signature.id
							: fallback;
						items.push({
							type: "message",
							role: "assistant",
							status: "completed",
							id,
							phase: signature?.phase,
							content: [{ type: "output_text", text: sanitizeSurrogates(block.text), annotations: [] }],
						});
					} else {
						const [call_id = "", rawId] = block.id.split("|");
						const property = options.grammarToolInputProperties?.get(block.name);
						const prefix = property === undefined ? "fc_" : "ctc_";
						const id = (sameApi && !sameModel) || !rawId?.startsWith(prefix) ? undefined : rawId;
						const namespace = sameModel && block.namespace !== undefined ? { namespace: block.namespace } : {};
						// Replayed calls must match completed server items to retain the reasoning prefix.
						const replay = { status: "completed" as const, ...namespace };
						items.push(
							property === undefined
								? {
										type: "function_call",
										id,
										call_id,
										name: block.name,
										arguments: JSON.stringify(block.arguments),
										...replay,
									}
								: {
										type: "custom_tool_call",
										id,
										call_id,
										name: block.name,
										input: sanitizeSurrogates(getGrammarToolInput(block.name, block.arguments, property)),
										...replay,
									},
						);
					}
				}
				if (!items.length) continue;
				if (options.configurationUpdateEffort !== undefined && sameModel && message.providerThinkingLevel !== undefined)
					configuration(message.providerThinkingLevel);
				result.push(...items);
				break;
			}
			case "toolResult": {
				const type = options.grammarToolInputProperties?.has(message.toolName)
					? "custom_tool_call_output"
					: "function_call_output";
				result.push({
					type,
					call_id: message.toolCallId.split("|")[0] ?? "",
					output: toolOutput(model, message.content),
				});
				break;
			}
		}
		if (!leading) ordinal++;
	}
	if (options.configurationUpdateEffort !== undefined) configuration(options.configurationUpdateEffort);
	return { input: result, requestTools: tools.requestTools, requestEffortBaseline };
}

type ToolInput =
	| { kind: "json"; arguments: ToolCallArgumentsStream }
	| { kind: "custom"; property: string; jsonBuffer: GrammarToolInputJsonBuffer; unsent: string };
type Slot =
	| { kind: "thinking"; block: ThinkingContent; index: number }
	| { kind: "text"; block: TextContent; index: number }
	| { kind: "toolCall"; block: ToolCall; index: number; input: ToolInput };
type Terminal = Extract<ResponseStreamEvent, { type: "response.completed" | "response.incomplete" }>["response"];
function tokenCount(value: unknown): number {
	const count = typeof value === "string" ? Number(value) : value;
	return typeof count === "number" && Number.isFinite(count) && count >= 0 ? count : 0;
}
export async function processResponsesStream<A extends Api>(
	events: AsyncIterable<ResponseStreamEvent>,
	output: AssistantMessage,
	stream: AssistantMessageEventStream,
	model: Model<A>,
	options: OpenAIResponsesStreamOptions = {},
): Promise<void> {
	const slots = new Map<number | undefined, Slot>();
	const unfinished = new Set<ToolCall>();
	const reasoning = new Map<string, ThinkingContent>();
	let terminal = false;
	const phase = (item: ResponseOutputItem) => {
		if (item.type === "message" && item.phase === "final_answer") output.stopReason = "stop";
	};
	const open = (position: number, item: ResponseOutputItem): Slot | undefined => {
		const index = output.content.length;
		let slot: Slot;
		if (item.type === "reasoning") slot = { kind: "thinking", index, block: { type: "thinking", thinking: "" } };
		else if (item.type === "message") {
			phase(item);
			slot = { kind: "text", index, block: { type: "text", text: "" } };
		} else if (item.type === "function_call" || item.type === "custom_tool_call") {
			const block: ToolCall = {
				type: "toolCall",
				id: `${item.call_id}|${item.id}`,
				name: item.name,
				arguments: {},
				...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
			};
			let input: ToolInput;
			if (item.type === "function_call") {
				const argumentsStream = new ToolCallArgumentsStream();
				if (item.arguments) block.arguments = argumentsStream.append(item.arguments);
				input = { kind: "json", arguments: argumentsStream };
			} else {
				const property = options.grammarToolInputProperties?.get(item.name) ?? "input";
				const jsonBuffer = { input: "", started: false, closed: false };
				block.arguments = { [property]: item.input || "" };
				input = {
					kind: "custom",
					property,
					jsonBuffer,
					unsent: appendGrammarToolInputJsonDelta(jsonBuffer, property, item.input || "") ?? "",
				};
			}
			slot = { kind: "toolCall", index, block, input };
			unfinished.add(block);
		} else return undefined;
		output.content.push(slot.block);
		slots.set(position, slot);
		stream.push({
			type: slot.kind === "toolCall" ? "toolcall_start" : slot.kind === "text" ? "text_start" : "thinking_start",
			contentIndex: index,
			partial: output,
		});
		return slot;
	};
	const toolDelta = (slot: Extract<Slot, { kind: "toolCall" }>, delta: string | undefined) => {
		if (delta !== undefined) stream.push({ type: "toolcall_delta", contentIndex: slot.index, delta, partial: output });
	};
	const grammarDelta = (slot: Extract<Slot, { kind: "toolCall" }>, value: string, close: boolean) => {
		const input = slot.input;
		if (input.kind !== "custom") return;
		let delta = close
			? closeGrammarToolInputJson(input.jsonBuffer, input.property, value)
			: appendGrammarToolInputJsonDelta(input.jsonBuffer, input.property, value);
		slot.block.arguments = { [input.property]: input.jsonBuffer.input };
		if (input.unsent !== "") {
			delta = input.unsent + (delta ?? "");
			input.unsent = "";
		}
		toolDelta(slot, delta);
	};
	const finish = (response: Terminal) => {
		terminal = true;
		const removals = Array.isArray(response.input_transformations)
			? response.input_transformations.filter(
					(item) => item?.type === "reasoning" && item.action === "removed" && item.reason !== "turn_boundary",
				)
			: [];
		// Routine turn boundaries repeat on every replay and would make stored diagnostics grow quadratically.
		if (removals.length)
			appendAssistantMessageDiagnostic(output, {
				type: "openai_input_transformations",
				timestamp: Date.now(),
				details: { transformations: removals.map(({ type, id, action, reason }) => ({ type, id, action, reason })) },
			});
		for (const item of response.output ?? []) {
			if (item.type !== "reasoning" || !item.encrypted_content) continue;
			const stored = reasoning.get(item.id);
			if (!stored?.thinkingSignature) continue;
			const signature = JSON.parse(stored.thinkingSignature) as ResponseReasoningItem;
			if (!signature.encrypted_content)
				stored.thinkingSignature = JSON.stringify({ ...signature, encrypted_content: item.encrypted_content });
		}
		if (response.id) output.responseId = response.id;
		if (response.usage) {
			const usage = response.usage;
			const read = tokenCount(usage.input_tokens_details?.cached_tokens);
			const details: typeof usage.input_tokens_details & { cache_write_tokens?: number } = usage.input_tokens_details;
			const write = tokenCount(details?.cache_write_tokens);
			output.usage = {
				input: Math.max(0, tokenCount(usage.input_tokens) - read - write),
				output: tokenCount(usage.output_tokens),
				cacheRead: read,
				cacheWrite: write,
				reasoning: tokenCount(usage.output_tokens_details?.reasoning_tokens),
				totalTokens: tokenCount(usage.total_tokens),
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
		}
		calculateCost(model, output.usage);
		if (options.applyServiceTierPricing) {
			const tier = options.resolveServiceTier
				? options.resolveServiceTier(response.service_tier, options.serviceTier)
				: (response.service_tier ?? options.serviceTier);
			options.applyServiceTierPricing(output.usage, tier);
		}
		const rawReason: unknown = response.incomplete_details?.reason;
		const reason = typeof rawReason === "string" ? rawReason : undefined;
		output.rawStopReason = reason ? `${response.status}.${reason}` : response.status;
		delete output.errorMessage;
		const status: Terminal["status"] | undefined = response.status;
		if (!status) output.stopReason = "stop";
		else
			switch (status) {
				case "completed":
				case "in_progress":
				case "queued":
					output.stopReason = "stop";
					break;
				case "failed":
				case "cancelled":
					output.stopReason = "error";
					break;
				case "incomplete":
					output.stopReason = reason === "max_output_tokens" ? "length" : "error";
					if (output.stopReason === "error")
						output.errorMessage = reason
							? `Response incomplete: ${reason}`
							: "Response incomplete without a provider reason";
					break;
				default: {
					const unhandled: never = status;
					throw new Error(`Unhandled stop reason: ${unhandled}`);
				}
			}
		if (output.stopReason === "stop" && output.content.some((block) => block.type === "toolCall"))
			output.stopReason = "toolUse";
	};
	responseEvents: for await (const event of events) {
		await observeProviderStreamEvent(event, model, options);
		const slot = slots.get("output_index" in event ? event.output_index : undefined);
		switch (event.type) {
			case "response.created":
				output.responseId = event.response.id;
				break;
			case "response.output_item.added":
				open(event.output_index, event.item);
				break;
			case "response.reasoning_summary_text.delta":
			case "response.reasoning_text.delta":
			case "response.reasoning_summary_part.done": {
				if (slot?.kind !== "thinking") break;
				const delta = event.type === "response.reasoning_summary_part.done" ? "\n\n" : event.delta;
				slot.block.thinking += delta;
				stream.push({ type: "thinking_delta", contentIndex: slot.index, delta, partial: output });
				break;
			}
			case "response.output_text.delta":
			case "response.refusal.delta":
				if (slot?.kind === "text") {
					slot.block.text += event.delta;
					stream.push({ type: "text_delta", contentIndex: slot.index, delta: event.delta, partial: output });
				}
				break;
			case "response.function_call_arguments.delta":
				if (slot?.kind === "toolCall" && slot.input.kind === "json") {
					slot.block.arguments = slot.input.arguments.append(event.delta);
					toolDelta(slot, event.delta);
				}
				break;
			case "response.function_call_arguments.done":
				if (slot?.kind === "toolCall" && slot.input.kind === "json") {
					const replaced = slot.input.arguments.replace(event.arguments);
					slot.block.arguments = replaced.arguments;
					if (replaced.delta) toolDelta(slot, replaced.delta);
				}
				break;
			case "response.custom_tool_call_input.delta":
				if (slot?.kind === "toolCall") grammarDelta(slot, event.delta, false);
				break;
			case "response.custom_tool_call_input.done":
				if (slot?.kind === "toolCall") grammarDelta(slot, event.input, true);
				break;
			case "response.output_item.done": {
				const item = event.item;
				phase(item);
				const current = slots.get(event.output_index) ?? open(event.output_index, item);
				if (current?.kind === "thinking" && item.type === "reasoning") {
					current.block.thinking =
						item.summary?.map((part) => part.text).join("\n\n") ||
						item.content?.map((part) => part.text).join("\n\n") ||
						current.block.thinking;
					current.block.thinkingSignature = JSON.stringify(item);
					reasoning.set(item.id, current.block);
					stream.push({
						type: "thinking_end",
						contentIndex: current.index,
						content: current.block.thinking,
						partial: output,
					});
				} else if (current?.kind === "text" && item.type === "message") {
					current.block.text =
						item.content?.map((part) => (part.type === "output_text" ? part.text : part.refusal)).join("") || "";
					current.block.textSignature = JSON.stringify({
						v: 1,
						id: item.id,
						...(item.phase ? { phase: item.phase } : {}),
					});
					stream.push({ type: "text_end", contentIndex: current.index, content: current.block.text, partial: output });
				} else if (current?.kind === "toolCall" && item.type === "function_call" && current.input.kind === "json") {
					if (item.arguments) current.input.arguments.replace(item.arguments);
					Object.assign(current.block, current.input.arguments.finish());
					if (item.namespace !== undefined) current.block.namespace = item.namespace;
					unfinished.delete(current.block);
					stream.push({ type: "toolcall_end", contentIndex: current.index, toolCall: current.block, partial: output });
				} else if (
					current?.kind === "toolCall" &&
					item.type === "custom_tool_call" &&
					current.input.kind === "custom"
				) {
					grammarDelta(current, item.input, true);
					if (item.namespace !== undefined) current.block.namespace = item.namespace;
					unfinished.delete(current.block);
					stream.push({ type: "toolcall_end", contentIndex: current.index, toolCall: current.block, partial: output });
				} else break;
				slots.delete(event.output_index);
				break;
			}
			case "response.completed":
			case "response.incomplete":
				finish(event.response);
				break responseEvents;
			case "error":
				throw new Error(`Error Code ${event.code}: ${event.message}`);
			case "response.failed":
				terminal = true;
				output.rawStopReason = event.response?.status;
				throw new Error(
					event.response?.error
						? `${event.response.error.code || "unknown"}: ${event.response.error.message || "no message"}`
						: event.response?.incomplete_details?.reason
							? `incomplete: ${event.response.incomplete_details.reason}`
							: "Unknown error (no error details in response)",
				);
		}
	}
	if (!terminal) throw new Error("OpenAI Responses stream ended before a terminal response event");
	if (output.stopReason === "toolUse")
		for (const call of unfinished)
			throw new Error(`OpenAI Responses stream completed with an unfinished tool call: ${call.name} (${call.id})`);
}
