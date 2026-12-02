import { expect, test } from "vitest";
import { stream as anthropicStream } from "../src/api/anthropic/messages.ts";
import { stream as googleStream } from "../src/api/google/generative-ai.ts";
import { stream as mistralStream } from "../src/api/mistral/conversations.ts";
import { azureProvider } from "../src/providers/azure.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import { opencodeProvider } from "../src/providers/opencode.ts";
import { opencodeGoProvider } from "../src/providers/opencode-go.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-completions"> = {
	id: "boundary-model",
	name: "Boundary model",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "https://transport.invalid/v1",
	reasoning: false,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "Ready?", timestamp: 0 }] });
function sse(values: readonly unknown[]): Response {
	return new Response(values.map((value) => `data: ${JSON.stringify(value)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}
function completion(): Response {
	return sse([{ choices: [{ index: 0, delta: { content: "Ready" }, finish_reason: "stop" }] }]);
}

for (const operation of ["stream", "streamSimple"] as const)
	test.each([false, true])(
		`Azure ${operation} retains its deployment when a payload observer supplies no replacement: %s`,
		async (observe) => {
			let sent: unknown;
			let observations = 0;
			const selected = { ...model, provider: "azure" };
			const result = await azureProvider()
				[operation](selected, context, {
					apiKey: "offline",
					env: { AZURE_OPENAI_RESOURCE_NAME: "example", AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "boundary-model=deployed" },
					...(observe
						? {
								onPayload(payload: unknown) {
									observations++;
									expect(payload).toMatchObject({ model: "deployed" });
								},
							}
						: {}),
					fetch: async (_url, request) => {
						sent = JSON.parse(String(request?.body));
						return completion();
					},
				})
				.result();
			expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
			expect(sent).toMatchObject({ model: "deployed" });
			expect(observations).toBe(observe ? 1 : 0);
			expect(selected.id).toBe("boundary-model");
		},
	);

for (const factory of [opencodeProvider, opencodeGoProvider])
	for (const operation of ["stream", "streamSimple"] as const)
		test(`${factory.name} ${operation} supplies session affinity when caller headers are absent`, async () => {
			const provider = factory();
			let sent = new Headers();
			const result = await provider[operation]({ ...model, provider: provider.id }, context, {
				apiKey: "offline",
				sessionId: "conversation-17",
				fetch: async (_url, request) => {
					sent = new Headers(request?.headers);
					return completion();
				},
			}).result();
			expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
			expect(sent.get("x-opencode-session")).toBe("conversation-17");
		});

test("Anthropic keeps accepted text when unrelated block deltas arrive", async () => {
	const selected: Model<"anthropic-messages"> = {
		...model,
		api: "anthropic-messages",
		provider: "anthropic",
		compat: undefined,
	};
	const events = [
		{ type: "message_start", message: { id: "reply", usage: {} } },
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "Ready" } },
		{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"ignored":true}' } },
		{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "ignored" } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "ignored" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
		{ type: "message_stop" },
	];
	const result = await anthropicStream(selected, context, {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async () =>
			new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")),
	}).result();
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
	expect(result.errorMessage).toBeUndefined();
});

test("Anthropic reports a structured payload-hook refusal without admitting an HTTP request", async () => {
	const selected: Model<"anthropic-messages"> = {
		...model,
		api: "anthropic-messages",
		provider: "anthropic",
		compat: undefined,
	};
	let requests = 0;
	const result = await anthropicStream(selected, context, {
		apiKey: "offline",
		onPayload() {
			throw { code: "extension_refused", message: "The extension declined this request" };
		},
		fetch: async () => {
			requests++;
			return sse([]);
		},
	}).result();
	expect(result).toMatchObject({
		stopReason: "error",
		content: [],
		errorMessage: '{"code":"extension_refused","message":"The extension declined this request"}',
	});
	expect(requests).toBe(0);
});

test.each(["text", "thinking"] as const)("Google replays an empty signed %s block", async (kind) => {
	const selected: Model<"google-generative-ai"> = {
		...model,
		api: "google-generative-ai",
		provider: "google",
		reasoning: true,
		compat: undefined,
	};
	const prior = {
		...fauxAssistantMessage(
			kind === "text"
				? { type: "text", text: "", textSignature: "AQID" }
				: { type: "thinking", thinking: "", thinkingSignature: "AQID" },
		),
		api: selected.api,
		provider: selected.provider,
		model: selected.id,
	};
	let sent: unknown;
	const result = await googleStream(selected, normalizeContext({ messages: [prior] }), {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async (_url, request) => {
			sent = JSON.parse(String(request?.body));
			return sse([{ candidates: [{ content: { role: "model", parts: [{ text: "Ready" }] }, finishReason: "STOP" }] }]);
		},
	}).result();
	expect(sent).toMatchObject({
		contents: [
			{
				role: "model",
				parts: [{ text: "", thoughtSignature: "AQID", ...(kind === "thinking" ? { thought: true } : {}) }],
			},
		],
	});
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
});

test("Mistral sends a readable placeholder for an image-only result to a text-only model", async () => {
	const selected: Model<"mistral-conversations"> = { ...model, api: "mistral-conversations", provider: "mistral" };
	const prior = {
		...fauxAssistantMessage({ type: "toolCall", id: "abc123456", name: "read", arguments: {} }),
		api: selected.api,
		provider: selected.provider,
		model: selected.id,
	};
	let sent: unknown;
	const result = await mistralStream(
		selected,
		normalizeContext({
			messages: [
				prior,
				{
					role: "toolResult",
					toolCallId: "abc123456",
					toolName: "read",
					isError: false,
					content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
					timestamp: 1,
				},
			],
		}),
		{
			apiKey: "offline",
			fetch: async (_url, request) => {
				sent = JSON.parse(String(request?.body));
				return completion();
			},
		},
	).result();
	expect(sent).toMatchObject({
		messages: [
			{ role: "assistant" },
			{
				role: "tool",
				tool_call_id: "abc123456",
				content: [{ type: "text", text: "(tool image omitted: model does not support images)" }],
			},
		],
	});
	expect(JSON.stringify(sent)).not.toContain("data:image");
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
});

test("Mistral completes a tool call whose provider arguments are null", async () => {
	const selected: Model<"mistral-conversations"> = { ...model, api: "mistral-conversations", provider: "mistral" };
	const result = await mistralStream(selected, context, {
		apiKey: "offline",
		fetch: async () =>
			sse([
				{
					choices: [
						{
							delta: { tool_calls: [{ id: "abc123456", index: 0, function: { name: "read", arguments: null } }] },
							finish_reason: "tool_calls",
						},
					],
				},
			]),
	}).result();
	expect(result).toMatchObject({
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "abc123456", name: "read", arguments: {} }],
	});
});

test.each(["Denied", ""])("Mistral preserves a bounded HTTP refusal with body %j", async (body) => {
	const selected: Model<"mistral-conversations"> = { ...model, api: "mistral-conversations", provider: "mistral" };
	let requests = 0;
	const result = await mistralStream(selected, context, {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async () => {
			requests++;
			return new Response(body, { status: 403, statusText: "Forbidden" });
		},
	}).result();
	expect(result).toMatchObject({
		stopReason: "error",
		content: [],
		errorMessage: `Mistral API error (403): ${body || "Forbidden"}`,
	});
	expect(requests).toBe(1);
});
