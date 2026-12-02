import { expect, test } from "vitest";
import { stream } from "../src/api/mistral/conversations.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

test("serialization omits an image when model capabilities become text-only after normalization", async () => {
	let reads = 0;
	const model: Model<"mistral-conversations"> = {
		id: "capability-transition",
		name: "Capability transition",
		api: "mistral-conversations",
		provider: "mistral",
		baseUrl: "https://provider.invalid/v1",
		reasoning: false,
		get input(): ("text" | "image")[] {
			return ++reads === 1 ? ["text", "image"] : ["text"];
		},
		contextWindow: 10000,
		maxTokens: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const requests: unknown[] = [];
	const result = await stream(
		model,
		normalizeContext({
			messages: [
				{
					role: "user",
					timestamp: 1,
					content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
				},
			],
		}),
		{
			apiKey: "fixture-key",
			fetch: async (_url, init) => {
				requests.push(JSON.parse(String(init?.body)));
				return new Response(
					'data: {"choices":[{"finish_reason":"stop","delta":{"content":"Ready"}}]}\n\ndata: [DONE]\n\n',
				);
			},
		},
	).result();
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
	expect(requests).toEqual([
		expect.objectContaining({
			messages: [{ role: "user", content: "(image omitted: model does not support images)" }],
		}),
	]);
});
