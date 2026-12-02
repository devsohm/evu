import { expect, test, vi } from "vitest";
import { stream } from "../src/api/anthropic/messages.ts";
import { transformMessages } from "../src/api/shared/transform-messages.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"anthropic-messages"> = {
	id: "history-inputs",
	name: "History inputs",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://provider.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

test("untyped history roles survive normalization without changing their original nullish content", () => {
	const imported = [
		{ role: "vendor_note", content: null, timestamp: 1, metadata: { source: "archive" } },
		{ role: "user", content: undefined, timestamp: 2 },
	];
	const before = structuredClone(imported);
	const result: unknown = Reflect.apply(transformMessages, undefined, [imported, model]);
	expect(result).toEqual([
		{ role: "vendor_note", content: [], timestamp: 1, metadata: { source: "archive" } },
		{ role: "user", content: [], timestamp: 2 },
	]);
	expect(imported).toEqual(before);
});

test("a payload hook rejecting with a string settles the stream without sending a request", async () => {
	const fetch = vi.fn(async () => {
		throw new Error("The rejected payload must not be sent");
	});
	const result = await stream(
		model,
		normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] }),
		{
			apiKey: "offline",
			maxRetries: 0,
			fetch,
			onPayload() {
				throw "Payload rejected by caller";
			},
		},
	).result();
	expect(result).toMatchObject({ stopReason: "error", errorMessage: '"Payload rejected by caller"', content: [] });
	expect(fetch).not.toHaveBeenCalled();
});
