import { expect, test } from "vitest";
import { Type } from "typebox";
import { stream as google } from "../src/api/google/generative-ai.ts";
import { stream as mistral } from "../src/api/mistral/conversations.ts";
import { stream as completions } from "../src/api/openai/completions.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { ImageContent, Message, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"google-generative-ai"> = {
	api: "google-generative-ai",
	provider: "fixture",
	id: "gemini-2.5-flash",
	name: "Replay fixture",
	baseUrl: "https://provider.invalid/v1",
	input: ["text", "image"],
	reasoning: false,
	contextWindow: 10000,
	maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const image: ImageContent = { type: "image", mimeType: "image/png", data: "AQID" };
const call = fauxToolCall("inspect", { path: "notes.txt" }, { id: "call12345" });
const assistant = {
	...fauxAssistantMessage([call], { stopReason: "toolUse" }),
	api: model.api,
	provider: model.provider,
	model: model.id,
};

async function googleContents(messages: Message[], target = model): Promise<unknown> {
	let body: unknown;
	const result = await google(target, normalizeContext({ messages }), {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return new Response('data: {"candidates":[{"content":{"parts":[{"text":"Ready"}]},"finishReason":"STOP"}]}\n\n');
		},
	}).result();
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
	expect(body).toHaveProperty("contents");
	if (body === null || typeof body !== "object" || !("contents" in body)) throw new Error("Missing request contents");
	return body.contents;
}

test("Google omits empty replay messages while retaining a later user message", async () => {
	expect(
		await googleContents([
			{ role: "user", content: [], timestamp: 0 },
			{ ...fauxAssistantMessage([]), api: model.api, provider: model.provider, model: model.id },
			{ role: "user", content: "Continue", timestamp: 1 },
		]),
	).toEqual([{ role: "user", parts: [{ text: "Continue" }] }]);
});

test("an older Google model replays foreign tool calls without attaching ids or signatures", async () => {
	const foreign: Message = {
		...fauxAssistantMessage([{ ...call, id: "foreign/call", thoughtSignature: "AQID" }], { stopReason: "toolUse" }),
		api: "openai-completions",
		provider: "other",
		model: "other",
	};
	expect(
		await googleContents([
			foreign,
			{
				role: "toolResult",
				toolCallId: "foreign/call",
				toolName: "inspect",
				content: [],
				isError: false,
				timestamp: 1,
			},
		]),
	).toEqual([
		{ role: "model", parts: [{ functionCall: { name: "inspect", args: { path: "notes.txt" } } }] },
		{ role: "user", parts: [{ functionResponse: { name: "inspect", response: { output: "" } } }] },
	]);
});

test("Google aliases keep tool images nested and provide an image caption without an id", async () => {
	const target = { ...model, id: "gemma-4" };
	expect(
		await googleContents(
			[
				{ ...assistant, model: target.id },
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [image],
					isError: false,
					timestamp: 1,
				},
			],
			target,
		),
	).toEqual([
		{ role: "model", parts: [{ functionCall: { name: "inspect", args: { path: "notes.txt" } } }] },
		{
			role: "user",
			parts: [
				{
					functionResponse: {
						name: "inspect",
						response: { output: "(see attached image)" },
						parts: [{ inlineData: { mimeType: "image/png", data: "AQID" } }],
					},
				},
			],
		},
	]);
});

test("text-only Google requests retain a readable placeholder for a tool image", async () => {
	expect(
		await googleContents(
			[
				assistant,
				{
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [image],
					isError: false,
					timestamp: 1,
				},
			],
			{ ...model, input: ["text"] },
		),
	).toEqual([
		{ role: "model", parts: [{ functionCall: { name: "inspect", args: { path: "notes.txt" } } }] },
		{
			role: "user",
			parts: [
				{
					functionResponse: {
						name: "inspect",
						response: { output: "(tool image omitted: model does not support images)" },
					},
				},
			],
		},
	]);
});

