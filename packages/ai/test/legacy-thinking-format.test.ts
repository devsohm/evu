import { expect, test } from "vitest";
import { Check } from "typebox/value";
import { stream } from "../src/api/openai/completions.ts";
import { OpenAICompletionsCompatSchema } from "../src/providers/compat-schema.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

test("saved Ant Ling settings accept the deprecated thinking-format value", () => {
	expect(Check(OpenAICompletionsCompatSchema, { thinkingFormat: "ant-ling" })).toBe(true);
});

test.each([undefined, "high"] as const)(
	"legacy Ant Ling requests retain the thinking switch for effort %s",
	async (reasoningEffort) => {
		const model: Model<"openai-completions"> = {
			api: "openai-completions",
			provider: "ant-ling",
			id: "local-model",
			name: "Local model",
			baseUrl: "https://provider.invalid/v1",
			reasoning: true,
			input: ["text"],
			contextWindow: 10000,
			maxTokens: 1000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			compat: { thinkingFormat: "ant-ling" },
		};
		let sent: unknown;
		const result = await stream(
			model,
			normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
			{
				apiKey: "synthetic",
				reasoningEffort,
				fetch: async (_url, init) => {
					sent = JSON.parse(String(init?.body));
					return new Response(
						'data: {"choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
						{ headers: { "content-type": "text/event-stream" } },
					);
				},
			},
		).result();
		expect(result.stopReason).toBe("stop");
		expect(sent).toMatchObject({ thinking: { type: reasoningEffort ? "enabled" : "disabled" } });
		expect(sent).not.toHaveProperty("reasoning");
		expect(sent).not.toHaveProperty("reasoning_effort");
	},
);
