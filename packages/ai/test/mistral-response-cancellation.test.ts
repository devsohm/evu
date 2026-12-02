import { expect, test } from "vitest";
import { stream } from "../src/api/mistral/conversations.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

test("cancellation in the response hook prevents consuming a successful Mistral response", async () => {
	const model: Model<"mistral-conversations"> = {
		id: "header-cancel",
		name: "Header cancellation",
		api: "mistral-conversations",
		provider: "mistral",
		baseUrl: "https://provider.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 1000,
		maxTokens: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const cancellation = new AbortController();
	const reason = new Error("Caller declined the response");
	const cancelled: unknown[] = [],
		rawEvents: unknown[] = [];
	const result = await stream(
		model,
		normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
		{
			apiKey: "offline",
			signal: cancellation.signal,
			onResponse: ({ status }) => {
				expect(status).toBe(200);
				cancellation.abort(reason);
			},
			onProviderStreamEvent: (event) => {
				rawEvents.push(event);
			},
			fetch: async () =>
				new Response(
					new ReadableStream({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode(
									'data: {"choices":[{"delta":{"content":"must not appear"},"finish_reason":"stop"}]}\n\n',
								),
							);
						},
						cancel(value) {
							cancelled.push(value);
						},
					}),
				),
		},
	).result();
	expect(result).toMatchObject({ stopReason: "aborted", content: [], errorMessage: reason.message });
	expect(rawEvents).toEqual([]);
	expect(cancelled).toHaveLength(1);
});