test("Mistral drops empty messages and blank thinking while preserving a tool-only turn", async () => {
	let body: unknown;
	const result = await mistral(
		{ ...model, api: "mistral-conversations" },
		normalizeContext({
			messages: [
				{ role: "user", content: [], timestamp: 0 },
				{ ...fauxAssistantMessage([]), api: "mistral-conversations", provider: model.provider, model: model.id },
				{
					...fauxAssistantMessage([{ type: "thinking", thinking: "   ", thinkingSignature: "signature" }, call], {
						stopReason: "toolUse",
					}),
					api: "mistral-conversations",
					provider: model.provider,
					model: model.id,
				},
				{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], isError: false, timestamp: 1 },
			],
		}),
		{
			apiKey: "offline",
			maxRetries: 0,
			fetch: async (_url, init) => {
				body = JSON.parse(String(init?.body));
				return new Response('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toHaveProperty("messages", [
		{
			role: "assistant",
			prefix: false,
			tool_calls: [
				{
					id: "call12345",
					type: "function",
					function: { name: "inspect", arguments: '{"path":"notes.txt"}' },
					index: 0,
				},
			],
		},
		{ role: "tool", tool_call_id: "call12345", name: "inspect", content: [{ type: "text", text: "(no tool output)" }] },
	]);
});

test("Google retains an originating model's signed tool call when the model does not send call ids", async () => {
	expect(
		await googleContents([
			{ ...assistant, content: [{ ...call, thoughtSignature: "AQID" }] },
			{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], isError: false, timestamp: 1 },
		]),
	).toEqual([
		{
			role: "model",
			parts: [{ functionCall: { name: "inspect", args: { path: "notes.txt" } }, thoughtSignature: "AQID" }],
		},
		{ role: "user", parts: [{ functionResponse: { name: "inspect", response: { output: "" } } }] },
	]);
});

