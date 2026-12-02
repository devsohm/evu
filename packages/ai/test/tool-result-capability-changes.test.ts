import { expect, test } from "vitest";
import { stream as mistral } from "../src/api/mistral/conversations.ts";
import { stream as responses } from "../src/api/openai/responses.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { Model, ToolResultMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const picture = { type: "image" as const, mimeType: "image/png", data: "AQID" };

test.each(["Details from the tool.", ""])(
	"Mistral retains tool text and reports an image omitted after capabilities change: %s",
	async (text) => {
		let reads = 0,
			payload: unknown;
		const model: Model<"mistral-conversations"> = {
			id: "tool-capabilities",
			name: "Tool capabilities",
			api: "mistral-conversations",
			provider: "mistral",
			baseUrl: "https://provider.invalid",
			reasoning: false,
			get input(): ("text" | "image")[] {
				return ++reads === 1 ? ["text", "image"] : ["text"];
			},
			contextWindow: 10000,
			maxTokens: 1000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const result: ToolResultMessage = {
			role: "toolResult",
			toolName: "inspect",
			toolCallId: "call12345",
			content: [...(text ? [{ type: "text" as const, text }] : []), picture],
			isError: false,
			timestamp: 2,
		};
		const reply = await mistral(
			model,
			normalizeContext({
				messages: [
					{
						...fauxAssistantMessage([
							{ type: "toolCall", id: result.toolCallId, name: result.toolName, arguments: {} },
						]),
						api: model.api,
						provider: model.provider,
						model: model.id,
					},
					result,
				],
			}),
			{
				apiKey: "offline",
				env: {},
				fetch: async (_url, request) => {
					payload = JSON.parse(String(request?.body));
					return new Response('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
				},
			},
		).result();
		expect(reply.stopReason).toBe("stop");
		expect(reads).toBeGreaterThanOrEqual(2);
		expect(payload, JSON.stringify({ reads, payload })).toMatchObject({
			messages: expect.arrayContaining([
				{
					role: "tool",
					name: "inspect",
					tool_call_id: result.toolCallId,
					content: [
						{
							type: "text",
							text: text
								? text + "\n[tool image omitted: model does not support images]"
								: "(image omitted: model does not support images)",
						},
					],
				},
			]),
		});
		expect(JSON.stringify(payload)).not.toContain("base64");
	},
);

test("Responses retains a tool-output placeholder when image support changes after normalization", async () => {
	let reads = 0,
		payload: unknown;
	const model: Model<"openai-responses"> = {
		id: "tool-capabilities",
		name: "Tool capabilities",
		api: "openai-responses",
		provider: "openai",
		baseUrl: "https://provider.invalid",
		reasoning: false,
		get input(): ("text" | "image")[] {
			return ++reads === 1 ? ["text", "image"] : ["text"];
		},
		contextWindow: 10000,
		maxTokens: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const reply = await responses(
		model,
		normalizeContext({
			messages: [
				{
					...fauxAssistantMessage([{ type: "toolCall", id: "call|item", name: "inspect", arguments: {} }]),
					api: model.api,
					provider: model.provider,
					model: model.id,
				},
				{
					role: "toolResult",
					toolName: "inspect",
					toolCallId: "call|item",
					content: [picture],
					isError: false,
					timestamp: 2,
				},
			],
		}),
		{
			apiKey: "offline",
			env: {},
			onPayload: (value) => {
				payload = value;
			},
			fetch: async () =>
				new Response('data: {"type":"response.completed","response":{"id":"tool-output","status":"completed"}}\n\n', {
					headers: { "content-type": "text/event-stream" },
				}),
		},
	).result();
	expect(reply.stopReason).toBe("stop");
	expect(reads).toBeGreaterThanOrEqual(2);
	expect(payload, JSON.stringify({ reads, payload })).toMatchObject({
		input: expect.arrayContaining([
			{
				type: "function_call_output",
				call_id: "call",
				output: "(see attached image)",
			},
		]),
	});
	expect(JSON.stringify(payload)).not.toContain("base64");
});
