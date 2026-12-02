import { expect, test } from "vitest";
import { stream } from "../src/api/openai/responses.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-responses"> = {
	api: "openai-responses",
	provider: "openai",
	id: "event-order-model",
	name: "Event order model",
	baseUrl: "https://provider.invalid/v1",
	reasoning: true,
	input: ["text", "image"],
	contextWindow: 32000,
	maxTokens: 1024,
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "Respond", timestamp: 0 }] });
type Frame = { type: string; [key: string]: unknown };
const completed: Frame = {
	type: "response.completed",
	response: {
		id: "finished",
		status: "completed",
		usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
	},
};
function response(frames: readonly Frame[]) {
	return new Response(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}
const text = {
	type: "message",
	id: "answer",
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text: "Ready", annotations: [] }],
};
const misplaced = [
	{ type: "response.reasoning_text.delta", delta: "Unexpected reasoning" },
	{ type: "response.reasoning_summary_text.delta", delta: "Unexpected summary" },
	{ type: "response.reasoning_summary_part.done" },
	{ type: "response.function_call_arguments.delta", delta: '{"wrong":true}' },
	{ type: "response.function_call_arguments.done", arguments: '{"wrong":true}' },
	{ type: "response.custom_tool_call_input.delta", delta: "Unexpected custom input" },
	{ type: "response.custom_tool_call_input.done", input: "Unexpected final input" },
] satisfies Frame[];

for (const outputIndex of [0, 99]) {
	test.each(misplaced)(`$type cannot alter a text response at output index ${outputIndex}`, async (frame) => {
		const result = stream(model, context, {
			apiKey: "fixture-key",
			fetch: async () =>
				response([
					{ type: "response.output_item.added", output_index: 0, item: { ...text, content: [] } },
					{ ...frame, output_index: outputIndex },
					{ type: "response.output_text.delta", output_index: 0, delta: "Ready" },
					{ type: "response.output_item.done", output_index: 0, item: text },
					completed,
				]),
		});
		const deltas: string[] = [],
			starts: string[] = [];
		for await (const event of result) {
			if (event.type === "text_delta") deltas.push(event.delta);
			if (event.type === "thinking_start" || event.type === "toolcall_start") starts.push(event.type);
		}
		expect((await result.result()).stopReason).toBe("stop");
		expect((await result.result()).content).toMatchObject([{ type: "text", text: "Ready" }]);
		expect(deltas).toEqual(["Ready"]);
		expect(starts).toEqual([]);
	});
}

test.each(["response.output_text.delta", "response.refusal.delta"])(
	"$0 for an unknown output item does not leak into the visible message",
	async (type) => {
		const events = stream(model, context, {
			apiKey: "fixture-key",
			fetch: async () =>
				response([
					{ type: "response.output_item.added", output_index: 0, item: { ...text, content: [] } },
					{ type, output_index: 99, delta: "Not part of this answer" },
					{ type: "response.output_text.delta", output_index: 0, delta: "Ready" },
					{ type: "response.output_item.done", output_index: 0, item: text },
					completed,
				]),
		});
		const deltas: string[] = [];
		for await (const event of events) if (event.type === "text_delta") deltas.push(event.delta);
		expect(deltas).toEqual(["Ready"]);
		expect((await events.result()).content).toMatchObject([{ type: "text", text: "Ready" }]);
	},
);

test("custom-tool frames cannot replace JSON arguments and an empty final field retains the streamed arguments", async () => {
	const item = { type: "function_call", id: "fc_json", call_id: "call_json", name: "read", arguments: "" };
	const result = await stream(model, context, {
		apiKey: "fixture-key",
		fetch: async () =>
			response([
				{ type: "response.output_item.added", output_index: 0, item },
				{ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"value":7}' },
				{ type: "response.function_call_arguments.done", output_index: 0, arguments: '{"value":7}' },
				{ type: "response.custom_tool_call_input.delta", output_index: 0, delta: "wrong" },
				{ type: "response.custom_tool_call_input.done", output_index: 0, input: "wrong" },
				{ type: "response.output_item.done", output_index: 0, item },
				completed,
			]),
	}).result();
	expect(result.stopReason).toBe("toolUse");
	expect(result.content).toEqual([
		{ type: "toolCall", id: "call_json|fc_json", name: "read", arguments: { value: 7 } },
	]);
});

test.each([
	{ provider: "openai", id: "prior.call", call: "prior_call", item: undefined },
	{ provider: "openai", id: "prior|item-9", call: "prior", item: expect.stringMatching(/^fc_[a-zA-Z0-9_-]+$/) },
	{ provider: "custom", id: "prior|item-9", call: "prior_item-9", item: undefined },
])("$provider replays a foreign tool ID $id with the matching result ID", async ({ provider, id, call, item }) => {
	const history = normalizeContext({
		messages: [
			{
				...fauxAssistantMessage([fauxToolCall("read", {}, { id })]),
				provider: "another-provider",
				api: "anthropic-messages",
				stopReason: "toolUse",
			},
			{
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [{ type: "text", text: "Done" }],
				isError: false,
				timestamp: 1,
			},
		],
	});
	const before = structuredClone(history);
	let sent: unknown;
	const result = await stream({ ...model, provider }, history, {
		apiKey: "fixture-key",
		fetch: async (_url, init) => {
			sent = JSON.parse(String(init?.body));
			return response([completed]);
		},
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(sent).toMatchObject({
		input: [
			{ type: "function_call", call_id: call, name: "read", ...(item === undefined ? {} : { id: item }) },
			{ type: "function_call_output", call_id: call, output: "Done" },
		],
	});
	expect(history).toEqual(before);
});

test("an unrecognized text-signature object follows the opaque legacy ID path without editing history", async () => {
	const signature = '{"v":1,"id":17}';
	const history = normalizeContext({
		messages: [
			{
				...fauxAssistantMessage([{ type: "text", text: "Earlier answer", textSignature: signature }]),
				api: model.api,
				provider: model.provider,
				model: model.id,
			},
		],
	});
	const before = structuredClone(history);
	let sent: unknown;
	const result = await stream(model, history, {
		apiKey: "fixture-key",
		fetch: async (_url, init) => {
			sent = JSON.parse(String(init?.body));
			return response([completed]);
		},
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(sent).toMatchObject({
		input: [
			{ type: "message", id: signature, role: "assistant", content: [{ type: "output_text", text: "Earlier answer" }] },
		],
	});
	expect(history).toEqual(before);
});
