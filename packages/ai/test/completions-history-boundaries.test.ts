import { expect, test } from "vitest";
import { stream } from "../src/api/openai/completions.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { Message, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-completions"> = {
	id: "history-boundaries",
	name: "History boundaries",
	api: "openai-completions",
	provider: "local",
	baseUrl: "https://provider.invalid/v1",
	reasoning: true,
	input: ["text", "image"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

async function request(messages: Message[]): Promise<unknown> {
	let body: unknown;
	const result = await stream(model, normalizeContext({ messages }), {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return new Response('data: {"choices":[{"delta":{"content":"Ready"},"finish_reason":"stop"}]}\n\n');
		},
	}).result();
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
	return body;
}

test("incomplete legacy reasoning details do not discard the surrounding tool exchange", async () => {
	for (const detail of [
		{ type: "reasoning.summary", summary: "Earlier reasoning" },
		{ type: "reasoning.encrypted", id: "reasoning" },
		{ type: "reasoning.encrypted", id: "reasoning", data: "" },
	]) {
		const call = { ...fauxToolCall("inspect", {}, { id: "call" }), thoughtSignature: JSON.stringify(detail) };
		const body = await request([
			{
				...fauxAssistantMessage([call], { stopReason: "toolUse" }),
				api: model.api,
				provider: model.provider,
				model: model.id,
			},
			{
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "Done" }],
				isError: false,
				timestamp: 1,
			},
		]);
		expect(body).toHaveProperty("messages", [
			{
				role: "assistant",
				content: null,
				tool_calls: [{ type: "function", id: "call", function: { name: "inspect", arguments: "{}" } }],
			},
			{ role: "tool", tool_call_id: "call", content: "Done" },
		]);
	}
});

test("an empty text part is omitted while an adjacent user image remains in the request", async () => {
	const body = await request([
		{
			role: "user",
			content: [
				{ type: "text", text: "" },
				{ type: "image", mimeType: "image/png", data: "AQID" },
			],
			timestamp: 0,
		},
	]);
	expect(body).toHaveProperty("messages", [
		{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } }] },
	]);
});

test("unrecognized content in a foreign history entry does not block a later user message", async () => {
	const messages: unknown = JSON.parse(
		JSON.stringify([
			{ ...fauxAssistantMessage([]), content: [{ type: "vendor_extension", value: "unsupported" }] },
			{ role: "user", content: "Continue", timestamp: 1 },
		]),
	);
	const body = await Reflect.apply(request, undefined, [messages]);
	expect(body).toHaveProperty("messages", [{ role: "user", content: "Continue" }]);
});

test("consecutive image results share one attachment message without an unrequested assistant bridge", async () => {
	const calls = ["first", "second"].map((id) => fauxToolCall("inspect", {}, { id }));
	const body = await request([
		{
			...fauxAssistantMessage(calls, { stopReason: "toolUse" }),
			api: model.api,
			provider: model.provider,
			model: model.id,
		},
		...calls.map((call) => ({
			role: "toolResult" as const,
			toolCallId: call.id,
			toolName: call.name,
			content: [{ type: "image" as const, mimeType: "image/png", data: "AQID" }],
			isError: false,
			timestamp: 1,
		})),
	]);
	expect(body).toHaveProperty("messages", [
		{
			role: "assistant",
			content: null,
			tool_calls: calls.map((call) => ({
				type: "function",
				id: call.id,
				function: { name: "inspect", arguments: "{}" },
			})),
		},
		{ role: "tool", tool_call_id: "first", content: "(see attached image)" },
		{ role: "tool", tool_call_id: "second", content: "(see attached image)" },
		{
			role: "user",
			content: [
				{ type: "text", text: "Attached image(s) from tool result:" },
				{ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } },
				{ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } },
			],
		},
	]);
});
