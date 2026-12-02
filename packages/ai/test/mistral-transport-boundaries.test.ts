import { setImmediate } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { stream, streamSimple } from "../src/api/mistral/conversations.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { AssistantMessage, FetchFunction, Model, ToolResultMessage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"mistral-conversations"> = {
	id: "transport-boundary",
	name: "Transport boundary",
	api: "mistral-conversations",
	provider: "mistral",
	baseUrl: "https://transport.invalid/proxy/",
	reasoning: false,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] });
const answer = 'data: {"choices":[{"finish_reason":"stop","delta":{"content":"ready"}}]}\n\n';

test.each([
	{ status: 200, retryAfter: "0", maxRetries: 1, expectedStatuses: [429, 200], stopReason: "stop" },
	{ status: 503, retryAfter: "0", maxRetries: 1, expectedStatuses: [429, 503], stopReason: "error" },
	{ status: 200, retryAfter: "10", maxRetries: 1, expectedStatuses: [429], stopReason: "error" },
	{ status: 200, retryAfter: "0", maxRetries: 0, expectedStatuses: [429], stopReason: "error" },
])(
	"Mistral observes $expectedStatuses with Retry-After $retryAfter and $maxRetries retries",
	async ({ status, retryAfter, maxRetries, expectedStatuses, stopReason }) => {
		const fetch = vi
			.fn<FetchFunction>()
			.mockResolvedValueOnce(new Response("Busy", { status: 429, headers: { "retry-after": retryAfter } }))
			.mockResolvedValueOnce(new Response(answer, { status, headers: { "x-reply": "live", "retry-after": "0" } }));
		const onResponse = vi.fn();
		const result = await stream(model, context, {
			apiKey: "offline",
			maxRetries,
			maxRetryDelayMs: 1,
			fetch,
			onResponse,
		}).result();
		expect(result.stopReason).toBe(stopReason);
		expect(fetch).toHaveBeenCalledTimes(expectedStatuses.length);
		expect(onResponse.mock.calls.map(([response]) => response.status)).toEqual(expectedStatuses);
		expect(onResponse.mock.calls[0]?.[0].headers).toMatchObject({ "retry-after": retryAfter });
		if (expectedStatuses.length > 1) expect(onResponse.mock.calls[1]?.[0].headers).toMatchObject({ "x-reply": "live" });
	},
);

test("a custom transport rejection preserves its provider status and body", async () => {
	const failure = Object.assign(new Error("Gateway request failed"), {
		statusCode: 502,
		body: "  Upstream unavailable  ",
	});
	const fetch = vi.fn<FetchFunction>().mockRejectedValue(failure);
	const onResponse = vi.fn();
	const result = await stream(model, context, { apiKey: "offline", maxRetries: 1, fetch, onResponse }).result();

	expect(result).toMatchObject({
		stopReason: "error",
		content: [],
		errorMessage: "Mistral API error (502): Upstream unavailable",
	});
	expect(fetch).toHaveBeenCalledOnce();
	expect(onResponse).not.toHaveBeenCalled();
});

test("a rejected response observer cancels the body without retrying", async () => {
	const failure = Object.assign(new Error("Response observer failed"), {
		status: 503,
		headers: new Headers({ "retry-after": "0" }),
	});
	const cancel = vi.fn();
	const fetch = vi.fn(async () => new Response(new ReadableStream({ cancel })));
	const onResponse = vi.fn().mockRejectedValue(failure);
	const response = stream(model, context, { apiKey: "offline", maxRetries: 1, fetch, onResponse });
	const events: string[] = [];
	for await (const event of response) events.push(event.type);

	expect(await response.result()).toMatchObject({
		stopReason: "error",
		content: [],
		errorMessage: failure.message,
	});
	expect(events).toEqual(["error"]);
	expect(onResponse).toHaveBeenCalledOnce();
	expect(fetch).toHaveBeenCalledOnce();
	expect(cancel).toHaveBeenCalledOnce();
});

