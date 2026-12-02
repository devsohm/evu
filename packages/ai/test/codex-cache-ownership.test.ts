import { afterEach, expect, test, vi } from "vitest";
import {
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexWebSocketDebugStats,
	stream,
} from "../src/api/openai/codex-responses.ts";
import type { Model, ProviderHeaders } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-codex-responses"> = {
	id: "cache-ownership",
	name: "Cache ownership",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://provider.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const apiKey = `a.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "cache-account" } }))}.b`;
const context = normalizeContext({ messages: [{ role: "user", content: "Ready?", timestamp: 0 }] });

function transport(withState: boolean, failClose = false) {
	const sockets: Socket[] = [];
	class Socket extends EventTarget {
		readonly requests: unknown[] = [];
		readonly url: string;
		readonly headers: Headers;
		closes = 0;
		constructor(url: string, options: { headers: Record<string, string> }) {
			super();
			this.url = url;
			this.headers = new Headers(options.headers);
			sockets.push(this);
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}
		send(json: string) {
			this.requests.push(JSON.parse(json));
			queueMicrotask(() => {
				this.dispatchEvent(
					new MessageEvent("message", {
						data: JSON.stringify({
							type: "response.completed",
							response: { id: `response-${this.requests.length}`, status: "completed" },
						}),
					}),
				);
			});
		}
		close() {
			this.closes++;
			if (failClose) throw new Error("Transport is already gone");
		}
	}
	vi.stubGlobal(
		"WebSocket",
		withState
			? class extends Socket {
					readyState = "open";
				}
			: Socket,
	);
	return sockets;
}

afterEach(() => {
	closeOpenAICodexWebSocketSessions();
	resetOpenAICodexWebSocketDebugStats();
	vi.unstubAllGlobals();
});

test.each([false, true])("a custom socket with a nonnumeric ready state remains reusable (%s)", async (withState) => {
	const sockets = transport(withState);
	const options = { apiKey, env: {}, sessionId: "custom-ready-state", transport: "websocket" as const };
	for (let index = 0; index < 2; index++) {
		const result = await stream(model, context, options).result();
		expect(result).toMatchObject({ stopReason: "stop", content: [] });
	}
	expect(sockets).toHaveLength(1);
	expect(sockets[0]?.requests).toHaveLength(2);
	expect(sockets[0]?.closes).toBe(0);
	expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
		requests: 2,
		connectionsCreated: 1,
		connectionsReused: 1,
	});
});

test.each(["URL", "authorization", "header value", "removed header"] as const)(
	"a changed %s replaces the idle socket and its continuation",
	async (change) => {
		const sockets = transport(false),
			sessionId = "changed-handshake";
		const options = {
			apiKey,
			sessionId,
			transport: "websocket-cached" as const,
			headers: { "X-Tenant": "first" },
			fetch: async () => {
				throw new Error("Unexpected HTTP fallback");
			},
		};
		expect((await stream(model, context, options).result()).stopReason).toBe("stop");
		const nextModel = change === "URL" ? { ...model, baseUrl: "https://replacement.invalid" } : model;
		const nextKey =
			change === "authorization"
				? `a.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "cache-account" }, rotated: true }))}.b`
				: apiKey;
		const nextHeaders: ProviderHeaders =
			change === "removed header" ? {} : { "x-tenant": change === "header value" ? "second" : "first" };
		const nextOptions = { ...options, apiKey: nextKey, headers: nextHeaders };
		expect((await stream(nextModel, context, nextOptions).result()).stopReason).toBe("stop");
		expect(sockets).toHaveLength(2);
		expect(sockets[0]?.closes).toBe(1);
		expect(sockets[1]?.url).toBe(`${nextModel.baseUrl.replace("https:", "wss:")}/codex/responses`);
		expect(sockets[1]?.headers.get("authorization")).toBe(`Bearer ${nextKey}`);
		expect(sockets[1]?.headers.get("x-tenant")).toBe(
			change === "removed header" ? null : change === "header value" ? "second" : "first",
		);
		expect(sockets[1]?.requests[0]).toEqual(sockets[0]?.requests[0]);
		expect(sockets[1]?.requests[0]).not.toHaveProperty("previous_response_id");
		expect((await stream(nextModel, context, nextOptions).result()).stopReason).toBe("stop");
		expect(sockets).toHaveLength(2);
		expect(sockets[1]?.requests[1]).toMatchObject({ previous_response_id: "response-1", input: [] });
		closeOpenAICodexWebSocketSessions(sessionId);
		expect(sockets.map((socket) => socket.closes)).toEqual([1, 1]);
	},
);