test.each([true, false])(
	"Mistral replays a failed image result and a text answer with image support=%s",
	async (images) => {
		const target: Model<"mistral-conversations"> = {
			...model,
			api: "mistral-conversations",
			input: images ? ["text", "image"] : ["text"],
		};
		let body: unknown;
		const result = await mistral(
			target,
			normalizeContext({
				messages: [
					{ ...assistant, api: target.api },
					{
						role: "toolResult",
						toolCallId: call.id,
						toolName: call.name,
						content: [{ type: "text", text: "Image unavailable" }, image],
						isError: true,
						timestamp: 1,
					},
					{ ...fauxAssistantMessage("Retry after checking permissions."), api: target.api },
				],
			}),
			{
				apiKey: "offline",
				maxRetries: 0,
				fetch: async (_url, init) => {
					body = JSON.parse(String(init?.body));
					return new Response('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
				},
			},
		).result();
		expect(result.stopReason).toBe("stop");
		expect(body).toHaveProperty("messages.1", {
			role: "tool",
			tool_call_id: "call12345",
			name: "inspect",
			content: [
				{
					type: "text",
					text:
						"[tool error] Image unavailable" + (images ? "" : "\n(tool image omitted: model does not support images)"),
				},
				...(images ? [{ type: "image_url", image_url: "data:image/png;base64,AQID" }] : []),
			],
		});
		expect(body).toHaveProperty("messages.2", {
			role: "assistant",
			prefix: false,
			content: [{ type: "text", text: "Retry after checking permissions." }],
		});
	},
);

test("Chat Completions replays foreign grammar calls with matching bounded ids and separates tool images", async () => {
	const tool: Tool = {
		name: "compile",
		description: "Compile the supplied source.",
		parameters: Type.Object({ source: Type.String() }),
		constrainedSampling: { type: "grammar", variants: { openai_regex: "[a-z]+" } },
	};
	const target: Model<"openai-completions"> = {
		...model,
		api: "openai-completions",
		compat: { supportsOpenAIGrammarTools: true, requiresAssistantAfterToolResult: true },
	};
	const id = "call-with-a-long-external-identifier-123456789|item-with-another-long-identifier";
	let body: unknown;
	const result = await completions(
		target,
		normalizeContext({
			tools: [tool],
			messages: [
				{ role: "user", content: [image], timestamp: 0 },
				{
					...fauxAssistantMessage([fauxToolCall(tool.name, { source: "program" }, { id })], { stopReason: "toolUse" }),
					api: "openai-responses",
					provider: "original-provider",
					model: "original-model",
				},
				{ role: "toolResult", toolCallId: id, toolName: tool.name, content: [image], isError: false, timestamp: 1 },
			],
		}),
		{
			apiKey: "offline",
			maxRetries: 0,
			fetch: async (_url, init) => {
				body = JSON.parse(String(init?.body));
				return new Response(
					'data: {"choices":[{"finish_reason":"stop","delta":{"content":"Ready"}}]}\n\ndata: [DONE]\n\n',
				);
			},
		},
	).result();
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
	expect(body).toHaveProperty("tools.0", {
		type: "custom",
		custom: {
			name: tool.name,
			description: tool.description,
			format: { type: "grammar", grammar: { syntax: "regex", definition: "[a-z]+" } },
		},
	});
	if (body === null || typeof body !== "object" || !("messages" in body) || !Array.isArray(body.messages))
		throw new Error("Missing request messages");
	const messages: unknown[] = body.messages;
	const toolId = expect.stringMatching(/^[a-zA-Z0-9_-]{40}$/);
	expect(messages).toEqual([
		{ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } }] },
		{
			role: "assistant",
			content: "",
			tool_calls: [{ type: "custom", id: toolId, custom: { name: tool.name, input: "program" } }],
		},
		{ role: "tool", tool_call_id: toolId, content: "(see attached image)" },
		{ role: "assistant", content: "I have processed the tool results." },
		{
			role: "user",
			content: [
				{ type: "text", text: "Attached image(s) from tool result:" },
				{ type: "image_url", image_url: { url: "data:image/png;base64,AQID" } },
			],
		},
	]);
	const replayed = messages[1],
		returned = messages[2];
	if (
		typeof replayed !== "object" ||
		replayed === null ||
		!("tool_calls" in replayed) ||
		!Array.isArray(replayed.tool_calls)
	)
		throw new Error("Missing replayed call");
	const calls: unknown[] = replayed.tool_calls,
		first = calls[0];
	if (typeof first !== "object" || first === null || !("id" in first)) throw new Error("Missing call id");
	expect(returned).toHaveProperty("tool_call_id", first.id);
});

test("Google replays an imported null argument object as an empty object without editing the history", async () => {
	const messages: unknown = [
		{ ...assistant, content: [{ ...call, arguments: null }] },
		{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], isError: false, timestamp: 1 },
	];
	const before = structuredClone(messages);
	expect(await Reflect.apply(googleContents, undefined, [messages])).toEqual([
		{ role: "model", parts: [{ functionCall: { name: "inspect", args: {} } }] },
		{ role: "user", parts: [{ functionResponse: { name: "inspect", response: { output: "" } } }] },
	]);
	expect(messages).toEqual(before);
});

test("Mistral replays an imported null argument object as empty JSON without editing the history", async () => {
	const target = { ...model, api: "mistral-conversations" as const };
	const input: unknown = {
		messages: [
			{ ...assistant, api: target.api, content: [{ ...call, arguments: null }] },
			{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], isError: false, timestamp: 1 },
		],
	};
	const before = structuredClone(input);
	let body: unknown;
	const result = await mistral(target, Reflect.apply(normalizeContext, undefined, [input]), {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return new Response('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
		},
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toHaveProperty("messages", [
		{
			role: "assistant",
			prefix: false,
			tool_calls: [{ id: "call12345", type: "function", function: { name: "inspect", arguments: "{}" }, index: 0 }],
		},
		{ role: "tool", tool_call_id: "call12345", name: "inspect", content: [{ type: "text", text: "(no tool output)" }] },
	]);
	expect(input).toEqual(before);
});