test("a late response with a failing body cleanup preserves caller cancellation", async () => {
	const caller = new AbortController();
	const reason = new Error("Caller stopped waiting for headers");
	const cancel = vi.fn().mockRejectedValue(new Error("Transport cleanup failed"));
	const onProviderStreamEvent = vi.fn();
	const result = await stream(model, context, {
		apiKey: "offline",
		signal: caller.signal,
		fetch: async () => {
			caller.abort(reason);
			return new Response(new ReadableStream({ cancel }));
		},
		onProviderStreamEvent,
	}).result();

	expect(result).toMatchObject({ stopReason: "aborted", content: [], errorMessage: reason.message });
	expect(cancel).toHaveBeenCalledOnce();
	expect(onProviderStreamEvent).not.toHaveBeenCalled();
});

test.each([false, true])("Mistral times out a stalled SSE body with caller signal %s", async (withCaller) => {
	const caller = new AbortController();
	const cancel = vi.fn();
	let wire: AbortSignal | null | undefined;
	let close = () => {};
	const pending = stream(model, context, {
		apiKey: "offline",
		timeoutMs: 20,
		signal: withCaller ? caller.signal : undefined,
		fetch: async (_url, init) => {
			wire = init?.signal;
			return new Response(
				new ReadableStream({
					start(controller) {
						controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'));
						close = () => controller.close();
					},
					cancel,
				}),
			);
		},
	}).result();
	const fallback = setTimeout(() => close(), 150);
	try {
		expect(await pending).toMatchObject({
			stopReason: "error",
			content: [{ type: "text", text: "partial" }],
			errorMessage: "Mistral response body timed out after 20ms",
		});
		expect(cancel).toHaveBeenCalledOnce();
		expect(wire?.aborted).toBe(true);
		expect(caller.signal.aborted).toBe(false);
	} finally {
		clearTimeout(fallback);
	}
});

test.each(["data:\n\n", "data: \t \r\n\r\n", "event: keepalive\n\n"])(
	"an empty SSE payload %j does not reach the raw-event callback",
	async (prefix) => {
		const observed: unknown[] = [];
		const result = await stream(model, context, {
			apiKey: "offline",
			fetch: async () => new Response(prefix + answer),
			onProviderStreamEvent: (event) => {
				observed.push(event);
			},
		}).result();
		expect(result).toMatchObject({ content: [{ type: "text", text: "ready" }], stopReason: "stop" });
		expect(observed).toEqual([{ choices: [{ finish_reason: "stop", delta: { content: "ready" } }] }]);
	},
);

test.each([
	["Busy", "Busy"],
	["", "Request failed with status 503"],
])("an empty HTTP error body retains its status and fallback message %j", async (statusText, message) => {
	const result = await stream(model, context, {
		apiKey: "offline",
		fetch: async () => new Response(" \n\t", { status: 503, statusText }),
	}).result();
	expect(result).toMatchObject({
		content: [],
		stopReason: "error",
		errorMessage: `Mistral API error (503): ${message}`,
	});
});

test.each([": keepalive", "data: [DONE]"])("an unterminated %j trailer leaves one complete answer", async (trailer) => {
	const response = stream(model, context, {
		apiKey: "offline",
		fetch: async () => new Response(answer + trailer),
	});
	const events: string[] = [];
	for await (const event of response) events.push(event.type);
	expect(await response.result()).toMatchObject({ content: [{ type: "text", text: "ready" }], stopReason: "stop" });
	expect(events).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
});

test("the default fetch sends the request through the model's base path", async () => {
	const request = vi.fn(async (_url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
		expect(init?.method).toBe("POST");
		expect(new Headers(init?.headers).get("authorization")).toBe("Bearer offline");
		return new Response(answer);
	});
	vi.stubGlobal("fetch", request);
	try {
		const result = await stream(model, context, { apiKey: "offline" }).result();
		expect(result).toMatchObject({ content: [{ type: "text", text: "ready" }], stopReason: "stop" });
		expect(request).toHaveBeenCalledOnce();
		expect(String(request.mock.calls[0]![0])).toBe("https://transport.invalid/proxy/v1/chat/completions");
	} finally {
		vi.unstubAllGlobals();
	}
});

