import { afterEach, expect, test, vi } from "vitest";
import { stream } from "../src/api/openai/codex-responses.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-codex-responses"> = {
	id: "instruction-prefix",
	name: "Instruction prefix",
	provider: "openai-codex",
	api: "openai-codex-responses",
	baseUrl: "https://provider.invalid",
	reasoning: true,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const apiKey = "a." + btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "prefix" } })) + ".b";

afterEach(() => vi.unstubAllGlobals());

test.each(["Keep answers brief.", "", undefined])(
	"the Codex request preserves its instruction prefix without adding a fallback: %s",
	async (systemPrompt) => {
		let payload: unknown;
		vi.stubGlobal(
			"fetch",
			async () =>
				new Response('data: {"type":"response.completed","response":{"id":"prefix-result","status":"completed"}}\n\n', {
					headers: { "content-type": "text/event-stream" },
				}),
		);
		const result = await stream(
			model,
			normalizeContext({
				systemPrompt,
				messages: [{ role: "user", content: "Continue.", timestamp: 1 }],
			}),
			{
				apiKey,
				env: {},
				transport: "sse",
				onPayload: (value) => {
					payload = value;
				},
			},
		).result();
		expect(result.stopReason).toBe("stop");
		expect(payload).not.toHaveProperty("instructions");
		expect(payload).toMatchObject({
			input: [
				...(systemPrompt ? [{ role: "developer", content: systemPrompt }] : []),
				{ role: "user", content: [{ type: "input_text", text: "Continue." }] },
			],
		});
	},
);
