import { expect, test } from "vitest";
import { stream, streamSimple } from "../src/api/openai/completions.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-completions"> = {
	id: "stream-boundaries",
	name: "Stream boundaries",
	api: "openai-completions",
	provider: "local",
	baseUrl: "https://provider.invalid/v1",
	reasoning: true,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "Inspect the request", timestamp: 0 }] });

function frame(delta: object, finishReason: string | null = null): object {
	return { choices: [{ delta, finish_reason: finishReason }] };
}

function response(frames: readonly unknown[]): Response {
	return new Response(frames.map((value) => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", {
		headers: { "content-type": "text/event-stream" },
	});
}

test("mixed function and custom fields retain the function call and its JSON argument stream", async () => {
	const source = stream(model, context, {
		apiKey: "offline",
		fetch: async () =>
			response([
				frame({
					tool_calls: [
						{ index: 0, id: "call", function: { name: "lookup" }, custom: { name: "ignored", input: "discard" } },
					],
				}),
				frame({ tool_calls: [{ index: 0, function: { arguments: '{"query":"retained"}' } }] }, "tool_calls"),
			]),
	});
	const deltas: string[] = [];
	for await (const event of source) if (event.type === "toolcall_delta") deltas.push(event.delta);
	expect(deltas).toEqual(["", '{"query":"retained"}']);
	expect(await source.result()).toMatchObject({
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "call", name: "lookup", arguments: { query: "retained" } }],
	});
});

test("invalid reasoning metadata is discarded while valid replay data and the answer survive", async () => {
	const retained = { type: "reasoning.summary", summary: "Checked the request", id: "summary" };
	const result = await stream(model, context, {
		apiKey: "offline",
		fetch: async () =>
			response([
				frame({
					reasoning_details: [
						null,
						[],
						{ type: "reasoning.unknown" },
						{ type: "reasoning.text", text: 3 },
						{ type: "reasoning.text", text: "discard", signature: 3 },
						{ type: "reasoning.text", signature: "" },
						{ type: "reasoning.text", signature: "invalid index", index: "zero" },
						{ type: "reasoning.summary", summary: false },
						{ type: "reasoning.encrypted", data: null },
						{ ...retained, id: 3 },
						{ ...retained, index: "zero" },
						{ ...retained, format: false },
						retained,
					],
				}),
				frame({ content: "The answer" }, "stop"),
			]),
	}).result();
	expect(result).toMatchObject({ stopReason: "stop" });
	expect(result.content).toEqual([
		{ type: "thinking", thinking: "", thinkingSignature: JSON.stringify([retained]) },
		{ type: "text", text: "The answer" },
	]);
});

test("a tool identified by index accepts its late ID and name without starting another call", async () => {
	const source = stream(model, context, {
		apiKey: "offline",
		fetch: async () =>
			response([
				frame({ tool_calls: [{ index: 7, function: { arguments: '{"query":' } }] }),
				frame(
					{ tool_calls: [{ index: 7, id: "late-id", function: { name: "lookup", arguments: '"complete"}' } }] },
					"tool_calls",
				),
			]),
	});
	let starts = 0;
	for await (const event of source) if (event.type === "toolcall_start") starts++;
	expect(starts).toBe(1);
	expect(await source.result()).toMatchObject({
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "late-id", name: "lookup", arguments: { query: "complete" } }],
	});
});

test("an incomplete custom call still closes its empty string argument as valid JSON", async () => {
	const source = stream(model, context, {
		apiKey: "offline",
		fetch: async () => response([frame({ tool_calls: [{ custom: {} }] }, "tool_calls")]),
	});
	const deltas: string[] = [];
	for await (const event of source) if (event.type === "toolcall_delta") deltas.push(event.delta);
	expect(JSON.parse(deltas.join(""))).toEqual({ input: "" });
	expect(await source.result()).toMatchObject({
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "", name: "", arguments: { input: "" } }],
	});
});

test("text split by empty provider chunks stays in one content block", async () => {
	const source = stream(model, context, {
		apiKey: "offline",
		fetch: async () =>
			response([frame({ content: "One" }), frame({ content: "" }), frame({ content: " two" }, "stop")]),
	});
	const observed: string[] = [];
	for await (const event of source) observed.push(event.type);
	expect(observed).toEqual(["start", "text_start", "text_delta", "text_delta", "text_end", "done"]);
	expect(await source.result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "One two" }] });
});

test("a model without reasoning support omits the requested effort from the provider request", async () => {
	let request: unknown;
	const result = await streamSimple({ ...model, reasoning: false }, context, {
		apiKey: "offline",
		reasoning: "high",
		fetch: async (_url, init) => {
			request = JSON.parse(String(init?.body));
			return response([frame({ content: "Direct answer" }, "stop")]);
		},
	}).result();
	expect(request).not.toHaveProperty("reasoning_effort");
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Direct answer" }] });
});
