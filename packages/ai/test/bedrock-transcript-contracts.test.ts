import { expect, test } from "vitest";
import { bedrockRequest, bedrockSimpleOptions } from "../src/api/bedrock/request.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { AssistantMessage, ImageContent, Model, ThinkingLevel } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"bedrock-converse-stream"> = {
	id: "anthropic.claude-sonnet-4-5",
	name: "Claude Sonnet 4.5",
	provider: "bedrock",
	api: "bedrock-converse-stream",
	baseUrl: "https://bedrock.invalid",
	reasoning: true,
	input: ["text", "image"],
	contextWindow: 100000,
	maxTokens: 8192,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
function assistant(content: AssistantMessage["content"], selected = model): AssistantMessage {
	return { ...fauxAssistantMessage(content), api: selected.api, provider: selected.provider, model: selected.id };
}
const image: ImageContent = { type: "image", data: "AA==", mimeType: "image/png" };

test("Bedrock skips an imported history entry with an unknown role without losing surrounding messages", () => {
	const context = {
		messages: [
			{ role: "user", content: "before", timestamp: 0 },
			{ role: "provider_metadata", content: { checkpoint: "saved" }, timestamp: 1 },
			{ role: "user", content: "after", timestamp: 2 },
		],
	};
	const request: { messages?: unknown } = Reflect.apply(bedrockRequest, undefined, [
		model,
		context,
		{ cacheRetention: "none" },
	]);
	expect(request.messages).toEqual([
		{ role: "user", content: [{ text: "before" }] },
		{ role: "user", content: [{ text: "after" }] },
	]);
	expect(context.messages[1]).toEqual({ role: "provider_metadata", content: { checkpoint: "saved" }, timestamp: 1 });
});

test("Bedrock normalizes blank user and tool text without losing subsequent messages", () => {
	const messages = bedrockRequest(
		model,
		normalizeContext({
			messages: [
				{ role: "user", content: [{ type: "text", text: " \n" }], timestamp: 0 },
				assistant([
					{ type: "toolCall", id: "first", name: "read", arguments: {} },
					{ type: "toolCall", id: "second", name: "read", arguments: {} },
				]),
				{
					role: "toolResult",
					toolCallId: "first",
					toolName: "read",
					content: [
						{ type: "text", text: " " },
						{ type: "text", text: "visible" },
					],
					isError: false,
					timestamp: 1,
				},
				{ role: "toolResult", toolCallId: "second", toolName: "read", content: [], isError: false, timestamp: 2 },
				{ role: "user", content: [{ type: "text", text: "next" }], timestamp: 3 },
			],
		}),
		{ cacheRetention: "none" },
	).messages;
	expect(messages?.[0]).toEqual({ role: "user", content: [{ text: "<empty>" }] });
	expect(messages?.[2]).toEqual({
		role: "user",
		content: [
			{ toolResult: { toolUseId: "first", status: "success", content: [{ text: "visible" }] } },
			{ toolResult: { toolUseId: "second", status: "success", content: [{ text: "<empty>" }] } },
		],
	});
	expect(messages?.[3]).toEqual({ role: "user", content: [{ text: "next" }] });
});

test("Bedrock omits blank assistant content and empty redacted signatures", () => {
	const messages = bedrockRequest(
		model,
		normalizeContext({
			messages: [
				assistant([
					{ type: "text", text: " " },
					{ type: "thinking", thinking: " " },
				]),
				assistant([
					{ type: "text", text: "answer" },
					{ type: "text", text: " " },
					{ type: "thinking", thinking: "", redacted: true },
					{ type: "thinking", thinking: "", redacted: true, thinkingSignature: " " },
					{ type: "thinking", thinking: "", redacted: true, thinkingSignature: "AA==" },
				]),
			],
		}),
		{ cacheRetention: "none" },
	).messages;
	expect(messages).toEqual([
		{
			role: "assistant",
			content: [{ text: "answer" }, { reasoningContent: { redactedContent: new Uint8Array([0]) } }],
		},
	]);
});

test("Claude error-result images are attached after the error rather than inside its tool result", () => {
	const messages = bedrockRequest(
		model,
		normalizeContext({
			messages: [
				assistant([{ type: "toolCall", id: "failed", name: "read", arguments: {} }]),
				{
					role: "toolResult",
					toolCallId: "failed",
					toolName: "read",
					content: [{ type: "text", text: "Failure" }, image],
					isError: true,
					timestamp: 1,
				},
			],
		}),
		{ cacheRetention: "none" },
	).messages;
	expect(messages?.[1]).toEqual({
		role: "user",
		content: [
			{
				toolResult: {
					toolUseId: "failed",
					status: "error",
					content: [{ text: "Failure" }, { text: "(image attached after the tool results)" }],
				},
			},
			{ text: "Images from the error result of tool call failed (read):" },
			{ image: { format: "png", source: { bytes: new Uint8Array([0]) } } },
		],
	});
});

test("non-Claude reasoning preserves text without requiring a Claude signature", () => {
	const selected = { ...model, id: "openai.gpt-oss-120b", name: "GPT OSS" };
	const result = bedrockRequest(
		selected,
		normalizeContext({
			messages: [
				assistant(
					[
						{ type: "thinking", thinking: "reason" },
						{ type: "text", text: "answer" },
					],
					selected,
				),
			],
		}),
		{ reasoning: "minimal", temperature: 0.25, cacheRetention: "none" },
	);
	expect(result.messages).toEqual([
		{ role: "assistant", content: [{ reasoningContent: { reasoningText: { text: "reason" } } }, { text: "answer" }] },
	]);
	expect(result.additionalModelRequestFields).toEqual({ reasoning_effort: "low" });
	expect(result.inferenceConfig).toMatchObject({ temperature: 0.25 });
});

test.each([
	["minimal", "low"],
	["high", "high"],
] satisfies [ThinkingLevel, string][])("adaptive Claude maps %s reasoning to %s effort", (reasoning, effort) => {
	const selected = { ...model, id: "anthropic.claude-sonnet-4-6", name: "Claude Sonnet 4.6" };
	const options = bedrockSimpleOptions(selected, normalizeContext({ messages: [] }), { reasoning });
	expect(options.reasoning).toBe(reasoning);
	expect(
		bedrockRequest(selected, normalizeContext({ messages: [] }), options).additionalModelRequestFields,
	).toMatchObject({ output_config: { effort } });
});

test("non-adaptive thinking budgets retain room for the answer and enable interleaving by default", () => {
	const context = normalizeContext({ messages: [] });
	const options = bedrockSimpleOptions(model, context, {
		maxTokens: 2048,
		reasoning: "high",
		thinkingBudgets: { high: 512 },
	});
	expect(options).toMatchObject({ maxTokens: 2560, reasoning: "high", thinkingBudgets: { high: 512 } });
	expect(bedrockRequest(model, context, options).additionalModelRequestFields).toMatchObject({
		thinking: { type: "enabled", budget_tokens: 512 },
		anthropic_beta: ["interleaved-thinking-2025-05-14"],
	});
	const ordinary = { ...model, id: "openai.gpt-oss-120b", name: "GPT OSS" };
	expect(bedrockSimpleOptions(ordinary, context, { reasoning: "medium" }).reasoning).toBe("medium");
});
