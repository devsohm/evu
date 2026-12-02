import type { IncomingHttpHeaders } from "node:http";
import { getEventListeners } from "node:events";
import { zstdDecompressSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WebSocketServer } from "ws";
import {
	getOpenAICodexWebSocketDebugStats,
	type OpenAICodexResponsesOptions,
	resetOpenAICodexWebSocketDebugStats,
	stream,
	streamSimple,
} from "../src/api/openai/codex-responses.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { retryAssistantCall } from "../src/utils/retry.ts";

const model: Model<"openai-codex-responses"> = {
	id: "test-model",
	name: "Test",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://provider.invalid",
	reasoning: true,
	input: ["text"],
	contextWindow: 100_000,
	maxTokens: 1000,
	cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 1 },
};
const context = normalizeContext({
	systemPrompt: "Test instructions",
	messages: [{ role: "user", content: "first", timestamp: 1 }],
});
function token(account = "test-account"): string {
	return `a.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } }))}.b`;
}
function responseEvents(id = "response-1", serviceTier?: string): object[] {
	return [
		{ type: "response.created", response: { id } },
		{
			type: "response.output_item.done",
			output_index: 0,
			item: {
				type: "message",
				id: `message-${id}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "accepted", annotations: [] }],
			},
		},
		{
			type: "response.done",
			response: {
				id,
				status: "completed",
				end_turn: false,
				...(serviceTier === undefined ? {} : { service_tier: serviceTier }),
				usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14, input_tokens_details: { cached_tokens: 2 } },
			},
		},
	];
}
function sse(serviceTier?: string): Response {
	return new Response(
		responseEvents("response-1", serviceTier)
			.map((event) => `data: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}
async function serverTest(run: (url: string, server: WebSocketServer) => Promise<void>): Promise<void> {
	const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
	await new Promise<void>((resolve) => server.once("listening", resolve));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
	try {
		await run(`http://127.0.0.1:${address.port}`, server);
	} finally {
		cleanupSessionResources();
		for (const socket of server.clients) socket.terminate();
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	cleanupSessionResources();
	resetOpenAICodexWebSocketDebugStats();
});

it.each([-1, Number.NaN])("an unusable HTTP retry budget %s fails before sending a request", async (maxRetries) => {
	const fetch = vi.fn<typeof globalThis.fetch>(async () => sse());
	const result = await stream(model, context, { apiKey: token(), transport: "sse", maxRetries, fetch }).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toBe("Failed after retries");
	expect(result.content).toEqual([]);
	expect(fetch).not.toHaveBeenCalled();
});

it("a native compression failure sends complete uncompressed JSON and still finishes the response", async () => {
	const zlib = process.getBuiltinModule("node:zlib");
	vi.spyOn(zlib, "zstdCompressSync").mockImplementation(() => {
		throw new Error("Compression is unavailable");
	});
	const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
		expect(new Headers(init?.headers).get("content-encoding")).toBeNull();
		expect(typeof init?.body).toBe("string");
		expect(JSON.parse(String(init?.body))).toMatchObject({
			model: model.id,
			stream: true,
			input: [
				{ role: "developer", content: "Test instructions" },
				{ role: "user", content: [{ type: "input_text", text: "first" }] },
			],
		});
		return sse();
	});
	const result = await stream(model, context, { apiKey: token(), transport: "sse", fetch }).result();
	expect(result.stopReason).toBe("stop");
	expect(result.content).toMatchObject([{ type: "text", text: "accepted" }]);
	expect(fetch).toHaveBeenCalledOnce();
});

it("the SSE header deadline cancels a stalled HTTP request and removes its abort listener", async () => {
	const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
		const signal = init?.signal;
		if (!signal) throw new Error("Expected an HTTP deadline signal");
		return new Promise<Response>((_resolve, reject) => {
			const abort = () => reject(signal.reason);
			if (signal.aborted) abort();
			else signal.addEventListener("abort", abort, { once: true });
		});
	});
	const result = await stream(model, context, { apiKey: token(), transport: "sse", timeoutMs: 5, fetch }).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain("SSE response headers timed out after 5ms");
	expect(fetch).toHaveBeenCalledOnce();
});

it.each([
	{ status: "failed", reason: undefined, message: "An unknown error occurred" },
	{ status: "cancelled", reason: undefined, message: "An unknown error occurred" },
	{ status: "incomplete", reason: "content_filter", message: "Response incomplete: content_filter" },
	{ status: "incomplete", reason: undefined, message: "Response incomplete without a provider reason" },
])("an unsuccessful SSE terminal response stays an error: $status $reason", async ({ status, reason, message }) => {
	const result = await stream(model, context, {
		apiKey: token(),
		transport: "sse",
		fetch: async () =>
			new Response(
				`data: ${JSON.stringify({
					type: "response.completed",
					response: {
						id: "failed-answer",
						status,
						...(reason === undefined ? {} : { incomplete_details: { reason } }),
					},
				})}\n\n`,
			),
	}).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain(message);
});

it("a final non-retryable HTTP refusal preserves the provider's diagnostic", async () => {
	const fetch = vi.fn(
		async () =>
			new Response('{"error":{"message":"The model is unavailable","code":"missing_model"}}', { status: 404 }),
	);
	const result = await stream(model, context, { apiKey: token(), transport: "sse", maxRetries: 1, fetch }).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain("The model is unavailable");
	expect(fetch).toHaveBeenCalledOnce();
});