test.each([
	['"unknown"', 0],
	["1e400", 0],
	["-3", 0],
	["999", 10],
])("reported cached tokens %s stay within the prompt token count", async (cached, expected) => {
	const data = `data: {"usage":{"prompt_tokens":10,"completion_tokens":2,"num_cached_tokens":${cached}},"choices":[{"finish_reason":"stop","delta":{"content":"ready"}}]}\n\n`;
	const result = await stream(model, context, { apiKey: "offline", fetch: async () => new Response(data) }).result();
	expect(result).toMatchObject({
		stopReason: "stop",
		usage: { input: 10 - expected, output: 2, cacheRead: expected, cacheWrite: 0, totalTokens: 12 },
	});
});

test.each([false, true])(
	"a rejected raw-event observer emits one terminal error with caller signal %s",
	async (withSignal) => {
		const seen: string[] = [],
			events: string[] = [],
			failure = new Error("Observer failed");
		const response = stream(model, context, {
			apiKey: "offline",
			signal: withSignal ? new AbortController().signal : undefined,
			fetch: async () =>
				new Response(
					'data: {"id":"first","choices":[{"delta":{"content":"retained"}}]}\n\n' +
						'data: {"id":"next","choices":[{"finish_reason":"stop","delta":{"content":"discarded"}}]}\n\n',
				),
			onProviderStreamEvent: async (event) => {
				if (typeof event !== "object" || event === null || !("id" in event) || typeof event.id !== "string")
					throw new Error("Expected a provider response id");
				seen.push(event.id);
				if (event.id === "next") throw failure;
			},
		});
		for await (const event of response) events.push(event.type);
		expect(seen).toEqual(["first", "next"]);
		expect(events).toEqual(["start", "text_start", "text_delta", "error"]);
		expect(await response.result()).toMatchObject({
			responseId: "first",
			content: [{ type: "text", text: "retained" }],
			stopReason: "error",
			errorMessage: failure.message,
		});
	},
);

test.each([
	{ name: "stream", send: stream, cause: "caller cancellation" },
	{ name: "streamSimple", send: streamSimple, cause: "caller cancellation" },
	{ name: "stream", send: stream, cause: "HTTP timeout" },
])("$name settles on $cause during a pending Mistral raw-event observer", async ({ send, cause }) => {
	const caller = new AbortController();
	const reason = new Error("Caller stopped waiting for the observer");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const expired = Promise.withResolvers<void>();
	const timeoutMs = cause === "HTTP timeout" ? 100 : undefined;
	const cancel = vi.fn();
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(
				new TextEncoder().encode(
					'data: {"id":"first","choices":[{"delta":{"content":"retained"}}]}\n\n' +
						'data: {"id":"next","choices":[{"finish_reason":"stop","delta":{"content":"discarded"}}]}\n\ndata: [DONE]\n\n',
				),
			);
		},
		cancel,
	});
	const response = send(model, context, {
		apiKey: "offline",
		signal: timeoutMs === undefined ? caller.signal : undefined,
		timeoutMs,
		fetch: async (_url, init) => {
			if (timeoutMs !== undefined) init?.signal?.addEventListener("abort", () => expired.resolve(), { once: true });
			return new Response(body);
		},
		async onProviderStreamEvent(event) {
			if (typeof event !== "object" || event === null || !("id" in event) || event.id !== "next") return;
			entered.resolve();
			await release.promise;
		},
	});
	const types: string[] = [];
	const events = (async () => {
		for await (const event of response) types.push(event.type);
	})();
	let result: AssistantMessage | undefined;
	const terminal = response.result().then((message) => {
		result = message;
	});
	try {
		await entered.promise;
		if (timeoutMs === undefined) caller.abort(reason);
		else await expired.promise;
		await setImmediate();
		expect(result).toMatchObject({
			responseId: "first",
			content: [{ type: "text", text: "retained" }],
			stopReason: timeoutMs === undefined ? "aborted" : "error",
			errorMessage: timeoutMs === undefined ? reason.message : `Mistral response body timed out after ${timeoutMs}ms`,
		});
		expect(body.locked).toBe(false);
		expect(cancel).toHaveBeenCalledOnce();
	} finally {
		release.resolve();
		await Promise.all([terminal, events]);
	}
	expect(types).toEqual(["start", "text_start", "text_delta", "error"]);
});

