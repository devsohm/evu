import { expect, test } from "vitest";
import { stream as azureStream } from "../src/api/azure/responses.ts";
import { stream as openaiStream } from "../src/api/openai/responses.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-responses"> = {
	id: "test",
	name: "Test",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://offline.invalid/v1",
	reasoning: false,
	input: ["text"],
	contextWindow: 32_000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
const azure: Model<"azure-openai-responses"> = { ...model, api: "azure-openai-responses", provider: "azure" };
const initialKeys = ["role", "content", "api", "provider", "model"];
const finalKeys = ["usage", "stopReason", "timestamp", "errorMessage", "durationMs"];

test.each([false, true])("OpenAI error serialization preserves message order with effort=%s", async (thinking) => {
	const result = await openaiStream(
		{ ...model, reasoning: thinking, compat: { supportsMidConvoEffort: true } },
		context,
		{
			apiKey: "sk-offline",
			reasoningEffort: thinking ? "high" : undefined,
			onPayload() {
				throw new Error("captured");
			},
		},
	).result();
	expect(result.stopReason).toBe("error");
	expect(Object.keys(result)).toEqual([...initialKeys, ...(thinking ? ["providerThinkingLevel"] : []), ...finalKeys]);
});

test("Azure error serialization preserves message order", async () => {
	const result = await azureStream(azure, context, {
		apiKey: "offline",
		env: {},
		onPayload() {
			throw new Error("captured");
		},
	}).result();
	expect(Object.keys(result)).toEqual([...initialKeys, ...finalKeys]);
});

test("Azure payload callbacks observe the request field order", async () => {
	let keys: string[] = [];
	await azureStream(azure, context, {
		apiKey: "offline",
		env: {},
		onPayload(payload) {
			keys = Object.keys(payload as object);
			throw new Error("captured");
		},
	}).result();
	expect(keys).toEqual(["model", "input", "stream", "prompt_cache_key", "store"]);
});

test("OpenAI payload callbacks observe the request field order", async () => {
	let keys: string[] = [];
	await openaiStream(model, context, {
		apiKey: "sk-offline",
		onPayload(payload) {
			keys = Object.keys(payload as object);
			throw new Error("captured");
		},
	}).result();
	expect(keys).toEqual([
		"model",
		"input",
		"stream",
		"prompt_cache_key",
		"prompt_cache_retention",
		"prompt_cache_options",
		"store",
	]);
});