it.each(["payload", "response", "stream event"] as const)(
	"does not retry a rejected caller %s callback",
	async (callback) => {
		const fetch = vi.fn<typeof globalThis.fetch>(async () => sse()),
			fail = vi.fn(async () => {
				throw new Error("Caller stopped the request");
			});
		const result = await stream(model, context, {
			apiKey: token(),
			transport: "sse",
			maxRetries: 1,
			fetch,
			...(callback === "payload"
				? { onPayload: fail }
				: callback === "response"
					? { onResponse: fail }
					: { onProviderStreamEvent: fail }),
		}).result();
		expect(result).toMatchObject({ stopReason: "error", errorMessage: "Caller stopped the request" });
		expect(fail).toHaveBeenCalledOnce();
		expect(fetch).toHaveBeenCalledTimes(callback === "payload" ? 0 : 1);
	},
);

it("cache retention none omits the session identity while the default HTTP fetch remains usable", async () => {
	let sent: RequestInit | undefined;
	vi.stubGlobal(
		"fetch",
		vi.fn<typeof globalThis.fetch>(async (_url, init) => {
			sent = init;
			return sse();
		}),
	);
	const result = await stream(model, context, {
		apiKey: token(),
		transport: "sse",
		cacheRetention: "none",
		sessionId: "discard-this-cache-key",
	}).result();
	expect(result.stopReason).toBe("stop");
	const headers = new Headers(sent?.headers);
	expect(headers.has("session_id")).toBe(false);
	if (sent?.body === undefined || sent.body === null) throw new Error("The HTTP body was not sent");
	if (typeof sent.body !== "string" && !(sent.body instanceof Uint8Array))
		throw new Error("The HTTP body is neither JSON text nor compressed bytes");
	const json = typeof sent.body === "string" ? sent.body : zstdDecompressSync(sent.body).toString();
	expect(JSON.parse(json)).not.toHaveProperty("prompt_cache_key");
});

