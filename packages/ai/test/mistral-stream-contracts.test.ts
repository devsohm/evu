import { expect, test } from "vitest";
import { stream } from "../src/api/mistral/conversations.ts";
import type { Model, ToolCall } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"mistral-conversations"> = {
	id: "stream-contract",
	name: "Stream contract",
	api: "mistral-conversations",
	provider: "mistral",
	baseUrl: "https://transport.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] });
const final = 'data: {"choices":[{"finish_reason":"stop","delta":{"content":"ready"}}]}';

test("a late tool-call ID reaches the completed call and the replayed tool result", async () => {
	const id = "call12345";
	const frames = [
		{ delta: { tool_calls: [{ index: 0, function: { name: "lookup", arguments: '{"term":' } }] } },
		{ delta: { tool_calls: [{ index: 0, id, function: { name: "", arguments: '"map"' } }] } },
		{
			finish_reason: "tool_calls",
			delta: { tool_calls: [{ index: 0, id: "null", function: { name: "", arguments: "}" } }] },
		},
	];
	const source = stream(model, context, {
		apiKey: "offline",
		fetch: async () =>
			new Response(frames.map((frame) => `data: ${JSON.stringify({ choices: [frame] })}\n\n`).join("")),
	});
	const completed: ToolCall[] = [];
	for await (const event of source) if (event.type === "toolcall_end") completed.push(event.toolCall);
	const answer = await source.result();
	const call = answer.content[0];
	if (call?.type !== "toolCall") throw new Error("The stream did not produce a tool call");

	let replay: unknown;
	const followUp = await stream(
		model,
		normalizeContext({
			messages: [
				...context.messages,
				answer,
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: "Found the term" }],
					isError: false,
					timestamp: 1,
				},
			],
		}),
		{
			apiKey: "offline",
			fetch: async (_url, request) => {
				replay = JSON.parse(String(request?.body));
				return new Response(final);
			},
		},
	).result();

	const expected = [{ type: "toolCall", id, name: "lookup", arguments: { term: "map" } }];
	expect({ completed, content: answer.content, stopReason: answer.stopReason, replay }).toMatchObject({
		completed: expected,
		content: expected,
		stopReason: "toolUse",
		replay: {
			messages: [{ role: "user" }, { role: "assistant", tool_calls: [{ id }] }, { role: "tool", tool_call_id: id }],
		},
	});
	expect(followUp.stopReason).toBe("stop");
});

test.each(["", ": keepalive\n\n"])("an unterminated final SSE frame is consumed after a prefix %j", async (prefix) => {
	const result = await stream(model, context, {
		apiKey: "offline",
		fetch: async () => new Response(prefix + final),
	}).result();
	expect(result).toMatchObject({ content: [{ type: "text", text: "ready" }], stopReason: "stop" });
});

test.each(["null", "[]", "{}", '{"choices":null}'])(
	"an invalid SSE value %s fails the stream without emitting an answer",
	async (data) => {
		const result = await stream(model, context, {
			apiKey: "offline",
			fetch: async () => new Response(`data: ${data}\n\n`),
		}).result();
		expect(result).toMatchObject({ content: [], stopReason: "error", errorMessage: "Invalid Mistral streaming event" });
	},
);

test("a successful stream contains a reader cancellation failure and forwards the session affinity header", async () => {
	let cancellations = 0;
	const result = await stream(model, context, {
		apiKey: "offline",
		sessionId: "session-affinity",
		fetch: async (_url, request) => {
			expect(new Headers(request?.headers).get("x-affinity")).toBe("session-affinity");
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode(final + "\n\ndata: [DONE]\n\n"));
					},
					cancel() {
						cancellations++;
						return Promise.reject(new Error("Connection closed during cancellation"));
					},
				}),
			);
		},
	}).result();
	expect(result).toMatchObject({ content: [{ type: "text", text: "ready" }], stopReason: "stop" });
	expect(cancellations).toBe(1);
});

test("cancelling a live stream contains a rejected reader cancellation and preserves its partial answer", async () => {
	const cancellation = new AbortController();
	let cancellations = 0;
	const response = stream(model, context, {
		apiKey: "offline",
		signal: cancellation.signal,
		fetch: async () =>
			new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
					},
					cancel() {
						cancellations++;
						return Promise.reject(new Error("Connection closed while cancelling"));
					},
				}),
			),
	});
	for await (const event of response)
		if (event.type === "text_delta") cancellation.abort(new Error("Caller cancelled"));
	expect(await response.result()).toMatchObject({
		stopReason: "aborted",
		content: [{ type: "text", text: "partial" }],
	});
	expect(cancellations).toBe(1);
});

test("an absent response body is reported before creating a model answer", async () => {
	const result = await stream(model, context, { apiKey: "offline", fetch: async () => new Response(null) }).result();
	expect(result).toMatchObject({ content: [], stopReason: "error", errorMessage: "Mistral response has no body" });
});

test.each([
	["offline", '"offline"'],
	[{ kind: "connection_lost" }, '{"kind":"connection_lost"}'],
	[undefined, "undefined"],
] as const)("non-Error transport rejection %j is converted into a readable stream error", async (reason, message) => {
	const result = await stream(model, context, {
		apiKey: "offline",
		fetch: async () => {
			throw reason;
		},
	}).result();
	expect(result).toMatchObject({ stopReason: "error", errorMessage: message });
});

test("cyclic transport errors remain printable and oversized HTTP error bodies stay bounded", async () => {
	const reason: { cause?: unknown } = {};
	reason.cause = reason;
	const rejected = await stream(model, context, {
		apiKey: "offline",
		fetch: async () => {
			throw reason;
		},
	}).result();
	expect(rejected).toMatchObject({ stopReason: "error", errorMessage: "[object Object]" });
	const oversized = await stream(model, context, {
		apiKey: "offline",
		fetch: async () => new Response("x".repeat(5000), { status: 503 }),
	}).result();
	expect(oversized.stopReason).toBe("error");
	expect(oversized.errorMessage).toBe("Mistral API error (503): " + "x".repeat(4000) + "... [truncated 1000 chars]");
});
