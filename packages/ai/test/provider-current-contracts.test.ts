import { expect, test } from "vitest";
import { WebSocketServer } from "ws";
import { classify } from "../src/api/openai/decisions.ts";
import {
	stream as codex,
	streamSimple as simpleCodex,
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
} from "../src/api/openai/codex-responses.ts";
import { stream as completions } from "../src/api/openai/completions.ts";
import { stream as responses } from "../src/api/openai/responses.ts";
import type { Model } from "../src/types.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-codex-responses"> = {
	id: "reasoning-fixture",
	name: "Reasoning fixture",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://provider.invalid/v1",
	reasoning: true,
	input: ["text"],
	contextWindow: 100000,
	maxTokens: 1000,
	cost: { input: 1, output: 2, cacheRead: 0.25, cacheWrite: 1.5 },
};
const context = normalizeContext({
	systemPrompt: "Be precise.",
	messages: [{ role: "user", content: "Start", timestamp: 1 }],
});

test("a cached Codex socket keeps input deltas when the effort changes between turns", async () => {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await new Promise<void>((resolve) => server.once("listening", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
	const sessionId = "effort-cache-fixture";
	const sent: unknown[] = [];
	server.on("connection", (socket) =>
		socket.on("message", (data) => {
			const turn = sent.push(JSON.parse(String(data)));
			const item = {
				type: "message",
				id: `message-${turn}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: `Reply ${turn}`, annotations: [] }],
			};
			for (const event of [
				{ type: "response.output_item.done", output_index: 0, item },
				{ type: "response.completed", response: { id: `response-${turn}`, status: "completed", output: [item] } },
			])
				socket.send(JSON.stringify(event));
		}),
	);
	const selected = { ...model, baseUrl: `http://127.0.0.1:${address.port}`, compat: { supportsMidConvoEffort: true } };
	let transcript = normalizeContext({ messages: [] });
	try {
		for (const [index, reasoningEffort] of (["low", "high", "high"] as const).entries()) {
			transcript = normalizeContext({
				messages: [...transcript.messages, { role: "user", content: `Turn ${index + 1}`, timestamp: index + 1 }],
			});
			const result = await codex(selected, transcript, {
				apiKey,
				sessionId,
				transport: "websocket-cached",
				reasoningEffort,
			}).result();
			expect(result.stopReason, result.errorMessage).toBe("stop");
			expect(result.providerThinkingLevel).toBe(reasoningEffort);
			transcript = normalizeContext({ messages: [...transcript.messages, result] });
		}
		expect(sent).toEqual([
			expect.objectContaining({
				reasoning: { effort: "low", summary: "auto" },
				input: [{ role: "user", content: [{ type: "input_text", text: "Turn 1" }] }],
			}),
			expect.objectContaining({
				previous_response_id: "response-1",
				reasoning: { effort: "low", summary: "auto" },
				input: [
					{ role: "user", content: [{ type: "input_text", text: "Turn 2" }] },
					{ type: "configuration_update", reasoning: { effort: "high" } },
				],
			}),
			expect.objectContaining({
				previous_response_id: "response-2",
				reasoning: { effort: "low", summary: "auto" },
				input: [{ role: "user", content: [{ type: "input_text", text: "Turn 3" }] }],
			}),
		]);
		expect(getOpenAICodexWebSocketDebugStats(sessionId)).toMatchObject({ fullContextRequests: 1, deltaRequests: 2 });
	} finally {
		closeOpenAICodexWebSocketSessions(sessionId);
		for (const socket of server.clients) socket.terminate();
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
});
const apiKey = `test.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } }))}.test`;
function terminal(inputTransformations?: unknown, status = "completed"): Response {
	return new Response(
		`data: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "reply-text", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Ready", annotations: [] }] } })}\n\ndata: ${JSON.stringify(
			{
				type: status === "incomplete" ? "response.incomplete" : "response.completed",
				response: {
					id: "reply",
					status,
					output: [],
					input_transformations: inputTransformations,
					...(status === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
				},
			},
		)}\n\n`,
		{ headers: { "content-type": "text/event-stream" } },
	);
}

test.each([
	["The queued request reached its admission ceiling", true],
	["HTTP 525: origin TLS handshake failed", true],
	["request id a525b was rejected", false],
	['{"error":{"type":"api_error","message":"Try again soon"}}', true],
	['{"error":{"type":"authentication_error","message":"Invalid key"}}', false],
	["Provider finish_reason: error", true],
	["Provider returned an empty response", true],
	["The model stopped before completing the response", true],
	["The provider is temporarily unavailable. Retry shortly.", true],
	["provider unavailable", false],
	["The provider ended the response before it was complete", true],
	["The connection to the provider was reset", true],
	["The provider reported a failure while generating the response", true],
	["Unable to process request. Repeat the request later.", true],
	["HTTP 525: billing disabled", false],
] as const)("classifies a provider failure without retrying permanent limits: %s", (errorMessage, expected) => {
	expect(isRetryableAssistantError(fauxAssistantMessage([], { stopReason: "error", errorMessage }))).toBe(expected);
});

test.each([
	{ provider: "openai", baseUrl: "https://custom.invalid", role: "developer" },
	{ provider: "custom", baseUrl: "https://api.openai.com/v1", role: "developer" },
	{ provider: "custom", baseUrl: "https://custom.invalid", role: "system" },
	{ provider: "openrouter", baseUrl: "https://openrouter.ai/api/v1", role: "system" },
	{ provider: "azure", baseUrl: "https://tenant.invalid", role: "system" },
])("uses $role for the default $provider completion instructions", async ({ provider, baseUrl, role }) => {
	let payload: unknown;
	const result = await completions(
		{ ...model, api: "openai-completions", provider, baseUrl, id: "openai/reasoning" },
		context,
		{
			apiKey: "fixture",
			maxRetries: 0,
			onPayload(value) {
				payload = value;
			},
			fetch: async () =>
				new Response('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
					headers: { "content-type": "text/event-stream" },
				}),
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(payload).toMatchObject({ messages: [{ role, content: "Be precise." }, { role: "user" }] });
});

test.each([
	{ requested: 7, supported: undefined, expected: 16 },
	{ requested: 40, supported: true, expected: 40 },
	{ requested: 40, supported: false, expected: undefined },
	{ requested: 0, supported: undefined, expected: undefined },
])(
	"Codex forwards its output budget $requested with support $supported",
	async ({ requested, supported, expected }) => {
		let payload: unknown;
		const result = await codex({ ...model, compat: { supportsMaxOutputTokens: supported } }, context, {
			apiKey,
			transport: "sse",
			maxTokens: requested,
			fetch: async () => terminal(),
			onPayload(value) {
				payload = value;
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		if (expected === undefined) expect(payload).not.toHaveProperty("max_output_tokens");
		else expect(payload).toHaveProperty("max_output_tokens", expected);
	},
);

test("Codex records effort changes in the transcript while the request effort stays fixed", async () => {
	const selected = { ...model, compat: { supportsMidConvoEffort: true } };
	const requests: unknown[] = [];
	const first = await codex(selected, context, {
		apiKey,
		transport: "sse",
		reasoningEffort: "low",
		fetch: async () => terminal(),
		onPayload(value) {
			requests.push(value);
		},
	}).result();
	const second = await codex(
		selected,
		normalizeContext({ messages: [...context.messages, first, { role: "user", content: "Continue", timestamp: 2 }] }),
		{
			apiKey,
			transport: "sse",
			reasoningEffort: "high",
			fetch: async () => terminal(),
			onPayload(value) {
				requests.push(value);
			},
		},
	).result();
	expect([first.stopReason, second.stopReason]).toEqual(["stop", "stop"]);
	expect([first.providerThinkingLevel, second.providerThinkingLevel]).toEqual(["low", "high"]);
	expect(requests).toEqual([
		expect.objectContaining({
			reasoning: { effort: "low", summary: "auto" },
			input: expect.not.arrayContaining([expect.objectContaining({ type: "configuration_update" })]),
		}),
		expect.objectContaining({
			reasoning: { effort: "low", summary: "auto" },
			input: expect.arrayContaining([{ type: "configuration_update", reasoning: { effort: "high" } }]),
		}),
	]);
});

test.each([
	{ off: "none", expected: "none" },
	{ off: null, expected: undefined },
] as const)("simple Codex off uses the model's $off mapping", async ({ off, expected }) => {
	let payload: unknown;
	const result = await simpleCodex(
		{ ...model, compat: { supportsMidConvoEffort: true }, thinkingLevelMap: { off } },
		context,
		{
			apiKey,
			transport: "sse",
			fetch: async () => terminal(),
			onPayload(value) {
				payload = value;
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(result.providerThinkingLevel).toBe(expected);
	if (expected === undefined) expect(payload).not.toHaveProperty("reasoning");
	else
		expect(payload).toMatchObject({
			reasoning: { effort: "none", summary: "auto" },
			input: expect.not.arrayContaining([expect.objectContaining({ type: "configuration_update" })]),
		});
});

test.each(["completed", "incomplete"])(
	"records reasoning removals from a %s response on both transports",
	async (status) => {
		const kept = { type: "reasoning", id: "reasoning-1", action: "removed", reason: "prefix_mismatch" };
		const future = { ...kept, id: "reasoning-2", reason: "future_reason", ignored: "extra field" };
		const reports = [
			kept,
			{ ...kept, reason: "turn_boundary" },
			null,
			"bad report",
			{ ...kept, type: "message" },
			{ ...kept, action: "changed" },
			future,
		];
		for (const run of [
			() => codex(model, context, { apiKey, transport: "sse", fetch: async () => terminal(reports, status) }).result(),
			() =>
				responses({ ...model, api: "openai-responses", provider: "openai" }, context, {
					apiKey: "fixture",
					fetch: async () => terminal(reports, status),
				}).result(),
		]) {
			const result = await run();
			expect(result.stopReason).toBe(status === "incomplete" ? "length" : "stop");
			expect(result.diagnostics).toEqual([
				{
					type: "openai_input_transformations",
					timestamp: expect.any(Number),
					details: {
						transformations: [
							kept,
							{ type: "reasoning", id: "reasoning-2", action: "removed", reason: "future_reason" },
						],
					},
				},
			]);
		}
	},
);

test.each([undefined, null, {}, [], [{ type: "reasoning", action: "removed", reason: "turn_boundary" }]])(
	"ignores absent or routine reasoning transformations: %j",
	async (report) => {
		const result = await codex(model, context, {
			apiKey,
			transport: "sse",
			fetch: async () => terminal(report),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(result.diagnostics).toBeUndefined();
	},
);

test.each([
	{ details: { cached_tokens: 30, cache_write_tokens: 20 }, expected: { input: 50, cacheRead: 30, cacheWrite: 20 } },
	{ details: { cached_tokens: 200, cache_write_tokens: 20 }, expected: { input: 0, cacheRead: 100, cacheWrite: 0 } },
	{ details: { cached_tokens: 60, cache_write_tokens: 90 }, expected: { input: 0, cacheRead: 60, cacheWrite: 40 } },
	{ details: { cached_tokens: -1, cache_write_tokens: "20" }, expected: { input: 100, cacheRead: 0, cacheWrite: 0 } },
	{ details: null, expected: { input: 100, cacheRead: 0, cacheWrite: 0 } },
])("Decisions splits cached input before pricing: $details", async ({ details, expected }) => {
	const result = await classify(
		{ ...model, api: "openai-decisions", type: "classifier", compat: undefined },
		{ state: {}, questions: {} },
		{
			apiKey: "fixture",
			fetch: async () =>
				Response.json({ answers: [], usage: { input_tokens: 100, output_tokens: 2, input_tokens_details: details } }),
		},
	);
	expect(result.stopReason).toBe("stop");
	expect(result.usage).toMatchObject({ ...expected, output: 2, totalTokens: 102 });
	expect(result.usage?.cost.total).toBeCloseTo(
		(expected.input + expected.cacheRead * 0.25 + expected.cacheWrite * 1.5 + 4) / 1e6,
	);
});
