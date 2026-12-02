import { expect, test, vi } from "vitest";
import { Type } from "typebox";
import {
	convertMessages,
	decodeReasoningSignature,
	encodeReasoningSignature,
	parseLegacyReasoning,
	type ReasoningSignature,
} from "../src/api/openai/completions-messages.ts";
import { completionsCompat } from "../src/api/openai/completions-compat.ts";
import { stream } from "../src/api/openai/completions.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { AssistantMessage, Model, ThinkingContent, ToolCall } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-completions"> = {
	id: "gemini-replay-test",
	name: "Replay test",
	api: "openai-completions",
	provider: "github-copilot",
	baseUrl: "https://provider.invalid/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100000,
	maxTokens: 4096,
};
const encrypted = { type: "reasoning.encrypted", id: "lookup-1", data: "sealed" } as const;
const call: ToolCall = { type: "toolCall", id: "lookup-1", name: "lookup", arguments: {} };
const toolDelta = {
	tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: "{}" } }],
};
const think = (thinking: string, thinkingSignature?: string): ThinkingContent => ({
	type: "thinking",
	thinking,
	thinkingSignature,
});
const assistant = (content: AssistantMessage["content"]): AssistantMessage => ({
	...fauxAssistantMessage(content),
	api: model.api,
	provider: model.provider,
	model: model.id,
});
const frame = (delta: object, finish_reason: string | null = null) => ({
	choices: [{ index: 0, delta, finish_reason }],
});

async function exchange(deltas: object[], history: AssistantMessage[] = [], target = model, interrupt = false) {
	const requests: { messages: Record<string, unknown>[] }[] = [];
	const context = normalizeContext({
		messages: [{ role: "user", content: "Look up the answer", timestamp: 1 }, ...history],
		tools: [{ name: call.name, description: "Look up a value", parameters: Type.Object({}) }],
	});
	let seen = 0;
	const events = stream(target, context, {
		apiKey: "offline-test",
		onProviderStreamEvent: () => {
			if (interrupt && ++seen === 2) throw new Error("Interrupted stream");
		},
		fetch: async (input, init) => {
			requests.push(await new Request(input, init).json());
			return new Response(deltas.map((value) => `data: ${JSON.stringify(value)}\n\n`).join("") + "data: [DONE]\n\n", {
				headers: { "content-type": "text/event-stream" },
			});
		},
	});
	const observed = [];
	for await (const event of events) observed.push(event.type);
	return {
		result: await events.result(),
		observed,
		request: requests[0].messages.find((message) => message.role === "assistant"),
	};
}

test.each([
	{ kind: "field", field: "reasoning_content" },
	{ kind: "field", field: "reasoning" },
	{ kind: "field", field: "reasoning_text" },
	{ kind: "details", details: [encrypted] },
	{ kind: "opaque", opaque: "receipt-only" },
	{ kind: "opaque", field: "reasoning_text", opaque: "receipt-with-text" },
] satisfies ReasoningSignature[])("stored reasoning metadata round-trips: %j", (signature) => {
	expect(decodeReasoningSignature(encodeReasoningSignature(signature))).toEqual(signature);
});

test.each([
	undefined,
	"",
	"unrelated-signature",
	"null",
	"42",
	"[",
	"{",
	"[]",
	"[null]",
	'{"reasoning_opaque":null}',
	'{"reasoning_opaque":3}',
	'{"reasoning_opaque":""}',
	'{"reasoning_opaque":"receipt","field":null}',
	'{"reasoning_opaque":"receipt","field":"unknown"}',
	"{}",
])("unsupported stored metadata does not become replay state: %s", (signature) => {
	expect(decodeReasoningSignature(signature)).toBeUndefined();
});

test("non-JSON signatures do not enter the JSON parser", () => {
	const parse = vi.spyOn(JSON, "parse");
	try {
		expect(decodeReasoningSignature("external-provider-signature")).toBeUndefined();
		expect(parseLegacyReasoning("external-provider-signature")).toBeUndefined();
		expect(parse).not.toHaveBeenCalled();
	} finally {
		parse.mockRestore();
	}
});

test.each([
	undefined,
	"",
	"[{}]",
	"{",
	"{}",
	JSON.stringify({ type: "reasoning.text", text: "note" }),
	JSON.stringify({ ...encrypted, id: "" }),
	JSON.stringify({ ...encrypted, data: "" }),
	JSON.stringify({ ...encrypted, id: null }),
])("legacy tool metadata rejects unusable encrypted receipts: %s", (signature) => {
	expect(parseLegacyReasoning(signature)).toBeUndefined();
});

test("legacy tool receipts stay readable", () => {
	expect(parseLegacyReasoning(JSON.stringify(encrypted))).toEqual(encrypted);
});

test.each(["reasoning_content", "reasoning", "reasoning_text"] as const)(
	"streamed %s text and the latest opaque receipt survive a second SDK request",
	async (field) => {
		const first = await exchange([
			frame({ [field]: "Check", reasoning_opaque: "early" }),
			frame(toolDelta),
			frame({ [field]: " the index", reasoning_opaque: "latest" }),
			frame({ reasoning_opaque: "" }),
			frame({}, "tool_calls"),
		]);
		expect(first.result.stopReason).toBe("toolUse");
		expect(first.result.content[0]).toEqual(
			think("Check the index", JSON.stringify({ field, reasoning_opaque: "latest" })),
		);
		expect(first.observed.filter((type) => type === "thinking_start")).toHaveLength(1);
		expect(first.observed).toContain("thinking_end");
		const next = await exchange([frame({ content: "Done" }, "stop")], [first.result]);
		expect(next.request).toMatchObject({ [field]: "Check the index", reasoning_opaque: "latest" });
	},
);

