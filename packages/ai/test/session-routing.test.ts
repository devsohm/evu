import { expect, test } from "vitest";
import { stream } from "../src/api/openai/responses.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-responses"> = {
	id: "session-routing",
	name: "Session routing",
	api: "openai-responses",
	provider: "fixture",
	baseUrl: "https://provider.invalid/v1",
	reasoning: false,
	input: ["text"],
	contextWindow: 32000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] });

test.each(["openai", "openai-nosession", "openrouter"] as const)(
	"Responses forwards only the session headers selected by %s",
	async (sessionAffinityFormat) => {
		for (const cacheRetention of ["short", "none"] as const) {
			let headers: Headers | undefined;
			const result = await stream({ ...model, compat: { sessionAffinityFormat } }, context, {
				apiKey: "offline",
				sessionId: "conversation-one",
				cacheRetention,
				fetch: async (_input, init) => {
					headers = new Headers(init?.headers);
					return new Response(
						'data: {"type":"response.completed","response":{"id":"reply","status":"completed","output":[]}}\n\n',
						{ headers: { "content-type": "text/event-stream" } },
					);
				},
			}).result();
			expect(result.stopReason).toBe("stop");
			if (!headers) throw new Error("The provider request was not sent");
			const active = cacheRetention !== "none";
			expect(headers.get("session-id")).toBe(active && sessionAffinityFormat === "openai" ? "conversation-one" : null);
			expect(headers.get("x-session-id")).toBe(
				active && sessionAffinityFormat === "openrouter" ? "conversation-one" : null,
			);
			expect(headers.get("x-client-request-id")).toBe(
				active && sessionAffinityFormat !== "openrouter" ? "conversation-one" : null,
			);
		}
	},
);
