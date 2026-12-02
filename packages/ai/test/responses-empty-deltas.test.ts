import { expect, test } from "vitest";
import { stream } from "../src/api/openai/responses.ts";
import type { Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-responses"> = {
	api: "openai-responses",
	provider: "openai",
	id: "empty-delta-model",
	name: "Empty delta model",
	baseUrl: "https://offline.invalid/v1",
	reasoning: true,
	input: ["text"],
	contextWindow: 2048,
	maxTokens: 512,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	compat: { supportsOpenAIGrammarTools: true },
};
const tool: Tool = {
	name: "emit",
	description: "Return a snippet",
	parameters: { type: "object", properties: { snippet: { type: "string" } }, required: ["snippet"] },
	constrainedSampling: { type: "grammar", variants: { openai_lark: "start: /.+/" } },
};
function run(frames: readonly object[]) {
	return stream(
		model,
		normalizeContext({ tools: [tool], messages: [{ role: "user", content: "Reply", timestamp: 0 }] }),
		{
			apiKey: "offline-fixture",
			maxRetries: 0,
			fetch: async () =>
				new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
					headers: { "content-type": "text/event-stream" },
				}),
		},
	);
}

test.each([undefined, ""])("a grammar delta distinguishes missing data from empty text: %s", async (delta) => {
	const item = { type: "custom_tool_call", id: "ctc_emit", call_id: "call_emit", name: "emit", input: "value" };
	const response = run([
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.custom_tool_call_input.delta", output_index: 0, delta },
		{ type: "response.custom_tool_call_input.done", output_index: 0, input: "value" },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response: { id: "completed", status: "completed" } },
	]);
	const deltas: string[] = [];
	for await (const event of response) if (event.type === "toolcall_delta") deltas.push(event.delta);
	const result = await response.result();
	if (delta === undefined) {
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("Cannot read properties of undefined (reading 'length')");
		expect(deltas).toEqual([]);
		return;
	}
	expect(result.stopReason).toBe("toolUse");
	expect(result.content).toMatchObject([
		{ type: "toolCall", id: "call_emit|ctc_emit", name: "emit", arguments: { snippet: "value" } },
	]);
	expect(JSON.parse(deltas.join(""))).toEqual({ snippet: "value" });
});

test("a terminal response preserves an already completed encrypted reasoning item", async () => {
	const item = {
		type: "reasoning",
		id: "rs_one",
		summary: [{ type: "summary_text", text: "Trace" }],
		encrypted_content: "retained",
	};
	const result = await run([
		{ type: "response.output_item.added", output_index: 0, item: { ...item, summary: [] } },
		{ type: "response.reasoning_summary_text.delta", output_index: 0, summary_index: 0, delta: "Trace" },
		{ type: "response.output_item.done", output_index: 0, item },
		{
			type: "response.completed",
			response: { id: "completed", status: "completed", output: [{ ...item, encrypted_content: "replacement" }] },
		},
	]).result();
	expect(result.stopReason).toBe("stop");
	expect(result.content).toHaveLength(1);
	const block = result.content[0];
	if (block?.type !== "thinking" || !block.thinkingSignature) throw new Error("Expected completed signed reasoning");
	expect(block.thinking).toBe("Trace");
	expect(JSON.parse(block.thinkingSignature).encrypted_content).toBe("retained");
});
