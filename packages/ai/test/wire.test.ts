import { describe, expect, it } from "vitest";
import { evuMessagesApi } from "../src/api/evu/messages.lazy.ts";
import { type EvuMessagesEvent, type EvuMessagesOptions, stream, streamSimple } from "../src/api/evu/messages.ts";
import { envApiKeyAuth } from "../src/auth/helpers.ts";
import { createModels, createProvider } from "../src/model-registry.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"ark-messages"> = {
	id: "test",
	name: "Test",
	api: "ark-messages",
	provider: "remote",
	baseUrl: "https://provider.invalid/v1/",
	reasoning: true,
	input: ["text"],
	contextWindow: 100000,
	maxTokens: 5000,
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] });
const usage = {
	input: 10,
	output: 5,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 15,
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, total: 3 },
};
function response(events: unknown[]): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\r\n\r\n`).join(""), {
		headers: { "content-type": "text/event-stream", "x-request-id": "request-1" },
	});
}

describe("Remote message protocol", () => {
	it.each([0, 10])("applies the native %ims request timeout", async (timeoutMs) => {
		let signal: AbortSignal | null | undefined;
		const result = await stream(model, context, {
			apiKey: "offline",
			timeoutMs,
			fetch: async (_url, init) => {
				signal = init?.signal;
				if (!signal) return response([]);
				const pending = signal;
				return new Promise<Response>((_resolve, reject) => {
					const abort = () => reject(pending.reason);
					pending.addEventListener("abort", abort, { once: true });
					if (pending.aborted) abort();
				});
			},
		}).result();
		expect(signal).toBeInstanceOf(AbortSignal);
		expect(signal?.aborted).toBe(true);
		expect(signal?.reason).toMatchObject({ name: "TimeoutError" });
		expect(result).toMatchObject({ stopReason: "error", errorMessage: expect.stringMatching(/timeout/i) });
	});
	it.each(["timeout", "caller cancellation"] as const)("settles on %s while custom fetch is pending", async (mode) => {
		const caller = new AbortController();
		const dispatched = Promise.withResolvers<void>();
		const expired = Promise.withResolvers<void>();
		const releaseFetch = Promise.withResolvers<Response>();
		let cancelledBody = false;
		const late = new Response(
			new ReadableStream({
				cancel() {
					cancelledBody = true;
					if (mode === "caller cancellation") return Promise.reject(new Error("Late response cleanup failed"));
				},
			}),
		);
		const source = stream(model, context, {
			apiKey: "offline",
			timeoutMs: mode === "timeout" ? 10 : undefined,
			signal: caller.signal,
			fetch: async (_url, init) => {
				init?.signal?.addEventListener("abort", () => expired.resolve(), { once: true });
				dispatched.resolve();
				return releaseFetch.promise;
			},
		});
		let result: AssistantMessage | undefined;
		const finished = source.result().then((message) => {
			result = message;
		});
		try {
			await dispatched.promise;
			if (mode === "caller cancellation") caller.abort(new Error("Caller stopped the request"));
			await expired.promise;
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(result).toMatchObject({
				stopReason: mode === "timeout" ? "error" : "aborted",
				errorMessage: expect.stringMatching(mode === "timeout" ? /timeout/i : /Caller stopped the request/),
			});
		} finally {
			releaseFetch.resolve(late);
			await finished;
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(cancelledBody).toBe(true);
		await expect(source.result()).resolves.toBe(result);
	});
	it("keeps caller cancellation active when a timeout is configured", async () => {
		const controller = new AbortController();
		const result = await stream(model, context, {
			apiKey: "offline",
			timeoutMs: 10_000,
			signal: controller.signal,
			fetch: async (_url, init) => {
				controller.abort(new Error("Caller stopped the request"));
				init?.signal?.throwIfAborted();
				return response([]);
			},
		}).result();
		expect(result).toMatchObject({ stopReason: "aborted", errorMessage: "Caller stopped the request" });
	});
	it.each([-1, 0.5])("rejects timeoutMs %s before sending the request", async (timeoutMs) => {
		let calls = 0;
		const result = await stream(model, context, {
			apiKey: "offline",
			timeoutMs,
			fetch: async () => {
				calls++;
				return response([{ type: "done", reason: "stop", usage }]);
			},
		}).result();
		expect(calls).toBe(0);
		expect(result.stopReason).toBe("error");
	});
	it.each([
		["done", false],
		["done", true],
		["error", false],
		["error", true],
	] as const)("cancels an open body after %s (cleanup fails: %s)", async (type, cleanupFails) => {
		let cancelled = false;
		const terminal: EvuMessagesEvent =
			type === "done"
				? { type, reason: "stop", usage, responseId: "terminal" }
				: { type, reason: "error", usage, responseId: "terminal", errorMessage: "Backend stopped" };
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(terminal)}\n\n`));
			},
			cancel() {
				cancelled = true;
				if (cleanupFails) throw new Error("Cleanup failed");
			},
		});
		try {
			const source = stream(model, context, { apiKey: "offline", fetch: async () => new Response(body) });
			const types: string[] = [];
			for await (const event of source) types.push(event.type);
			expect(types).toEqual([type]);
			expect(await source.result()).toMatchObject({
				stopReason: type === "done" ? "stop" : "error",
				responseId: "terminal",
				usage,
			});
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(cancelled).toBe(true);
			expect(body.locked).toBe(false);
		} finally {
			if (!body.locked) await body.cancel().catch(() => {});
		}
	});
	it("ignores JSON null before reporting provider events", async () => {
		const received: unknown[] = [];
		const terminal: EvuMessagesEvent = { type: "done", reason: "stop", usage };
		const result = await stream(model, context, {
			apiKey: "offline",
			fetch: async () =>
				new Response(`data: {"type":"start"}\r\n\r\ndata: null\r\n\r\ndata: ${JSON.stringify(terminal)}\r\n\r\n`),
			onProviderStreamEvent(event) {
				received.push(event);
			},
		}).result();
		expect(received).toEqual([{ type: "start" }, terminal]);
		expect(result.stopReason).toBe("stop");
	});
	it.each(["done", "error"] as const)("accepts a final %s frame without a trailing SSE delimiter", async (type) => {
		const terminal: EvuMessagesEvent =
			type === "done"
				? { type, reason: "stop", usage, responseId: "final-frame" }
				: { type, reason: "error", usage, responseId: "final-frame", errorMessage: "Request refused" };
		const result = await stream(model, context, {
			apiKey: "test",
			fetch: async () =>
				new Response(`data: ${JSON.stringify(terminal)}`, { headers: { "content-type": "text/event-stream" } }),
		}).result();
		expect(result).toMatchObject({ stopReason: type === "done" ? "stop" : "error", responseId: "final-frame", usage });
		if (type === "error") expect(result.errorMessage).toBe("Request refused");
	});
	it.each([
		["done without usage", { type: "done", reason: "stop" }, "Invalid ark-messages done event"],
		["done with an unknown reason", { type: "done", reason: "unknown", usage }, "Invalid ark-messages done event"],
		[
			"done with malformed usage",
			{ type: "done", reason: "stop", usage: { ...usage, cost: { ...usage.cost, total: "3" } } },
			"Invalid ark-messages done event",
		],
		["error with a success reason", { type: "error", reason: "stop", usage }, "Invalid ark-messages error event"],
		["a scalar frame", 0, "Invalid ark-messages event"],
		["an unknown event", { type: "future" }, "Invalid ark-messages future event"],
		[
			"a delta without an index",
			{ type: "text_delta", delta: "Unexpected text" },
			"Invalid contentIndex undefined in ark-messages text_delta event",
		],
		[
			"an event for another block type",
			{ type: "thinking_end", contentIndex: 0, content: "Unexpected thinking" },
			"Invalid ark-messages thinking_end event for contentIndex 0",
		],
	] as const)("returns one typed error for %s", async (_label, frame, message) => {
		const source = stream(model, context, {
			apiKey: "test",
			fetch: async () =>
				response([
					{ type: "text_start", contentIndex: 0 },
					{ type: "text_end", contentIndex: 0, content: "Retained answer" },
					frame,
					{ type: "done", reason: "stop", usage },
				]),
		});
		const events: string[] = [];
		for await (const event of source) events.push(event.type);
		expect(events).toEqual(["text_start", "text_end", "error"]);
		expect(await source.result()).toMatchObject({
			stopReason: "error",
			errorMessage: message,
			content: [{ type: "text", text: "Retained answer" }],
			usage: { input: 0, output: 0, totalTokens: 0, cost: { total: 0 } },
		});
	});
	it.each(["done", "error"] as const)("serializes %s events in public message order", async (type) => {
		const terminal: EvuMessagesEvent =
			type === "done"
				? {
						type,
						reason: "stop",
						usage,
						responseId: "result",
						responseModel: "selected",
						providerThinkingLevel: "high",
					}
				: {
						type,
						reason: "error",
						usage,
						errorMessage: "refused",
						responseId: "result",
						responseModel: "selected",
						providerThinkingLevel: "high",
					};
		const releaseTerminal = Promise.withResolvers<void>();
		const source = stream(model, context, {
			apiKey: "test",
			fetch: async () =>
				new Response(
					new ReadableStream({
						async start(controller) {
							const encoder = new TextEncoder();
							controller.enqueue(encoder.encode('data: {"type":"start"}\n\n'));
							await releaseTerminal.promise;
							controller.enqueue(encoder.encode(`data: ${JSON.stringify(terminal)}\n\n`));
							controller.close();
						},
					}),
				),
		});
		const initial = ["role", "content", "api", "provider", "model", "usage", "stopReason", "timestamp"];
		for await (const event of source) {
			if (event.type === "start") {
				releaseTerminal.resolve();
				expect(Object.keys(event.partial)).toEqual(initial);
			}
		}
		expect(Object.keys(await source.result())).toEqual([
			...initial,
			...(type === "error" ? ["errorMessage"] : []),
			"responseId",
			"responseModel",
			"providerThinkingLevel",
			"durationMs",
		]);
	});
	it("serializes local stream failures with the error message before the timestamp", async () => {
		const result = await stream(model, context).result();
		expect(result.stopReason).toBe("error");
		expect(Object.keys(result)).toEqual([
			"role",
			"content",
			"api",
			"provider",
			"model",
			"usage",
			"stopReason",
			"errorMessage",
			"timestamp",
			"durationMs",
		]);
	});
	it("preserves a completed call when a late argument chunk arrives", async () => {
		const toolCall = { type: "toolCall", id: "finished", name: "lookup", arguments: { value: 7 } } as const;
		const source = stream(model, context, {
			apiKey: "test",
			fetch: async () =>
				response([
					{ type: "toolcall_start", contentIndex: 0, id: toolCall.id, toolName: toolCall.name },
					{ type: "toolcall_end", contentIndex: 0, toolCall },
					{ type: "toolcall_delta", contentIndex: 0, delta: "late" },
					{ type: "done", reason: "toolUse", usage },
				]),
		});
		const types: string[] = [];
		for await (const event of source) types.push(event.type);
		expect(types).toEqual(["toolcall_start", "toolcall_end", "toolcall_delta", "done"]);
		expect(await source.result()).toMatchObject({ stopReason: "toolUse", usage, content: [toolCall] });
	});
	it("rejects invalid block addresses before indexing the public content array", async () => {
		for (const event of [
			{ type: "text_start", contentIndex: "__proto__" },
			{ type: "text_start", contentIndex: 4294967000 },
			{ type: "text_start", contentIndex: -1 },
			{ type: "text_start", contentIndex: 0.5 },
			{ type: "text_delta", contentIndex: 0, delta: "late" },
		]) {
			const result = await stream(model, context, {
				apiKey: "test",
				fetch: async () =>
					new Response(`data: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } }),
			}).result();
			expect(result).toMatchObject({ stopReason: "error", content: [] });
			expect(result.errorMessage).toContain("Invalid contentIndex");
		}
	});
	it("keeps the selected credential when the payload callback changes options", async () => {
		let authorization: string | null = null;
		const options: EvuMessagesOptions = {
			apiKey: "selected-key",
			onPayload() {
				options.apiKey = "later-key";
			},
			fetch: async (_url, init) => {
				authorization = new Headers(init?.headers).get("authorization");
				return response([{ type: "done", reason: "stop", usage }]);
			},
		};
		const result = await stream(model, context, options).result();
		expect(result.stopReason).toBe("stop");
		expect(authorization).toBe("Bearer selected-key");
	});
	it("converts signatures and arguments while preserving terminal usage and rewrite details", async () => {
		const raw: EvuMessagesEvent[] = [
			{ type: "start" },
			{ type: "thinking_start", contentIndex: 0 },
			{ type: "thinking_delta", contentIndex: 0, delta: "consider" },
			{ type: "thinking_end", contentIndex: 0, content: "consider", contentSignature: "signed", redacted: false },
			{ type: "toolcall_start", contentIndex: 1, id: "a", toolName: "read" },
			{ type: "toolcall_delta", contentIndex: 1, delta: '{"path":' },
			{ type: "toolcall_delta", contentIndex: 1, delta: '"a"}' },
			{
				type: "toolcall_end",
				contentIndex: 1,
				toolCall: { type: "toolCall", id: "a", name: "read", arguments: { path: "a" } },
			},
			{
				type: "done",
				reason: "toolUse",
				usage,
				responseId: "response-1",
				providerThinkingLevel: "high",
				rewrite: {
					policyId: "rule",
					policyVersion: 1,
					changed: true,
					tokenCountChange: -1,
					messageCountChange: 0,
					systemPromptChanged: false,
				},
			},
		];
		const observed: unknown[] = [];
		const result = await stream(model, context, {
			apiKey: "test",
			fetch: async () => response(raw),
			onProviderStreamEvent: (event) => {
				observed.push(event);
			},
		}).result();
		expect(observed).toEqual(raw);
		expect(result).toMatchObject({
			stopReason: "toolUse",
			responseId: "response-1",
			providerThinkingLevel: "high",
			usage,
			content: [
				{ type: "thinking", thinking: "consider", thinkingSignature: "signed", redacted: false },
				{ type: "toolCall", id: "a", name: "read", arguments: { path: "a" } },
			],
			diagnostics: [{ type: "evu_messages_rewrite", details: { policyId: "rule", changed: true } }],
		});
	});
	it("runs through Models and the lazy adapter, with backend-owned defaults left unset", async () => {
		const models = createModels();
		models.setProvider(
			createProvider({
				id: "remote",
				models: [model],
				api: evuMessagesApi(),
				auth: { apiKey: envApiKeyAuth("Remote key", []) },
			}),
		);
		let body = "",
			url = "";
		const result = await models.completeSimple(
			model,
			{ messages: context.messages },
			{
				apiKey: "test",
				env: {},
				sessionId: "session-1",
				fetch: async (input, init) => {
					body = String(init?.body);
					url = String(input);
					return response([
						{ type: "text_start", contentIndex: 0 },
						{ type: "text_end", contentIndex: 0, content: "answer", contentSignature: "signed" },
						{ type: "done", reason: "stop", usage },
					]);
				},
			},
		);
		expect(result.content).toEqual([{ type: "text", text: "answer", textSignature: "signed" }]);
		expect(url).toBe("https://provider.invalid/v1/messages");
		expect(JSON.parse(body)).toEqual({ model: "test", context, options: { sessionId: "session-1" } });
	});
	it("retains structured HTTP diagnostics and bounds plain diagnostic bodies", async () => {
		const structured = await stream(model, context, {
			apiKey: "test",
			fetch: async () =>
				Response.json({ error: { message: "denied", code: "blocked", details: { policy: "one" } } }, { status: 403 }),
		}).result();
		expect(structured).toMatchObject({
			stopReason: "error",
			errorMessage: "403 : denied (blocked)",
			diagnostics: [
				{
					type: "evu_messages_response_failure",
					details: { status: 403, error: { code: "blocked", details: { policy: "one" } } },
				},
			],
		});
		const plain = await stream(model, context, {
			apiKey: "test",
			fetch: async () => new Response("x".repeat(9000), { status: 500 }),
		}).result();
		expect(plain.stopReason).toBe("error");
		expect(plain.diagnostics?.[0].details?.body).toBe("x".repeat(8192) + "…");
	});
	it("preserves a backend error's partial content and billed usage", async () => {
		const result = await streamSimple(model, context, {
			apiKey: "test",
			fetch: async () =>
				response([
					{ type: "text_start", contentIndex: 0 },
					{ type: "text_delta", contentIndex: 0, delta: "partial" },
					{ type: "error", reason: "error", errorMessage: "backend failed", usage },
				]),
		}).result();
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "backend failed",
			content: [{ type: "text", text: "partial" }],
			usage,
		});
	});
	it("returns errors on early EOF and caller cancellation", async () => {
		const ended = await stream(model, context, {
			apiKey: "test",
			fetch: async () => response([{ type: "start" }]),
		}).result();
		expect(ended).toMatchObject({ stopReason: "error", errorMessage: "remote stream ended without a terminal event" });
		const controller = new AbortController();
		controller.abort();
		const aborted = await stream(model, context, {
			apiKey: "test",
			signal: controller.signal,
			fetch: async (_url, init) => {
				init?.signal?.throwIfAborted();
				return response([]);
			},
		}).result();
		expect(aborted).toMatchObject({ stopReason: "aborted", errorMessage: expect.stringMatching(/abort/i) });
	});
});

it("preserves a reported response model on both terminal event kinds", async () => {
	for (const terminal of [
		{ type: "done", reason: "stop", usage },
		{ type: "error", reason: "error", usage, errorMessage: "stopped" },
	] satisfies EvuMessagesEvent[]) {
		const event = { ...terminal, responseModel: "served-model" };
		const result = await stream(model, context, {
			apiKey: "local",
			fetch: async () => response([event]),
		}).result();
		expect(result.model).toBe("test");
		expect(result.responseModel).toBe("served-model");
		const absent = await stream(model, context, {
			apiKey: "local",
			fetch: async () => response([terminal]),
		}).result();
		expect(absent).not.toHaveProperty("responseModel");
	}
});
