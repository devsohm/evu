import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import { afterEach, expect, test, vi } from "vitest";
import {
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexWebSocketDebugStats,
	stream,
	type OpenAICodexResponsesOptions,
} from "../src/api/openai/codex-responses.ts";
import { getCacheWarmingRequestOptions } from "../src/cache-warming.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-codex-responses"> = {
	id: "offline",
	name: "Offline",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://provider.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const apiKey = `a.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline" } }))}.b`;
const context = normalizeContext({ messages: [{ role: "user", content: "Ready?", timestamp: 0 }] });
const completed = (id: string) => JSON.stringify({ type: "response.completed", response: { id, status: "completed" } });
const answer = JSON.stringify({
	type: "response.output_item.done",
	output_index: 0,
	item: {
		type: "message",
		id: "answer",
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text: "kept answer", annotations: [] }],
	},
});

interface TestSocket extends EventTarget {
	requests: Record<string, unknown>[];
	closes: number;
	emit(data: string | Blob): void;
}
function transport(send: (socket: TestSocket) => void) {
	const sockets: TestSocket[] = [];
	class Socket extends EventTarget {
		readyState = 0;
		readonly requests: Record<string, unknown>[] = [];
		closes = 0;
		constructor() {
			super();
			sockets.push(this);
			queueMicrotask(() => {
				this.readyState = 1;
				this.dispatchEvent(new Event("open"));
			});
		}
		send(json: string) {
			this.requests.push(JSON.parse(json));
			queueMicrotask(() => send(this));
		}
		emit(data: string | Blob) {
			this.dispatchEvent(new MessageEvent("message", { data }));
		}
		close() {
			this.readyState = 3;
			this.closes++;
		}
	}
	vi.stubGlobal("WebSocket", Socket);
	return sockets;
}

afterEach(() => {
	closeOpenAICodexWebSocketSessions();
	resetOpenAICodexWebSocketDebugStats();
	vi.unstubAllGlobals();
});

test.each(["auto", "websocket-cached"] as const)(
	"%s cache warming neither consumes nor replaces the session continuation",
	async (transportMode) => {
		let responses = 0;
		const sockets = transport((socket) => socket.emit(completed(`response-${++responses}`)));
		const options = {
			apiKey,
			sessionId: "warming-checkpoint",
			transport: transportMode,
			fetch: vi.fn(async () => {
				throw new Error("Unexpected fallback");
			}),
		} satisfies OpenAICodexResponsesOptions;
		const warming = getCacheWarmingRequestOptions(options, new AbortController().signal);
		for (const request of [options, warming, options])
			expect((await stream(model, context, request).result()).stopReason).toBe("stop");
		expect(sockets).toHaveLength(1);
		expect(sockets[0]?.requests.map((body) => body.previous_response_id)).toEqual([undefined, undefined, "response-1"]);
		expect(sockets[0]?.requests.map((body) => body.input)).toEqual([
			[{ role: "user", content: [{ type: "input_text", text: "Ready?" }] }],
			[{ role: "user", content: [{ type: "input_text", text: "Ready?" }] }],
			[],
		]);
		expect(options.fetch).not.toHaveBeenCalled();
	},
);

test.each([undefined, "auto"] as const)(
	"omitted transport sends full context and explicit auto uses continuation (%s)",
	async (mode) => {
		let requests = 0;
		const sockets = transport((socket) => socket.emit(completed("response-" + ++requests)));
		const options = { apiKey, sessionId: "default-transport", ...(mode === undefined ? {} : { transport: mode }) };
		const first = await stream(model, context, options).result();
		const next = normalizeContext({
			messages: [...context.messages, first, { role: "user", content: "Continue", timestamp: 1 }],
		});

		expect(first.stopReason).toBe("stop");
		expect((await stream(model, next, options).result()).stopReason).toBe("stop");
		expect(sockets).toHaveLength(1);
		expect(sockets[0]?.requests.map((request) => request.previous_response_id)).toEqual([
			undefined,
			mode === "auto" ? "response-1" : undefined,
		]);
		expect(sockets[0]?.requests[1]?.input).toEqual([
			...(mode === "auto" ? [] : [{ role: "user", content: [{ type: "input_text", text: "Ready?" }] }]),
			{ role: "user", content: [{ type: "input_text", text: "Continue" }] },
		]);
	},
);

