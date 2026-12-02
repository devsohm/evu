import type {
	Api,
	AssistantMessage,
	ImageContent,
	Message,
	Model,
	TextContent,
	ToolCall,
	ToolResultMessage,
} from "../../types.ts";
export interface SplitErrorToolResult {
	content: TextContent[];
	caption: string;
	images: ImageContent[];
}
function replaceImages(content: (TextContent | ImageContent)[], placeholder: string): TextContent[] {
	const output: TextContent[] = [];
	let repeated = false;
	for (const block of content) {
		if (block.type === "image") {
			if (!repeated) output.push({ type: "text", text: placeholder });
			repeated = true;
		} else {
			output.push(block);
			repeated = block.text === placeholder;
		}
	}
	return output;
}
export function splitErrorToolResultImages(message: ToolResultMessage): SplitErrorToolResult | undefined {
	if (!message.isError) return undefined;
	const images = message.content.filter((block): block is ImageContent => block.type === "image");
	return images.length
		? {
				content: replaceImages(message.content, "(image attached after the tool results)"),
				caption: `Images from the error result of tool call ${message.toolCallId} (${message.toolName}):`,
				images,
			}
		: undefined;
}
function isNativeAssistant(message: AssistantMessage, model: Model<Api>): boolean {
	return message.provider === model.provider && message.api === model.api && message.model === model.id;
}
export function getToolCallIds(messages: readonly Message[], model?: Model<Api>): Set<string> {
	const ids = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant" || (model && !isNativeAssistant(message, model))) continue;
		for (const block of message.content ?? []) if (block.type === "toolCall") ids.add(block.id);
	}
	return ids;
}
export function transformMessages<A extends Api>(
	messages: Message[],
	model: Model<A>,
	normalizeToolCallId?: (id: string, model: Model<A>, source: AssistantMessage) => string,
): Message[] {
	const ids = new Map<string, string>();
	// Read contents first: capability getters and ID callbacks can observe this order.
	const admitted = messages.map((message) => (message.content == null ? { ...message, content: [] } : message));
	const imageAware = model.input.includes("image")
		? admitted
		: admitted.map((input) => {
				if (input.role === "user" && Array.isArray(input.content))
					return { ...input, content: replaceImages(input.content, "(image omitted: model does not support images)") };
				if (input.role === "toolResult")
					return {
						...input,
						content: replaceImages(input.content, "(tool image omitted: model does not support images)"),
					};
				return input;
			});
	const normalized: Message[] = imageAware.map((input) => {
		if (input.role === "toolResult") {
			const id = ids.get(input.toolCallId);
			return id && id !== input.toolCallId ? { ...input, toolCallId: id } : input;
		}
		if (input.role !== "assistant") return input;
		const same = isNativeAssistant(input, model);
		const content: AssistantMessage["content"] = [];
		let turnIds: Map<string, string> | undefined;
		for (const block of input.content) {
			if (block.type === "thinking") {
				if (same && (block.redacted || block.thinkingSignature || block.thinking?.trim())) content.push(block);
			} else if (block.type === "text") content.push(same ? block : { type: "text", text: block.text });
			else if (block.type === "toolCall") {
				let call = block;
				if (!same && block.thoughtSignature) {
					call = { ...block };
					delete call.thoughtSignature;
				}
				let id = block.id;
				if (!same && normalizeToolCallId) {
					turnIds ??= new Map();
					id = turnIds.get(block.id) ?? normalizeToolCallId(block.id, model, input);
					turnIds.set(block.id, id);
				}
				if (id === block.id) ids.delete(block.id);
				else {
					ids.set(block.id, id);
					call = { ...call, id };
				}
				content.push(call);
			} else {
				// Imported histories can contain provider-specific blocks outside the typed union.
				content.push(block);
			}
		}
		return { ...input, content };
	});
	// Defer system messages until pending calls have real or synthetic results.
	const result: Message[] = [],
		held: Message[] = [];
	let pending: ToolCall[] = [],
		answered = new Set<string>();
	const finish = () => {
		for (const call of pending)
			if (!answered.has(call.id))
				result.push({
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: "No result provided" }],
					isError: true,
					timestamp: Date.now(),
				});
		pending = [];
		answered = new Set();
		result.push(...held);
		held.length = 0;
	};
	for (const message of normalized) {
		switch (message.role) {
			case "assistant":
				finish();
				if (message.stopReason === "error" || message.stopReason === "aborted") break;
				pending = message.content.filter((block): block is ToolCall => block.type === "toolCall");
				result.push(message);
				break;
			case "toolResult":
				answered.add(message.toolCallId);
				result.push(message);
				break;
			case "system":
				if (pending.length) held.push(message);
				else result.push(message);
				break;
			case "user":
				finish();
				result.push(message);
				break;
			default:
				result.push(message);
		}
	}
	finish();
	return result;
}