test("equivalent handshake headers reuse the socket despite header case and insertion order", async () => {
	const sockets = transport(false);
	const options = { apiKey, sessionId: "normalized-handshake", transport: "websocket-cached" as const };
	const cases: ProviderHeaders[] = [
		{ "X-Tenant": "first", "X-Route": "stable" },
		{ "x-route": "stable", "x-tenant": "first" },
	];
	for (const headers of cases)
		expect((await stream(model, context, { ...options, headers }).result()).stopReason).toBe("stop");
	expect(sockets).toHaveLength(1);
	expect(sockets[0]?.requests[1]).toMatchObject({ previous_response_id: "response-1", input: [] });
});

test("cancelling a concurrent changed endpoint leaves the busy session owner reusable", async () => {
	const sockets = transport(false),
		entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>(),
		cancel = new AbortController();
	const options = { apiKey, sessionId: "busy-changed-handshake", transport: "websocket-cached" as const };
	const first = stream(model, context, {
		...options,
		async onProviderStreamEvent() {
			entered.resolve();
			await release.promise;
		},
	}).result();
	try {
		await entered.promise;
		const changed = await stream({ ...model, baseUrl: "https://concurrent.invalid" }, context, {
			...options,
			headers: { "X-Tenant": "concurrent" },
			signal: cancel.signal,
			onProviderStreamEvent() {
				cancel.abort();
			},
		}).result();
		expect(changed.stopReason).toBe("aborted");
		expect(sockets).toHaveLength(2);
		expect(sockets[1]?.url).toBe("wss://concurrent.invalid/codex/responses");
		expect(sockets[1]?.headers.get("x-tenant")).toBe("concurrent");
		expect(sockets[1]?.requests[0]).not.toHaveProperty("previous_response_id");
		expect(sockets.map((socket) => socket.closes)).toEqual([0, 1]);
	} finally {
		release.resolve();
		await first;
	}
	expect((await first).stopReason).toBe("stop");
	expect((await stream(model, context, options).result()).stopReason).toBe("stop");
	expect(sockets).toHaveLength(2);
	expect(sockets[0]?.requests[1]).toMatchObject({ previous_response_id: "response-1", input: [] });
	closeOpenAICodexWebSocketSessions(options.sessionId);
	expect(sockets.map((socket) => socket.closes)).toEqual([1, 1]);
});

test("a busy session socket stays owned by its first request while a concurrent call uses another socket", async () => {
	const sockets = transport(false),
		entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const options = { apiKey, env: {}, sessionId: "busy-cache", transport: "websocket-cached" as const };
	const first = stream(model, context, {
		...options,
		async onProviderStreamEvent() {
			entered.resolve();
			await release.promise;
		},
	}).result();
	try {
		await entered.promise;
		expect((await stream(model, context, options).result()).stopReason).toBe("stop");
		expect(sockets).toHaveLength(2);
		expect(sockets.map((socket) => socket.requests.length)).toEqual([1, 1]);
		expect(sockets.map((socket) => socket.closes)).toEqual([0, 1]);
	} finally {
		release.resolve();
		await first;
	}
	expect((await first).stopReason).toBe("stop");
	expect((await stream(model, context, options).result()).stopReason).toBe("stop");
	expect(sockets).toHaveLength(2);
	expect(sockets.map((socket) => socket.requests.length)).toEqual([2, 1]);
	expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
		requests: 3,
		connectionsCreated: 2,
		connectionsReused: 1,
	});
});

test("session cleanup forgets a cached socket even when the external transport refuses close", async () => {
	const sockets = transport(false, true);
	const options = { apiKey, env: {}, sessionId: "failed-close", transport: "websocket" as const };
	expect((await stream(model, context, options).result()).stopReason).toBe("stop");
	expect(() => closeOpenAICodexWebSocketSessions(options.sessionId)).not.toThrow();
	expect(sockets[0]?.closes).toBe(1);
	expect((await stream(model, context, options).result()).stopReason).toBe("stop");
	expect(sockets).toHaveLength(2);
	expect(getOpenAICodexWebSocketDebugStats(options.sessionId)).toMatchObject({
		requests: 2,
		connectionsCreated: 2,
		connectionsReused: 0,
	});
});