test("a rejected continuation keeps already emitted content in one failed response", async () => {
	let requests = 0;
	const sockets = transport((socket) => {
		requests++;
		socket.emit(answer);
		if (requests === 2)
			socket.emit(
				JSON.stringify({
					type: "error",
					error: { code: "previous_response_not_found", message: "Cached response expired" },
				}),
			);
		else socket.emit(completed("response-" + requests));
	});
	const fetch = vi.fn(async () => {
		throw new Error("Unexpected fallback");
	});
	const options = { apiKey, sessionId: "expired-after-content", transport: "websocket-cached" as const, fetch };
	const first = await stream(model, context, options).result();
	const next = normalizeContext({
		messages: [...context.messages, first, { role: "user", content: "Continue", timestamp: 1 }],
	});

	const events = stream(model, next, options);
	const observed: string[] = [];
	for await (const event of events) observed.push(event.type);
	expect(await events.result()).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringContaining("Cached response expired"),
		content: [{ type: "text", text: "kept answer" }],
	});
	expect(observed).toEqual(["start", "text_start", "text_end", "error"]);
	expect(sockets.flatMap((socket) => socket.requests).map((request) => request.previous_response_id)).toEqual([
		undefined,
		"response-1",
	]);
	expect(fetch).not.toHaveBeenCalled();
});

test.each(["string", "held-blob"] as const)(
	"WebSocket %s output stays ahead of its terminal frame and peer close",
	async (encoding) => {
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		class HeldBlob extends Blob {
			override async arrayBuffer() {
				entered.resolve();
				await release.promise;
				return super.arrayBuffer();
			}
		}
		const sockets = transport((socket) => {
			socket.emit(encoding === "string" ? answer : new HeldBlob([answer]));
			socket.emit(completed("ordered"));
			socket.dispatchEvent(new Event("close"));
		});
		const observed: unknown[] = [];
		const response = stream(model, context, {
			apiKey,
			transport: "websocket",
			onProviderStreamEvent(event) {
				observed.push(event);
			},
		});
		let settled = false;
		const result = response.result().then((message) => {
			settled = true;
			return message;
		});
		try {
			if (encoding === "held-blob") {
				await entered.promise;
				await setImmediate();
				expect(settled).toBe(false);
			}
		} finally {
			release.resolve();
		}
		expect(await result).toMatchObject({
			stopReason: "stop",
			responseId: "ordered",
			content: [{ type: "text", text: "kept answer" }],
		});
		expect(observed).toEqual([JSON.parse(answer), JSON.parse(completed("ordered"))]);
		const socket = sockets[0];
		if (!socket) throw new Error("Missing socket");
		for (const event of ["message", "error", "close"]) expect(getEventListeners(socket, event)).toEqual([]);
	},
);

test.each(["resolve", "reject"] as const)(
	"cancellation during Blob decoding ignores its late %s and preserves the replacement continuation",
	async (outcome) => {
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>(),
			cancel = new AbortController();
		class HeldBlob extends Blob {
			override async arrayBuffer() {
				entered.resolve();
				await release.promise;
				if (outcome === "reject") throw new Error("Late frame decode failed");
				return super.arrayBuffer();
			}
		}
		let requests = 0;
		const sockets = transport((socket) => {
			if (++requests === 1) {
				socket.emit(new HeldBlob([answer]));
				socket.emit(completed("cancelled"));
			} else socket.emit(completed(`fresh-${requests}`));
		});
		const observed = vi.fn(),
			fetch = vi.fn(async () => {
				throw new Error("Unexpected fallback");
			});
		const options = {
			apiKey,
			sessionId: "cancel-decode",
			transport: "websocket-cached",
			fetch,
		} satisfies OpenAICodexResponsesOptions;
		const pending = stream(model, context, {
			...options,
			signal: cancel.signal,
			onProviderStreamEvent: observed,
		}).result();
		try {
			await entered.promise;
			cancel.abort();
			expect((await pending).stopReason).toBe("aborted");
			expect(sockets[0]?.closes).toBe(1);
			expect((await stream(model, context, options).result()).stopReason).toBe("stop");
			release.resolve();
			await setImmediate();
			expect(observed).not.toHaveBeenCalled();
			expect((await stream(model, context, options).result()).stopReason).toBe("stop");
			expect(sockets).toHaveLength(2);
			expect(sockets[1]?.requests[1]).toMatchObject({ previous_response_id: "fresh-2", input: [] });
			expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
				requests: 3,
				connectionsCreated: 2,
				connectionsReused: 1,
			});
			for (const socket of sockets)
				for (const event of ["message", "error", "close"]) expect(getEventListeners(socket, event)).toEqual([]);
			expect(getEventListeners(cancel.signal, "abort")).toEqual([]);
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			release.resolve();
		}
	},
);
