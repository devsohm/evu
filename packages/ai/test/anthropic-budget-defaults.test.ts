import { expect, test } from "vitest";
import { stream } from "../src/api/anthropic/messages.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"anthropic-messages"> = {
	id: "budgeted-reasoning",
	name: "Budgeted reasoning",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://provider.invalid",
	reasoning: true,
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 4096,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	compat: { forceAdaptiveThinking: false },
};

test.each([
	{ supplied: undefined, expected: 1024 },
	{ supplied: 0, expected: 1024 },
	{ supplied: 512, expected: 512 },
])("Anthropic sends budget $expected when the caller supplies $supplied", async ({ supplied, expected }) => {
	let request: unknown;
	const result = await stream(
		model,
		normalizeContext({ messages: [{ role: "user", content: "Think briefly", timestamp: 0 }] }),
		{
			apiKey: "offline",
			thinkingEnabled: true,
			thinkingBudgetTokens: supplied,
			fetch: async (_input, init) => {
				request = JSON.parse(String(init?.body));
				const events = [
					{ type: "message_start", message: { id: "reply", model: model.id, usage: {} } },
					{ type: "message_delta", delta: { stop_reason: "end_turn" } },
					{ type: "message_stop" },
				];
				return new Response(
					events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(request).toMatchObject({ thinking: { type: "enabled", budget_tokens: expected, display: "summarized" } });
});