test.each([
	// The first rehash of this ID also needs padding to reach nine characters.
	{ nativeId: "0000119e0", importedIds: ["0000.119e0"] },
	{ nativeId: "abc123456", importedIds: ["abc123456", "abc123456"] },
])(
	"Mistral replay keeps native IDs distinct from normalized foreign calls for $nativeId",
	async ({ nativeId, importedIds }) => {
		const turn = (id: string): [AssistantMessage, ToolResultMessage] => [
			fauxAssistantMessage({ type: "toolCall", id, name: "read", arguments: {} }, { stopReason: "toolUse" }),
			{ role: "toolResult", toolCallId: id, toolName: "read", content: [], isError: false, timestamp: 1 },
		];
		const [assistant, result] = turn(nativeId);
		const transcript = normalizeContext({
			messages: [
				...context.messages,
				...importedIds.flatMap(turn),
				{ ...assistant, api: model.api, provider: model.provider, model: model.id },
				result,
			],
		});
		const request = async () => {
			let wire: { messages: { tool_calls?: { id: string }[]; tool_call_id?: string }[] } | undefined;
			const outcome = await stream(model, transcript, {
				apiKey: "offline",
				fetch: async (_url, init) => {
					wire = JSON.parse(String(init?.body));
					return new Response(answer);
				},
			}).result();
			expect(outcome.stopReason).toBe("stop");
			if (!wire) throw new Error("Expected a replay request");
			return wire.messages;
		};
		const messages = await request();
		const callIds = messages.flatMap((message) => message.tool_calls?.map((toolCall) => toolCall.id) ?? []);
		expect(callIds).toHaveLength(importedIds.length + 1);
		expect(callIds.at(-1)).toBe(nativeId);
		expect(new Set(callIds).size).toBe(callIds.length);
		for (const id of callIds) expect(id).toMatch(/^[a-zA-Z0-9]{9}$/);
		expect(messages.flatMap((message) => (message.tool_call_id ? [message.tool_call_id] : []))).toEqual(callIds);
		expect(await request()).toEqual(messages);
	},
);

test.each([null, undefined])("Mistral replays imported assistant records with %s content", async (content) => {
	const archived = JSON.parse(
		JSON.stringify({
			messages: [
				...context.messages,
				{ ...fauxAssistantMessage([]), api: model.api, provider: model.provider, model: model.id, content },
			],
		}),
	);
	const fetch = vi.fn<FetchFunction>(async () => new Response(answer));
	const result = await stream(model, normalizeContext(archived), { apiKey: "offline", fetch }).result();
	expect(result.stopReason).toBe("stop");
	expect(fetch).toHaveBeenCalledOnce();
	expect(JSON.parse(String(fetch.mock.calls[0]?.[1]?.body)).messages).toEqual([{ role: "user", content: "hello" }]);
});

test("a replacement JSON-object response format is forwarded without a JSON schema", async () => {
	const result = await stream(model, context, {
		apiKey: "offline",
		onPayload: () => ({
			model: model.id,
			stream: true,
			messages: [{ role: "user", content: "Return a JSON object" }],
			responseFormat: { type: "json_object" },
		}),
		fetch: async (_url, init) => {
			const body: unknown = JSON.parse(String(init?.body));
			expect(body).toEqual({
				model: model.id,
				stream: true,
				messages: [{ role: "user", content: "Return a JSON object" }],
				response_format: { type: "json_object" },
			});
			return new Response(answer);
		},
	}).result();
	expect(result).toMatchObject({ content: [{ type: "text", text: "ready" }], stopReason: "stop" });
});