it("simple Codex requests clamp unsupported reasoning to off without forwarding an effort", async () => {
	let payload: unknown;
	const result = await streamSimple({ ...model, reasoning: false }, context, {
		apiKey: token(),
		reasoning: "low",
		transport: "sse",
		fetch: async () => sse(),
		onPayload(value) {
			payload = value;
		},
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(payload).not.toHaveProperty("reasoning");
});

it.each([
	["test-model", "priority", "default", 2],
	["gpt-5.5", "priority", "default", 2.5],
	["test-model", "flex", "default", 0.5],
	["test-model", undefined, "flex", 0.5],
	["test-model", undefined, "priority", 2],
	["test-model", "priority", "flex", 0.5],
	["test-model", undefined, undefined, 1],
] as const)(
	"prices %s requested=%s received=%s at the response's effective tier",
	async (id, serviceTier, received, factor) => {
		let payload: unknown;
		const result = await stream({ ...model, id }, context, {
			apiKey: token(),
			transport: "sse",
			serviceTier,
			onPayload(value) {
				payload = value;
			},
			fetch: async () => sse(received),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(result.usage).toMatchObject({ input: 8, output: 4, cacheRead: 2, cacheWrite: 0 });
		expect(result.usage.cost.input).toBeCloseTo(8e-6 * factor, 12);
		expect(result.usage.cost.output).toBeCloseTo(8e-6 * factor, 12);
		expect(result.usage.cost.cacheRead).toBeCloseTo(1e-6 * factor, 12);
		expect(result.usage.cost.cacheWrite).toBe(0);
		expect(result.usage.cost.total).toBeCloseTo(17e-6 * factor, 12);
		if (serviceTier) expect(payload).toHaveProperty("service_tier", serviceTier);
		else expect(payload).not.toHaveProperty("service_tier");
	},
);

it("forwards reasoning maps, declared tools and a payload replacement to the HTTP request", async () => {
	const transcript = normalizeContext({
		messages: [{ role: "user", content: "Run echo", timestamp: 1 }],
		tools: [
			{
				name: "echo",
				description: "Repeat a word",
				parameters: { type: "object", properties: { word: { type: "string" } } },
			},
		],
	});
	const variants: [
		Model<"openai-codex-responses">["thinkingLevelMap"],
		OpenAICodexResponsesOptions["reasoningEffort"],
		unknown,
	][] = [
		[undefined, "none", { effort: "none", summary: "auto" }],
		[{ off: null }, "none", undefined],
		[{ off: "minimal" }, "none", { effort: "minimal", summary: "auto" }],
		[{ high: "xhigh" }, "high", { effort: "xhigh", summary: "auto" }],
	];
	for (const [thinkingLevelMap, reasoningEffort, expected] of variants) {
		const result = await stream({ ...model, thinkingLevelMap }, transcript, {
			apiKey: token(),
			transport: "sse",
			reasoningEffort,
			onPayload(value) {
				expect(value).toHaveProperty("tools", [
					{
						type: "function",
						name: "echo",
						description: "Repeat a word",
						parameters: { type: "object", properties: { word: { type: "string" } } },
						strict: null,
					},
				]);
				if (expected === undefined) expect(value).not.toHaveProperty("reasoning");
				else expect(value).toHaveProperty("reasoning", expected);
				return { model: model.id, input: [], stream: true, marker: "replacement" };
			},
			fetch: async (_url, init) => {
				const body = init?.body;
				if (!(typeof body === "string" || body instanceof Uint8Array)) throw new Error("Missing request bytes");
				const json = typeof body === "string" ? body : zstdDecompressSync(body).toString();
				expect(JSON.parse(json)).toEqual({ model: model.id, input: [], stream: true, marker: "replacement" });
				return sse();
			},
		}).result();
		expect(result.stopReason, result.errorMessage).toBe("stop");
	}
});

it.each(["retry", "cancel"] as const)("handles a network failure during a Codex request: %s", async (scenario) => {
	const controller = new AbortController();
	let calls = 0;
	const waiting = Promise.withResolvers<void>();
	const result = stream(model, context, {
		apiKey: token(),
		transport: "sse",
		signal: controller.signal,
		maxRetries: 1,
		fetch: async () => {
			if (++calls === 1) {
				waiting.resolve();
				throw new TypeError("connection lost");
			}
			return sse();
		},
	}).result();
	await waiting.promise;
	if (scenario === "cancel") {
		await vi.waitFor(() => expect(getEventListeners(controller.signal, "abort").length).toBeGreaterThan(0));
		controller.abort();
	}
	expect((await result).stopReason).toBe(scenario === "retry" ? "stop" : "aborted");
	expect(calls).toBe(scenario === "retry" ? 2 : 1);
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("does not retry a pending transport after caller cancellation", async () => {
	const controller = new AbortController(),
		started = Promise.withResolvers<void>(),
		fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) => {
			const signal = init?.signal;
			if (!signal) throw new Error("Missing caller cancellation signal");
			return new Promise<Response>((_resolve, reject) => {
				signal.addEventListener("abort", () => reject(new DOMException("Transport cancelled", "AbortError")), {
					once: true,
				});
				started.resolve();
			});
		});
	const pending = stream(model, context, {
		apiKey: token(),
		transport: "sse",
		signal: controller.signal,
		maxRetries: 2,
		fetch,
	}).result();
	await started.promise;
	controller.abort();
	expect(await pending).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
	expect(fetch).toHaveBeenCalledOnce();
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("retries a connection loss while reading an HTTP error body", async () => {
	let calls = 0;
	const result = await stream(model, context, {
		apiKey: token(),
		transport: "sse",
		maxRetries: 1,
		fetch: async () =>
			++calls === 1
				? new Response(
						new ReadableStream({
							start(controller) {
								controller.error(new TypeError("connection lost"));
							},
						}),
						{ status: 503 },
					)
				: sse(),
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(calls).toBe(2);
});

it("honors cancellation from the response callback before waiting for a retry", async () => {
	const controller = new AbortController(),
		fetch = vi.fn(async () => new Response("busy", { status: 429, headers: { "retry-after-ms": "1" } }));
	const result = await stream(model, context, {
		apiKey: token(),
		transport: "sse",
		signal: controller.signal,
		maxRetries: 1,
		fetch,
		onResponse() {
			controller.abort();
		},
	}).result();
	expect(result.stopReason).toBe("aborted");
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it("skips the retry when cancellation arrives while a retryable error body finishes", async () => {
	const caller = new AbortController();
	const body = new ReadableStream<Uint8Array>(
		{
			pull(controller) {
				controller.enqueue(new TextEncoder().encode("busy"));
				caller.abort();
				controller.close();
			},
		},
		{ highWaterMark: 0 },
	);
	const onResponse = vi.fn();
	const fetch = vi.fn(async () => new Response(body, { status: 429, headers: { "retry-after-ms": "1" } }));
	const result = await stream(model, context, {
		apiKey: token(),
		transport: "sse",
		signal: caller.signal,
		maxRetries: 1,
		fetch,
		onResponse,
	}).result();
	expect(result).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
	expect(onResponse).toHaveBeenCalledExactlyOnceWith({ status: 429, headers: { "retry-after-ms": "1" } }, model);
	expect(fetch).toHaveBeenCalledOnce();
	expect(getEventListeners(caller.signal, "abort")).toHaveLength(0);
});

it.each(["missing-body", "missing-stop", "network-value"] as const)(
	"reports a terminal stream error for %s",
	async (scenario) => {
		const result = await stream(model, context, {
			apiKey: token(),
			transport: "sse",
			fetch: async () => {
				if (scenario === "network-value") throw "network rejected";
				return new Response(scenario === "missing-body" ? null : "");
			},
		}).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(
			{
				"missing-body": "No response body",
				"missing-stop": "stream ended",
				"network-value": "network rejected",
			}[scenario],
		);
	},
);

it("rejects missing Codex credentials without starting a network request", async () => {
	const fetch = vi.fn();
	expect((await stream(model, context).result()).stopReason).toBe("error");
	expect((await stream(model, context, { apiKey: "", fetch }).result()).errorMessage).toContain("No API key");
	expect(() => streamSimple(model, context)).toThrow("No API key");
	expect(fetch).not.toHaveBeenCalled();
});

it("a payload callback can cancel before the Codex HTTP request is admitted", async () => {
	const controller = new AbortController();
	const fetch = vi.fn(async () => sse());
	const result = await stream(model, context, {
		apiKey: token(),
		transport: "sse",
		signal: controller.signal,
		onPayload() {
			controller.abort(new Error("Request no longer wanted"));
		},
		fetch,
	}).result();
	expect(result.stopReason).toBe("aborted");
	expect(fetch).not.toHaveBeenCalled();
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it.each(["sse", "websocket"] as const)(
	"terminal-event cancellation on %s retains the completed usage without emitting success",
	async (transport) => {
		await serverTest(async (url, server) => {
			server.on("connection", (socket) =>
				socket.on("message", () => {
					for (const event of responseEvents()) socket.send(JSON.stringify(event));
				}),
			);
			const controller = new AbortController();
			const output = stream({ ...model, baseUrl: url }, context, {
				apiKey: token(),
				transport,
				signal: controller.signal,
				fetch: async () => sse(),
				onProviderStreamEvent(event) {
					if (event !== null && typeof event === "object" && "type" in event && event.type === "response.done")
						controller.abort();
				},
			});
			const events: string[] = [];
			for await (const event of output) events.push(event.type);
			const result = await output.result();
			expect(result).toMatchObject({
				stopReason: "aborted",
				responseId: "response-1",
				content: [{ type: "text", text: "accepted" }],
				usage: { input: 8, output: 4, cacheRead: 2 },
			});
			expect(events.at(-1)).toBe("error");
			expect(events).not.toContain("done");
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		});
	},
);
describe("legacy Codex requests", () => {
	it("serializes truthy account claims into the request header", async () => {
		for (const account of [42, true, ["account"], { id: "account" }]) {
			let captured: string | null = null;
			const apiKey = `a.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } }))}.b`;
			const result = await stream(model, context, {
				apiKey,
				transport: "sse",
				fetch: async (_url, init) => {
					captured = new Headers(init?.headers).get("chatgpt-account-id");
					return sse();
				},
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(captured).toBe(String(account));
		}
	});
	it.each([429, 503])("releases a completed HTTP %s retry callback from the caller's abort signal", async (status) => {
		const controller = new AbortController();
		let calls = 0;
		const result = await stream(model, context, {
			apiKey: token(),
			transport: "sse",
			signal: controller.signal,
			maxRetries: 1,
			fetch: async () =>
				++calls === 1 ? new Response("rate limit", { status, headers: { "retry-after-ms": "0" } }) : sse(),
		}).result();
		expect({
			calls,
			reason: result.stopReason,
			listeners: getEventListeners(controller.signal, "abort").length,
		}).toEqual({
			calls: 2,
			reason: "stop",
			listeners: 0,
		});
		controller.abort();
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});
	it.each(["7", '"heartbeat"', "[]", "0", "false", '""'])(
		"ignores a non-event WebSocket frame %s before the response",
		async (frame) => {
			await serverTest(async (url, server) => {
				const received: unknown[] = [];
				server.on("connection", (socket) =>
					socket.on("message", () => {
						socket.send(frame);
						for (const event of responseEvents()) socket.send(JSON.stringify(event));
					}),
				);
				const result = await stream({ ...model, baseUrl: url }, context, {
					apiKey: token(),
					transport: "websocket",
					onProviderStreamEvent: (event) => {
						received.push(event);
					},
				}).result();
				expect(result.stopReason).toBe("stop");
				expect(received[0]).toEqual(JSON.parse(frame));
			});
		},
	);
	it.each(["7", '"heartbeat"', "[]", "0", "false", '""'])(
		"ignores a non-event SSE frame %s before the response",
		async (frame) => {
			const result = await stream(model, context, {
				apiKey: token(),
				transport: "sse",
				fetch: async () => {
					const response = sse();
					return new Response(`data: ${frame}\n\n${await response.text()}`, {
						headers: { "content-type": "text/event-stream" },
					});
				},
			}).result();
			expect(result.content).toEqual([
				{ type: "text", text: "accepted", textSignature: '{"v":1,"id":"message-response-1"}' },
			]);
			expect(result.stopReason).toBe("stop");
		},
	);
	it("keeps the credential selected before the payload callback", async () => {
		let authorization: string | null = null;
		const selected = token();
		const options: OpenAICodexResponsesOptions = {
			apiKey: selected,
			transport: "sse",
			onPayload() {
				options.apiKey = token("other-account");
			},
			fetch: async (_url, init) => {
				authorization = new Headers(init?.headers).get("authorization");
				return sse();
			},
		};
		const result = await stream(model, context, options).result();
		expect({ authorization, reason: result.stopReason }).toEqual({
			authorization: `Bearer ${selected}`,
			reason: "stop",
		});
	});
	it("sends uncompressed JSON when the runtime has no builtin-module loader", async () => {
		const property = Object.getOwnPropertyDescriptor(process, "getBuiltinModule");
		if (!property) throw new Error("Expected the host builtin-module loader");
		let body: unknown;
		try {
			Object.defineProperty(process, "getBuiltinModule", { ...property, value: undefined });
			const result = await stream(model, context, {
				apiKey: token(),
				transport: "sse",
				fetch: async (_url, init) => {
					body = init?.body;
					return sse();
				},
			}).result();
			expect({ bodyType: typeof body, reason: result.stopReason }).toEqual({ bodyType: "string", reason: "stop" });
		} finally {
			Object.defineProperty(process, "getBuiltinModule", property);
		}
	});
	it("does not read a fallback retry header when milliseconds are supplied", async () => {
		let fallbackReads = 0,
			calls = 0;
		class RetryHeaders extends Headers {
			override get(name: string): string | null {
				if (name === "retry-after") fallbackReads++;
				return super.get(name);
			}
		}
		const result = await stream(model, context, {
			apiKey: token(),
			transport: "sse",
			maxRetries: 1,
			fetch: async () => {
				if (++calls > 1) return sse();
				const response = new Response("busy", { status: 429 });
				Object.defineProperty(response, "headers", { value: new RetryHeaders({ "retry-after-ms": "0" }) });
				return response;
			},
		}).result();
		expect({ fallbackReads, calls, reason: result.stopReason }).toEqual({ fallbackReads: 0, calls: 2, reason: "stop" });
	});
	it("compresses SSE requests and sends Evu identity with account authentication", async () => {
		let body: unknown,
			headers: Headers | undefined,
			requested = "";
		const result = await stream(model, context, {
			apiKey: token(),
			transport: "sse",
			sessionId: "session-1",
			reasoningEffort: "high",
			fetch: async (url, init) => {
				requested = String(url);
				headers = new Headers(init?.headers);
				if (!(init?.body instanceof Uint8Array)) throw new Error("Expected compressed bytes");
				body = JSON.parse(zstdDecompressSync(init.body).toString("utf8"));
				return sse();
			},
		}).result();
		expect(requested).toBe("https://provider.invalid/codex/responses");
		expect(headers?.get("originator")).toBe("evu");
		expect(headers?.get("user-agent")).toMatch(/^evu\//);
		expect(headers?.get("authorization")).toBe(`Bearer ${token()}`);
		expect(headers?.get("chatgpt-account-id")).toBe("test-account");
		expect(headers?.get("content-encoding")).toBe("zstd");
		expect(headers?.get("session-id")).toBe("session-1");
		expect(body).toMatchObject({
			model: "test-model",
			reasoning: { effort: "high", summary: "auto" },
			store: false,
			parallel_tool_calls: true,
			input: [
				{ role: "developer", content: "Test instructions" },
				{ role: "user", content: [{ type: "input_text", text: "first" }] },
			],
		});
		expect(result).toMatchObject({
			stopReason: "stop",
			endTurn: false,
			content: [{ type: "text", text: "accepted" }],
			usage: { input: 8, cacheRead: 2, output: 4 },
		});
	});
	it("honors case-insensitive header replacement and deletion", async () => {
		let headers: Headers | undefined;
		const result = await stream(
			{ ...model, headers: { "user-agent": "model-agent", originator: "model-origin", "x-remove": "remove" } },
			context,
			{
				apiKey: token(),
				transport: "sse",
				headers: { "User-Agent": "caller-agent", "x-remove": null },
				fetch: async (_url, init) => {
					headers = new Headers(init?.headers);
					return sse();
				},
			},
		).result();
		expect({
			agent: headers?.get("user-agent"),
			origin: headers?.get("originator"),
			removed: headers?.get("x-remove"),
			stop: result.stopReason,
		}).toEqual({ agent: "caller-agent", origin: "model-origin", removed: null, stop: "stop" });
	});
	it("uses one client identity for a socket attempt and its HTTP fallback", async () => {
		await serverTest(async (url, server) => {
			let identityReads = 0;
			const agents: (string | undefined)[] = [];
			server.on("connection", (socket, request) => {
				agents.push(request.headers["user-agent"]);
				socket.on("message", () => socket.close(1009));
			});
			const result = await stream({ ...model, baseUrl: url }, context, {
				apiKey: token(),
				transport: "auto",
				identity: {
					get userAgent() {
						return { custom: `client-${++identityReads}` };
					},
				},
				fetch: async (_url, init) => {
					agents.push(new Headers(init?.headers).get("user-agent") ?? undefined);
					return sse();
				},
			}).result();
			expect({ identityReads, agents, stop: result.stopReason }).toEqual({
				identityReads: 1,
				agents: ["client-1", "client-1"],
				stop: "stop",
			});
		});
	});
	it("returns a terminal response without waiting for the SSE body to close", async () => {
		let cancelled = false;
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					new TextEncoder().encode(
						responseEvents()
							.map((event) => `data: ${JSON.stringify(event)}\n\n`)
							.join(""),
					),
				);
			},
			cancel() {
				cancelled = true;
			},
		});
		const result = await stream(model, context, {
			apiKey: token(),
			transport: "sse",
			fetch: async () => new Response(body),
		}).result();
		expect({ stop: result.stopReason, cancelled, response: result.responseId }).toEqual({
			stop: "stop",
			cancelled: true,
			response: "response-1",
		});
	});
	it("does not retry a provider-specified delay beyond the configured limit", async () => {
		let requests = 0;
		const result = await stream(model, context, {
			apiKey: token(),
			transport: "sse",
			maxRetries: 2,
			maxRetryDelayMs: 100,
			fetch: async () => {
				requests++;
				return new Response('{"error":{"message":"busy"}}', { status: 503, headers: { "retry-after-ms": "500" } });
			},
		}).result();
		expect({ requests, stop: result.stopReason, error: result.errorMessage }).toEqual({
			requests: 1,
			stop: "error",
			error: "Server requested 1s retry delay (max: 1s)",
		});
	});
	it("reuses native WebSockets and sends only the continuation delta", async () => {
		await serverTest(async (url, server) => {
			const requests: unknown[] = [],
				headers: IncomingHttpHeaders[] = [];
			server.on("connection", (socket, request) => {
				headers.push(request.headers);
				socket.on("message", (message) => {
					requests.push(JSON.parse(message.toString()));
					for (const event of responseEvents(`response-${requests.length}`)) socket.send(JSON.stringify(event));
				});
			});
			const selected = { ...model, baseUrl: url },
				options = { apiKey: token(), transport: "websocket-cached" as const, sessionId: "native-1" };
			const first = await stream(selected, context, options).result();
			const next = normalizeContext({
				messages: [...context.messages, first, { role: "user", content: "second", timestamp: 3 }],
			});
			const second = await stream(selected, next, options).result();
			expect({ first: first.stopReason, second: second.stopReason, connections: headers.length }).toEqual({
				first: "stop",
				second: "stop",
				connections: 1,
			});
			expect(headers[0]).toMatchObject({
				authorization: `Bearer ${token()}`,
				"chatgpt-account-id": "test-account",
				"session-id": "native-1",
			});
			expect(requests[1]).toMatchObject({
				type: "response.create",
				store: false,
				previous_response_id: "response-1",
				input: [{ role: "user", content: [{ type: "input_text", text: "second" }] }],
			});
			expect(getOpenAICodexWebSocketDebugStats("native-1")).toMatchObject({
				requests: 2,
				connectionsCreated: 1,
				connectionsReused: 1,
				fullContextRequests: 1,
				deltaRequests: 1,
			});
		});
	});
	it("retains cached continuation across a full-context WebSocket request", async () => {
		await serverTest(async (url, server) => {
			const requests: { previous_response_id?: string; input: unknown[] }[] = [];
			server.on("connection", (socket) =>
				socket.on("message", (data) => {
					requests.push(JSON.parse(data.toString()));
					socket.send(
						JSON.stringify({
							type: "response.completed",
							response: { id: `response-${requests.length}`, status: "completed" },
						}),
					);
				}),
			);
			let transcript = normalizeContext({ messages: [{ role: "user", content: "first", timestamp: 1 }] });
			const stops = [];
			for (const transport of ["auto", "websocket", "auto"] as const) {
				const output = await stream({ ...model, baseUrl: url }, transcript, {
					apiKey: token(),
					sessionId: "transport-switch",
					transport,
				}).result();
				stops.push(output.stopReason);
				transcript = normalizeContext({
					messages: [...transcript.messages, output, { role: "user", content: "next", timestamp: 2 }],
				});
			}
			expect(stops).toEqual(["stop", "stop", "stop"]);
			expect(requests.map((request) => request.previous_response_id ?? null)).toEqual([null, null, "response-1"]);
			expect(requests.map((request) => request.input.length)).toEqual([1, 2, 2]);
		});
	});
	it("keeps cached continuation when max_output_tokens changes between turns", async () => {
		await serverTest(async (url, server) => {
			const requests: { previous_response_id?: string; input: unknown[]; max_output_tokens?: number }[] = [];
			server.on("connection", (socket) =>
				socket.on("message", (data) => {
					requests.push(JSON.parse(data.toString()));
					socket.send(
						JSON.stringify({
							type: "response.completed",
							response: { id: `response-${requests.length}`, status: "completed" },
						}),
					);
				}),
			);
			const first = await stream(
				{ ...model, baseUrl: url },
				normalizeContext({ messages: [{ role: "user", content: "first", timestamp: 1 }] }),
				{ apiKey: token(), sessionId: "max-tokens-change", transport: "websocket-cached", maxTokens: 100 },
			).result();
			const second = await stream(
				{ ...model, baseUrl: url },
				normalizeContext({
					messages: [
						{ role: "user", content: "first", timestamp: 1 },
						first,
						{ role: "user", content: "second", timestamp: 2 },
					],
				}),
				{ apiKey: token(), sessionId: "max-tokens-change", transport: "websocket-cached", maxTokens: 200 },
			).result();
			expect([first.stopReason, second.stopReason]).toEqual(["stop", "stop"]);
			expect(requests[0]).toMatchObject({ max_output_tokens: 100 });
			expect(requests[1]).toMatchObject({
				previous_response_id: "response-1",
				max_output_tokens: 200,
				input: [{ role: "user", content: [{ type: "input_text", text: "second" }] }],
			});
		});
	});
	it("keeps native socket authentication separate between accounts", async () => {
		await serverTest(async (url, server) => {
			const accounts: (string | string[] | undefined)[] = [];
			server.on("connection", (socket, request) => {
				accounts.push(request.headers["chatgpt-account-id"]);
				socket.on("message", () =>
					socket.send(JSON.stringify({ type: "response.completed", response: { status: "completed" } })),
				);
			});
			for (const account of ["one", "two", "one"]) {
				const result = await stream({ ...model, baseUrl: url }, context, {
					apiKey: token(account),
					sessionId: "shared",
					transport: "websocket",
				}).result();
				expect(result.stopReason).toBe("stop");
			}
			expect(accounts).toEqual(["one", "two"]);
		});
	});
	it("stops on provider errors without retrying through SSE", async () => {
		await serverTest(async (url, server) => {
			server.on("connection", (socket) =>
				socket.on("message", () =>
					socket.send('{"type":"error","error":{"code":"denied","message":"request denied"}}'),
				),
			);
			let httpRequests = 0;
			const result = await stream({ ...model, baseUrl: url }, context, {
				apiKey: token(),
				transport: "auto",
				fetch: async () => {
					httpRequests++;
					return sse();
				},
			}).result();
			expect({ stop: result.stopReason, error: result.errorMessage, httpRequests }).toEqual({
				stop: "error",
				error: "Codex error: request denied",
				httpRequests: 0,
			});
		});
	});
	it("does not treat a raw-event callback failure as a transport failure", async () => {
		await serverTest(async (url, server) => {
			server.on("connection", (socket) =>
				socket.on("message", () => socket.send('{"type":"response.created","response":{"id":"response-1"}}')),
			);
			let httpRequests = 0;
			const result = await stream({ ...model, baseUrl: url }, context, {
				apiKey: token(),
				transport: "auto",
				onProviderStreamEvent: () => {
					throw new Error("observer failed");
				},
				fetch: async () => {
					httpRequests++;
					return sse();
				},
			}).result();
			expect({ stop: result.stopReason, error: result.errorMessage, httpRequests }).toEqual({
				stop: "error",
				error: "observer failed",
				httpRequests: 0,
			});
		});
	});
	it("falls back before output starts and remembers that failure for the session", async () => {
		await serverTest(async (url, server) => {
			let connections = 0,
				httpRequests = 0;
			server.on("connection", (socket) => {
				connections++;
				socket.on("message", () => socket.close(1009));
			});
			for (let index = 0; index < 2; index++) {
				const result = await stream({ ...model, baseUrl: url }, context, {
					apiKey: token(),
					sessionId: "fallback",
					transport: "auto",
					fetch: async () => {
						httpRequests++;
						return sse();
					},
				}).result();
				expect(result.stopReason).toBe("stop");
			}
			expect({ connections, httpRequests }).toEqual({ connections: 1, httpRequests: 2 });
			expect(getOpenAICodexWebSocketDebugStats("fallback")).toMatchObject({
				websocketFailures: 1,
				sseFallbacks: 2,
				websocketFallbackActive: true,
			});
		});
	});
});

it("reuses a cached socket before 45 minutes and rotates it at the age boundary", async () => {
	await serverTest(async (url, server) => {
		let now = 1_800_000_000_000,
			connections = 0;
		vi.spyOn(Date, "now").mockImplementation(() => now);
		const requests: { previous_response_id?: string; input: unknown[] }[] = [];
		server.on("connection", (socket) => {
			connections++;
			socket.on("message", (data) => {
				requests.push(JSON.parse(data.toString()));
				for (const event of responseEvents(`age-${requests.length}`)) socket.send(JSON.stringify(event));
			});
		});
		const selected = { ...model, baseUrl: url },
			options = { apiKey: token(), sessionId: "socket-age", transport: "websocket-cached" as const };
		const first = await stream(selected, context, options).result();
		expect(first.stopReason).toBe("stop");
		now += 44 * 60_000;
		const secondContext = normalizeContext({
			messages: [...context.messages, first, { role: "user", content: "Next", timestamp: 2 }],
		});
		const second = await stream(selected, secondContext, options).result();
		expect(second.stopReason).toBe("stop");
		expect(connections).toBe(1);
		now += 60_000;
		const thirdContext = normalizeContext({
			messages: [...secondContext.messages, second, { role: "user", content: "Again", timestamp: 3 }],
		});
		expect((await stream(selected, thirdContext, options).result()).stopReason).toBe("stop");
		expect(connections).toBe(2);
		expect(requests.map((request) => request.previous_response_id)).toEqual([undefined, "age-1", undefined]);
		expect(requests.map((request) => request.input.length)).toEqual([2, 1, 6]);
	});
});

it.each(["metadata", "rate limits", "thinking"] as const)(
	"a connection lifetime limit after %s retries with a fresh complete request",
	async (phase) => {
		await serverTest(async (url, server) => {
			let connections = 0;
			const requests: { previous_response_id?: string }[] = [],
				attempts: AssistantMessage[] = [];
			server.on("connection", (socket) => {
				const connection = ++connections;
				socket.on("message", (data) => {
					requests.push(JSON.parse(data.toString()));
					const partial =
						phase === "metadata"
							? [{ type: "response.created", response: { id: "interrupted" } }]
							: phase === "rate limits"
								? [{ type: "codex.rate_limits", rate_limits: { allowed: true, limit_reached: false } }]
								: [
										{ type: "response.output_item.added", item: { type: "reasoning", id: "unfinished", summary: [] } },
										{ type: "response.reasoning_summary_part.added", part: { type: "summary_text", text: "" } },
										{ type: "response.reasoning_summary_text.delta", delta: "Incomplete reasoning" },
									];
					const events =
						connection === 1
							? [
									...partial,
									{
										type: "error",
										error: {
											code: "websocket_connection_limit_reached",
											message:
												"Responses websocket connection limit reached (60 minutes). Create a new websocket connection to continue.",
										},
									},
								]
							: responseEvents("recovered");
					for (const event of events) socket.send(JSON.stringify(event));
				});
			});
			const fetch = vi.fn(async () => sse());
			const result = await retryAssistantCall(
				async () => {
					const answer = await stream({ ...model, baseUrl: url }, context, {
						apiKey: token(),
						sessionId: `limit-${phase}`,
						transport: "websocket-cached",
						fetch,
					}).result();
					attempts.push(answer);
					return answer;
				},
				{ enabled: true, maxRetries: 1, baseDelayMs: 0 },
				undefined,
			);
			expect(result.stopReason).toBe("stop");
			expect(attempts.map((answer) => answer.stopReason)).toEqual(["error", "stop"]);
			if (phase === "thinking")
				expect(attempts[0]?.content).toMatchObject([{ type: "thinking", thinking: "Incomplete reasoning" }]);
			expect({ connections, requests: requests.length }).toEqual({ connections: 2, requests: 2 });
			expect(requests[1]).not.toHaveProperty("previous_response_id");
			expect(fetch).not.toHaveBeenCalled();
		});
	},
);

describe("Codex WebSocket recovery", () => {
	it("the default transport retries an expired continuation after metadata without emitting a second start", async () => {
		await serverTest(async (url, server) => {
			let requests = 0;
			server.on("connection", (socket) =>
				socket.on("message", () => {
					requests++;
					const events =
						requests === 1
							? [
									{ type: "response.created", response: { id: "expired" } },
									{
										type: "error",
										error: { code: "previous_response_not_found", message: "The previous response expired" },
									},
								]
							: responseEvents("replacement");
					for (const event of events) socket.send(JSON.stringify(event));
				}),
			);
			const fetch = vi.fn(async () => sse()),
				response = stream({ ...model, baseUrl: url }, context, { apiKey: token(), fetch }),
				types: string[] = [];
			for await (const event of response) types.push(event.type);
			const result = await response.result();
			expect(result).toMatchObject({ stopReason: "stop", responseId: "replacement" });
			expect(result.content).toEqual([{ type: "text", text: "accepted", textSignature: expect.any(String) }]);
			expect(types.filter((type) => type === "start")).toEqual(["start"]);
			expect(types.at(-1)).toBe("done");
			expect(types).not.toContain("error");
			expect(requests).toBe(2);
			expect(fetch).not.toHaveBeenCalled();
		});
	});

	for (const failures of [1, 2])
		it(`reconnects once for a connection limit and ${failures === 1 ? "completes" : "falls back after another limit"}`, async () => {
			await serverTest(async (url, server) => {
				let connections = 0,
					http = 0;
				server.on("connection", (socket) => {
					const connection = ++connections;
					socket.on("message", () => {
						const events =
							connection <= failures
								? [
										{
											type: "error",
											error: { code: "websocket_connection_limit_reached", message: "Rotate connection" },
										},
									]
								: responseEvents();
						for (const event of events) socket.send(JSON.stringify(event));
					});
				});
				const result = await stream({ ...model, baseUrl: url }, context, {
					apiKey: token(),
					transport: "auto",
					fetch: async () => {
						http++;
						return sse();
					},
				}).result();
				expect(result.stopReason).toBe("stop");
				expect(result.content).toEqual([{ type: "text", text: "accepted", textSignature: expect.any(String) }]);
				expect({ connections, http }).toEqual({ connections: 2, http: failures === 1 ? 0 : 1 });
			});
		});

	it("rebuilds the complete request after a cached response id is no longer available", async () => {
		await serverTest(async (url, server) => {
			const requests: { previous_response_id?: string; input: unknown[] }[] = [];
			server.on("connection", (socket) =>
				socket.on("message", (data) => {
					const request = JSON.parse(data.toString());
					requests.push(request);
					if (request.previous_response_id) {
						socket.send(
							JSON.stringify({
								type: "error",
								error: {
									code: "previous_response_not_found",
									message: "Cached response expired",
									param: "previous_response_id",
								},
							}),
						);
						return;
					}
					for (const event of responseEvents(`recovered-${requests.length}`)) socket.send(JSON.stringify(event));
				}),
			);
			const selected = { ...model, baseUrl: url },
				options = { apiKey: token(), sessionId: "expired-response", transport: "websocket-cached" as const };
			const first = await stream(selected, context, options).result();
			const continued = normalizeContext({
				messages: [...context.messages, first, { role: "user", content: "Continue", timestamp: 2 }],
			});
			const result = await stream(selected, continued, options).result();
			expect(result.stopReason).toBe("stop");
			expect(result.content).toContainEqual({ type: "text", text: "accepted", textSignature: expect.any(String) });
			expect(
				requests.map((request) => ({ previous: request.previous_response_id ?? null, count: request.input.length })),
			).toEqual([
				{ previous: null, count: 2 },
				{ previous: "recovered-1", count: 1 },
				{ previous: null, count: 4 },
			]);
		});
	});

	for (const started of [false, true])
		it(`handles an idle socket ${started ? "after" : "before"} output without duplicating the response`, async () => {
			await serverTest(async (url, server) => {
				server.on("connection", (socket) =>
					socket.on("message", () => {
						if (started)
							socket.send(
								JSON.stringify({
									type: "response.output_item.added",
									output_index: 0,
									item: { type: "message", id: "partial", role: "assistant", status: "in_progress", content: [] },
								}),
							);
					}),
				);
				let http = 0;
				const result = await stream({ ...model, baseUrl: url }, context, {
					apiKey: token(),
					sessionId: `idle-${started}`,
					transport: "auto",
					timeoutMs: 100,
					fetch: async () => {
						http++;
						return sse();
					},
				}).result();
				expect(result.stopReason).toBe(started ? "error" : "stop");
				expect(http).toBe(started ? 0 : 1);
				if (started) expect(result.errorMessage).toContain("WebSocket idle timeout");
				else
					expect(result.content).toContainEqual({ type: "text", text: "accepted", textSignature: expect.any(String) });
			});
		});

	it("aborting an active socket cancels its request and allows a fresh call in the same session", async () => {
		await serverTest(async (url, server) => {
			const received = Promise.withResolvers<void>();
			let requests = 0,
				http = 0;
			server.on("connection", (socket) =>
				socket.on("message", () => {
					requests++;
					if (requests === 1) {
						received.resolve();
						return;
					}
					for (const event of responseEvents()) socket.send(JSON.stringify(event));
				}),
			);
			const controller = new AbortController();
			const options = {
				apiKey: token(),
				sessionId: "abort-and-resume",
				transport: "auto" as const,
				fetch: async () => {
					http++;
					return sse();
				},
			};
			const pending = stream({ ...model, baseUrl: url }, context, { ...options, signal: controller.signal }).result();
			await received.promise;
			controller.abort(new Error("Cancelled by application"));
			expect((await pending).stopReason).toBe("aborted");
			const next = await stream({ ...model, baseUrl: url }, context, options).result();
			expect(next.stopReason).toBe("stop");
			expect(next.content).toContainEqual({ type: "text", text: "accepted", textSignature: expect.any(String) });
			expect({ requests, http }).toEqual({ requests: 2, http: 0 });
		});
	});
});
