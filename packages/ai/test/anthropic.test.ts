import Anthropic from "@anthropic-ai/sdk";
import type { MessageCreateParamsStreaming } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { type AnthropicOptions, stream, streamSimple } from "../src/api/anthropic/messages.ts";
import { anthropicEvents } from "../src/api/anthropic/sse.ts";
import { prepareAnthropicThread, recordAnthropicThread } from "../src/api/anthropic/threads.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, Message, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"anthropic-messages"> = {
	id: "claude-test",
	name: "Test",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://provider.invalid",
	reasoning: true,
	input: ["text", "image"],
	contextWindow: 100_000,
	maxTokens: 5000,
	cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 3 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
const tool: Tool = {
	name: "read",
	description: "Read",
	parameters: Type.Object({ path: Type.String(), extra: Type.Optional(Type.Number()) }),
	constrainedSampling: { type: "json_schema", strict: "prefer" },
};
const start = {
	type: "message_start",
	message: {
		id: "response-1",
		model: "served-model",
		usage: {
			input_tokens: 100,
			output_tokens: 0,
			cache_read_input_tokens: 30,
			cache_creation_input_tokens: 20,
			cache_creation: { ephemeral_1h_input_tokens: 10 },
		},
	},
};
const stop = {
	type: "message_delta",
	delta: { stop_reason: "end_turn" },
	usage: { output_tokens: 20, output_tokens_details: { thinking_tokens: 5 } },
};
const end = { type: "message_stop" };
function response(events: object[]): Response {
	return new Response(
		events
			.map((event) => `event: ${"type" in event ? event.type : "unknown"}\ndata: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream", "x-request-id": "request-1" } },
	);
}
function answer(): Response {
	return response([
		start,
		{ type: "content_block_start", index: 0, content_block: { type: "text", text: "answer" } },
		{ type: "content_block_stop", index: 0 },
		stop,
		end,
	]);
}

it("preserves a tool's declared JSON Schema dialect when strict sampling is disabled", async () => {
	const parameters = Type.Object({ value: Type.String() }, { $schema: "http://json-schema.org/draft-07/schema#" });
	let body: unknown;
	const result = await stream(
		model,
		normalizeContext({
			messages: [{ role: "user", content: "Use the schema", timestamp: 1 }],
			tools: [{ name: "check", description: "Check input", parameters }],
		}),
		{
			apiKey: "fixture",
			fetch: async (_url, request) => {
				body = JSON.parse(String(request?.body));
				return answer();
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toMatchObject({
		tools: [{ name: "check", input_schema: { $schema: "http://json-schema.org/draft-07/schema#" } }],
	});
});

it.each([
	[
		"composition",
		{
			type: "object",
			properties: { mode: { type: "string" } },
			required: ["mode"],
			allOf: [{ properties: { mode: { enum: ["safe"] } } }],
			additionalProperties: false,
		},
	],
	[
		"reference",
		{
			type: "object",
			$ref: "#/$defs/input",
			$defs: {
				input: { type: "object", properties: { mode: { const: "safe" } }, required: ["mode"] },
			},
		},
	],
] as const)("retains root constraints for non-strict tools (%s)", async (_name, parameters) => {
	let body: unknown;
	const result = await stream(
		model,
		normalizeContext({
			messages: [{ role: "user", content: "Use the schema", timestamp: 1 }],
			tools: [{ name: "check", description: "Check input", parameters }],
		}),
		{
			apiKey: "fixture",
			fetch: async (_url, request) => {
				body = JSON.parse(String(request?.body));
				return answer();
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toMatchObject({ tools: [{ name: "check", input_schema: parameters }] });
});

it("a reasoning setting that becomes unavailable still produces a valid adaptive effort", async () => {
	let reads = 0,
		body: unknown;
	const result = await streamSimple({ ...model, compat: { forceAdaptiveThinking: true } }, context, {
		apiKey: "offline",
		get reasoning() {
			return ++reads <= 2 ? ("high" as const) : undefined;
		},
		fetch: async (_url, request) => {
			body = JSON.parse(String(request?.body));
			return answer();
		},
	}).result();
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "answer" }] });
	expect(body).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort: "high" } });
});

it.each([
	["minimal", "low"],
	["low", "low"],
	["medium", "medium"],
	["max", "high"],
] as const)("adaptive reasoning maps %s to %s without a model override", async (reasoning, effort) => {
	let body: unknown,
		beta: string | null = null;
	const result = await streamSimple(
		{ ...model, compat: { forceAdaptiveThinking: true, supportsEagerToolInputStreaming: false } },
		normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }], tools: [tool] }),
		{
			apiKey: "test",
			reasoning,
			fetch: async (_url, init) => {
				body = JSON.parse(String(init?.body));
				beta = new Headers(init?.headers).get("anthropic-beta");
				return answer();
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toMatchObject({ thinking: { type: "adaptive" }, output_config: { effort } });
	expect(beta).toContain("fine-grained-tool-streaming-2025-05-14");
});

it.each(["key", "header"] as const)(
	"Copilot's Anthropic route keeps %s authentication and dynamic request headers",
	async (authentication) => {
		let headers: Headers | undefined;
		const result = await stream(
			{ ...model, provider: "github-copilot", headers: { "x-app-fixture": "preserved" } },
			normalizeContext({
				messages: [{ role: "user", content: [{ type: "image", data: "AQID", mimeType: "image/png" }], timestamp: 0 }],
			}),
			{
				...(authentication === "key"
					? { apiKey: "fixture-copilot" }
					: { headers: { Authorization: "Bearer fixture-header" } }),
				fetch: async (_url, init) => {
					headers = new Headers(init?.headers);
					return answer();
				},
			},
		).result();
		expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "answer" }] });
		expect(headers?.get("authorization")).toBe(
			authentication === "key" ? "Bearer fixture-copilot" : "Bearer fixture-header",
		);
		expect(headers?.get("x-initiator")).toBe("user");
		expect(headers?.get("openai-intent")).toBe("conversation-edits");
		expect(headers?.get("copilot-vision-request")).toBe("true");
		expect(headers?.get("x-app-fixture")).toBe("preserved");
	},
);

it.each(["short", "none"] as const)(
	"custom Anthropic routes use ordinary session affinity only with %s retention",
	async (cacheRetention) => {
		let headers: Headers | undefined;
		const result = await stream({ ...model, compat: { sendSessionAffinityHeaders: true } }, context, {
			apiKey: "fixture-key",
			sessionId: "session-one",
			cacheRetention,
			fetch: async (_url, init) => {
				headers = new Headers(init?.headers);
				return answer();
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(headers?.get("x-session-affinity")).toBe(cacheRetention === "none" ? null : "session-one");
		expect(headers?.has("x-session-id")).toBe(false);
	},
);

async function readEvents(response: Response, signal?: AbortSignal) {
	const events = [];
	for await (const event of anthropicEvents(response, signal)) events.push(event);
	return events;
}

it.each([new Error("Consumer disconnected"), "Consumer disconnected"])(
	"Anthropic SSE releases its reader when a consumer throws %j into the iterator",
	async (failure) => {
		const response = new Response(`event: message_start\ndata: ${JSON.stringify(start)}\n\n`);
		const iterator = anthropicEvents(response);
		expect(await iterator.next()).toEqual({ value: start, done: false });
		expect(response.body?.locked).toBe(true);
		await expect(iterator.throw(failure)).rejects.toThrow(
			"Could not parse Anthropic SSE event message_start: Consumer disconnected",
		);
		expect(response.body?.locked).toBe(false);
		expect(await iterator.next()).toEqual({ value: undefined, done: true });
	},
);

it.each(["", "\n", "\n\n"])("Anthropic SSE accepts an EOF-terminated final event with suffix %j", async (suffix) => {
	const source = [
		": heartbeat\nretry: 1000\nid\n\n",
		'event: future_event\ndata: {"type":"future_event"}\n\n',
		'data: {"type":"ignored-without-event-name"}\n\n',
		`event: message_start\ndata: ${JSON.stringify(start)}\n\n`,
		`event: message_stop\ndata: ${JSON.stringify(end)}${suffix}`,
	].join("");
	expect(await readEvents(new Response(source))).toEqual([start, end]);
});

it("Anthropic SSE reconstructs multibyte UTF-8 split at every byte", async () => {
	const delta = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "λ🙂" } };
	const bytes = new TextEncoder().encode(`event: content_block_delta\ndata: ${JSON.stringify(delta)}\n\n`);
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
			controller.close();
		},
	});
	expect(await readEvents(new Response(body))).toEqual([delta]);
});

it("Anthropic SSE reports missing bodies, cancelled reads and malformed event data", async () => {
	await expect(readEvents(new Response(null))).rejects.toThrow("no body");
	await expect(readEvents(new Response(""), AbortSignal.abort())).rejects.toThrow("Request was aborted");
	await expect(readEvents(new Response("event: message_start\ndata: not-json\n\n"))).rejects.toThrow(
		"Could not parse Anthropic SSE event message_start",
	);
});

it.each([
	["max_tokens", "length", undefined],
	["pause_turn", "stop", undefined],
	["stop_sequence", "stop", undefined],
	["sensitive", "error", "sensitive"],
	["refusal", "error", "refused"],
	["new_stop_reason", "error", "Unhandled stop reason"],
] as const)("normalizes %s and retains streamed text", async (reason, expected, error) => {
	const result = await stream(model, context, {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async () =>
			response([
				start,
				{ type: "content_block_start", index: 0, content_block: { type: "text" } },
				{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "retained" } },
				{ type: "content_block_stop", index: 0 },
				{ ...stop, delta: { stop_reason: reason } },
				end,
			]),
	}).result();
	expect(result.stopReason).toBe(expected);
	expect(result.rawStopReason).toBe(reason);
	expect(result.content).toEqual([{ type: "text", text: "retained" }]);
	if (error) expect(result.errorMessage).toContain(error);
});

it("ignores unsupported and unknown block addresses while retaining input transformation diagnostics", async () => {
	const result = await stream(model, context, {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async () =>
			response([
				{
					...start,
					message: {
						...start.message,
						input_transformations: [{ type: "redact", path: "/messages/0", reason: "policy" }, {}],
					},
				},
				{ type: "content_block_start", index: 0, content_block: { type: "fallback" } },
				{ type: "content_block_start", index: 1, content_block: { type: "not-supported" } },
				{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "ignored" } },
				{ type: "content_block_stop", index: 1 },
				{ type: "content_block_start", index: 2, content_block: { type: "thinking" } },
				{ type: "content_block_delta", index: 2, delta: { type: "thinking_delta", thinking: "checked" } },
				{ type: "content_block_delta", index: 2, delta: { type: "signature_delta", signature: "signed" } },
				{ type: "content_block_stop", index: 2 },
				stop,
				end,
			]),
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(result.content).toEqual([{ type: "thinking", thinking: "checked", thinkingSignature: "signed" }]);
	expect(result.diagnostics).toEqual([
		{
			type: "anthropic_input_transformations",
			timestamp: expect.any(Number),
			details: {
				transformations: [
					{ type: "redact", path: "/messages/0", reason: "policy" },
					{ type: undefined, path: undefined, reason: undefined },
				],
			},
		},
	]);
});

it("reports an incomplete message stream instead of returning an ordinary answer", async () => {
	const result = await stream(model, context, {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async () => response([start, end]),
	}).result();
	expect(result).toMatchObject({ stopReason: "error", errorMessage: "Anthropic stream ended without a stop reason" });
});

it.each([false, true])("settles at message_stop (cleanup fails: %s)", async (cleanupFails) => {
	const bytes = new Uint8Array(await answer().arrayBuffer());
	const observedStop = Promise.withResolvers<void>();
	let close = () => {};
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes);
			close = () => controller.close();
		},
		cancel() {
			cancelled = true;
			if (cleanupFails) return Promise.reject(new Error("Response cleanup failed"));
		},
	});
	const result = stream(model, context, {
		apiKey: "offline",
		fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
		onProviderStreamEvent(event) {
			if (typeof event === "object" && event !== null && "type" in event && event.type === "message_stop")
				observedStop.resolve();
		},
	}).result();
	try {
		await observedStop.promise;
		const nextTurn = new Promise<void>((resolve) => setImmediate(resolve));
		expect(await Promise.race([result, nextTurn])).toMatchObject({ stopReason: "stop" });
		expect(cancelled).toBe(true);
		expect(body.locked).toBe(false);
	} finally {
		if (!cancelled) close();
		await result;
	}
});

it("keeps initial Anthropic tool input when there are no JSON deltas", async () => {
	const source = stream(model, context, {
		apiKey: "offline",
		fetch: async () =>
			response([
				start,
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "tool_use", id: "call", name: "read", input: { path: "a" } },
				},
				{ type: "content_block_stop", index: 0 },
				{ ...stop, delta: { stop_reason: "tool_use" } },
				end,
			]),
	});
	const tool = { type: "toolCall", id: "call", name: "read", arguments: { path: "a" } };
	const completed: unknown[] = [];
	for await (const event of source) if (event.type === "toolcall_end") completed.push(event.toolCall);
	expect(completed).toEqual([tool]);
	expect(await source.result()).toMatchObject({ stopReason: "toolUse", content: [tool] });
});

it("reports an unclosed Anthropic tool block as a terminal error", async () => {
	const source = stream(model, context, {
		apiKey: "offline",
		fetch: async () =>
			response([
				start,
				{ type: "content_block_start", index: 0, content_block: { type: "text", text: "Retained answer" } },
				{
					type: "content_block_start",
					index: 1,
					content_block: { type: "tool_use", id: "call", name: "read", input: {} },
				},
				{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"a"' } },
				{ ...stop, delta: { stop_reason: "tool_use" } },
				end,
			]),
	});
	const events: string[] = [];
	for await (const event of source) events.push(event.type);
	expect(events).toEqual(["start", "text_start", "toolcall_start", "toolcall_delta", "error"]);
	expect(await source.result()).toMatchObject({
		stopReason: "error",
		errorMessage: "Anthropic stream ended before content_block_stop for tool call call",
		content: [
			{ type: "text", text: "Retained answer" },
			{ type: "toolCall", id: "call", name: "read", arguments: { path: "a" } },
		],
	});
});

it.each(
	["hidden membership", "callable wrapper"].flatMap((kind) =>
		["error", "details", "error_code"].map((hidden) => ({ kind, hidden })),
	),
)("restarts a rejected thread through $kind at $hidden", async ({ kind, hidden }) => {
	const wrap = <T extends object>(value: T) =>
		kind === "hidden membership" ? new Proxy(value, { has: () => false }) : Object.assign(() => {}, value);
	const details = { error_code: "thread_not_found" };
	const failure = {
		type: "not_found_error",
		message: "expired",
		details: hidden === "error_code" ? wrap(details) : details,
	};
	const body = { error: hidden === "details" ? wrap(failure) : failure };
	const rejected = new Anthropic.NotFoundError(404, hidden === "error" ? wrap(body) : body, undefined, new Headers());
	const client = new Anthropic({ apiKey: "test", fetch: async () => answer() });
	const request = vi.spyOn(client.beta.messages, "create");
	request.mockImplementationOnce(() => {
		throw rejected;
	});
	const sessionId = `wrapped-thread-${kind}-${hidden}`;
	try {
		const result = await stream({ ...model, compat: { supportsMessageThreads: true } }, context, {
			client,
			sessionId,
			maxRetries: 0,
		}).result();
		expect(result.stopReason, result.errorMessage).toBe("stop");
		expect(request).toHaveBeenCalledTimes(2);
		expect(request.mock.calls[1]?.[0]).toMatchObject({ thread: { type: "create" } });
		expect(result.diagnostics).toContainEqual(
			expect.objectContaining({ type: "anthropic_thread_fallback", details: { reason: "thread_not_found" } }),
		);
	} finally {
		request.mockRestore();
		cleanupSessionResources(sessionId);
	}
});

it("continues a session with new messages while cache warming preserves its checkpoint", async () => {
	const selected: Model<"anthropic-messages"> = {
		...model,
		id: "served-model",
		compat: { supportsMessageThreads: true },
	};
	const messages: Message[] = [{ role: "user", content: "first", timestamp: 1 }];
	const bodies: unknown[] = [];
	const options = {
		apiKey: "test",
		sessionId: "owned-thread",
		fetch: async (_url: unknown, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body)));
			return answer();
		},
	};
	try {
		messages.push(await stream(selected, normalizeContext({ messages }), options).result());
		await stream(selected, normalizeContext({ messages: messages.slice(0, 1) }), {
			...options,
			disableContinuation: true,
			maxTokens: 1,
		}).result();
		messages.push({ role: "user", content: "next", timestamp: 2 });
		await stream(selected, normalizeContext({ messages }), options).result();
		expect(bodies[0]).toMatchObject({ thread: { type: "create" } });
		expect(bodies[1]).not.toHaveProperty("thread");
		expect(bodies[2]).toMatchObject({
			thread: { type: "continue", previous_message_id: "response-1" },
			messages: [{ role: "user" }],
		});
		expect(bodies[2]).not.toHaveProperty("system");
		cleanupSessionResources(options.sessionId);
		await stream(selected, normalizeContext({ messages }), options).result();
		expect(bodies[3]).toMatchObject({ thread: { type: "create" } });
	} finally {
		cleanupSessionResources(options.sessionId);
	}
});

it("defaults message threads from the endpoint for provider aliases and honors explicit overrides", async () => {
	for (const [baseUrl, override, enabled] of [
		["https://api.anthropic.com", undefined, true],
		["https://api.anthropic.com", false, false],
		["https://gateway.invalid", undefined, false],
		["https://gateway.invalid", true, true],
	] as const) {
		const selected: Model<"anthropic-messages"> = {
			...model,
			id: "served-model",
			provider: "company-alias",
			baseUrl,
			...(override === undefined ? {} : { compat: { supportsMessageThreads: override } }),
		};
		const bodies: unknown[] = [],
			messages: Message[] = [{ role: "user", content: "first", timestamp: 1 }];
		const options = {
			apiKey: "test",
			sessionId: `endpoint-${baseUrl}-${override}`,
			fetch: async (_url: unknown, init?: RequestInit) => {
				bodies.push(JSON.parse(String(init?.body)));
				return answer();
			},
		};
		try {
			messages.push(await stream(selected, normalizeContext({ messages }), options).result());
			messages.push({ role: "user", content: "next", timestamp: 2 });
			await stream(selected, normalizeContext({ messages }), options).result();
			if (enabled) {
				expect(bodies[0]).toMatchObject({ thread: { type: "create" } });
				expect(bodies[1]).toMatchObject({ thread: { type: "continue", previous_message_id: "response-1" } });
			} else for (const body of bodies) expect(body).not.toHaveProperty("thread");
		} finally {
			cleanupSessionResources(options.sessionId);
		}
	}
});

it("retries an unsupported thread as a full request and disables continuation for that session", async () => {
	const selected: Model<"anthropic-messages"> = {
		...model,
		id: "served-model",
		compat: { supportsMessageThreads: true },
	};
	const bodies: unknown[] = [];
	const options = {
		apiKey: "test",
		sessionId: "unsupported-thread",
		fetch: async (_url: unknown, init?: RequestInit) => {
			bodies.push(JSON.parse(String(init?.body)));
			return bodies.length === 1
				? Response.json({ error: { type: "invalid_request_error", message: "thread: unsupported" } }, { status: 400 })
				: answer();
		},
	};
	try {
		const result = await stream(selected, context, options).result();
		expect(result.stopReason).toBe("stop");
		expect(result.diagnostics?.[0]?.type).toBe("anthropic_thread_fallback");
		await stream(selected, context, options).result();
		expect(bodies).toHaveLength(3);
		expect(bodies[1]).not.toHaveProperty("thread");
		expect(bodies[2]).not.toHaveProperty("thread");
	} finally {
		cleanupSessionResources(options.sessionId);
	}
});

it.each(["transport", "unrelated code", "malformed code", "cancelled"] as const)(
	"a %s thread failure does not send a replacement request",
	async (kind) => {
		const controller = new AbortController(),
			client = new Anthropic({ apiKey: "test", fetch: async () => answer() }),
			sessionId = `no-thread-retry-${kind}`;
		const failure =
			kind === "transport"
				? new Error("The transport closed")
				: new Anthropic.BadRequestError(
						400,
						{
							error: {
								message: "The request was rejected",
								details: {
									error_code:
										kind === "malformed code" ? 42 : kind === "cancelled" ? "thread_not_found" : "invalid_argument",
								},
							},
						},
						undefined,
						new Headers(),
					);
		const request = vi.spyOn(client.beta.messages, "create").mockImplementationOnce(() => {
			if (kind === "cancelled") controller.abort(new Error("Request cancelled"));
			throw failure;
		});
		try {
			const result = await stream({ ...model, compat: { supportsMessageThreads: true } }, context, {
				client,
				sessionId,
				signal: controller.signal,
				maxRetries: 0,
			}).result();
			expect(result.stopReason).toBe(kind === "cancelled" ? "aborted" : "error");
			expect(request).toHaveBeenCalledTimes(1);
			expect(result.diagnostics).toBeUndefined();
		} finally {
			request.mockRestore();
			cleanupSessionResources(sessionId);
		}
	},
);

it("thread checkpoints evict the oldest session while preserving a recently updated continuation", async () => {
	const selected = { ...model, id: "served-model" };
	const reply = await stream(selected, context, { apiKey: "test", fetch: async () => answer() }).result();
	expect(reply.stopReason).toBe("stop");
	const full: MessageCreateParamsStreaming = {
		model: selected.id,
		max_tokens: 10,
		stream: true,
		messages: [{ role: "user", content: "hello" }],
	};
	const next: MessageCreateParamsStreaming = {
		...full,
		messages: [
			...full.messages,
			{ role: "assistant", content: [{ type: "text", text: "answer" }] },
			{ role: "user", content: "next" },
		],
	};
	const sessions = Array.from({ length: 10001 }, (_, index) => `bounded-thread-${index}`);
	const remember = (session: string) => recordAnthropicThread({ session, body: full }, selected, full, reply, false);
	try {
		for (const session of sessions.slice(0, 10000)) remember(session);
		remember("bounded-thread-0");
		remember("bounded-thread-10000");
		for (const index of [0, 2, 10000])
			expect(prepareAnthropicThread(`bounded-thread-${index}`, selected, next)?.body).toMatchObject({
				thread: { type: "continue", previous_message_id: "response-1" },
				messages: [{ role: "user", content: "next" }],
			});
		expect(prepareAnthropicThread("bounded-thread-1", selected, next)?.body).toEqual({
			...next,
			thread: { type: "create" },
		});
	} finally {
		for (const session of sessions) cleanupSessionResources(session);
	}
});

it("retains local definitions referenced by non-strict tools", async () => {
	let payload: unknown;
	const parameters = Type.Object({ setting: Type.Ref("#/$defs/setting") }, { $defs: { setting: Type.String() } });
	await stream(
		model,
		normalizeContext({
			messages: [{ role: "user", content: "check", timestamp: 1 }],
			tools: [{ name: "check", description: "Check", parameters }],
		}),
		{
			apiKey: "test",
			onPayload(body) {
				payload = body;
			},
			fetch: async () => answer(),
		},
	).result();
	expect(payload).toMatchObject({
		tools: [
			{
				input_schema: {
					$defs: { setting: { type: "string" } },
					properties: { setting: { $ref: "#/$defs/setting" } },
				},
			},
		],
	});
});
it.each([false, true, Type.Number(), undefined])("retains the non-strict extra-argument policy %j", async (policy) => {
	let payload: unknown;
	const parameters = Type.Object(
		{ value: Type.String() },
		policy === undefined ? {} : { additionalProperties: policy },
	);
	const result = await stream(
		model,
		normalizeContext({
			messages: [{ role: "user", content: "check the tool", timestamp: 1 }],
			tools: [{ name: "check", description: "Check the value", parameters }],
		}),
		{
			apiKey: "test",
			onPayload(body) {
				payload = body;
			},
			fetch: async () => answer(),
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(payload).toMatchObject({
		tools: [{ input_schema: { type: "object", properties: { value: { type: "string" } }, required: ["value"] } }],
	});
	if (policy === undefined) expect(payload).not.toHaveProperty("tools.0.input_schema.additionalProperties");
	else expect(payload).toHaveProperty("tools.0.input_schema.additionalProperties", policy);
});
function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: 2,
		stopReason: "toolUse",
		content,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

describe("Anthropic messages", () => {
	it("reads CR and LF event lines when UTF-8 bytes arrive separately", async () => {
		const events = [
			start,
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "héllo 🌍" } },
			{ type: "content_block_stop", index: 0 },
			stop,
			end,
		];
		const text = await response(events).text();
		for (const newline of ["\r", "\n"]) {
			const bytes = new TextEncoder().encode(text.replaceAll("\n", newline));
			const result = await stream(model, context, {
				apiKey: "fixture",
				fetch: async () =>
					new Response(
						new ReadableStream({
							start(controller) {
								for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
								controller.close();
							},
						}),
						{ headers: { "content-type": "text/event-stream" } },
					),
			}).result();
			expect(result.stopReason, JSON.stringify(newline)).toBe("stop");
			expect(result.content).toEqual([{ type: "text", text: "héllo 🌍" }]);
			expect(result.usage.input).toBe(100);
		}
	});

	it("isolates the deferred tool placeholder between requests", async () => {
		const descriptions: string[] = [];
		let retained: Record<"description", unknown> | undefined;
		let original = "";
		try {
			for (let index = 0; index < 2; index++) {
				const result = await stream(
					{ ...model, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } },
					normalizeContext({ messages: context.messages, tools: [tool] }),
					{
						apiKey: "fixture",
						fetch: async () => answer(),
						onPayload(payload) {
							if (
								typeof payload !== "object" ||
								payload === null ||
								!("tools" in payload) ||
								!Array.isArray(payload.tools)
							)
								throw new Error("Expected tool definitions");
							const placeholder: unknown = payload.tools.at(-1);
							if (
								typeof placeholder !== "object" ||
								placeholder === null ||
								!("description" in placeholder) ||
								typeof placeholder.description !== "string"
							)
								throw new Error("Expected a tool description");
							descriptions.push(placeholder.description);
							if (index === 0) {
								retained = placeholder;
								original = placeholder.description;
								placeholder.description = "Changed by the application";
							}
						},
					},
				).result();
				expect(result.stopReason).toBe("stop");
			}
			expect(descriptions).toEqual([
				"Reserved placeholder. Never available. Never call this.",
				"Reserved placeholder. Never available. Never call this.",
			]);
		} finally {
			if (retained) retained.description = original;
		}
	});

	it("streams tool arguments without exposing private parser state", async () => {
		const frames = await Promise.all(
			[
				start,
				{
					type: "content_block_start",
					index: 0,
					content_block: { type: "tool_use", id: "a", name: "read", input: {} },
				},
				{ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"path":"a"}' } },
				{ type: "content_block_stop", index: 0 },
				{ ...stop, delta: { stop_reason: "tool_use" } },
				end,
			].map((event) => response([event]).text()),
		);
		let at = 0;
		const events = stream(model, context, {
			apiKey: "test",
			fetch: async () =>
				new Response(
					new ReadableStream({
						async pull(controller) {
							await new Promise<void>((resolve) => setImmediate(resolve));
							if (at === frames.length) controller.close();
							else controller.enqueue(new TextEncoder().encode(frames[at++]));
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		});
		const snapshots: unknown[] = [];
		for await (const event of events)
			if (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end")
				snapshots.push(structuredClone(event.partial.content[0]));
		expect(snapshots).toEqual([
			{ type: "toolCall", id: "a", name: "read", arguments: {} },
			{ type: "toolCall", id: "a", name: "read", arguments: { path: "a" } },
			{ type: "toolCall", id: "a", name: "read", arguments: { path: "a" } },
		]);
		expect((await events.result()).content).toEqual([
			{ type: "toolCall", id: "a", name: "read", arguments: { path: "a" } },
		]);
	});
	it("keeps the selected request timeout when the payload callback changes options", async () => {
		const client = new Anthropic({ apiKey: "test", fetch: async () => answer() });
		const request = vi.spyOn(client.beta.messages, "create");
		try {
			const options: AnthropicOptions = {
				client,
				timeoutMs: 1000,
				onPayload() {
					options.timeoutMs = 2000;
				},
			};
			const result = await stream(model, context, options).result();
			expect(result.stopReason).toBe("stop");
			expect(request.mock.calls[0]?.[1]?.timeout).toBe(1000);
		} finally {
			request.mockRestore();
		}
	});
	it("streams signed and redacted thinking, finalizes arguments and attributes fallback costs", async () => {
		const events = stream(
			{
				...model,
				compat: {
					allowedFallbackModels: [
						{
							provider: "anthropic",
							model: "served-model",
							cost: { input: 3, output: 9, cacheRead: 1, cacheWrite: 5 },
						},
					],
				},
			},
			context,
			{
				apiKey: "test",
				fetch: async () =>
					response([
						start,
						{
							type: "content_block_start",
							index: 0,
							content_block: { type: "thinking", thinking: "initial", signature: "signed" },
						},
						{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: " more" } },
						{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: ":more" } },
						{ type: "content_block_stop", index: 0 },
						{ type: "content_block_start", index: 1, content_block: { type: "redacted_thinking", data: "opaque" } },
						{ type: "content_block_stop", index: 1 },
						{
							type: "content_block_start",
							index: 2,
							content_block: { type: "tool_use", id: "call-1", name: "read", input: {} },
						},
						{ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":' } },
						{ type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '"a"}' } },
						{ type: "content_block_stop", index: 2 },
						{
							...stop,
							delta: { stop_reason: "tool_use" },
							input_transformations: [{ type: "thinking_dropped", path: "one", reason: "prefix_binding_mismatch" }],
						},
						end,
					]),
			},
		);
		const kinds: string[] = [];
		for await (const event of events) kinds.push(event.type);
		const result = await events.result();
		expect(kinds).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"thinking_start",
			"thinking_end",
			"toolcall_start",
			"toolcall_delta",
			"toolcall_delta",
			"toolcall_end",
			"done",
		]);
		expect(result).toMatchObject({
			stopReason: "toolUse",
			responseId: "response-1",
			responseModel: "served-model",
			content: [
				{ type: "thinking", thinking: "initial more", thinkingSignature: "signed:more" },
				{ type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: "opaque", redacted: true },
				{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a" } },
			],
			usage: {
				input: 100,
				output: 20,
				cacheRead: 30,
				cacheWrite: 20,
				cacheWrite1h: 10,
				reasoning: 5,
				totalTokens: 170,
			},
			diagnostics: [
				{
					type: "anthropic_input_transformations",
					details: { transformations: [{ type: "thinking_dropped", path: "one", reason: "prefix_binding_mismatch" }] },
				},
			],
		});
		expect(result.usage.cost.total).toBeCloseTo(0.00062, 12);
	});
	it("reconstructs historical effort markers and appends the current effort", async () => {
		let body = "";
		const selected = {
			...model,
			compat: { forceAdaptiveThinking: true, supportsMidConvoEffort: true },
			thinkingLevelMap: { off: null, high: "xhigh" },
		} satisfies Model<"anthropic-messages">;
		const prior = { ...assistant([{ type: "text", text: "prior" }]), providerThinkingLevel: "low" };
		const result = await streamSimple(
			selected,
			normalizeContext({ messages: [...context.messages, prior, { role: "user", content: "again", timestamp: 3 }] }),
			{
				apiKey: "test",
				reasoning: "high",
				temperature: 0.7,
				fetch: async (_url, init) => {
					body = String(init?.body);
					return answer();
				},
			},
		).result();
		expect(result.providerThinkingLevel).toBe("xhigh");
		expect(JSON.parse(body)).toMatchObject({
			output_config: { effort: "low" },
			thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
			messages: [
				{ role: "user" },
				{ role: "system", content: [], output_config: { effort: "low" } },
				{ role: "assistant" },
				{ role: "user" },
				{ role: "system", content: [], output_config: { effort: "xhigh" } },
			],
		});
		expect(JSON.parse(body).temperature).toBeUndefined();
	});
	it("reserves answer room for budget-based thinking", async () => {
		let body = "";
		const result = await streamSimple(model, context, {
			apiKey: "test",
			reasoning: "high",
			maxTokens: 2000,
			thinkingBudgets: { high: 6000 },
			fetch: async (_url, init) => {
				body = String(init?.body);
				return answer();
			},
		}).result();
		expect(result.content).toEqual([{ type: "text", text: "answer" }]);
		expect(JSON.parse(body)).toMatchObject({
			max_tokens: 5000,
			thinking: { type: "enabled", budget_tokens: 3976, display: "summarized" },
		});
	});
	it("keeps tool results adjacent while moving error images and system updates to valid positions", async () => {
		let body = "";
		const transcript = normalizeContext({
			systemPrompt: "rules",
			tools: [tool],
			messages: [
				...context.messages,
				assistant([{ type: "toolCall", id: "a", name: "read", arguments: {} }]),
				{
					role: "system",
					content: "later",
					toolsAdded: [{ ...tool, name: "write" }],
					toolsRemoved: [tool],
					timestamp: 3,
				},
				{
					role: "toolResult",
					toolCallId: "a",
					toolName: "read",
					isError: true,
					content: [
						{ type: "text", text: "failed" },
						{ type: "image", data: "AA==", mimeType: "image/png" },
					],
					timestamp: 4,
				},
			],
		});
		const result = await stream(
			{ ...model, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } },
			transcript,
			{
				apiKey: "test",
				cacheRetention: "none",
				fetch: async (_url, init) => {
					body = String(init?.body);
					return answer();
				},
			},
		).result();
		expect(result.stopReason).toBe("stop");
		const payload = JSON.parse(body);
		expect(payload.tools.map((tool: { name: string }) => tool.name)).toEqual(["read", "__ark_deferred_placeholder__"]);
		expect(payload.messages.map((message: { role: string }) => message.role)).toEqual([
			"user",
			"assistant",
			"user",
			"system",
		]);
		expect(payload.messages[2].content.map((block: { type: string }) => block.type)).toEqual([
			"tool_result",
			"text",
			"image",
		]);
		expect(payload.messages[2].content[0]).toMatchObject({
			is_error: true,
			content: "failed\n(image attached after the tool results)",
		});
		expect(payload.messages[3].content.map((block: { type: string }) => block.type)).toEqual([
			"text",
			"tool_removal",
			"tool_addition",
		]);
	});
	it("downgrades only preferred strict tools after a specific HTTP rejection", async () => {
		const payloads: Array<{ stream: boolean; tools: Array<{ strict?: boolean; input_schema: unknown }> }> = [];
		const transcript = normalizeContext({
			messages: context.messages,
			tools: [tool, { ...tool, name: "required", constrainedSampling: { type: "json_schema", strict: "require" } }],
		});
		const original = JSON.stringify(transcript);
		const result = await stream({ ...model, compat: { supportsStrictTools: true } }, transcript, {
			apiKey: "test",
			maxRetries: 0,
			onPayload: (body) => ({ ...(body as object), stream: false }),
			fetch: async (_url, init) => {
				payloads.push(JSON.parse(String(init?.body)));
				return payloads.length === 1
					? Response.json(
							{ type: "error", error: { type: "invalid_request_error", message: "The compiled grammar is too large" } },
							{ status: 400 },
						)
					: answer();
			},
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(payloads.map((body) => body.stream)).toEqual([true, true]);
		expect(payloads.map((body) => body.tools.map((tool) => tool.strict))).toEqual([
			[true, true],
			[undefined, true],
		]);
		expect(payloads[1].tools[0].input_schema).toEqual({
			type: "object",
			properties: { path: { type: "string" }, extra: { type: "number" } },
			required: ["path"],
		});
		expect(result.diagnostics?.[0]).toMatchObject({
			type: "anthropic_strict_tools_fallback",
			details: { reason: "strict_tool_limits_exceeded" },
		});
		expect(JSON.stringify(transcript)).toBe(original);
	});
	it.each(["remembered-limit", undefined])(
		"retains strict-tool fallback only for a session (%s)",
		async (sessionId) => {
			const strict: Array<boolean | undefined> = [];
			const options: AnthropicOptions = {
				apiKey: "test",
				maxRetries: 0,
				sessionId,
				fetch: async (_url, init) => {
					const body = JSON.parse(String(init?.body));
					strict.push(body.tools[0].strict);
					return strict.length === 1
						? Response.json(
								{ type: "error", error: { type: "invalid_request_error", message: "Too many strict tools (25)" } },
								{ status: 400 },
							)
						: answer();
				},
			};
			const selected = { ...model, compat: { supportsStrictTools: true } };
			const transcript = normalizeContext({ messages: context.messages, tools: [tool] });
			try {
				for (let index = 0; index < 2; index++)
					expect((await stream(selected, transcript, options).result()).stopReason).toBe("stop");
				cleanupSessionResources(sessionId);
				expect((await stream(selected, transcript, options).result()).stopReason).toBe("stop");
				expect(strict).toEqual([true, undefined, sessionId === undefined ? true : undefined, true]);
			} finally {
				cleanupSessionResources(sessionId);
			}
		},
	);
	it("keeps required constraints and never retries after an SSE rejection", async () => {
		for (const [strict, sse] of [
			["require", false],
			["prefer", true],
		] as const) {
			let requests = 0;
			const result = await stream(
				{ ...model, compat: { supportsStrictTools: true } },
				normalizeContext({
					messages: context.messages,
					tools: [{ ...tool, constrainedSampling: { type: "json_schema", strict } }],
				}),
				{
					apiKey: "test",
					maxRetries: 0,
					fetch: async () => {
						requests++;
						return sse
							? new Response('event: error\ndata: {"error":{"message":"The compiled grammar is too large"}}\n\n', {
									headers: { "content-type": "text/event-stream" },
								})
							: Response.json(
									{
										type: "error",
										error: { type: "invalid_request_error", message: "The compiled grammar is too large" },
									},
									{ status: 400 },
								);
					},
				},
			).result();
			expect(result).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringContaining("The compiled grammar is too large"),
			});
			expect(requests).toBe(1);
		}
	});
	it("repairs malformed SSE and final JSON arguments without repairing incomplete calls", async () => {
		const wire =
			'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"path\\":\\"A\\H\\"}"}}\n\n';
		const initial = response([
			start,
			{ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "a", name: "read", input: {} } },
		]);
		const body =
			(await initial.text()) +
			wire +
			(await response([
				{ type: "content_block_stop", index: 0 },
				{ ...stop, delta: { stop_reason: "tool_use" } },
				end,
			]).text());
		const result = await stream(model, context, {
			apiKey: "test",
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
		}).result();
		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toEqual([{ type: "toolCall", id: "a", name: "read", arguments: { path: "A\\H" } }]);
	});
	it("retains partial output and usage when the connection closes before message_stop", async () => {
		const result = await stream(model, context, {
			apiKey: "test",
			fetch: async () =>
				response([
					start,
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "partial" } },
					stop,
				]),
		}).result();
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "Anthropic stream ended before message_stop",
			content: [{ type: "text", text: "partial" }],
			usage: { input: 100, output: 20 },
		});
	});
	it("preserves refusal explanations and rejects unsupported fallback after output", async () => {
		const refusal = await stream(model, context, {
			apiKey: "test",
			fetch: async () =>
				response([
					start,
					{
						...stop,
						delta: { stop_reason: "refusal", stop_details: { type: "refusal", explanation: "Request declined" } },
					},
					end,
				]),
		}).result();
		expect(refusal).toMatchObject({ stopReason: "error", rawStopReason: "refusal", errorMessage: "Request declined" });
		const fallback = await stream(model, context, {
			apiKey: "test",
			fetch: async () =>
				response([
					start,
					{ type: "content_block_start", index: 0, content_block: { type: "text", text: "partial" } },
					{ type: "content_block_start", index: 1, content_block: { type: "fallback" } },
				]),
		}).result();
		expect(fallback).toMatchObject({
			stopReason: "error",
			errorMessage: "Anthropic performed an unsupported mid-output model fallback",
			content: [{ type: "text", text: "partial" }],
		});
	});
});

it("keeps pending system changes after users when an empty assistant is dropped", async () => {
	let body = "";
	const result = await stream(
		{ ...model, compat: { supportsMidConvoSystemMessages: true } },
		normalizeContext({
			messages: [
				...context.messages,
				{ role: "system", content: "updated rules", timestamp: 2 },
				assistant([{ type: "text", text: "  " }]),
				{ role: "user", content: "next question", timestamp: 3 },
			],
		}),
		{
			apiKey: "offline",
			cacheRetention: "none",
			fetch: async (_url, init) => {
				body = String(init?.body);
				return answer();
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(JSON.parse(body).messages.map((message: { role: string }) => message.role)).toEqual([
		"user",
		"user",
		"system",
	]);
});
it("uses billed accounting on Anthropic-compatible OpenRouter streams", async () => {
	const result = await stream({ ...model, provider: "openrouter" }, context, {
		apiKey: "offline",
		fetch: async () =>
			response([
				start,
				{
					...stop,
					usage: { ...stop.usage, cost: 0.12, is_byok: true, cost_details: { upstream_inference_cost: 0.38 } },
				},
				end,
			]),
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(result.usage.cost.total).toBe(0.5);
	expect(result.usage.cost.totalFromProvider).toBe(true);
});

it("keeps the latest OpenRouter accounting when a stop delta omits usage", async () => {
	const result = await stream({ ...model, provider: "openrouter" }, context, {
		apiKey: "offline",
		fetch: async () =>
			response([
				start,
				{ ...stop, delta: {}, usage: { ...stop.usage, cost: 0.12, is_byok: false } },
				{ type: "message_delta", delta: { stop_reason: "end_turn" } },
				end,
			]),
	}).result();
	expect(result).toMatchObject({
		stopReason: "stop",
		usage: { cost: { total: 0.12, totalFromProvider: true } },
	});
});

it("does not enable budget thinking when the model output limit cannot fit its minimum", async () => {
	let body: Record<string, unknown> = {};
	await streamSimple({ ...model, maxTokens: 1000 }, context, {
		apiKey: "offline",
		reasoning: "minimal",
		fetch: async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return answer();
		},
	}).result();
	expect(body.max_tokens).toBeLessThanOrEqual(1000);
	expect(body.thinking).toEqual({ type: "disabled" });
});

it("retains the existing Anthropic protocol and compatible temperature forwarding after SDK upgrades", async () => {
	let headers: Headers | undefined;
	let body: Record<string, unknown> = {};
	const result = await stream(model, context, {
		apiKey: "test",
		temperature: 0.7,
		fetch: async (_url, init) => {
			headers = new Headers(init?.headers);
			body = JSON.parse(String(init?.body));
			return answer();
		},
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(headers?.get("anthropic-version")).toBe("2023-06-01");
	expect(body.temperature).toBe(0.7);
});