test("an opaque receipt without visible reasoning precedes text and tool output", async () => {
	const first = await exchange([
		frame({ content: "Working", reasoning_opaque: "sealed-only" }),
		frame(toolDelta),
		frame({}, "tool_calls"),
	]);
	expect(first.result.content.map((block) => block.type)).toEqual(["thinking", "text", "toolCall"]);
	const next = await exchange([frame({ content: "Done" }, "stop")], [first.result]);
	expect(next.request).toMatchObject({ content: "Working", reasoning_opaque: "sealed-only" });
	expect(next.request).not.toHaveProperty("reasoning_text");
});

test("structured details override an opaque receipt, including after a stream interruption", async () => {
	for (const interrupt of [false, true]) {
		const first = await exchange(
			[
				frame({ reasoning_text: "Check", reasoning_opaque: "receipt", reasoning_details: [encrypted] }),
				frame(toolDelta),
				frame({}, "tool_calls"),
			],
			[],
			model,
			interrupt,
		);
		expect(first.result.stopReason).toBe(interrupt ? "error" : "toolUse");
		expect(first.result.content[0]).toEqual(think("Check", JSON.stringify([encrypted])));
		if (!interrupt) {
			const next = await exchange([frame({ content: "Done" }, "stop")], [first.result]);
			expect(next.request).toHaveProperty("reasoning_details", [encrypted]);
			expect(next.request).not.toHaveProperty("reasoning_opaque");
		}
	}
});

test("indexed reasoning and signature-only frames survive completions replay", async () => {
	const first = { type: "reasoning.text", text: "first", index: 0 };
	const second = { type: "reasoning.text", text: "second", index: 1 };
	const third = { type: "reasoning.summary", summary: "first summary", index: 2 };
	const fourth = { type: "reasoning.summary", summary: "second summary", index: 3 };
	const receipt = { type: first.type, index: first.index, signature: "fixture" };
	const standalone = { type: first.type, index: 4, signature: "standalone", text: null };
	const result = await exchange([
		frame({ reasoning_details: [first] }),
		frame({ reasoning_details: [receipt, second, third, fourth] }),
		frame({ reasoning_details: [standalone] }),
		frame({ content: "Answer" }, "stop"),
	]);
	expect(result.result.stopReason).toBe("stop");
	const replay = await exchange([frame({ content: "Done" }, "stop")], [result.result]);
	expect(replay.request).toMatchObject({
		content: "Answer",
		reasoning_details: [{ ...first, signature: "fixture" }, second, third, fourth, { ...standalone, text: "" }],
	});
});

test("a stream failure preserves its most recent opaque receipt", async () => {
	const first = await exchange(
		[frame({ reasoning_text: "Partial", reasoning_opaque: "recoverable" }), frame(toolDelta)],
		[],
		model,
		true,
	);
	expect(first.result.stopReason).toBe("error");
	expect(first.result.errorMessage).toContain("Interrupted stream");
	expect(first.result.content[0]).toEqual(
		think("Partial", '{"field":"reasoning_text","reasoning_opaque":"recoverable"}'),
	);
});

test("non-string and empty wire receipts leave plain reasoning intact", async () => {
	const first = await exchange([
		frame({ reasoning: "Plan", reasoning_opaque: 7 }),
		frame({ reasoning_opaque: null }),
		frame({ reasoning_opaque: "" }),
		frame({ content: "Done" }, "stop"),
	]);
	expect(first.result.content[0]).toEqual(think("Plan", "reasoning"));
});

test("replay metadata is dropped when the destination model changes", async () => {
	const first = await exchange([
		frame({ reasoning_text: "Private", reasoning_opaque: "sealed" }),
		frame(toolDelta),
		frame({}, "tool_calls"),
	]);
	const next = await exchange([frame({ content: "Done" }, "stop")], [first.result], { ...model, id: "another-model" });
	expect(next.request).not.toHaveProperty("reasoning_opaque");
	expect(next.request).not.toHaveProperty("reasoning_text");
});

test("stored metadata prioritizes structured details, then legacy receipts, then the latest opaque receipt", () => {
	const older = think("First", '{"field":"reasoning","reasoning_opaque":"older"}');
	const newer = think("Second", '{"field":"reasoning_text","reasoning_opaque":"newer"}');
	const legacy = { ...call, thoughtSignature: JSON.stringify(encrypted) };
	const request = (blocks: AssistantMessage["content"]) =>
		convertMessages(model, normalizeContext({ messages: [assistant(blocks)] }), completionsCompat(model))[0];
	expect(request([older, newer, call])).toMatchObject({ reasoning_opaque: "newer", reasoning_text: "First\nSecond" });
	expect(request([older, newer, legacy])).toHaveProperty("reasoning_details", [encrypted]);
	const detail = { type: "reasoning.summary", summary: "stored plan" };
	expect(request([older, think("", JSON.stringify([detail])), legacy])).toHaveProperty("reasoning_details", [detail]);
	expect(request([think("First"), think("Second", "reasoning"), call])).not.toHaveProperty("reasoning");
	expect(request([think("", "reasoning"), think("Second", "reasoning_text"), call])).toHaveProperty(
		"reasoning_text",
		"Second",
	);
});

test("OpenCode rewrites a reasoning field while retaining its opaque receipt", async () => {
	const target = { ...model, provider: "opencode-go" };
	const first = await exchange(
		[frame({ reasoning: "Plan", reasoning_opaque: "sealed" }), frame(toolDelta), frame({}, "tool_calls")],
		[],
		target,
	);
	const next = await exchange([frame({ content: "Done" }, "stop")], [first.result], target);
	expect(next.request).toMatchObject({ reasoning_content: "Plan", reasoning_opaque: "sealed" });
	expect(next.request).not.toHaveProperty("reasoning");
});
