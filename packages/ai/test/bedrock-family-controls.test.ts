import { expect, test } from "vitest";
import { bedrockRequest } from "../src/api/bedrock/request.ts";
import { fauxAssistantMessage, fauxThinking } from "../src/providers/faux.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model = {
	id: "global.moonshotai.kimi-k3.1",
	name: "Kimi K3.1",
	provider: "amazon-bedrock",
	api: "bedrock-converse-stream",
	baseUrl: "https://bedrock.invalid",
	reasoning: true,
	input: ["text"],
	maxTokens: 1024,
	contextWindow: 8192,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	thinkingLevelMap: { off: "none", high: "high", low: null },
} satisfies Model<"bedrock-converse-stream">;

test.each([undefined, "high", "low"] as const)("Bedrock sends only declared flat effort values: %s", (reasoning) => {
	const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
	const request = bedrockRequest(model, context, { reasoning });
	expect(request.additionalModelRequestFields).toEqual(
		reasoning === "low" ? undefined : { reasoning_effort: reasoning ?? "none" },
	);
});

test.each([undefined, true, false])("Bedrock replay follows the model capability: %s", (supportsReasoningReplay) => {
	const context = normalizeContext({
		messages: [
			{
				...fauxAssistantMessage([fauxThinking("earlier reasoning"), { type: "text", text: "answer" }]),
				api: model.api,
				provider: model.provider,
				model: model.id,
			},
			{ role: "user", content: "continue", timestamp: 2 },
		],
	});
	const target = { ...model, compat: { supportsReasoningReplay } };
	const request = bedrockRequest(target, context, {});
	const content = request.messages?.[0]?.content;
	expect(content?.some((part) => "reasoningContent" in part)).toBe(supportsReasoningReplay !== false);
	expect(content?.some((part) => part.text === "answer")).toBe(true);
});

test("omits family-specific reasoning when accessor-backed model metadata changes during a request", () => {
	let reads = 0;
	const selected = {
		...model,
		id: "vendor.gpt-fast",
		get name() {
			if (++reads === 3) selected.id = "vendor.other";
			return "Runtime-selected model";
		},
	};
	const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] });
	const request = bedrockRequest(selected, context, { cacheRetention: "none", maxTokens: 16, reasoning: "high" });
	expect(request.additionalModelRequestFields).toBeUndefined();
	expect(request.modelId).toBe("vendor.gpt-fast");
});
