import { expect, test } from "vitest";
import { stream } from "../src/api/anthropic/messages.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"anthropic-messages"> = {
	id: "terminal-cancellation",
	name: "Terminal cancellation",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://offline.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

test.each([false, true])(
	"cancellation on the terminal Anthropic event wins with a final delimiter=%s",
	async (delimiter) => {
		const controller = new AbortController();
		const events = [
			{ type: "message_start", message: { id: "finished-response", model: model.id, usage: {} } },
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "Retained answer" } },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: "end_turn" } },
			{ type: "message_stop" },
		];
		const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}`).join("\n\n");
		const result = await stream(
			model,
			normalizeContext({ messages: [{ role: "user", content: "Answer briefly", timestamp: 0 }] }),
			{
				apiKey: "offline",
				signal: controller.signal,
				fetch: async () =>
					new Response(body + (delimiter ? "\n\n" : ""), { headers: { "content-type": "text/event-stream" } }),
				onProviderStreamEvent(event) {
					if (typeof event === "object" && event !== null && "type" in event && event.type === "message_stop")
						controller.abort(new Error("The reader cancelled at completion"));
				},
			},
		).result();
		expect(result.stopReason).toBe("aborted");
		expect(result.errorMessage).toBe("Request was aborted");
		expect(result.content).toEqual([{ type: "text", text: "Retained answer" }]);
		expect(result.responseId).toBe("finished-response");
	},
);
