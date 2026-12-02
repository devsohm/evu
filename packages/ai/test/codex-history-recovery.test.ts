import { getEventListeners } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import {
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexWebSocketDebugStats,
	stream,
} from "../src/api/openai/codex-responses.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-codex-responses"> = {
	id: "history-recovery",
	name: "History recovery",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://provider.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const token = `a.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "history-account" } }))}.b`;
const initial = normalizeContext({ messages: [{ role: "user", content: "first", timestamp: 1 }] });

function transport(malformed = false) {
	const sockets: Socket[] = [],
		requests: unknown[] = [],
		urls: string[] = [];
	class Socket extends EventTarget {
		readyState = 0;
		constructor(url: string) {
			super();
			urls.push(url);
			sockets.push(this);
			queueMicrotask(() => {
				this.readyState = 1;
				this.dispatchEvent(new Event("open"));
			});
		}
		send(json: string) {
			requests.push(JSON.parse(json));
			const id = `reply-${requests.length}`;
			queueMicrotask(() => {
				const frames = malformed
					? ["{"]
					: [
							JSON.stringify({
								type: "response.output_item.done",
								output_index: 0,
								item: {
									type: "message",
									id: `message-${id}`,
									role: "assistant",
									status: "completed",
									content: [{ type: "output_text", text: "Ready", annotations: [] }],
								},
							}),
							JSON.stringify({ type: "response.completed", response: { id, status: "completed" } }),
						];
				for (const data of frames) this.dispatchEvent(new MessageEvent("message", { data }));
			});
		}
		close() {
			this.readyState = 3;
		}
		peerClose() {
			this.readyState = 3;
			this.dispatchEvent(new Event("close"));
		}
	}
	vi.stubGlobal("WebSocket", Socket);
	return { sockets, requests, urls };
}

afterEach(() => {
	closeOpenAICodexWebSocketSessions();
	resetOpenAICodexWebSocketDebugStats();
	vi.unstubAllGlobals();
});

test.each(["request-options", "shorter-history", "edited-prefix"] as const)(
	"cached requests send full context after %s changes",
	async (scenario) => {
		const wire = transport(),
			sessionId = `history-${scenario}`;
		const options = { apiKey: token, sessionId, transport: "websocket-cached" as const };
		const first = await stream(model, initial, options).result();
		expect(first.stopReason).toBe("stop");
		const history =
			scenario === "shorter-history"
				? normalizeContext({ messages: [] })
				: normalizeContext({
						messages: [
							{ role: "user", content: scenario === "edited-prefix" ? "edited" : "first", timestamp: 1 },
							first,
							{ role: "user", content: "next", timestamp: 3 },
						],
					});
		const second = await stream(model, history, {
			...options,
			...(scenario === "request-options" ? { temperature: 0.25 } : {}),
		}).result();
		expect(second.stopReason).toBe("stop");
		expect(wire.sockets).toHaveLength(1);
		expect(wire.urls).toEqual(["wss://provider.invalid/codex/responses"]);
		expect(wire.requests).toHaveLength(2);
		expect(wire.requests[1]).not.toHaveProperty("previous_response_id");
		if (scenario === "shorter-history") expect(wire.requests[1]).toHaveProperty("input", []);
		else {
			expect(wire.requests[1]).toMatchObject({
				input: [
					{ role: "user", content: [{ type: "input_text", text: scenario === "edited-prefix" ? "edited" : "first" }] },
					expect.objectContaining({ type: "message", role: "assistant" }),
					{ role: "user", content: [{ type: "input_text", text: "next" }] },
				],
			});
		}
		if (scenario === "request-options") expect(wire.requests[1]).toHaveProperty("temperature", 0.25);
		expect(getOpenAICodexWebSocketDebugStats(sessionId)).toMatchObject({
			requests: 2,
			connectionsCreated: 1,
			connectionsReused: 1,
			fullContextRequests: 2,
			deltaRequests: 0,
		});
	},
);

test("a cached connection closed by its peer is replaced before the next request", async () => {
	const wire = transport(),
		sessionId = "peer-closed-idle";
	const options = { apiKey: token, sessionId, transport: "websocket-cached" as const };
	expect((await stream(model, initial, options).result()).stopReason).toBe("stop");
	wire.sockets[0]?.peerClose();
	expect((await stream(model, initial, options).result()).stopReason).toBe("stop");
	expect(wire.sockets).toHaveLength(2);
	expect(getOpenAICodexWebSocketDebugStats(sessionId)).toMatchObject({
		requests: 2,
		connectionsCreated: 2,
		connectionsReused: 0,
		websocketFailures: 0,
		sseFallbacks: 0,
	});
});

test("a payload replacement forwards server-side continuation and records its diagnostics", async () => {
	const wire = transport(),
		sessionId = "custom-continuation";
	const result = await stream(model, initial, {
		apiKey: token,
		sessionId,
		transport: "websocket-cached",
		onPayload(payload) {
			if (typeof payload !== "object" || payload === null) throw new Error("Expected the request payload");
			return { ...payload, store: true, input: undefined, previous_response_id: "server-context" };
		},
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(wire.requests).toHaveLength(1);
	expect(wire.requests[0]).toMatchObject({ store: true, previous_response_id: "server-context" });
	expect(wire.requests[0]).not.toHaveProperty("input");
	expect(getOpenAICodexWebSocketDebugStats(sessionId)).toMatchObject({
		requests: 1,
		storeTrueRequests: 1,
		deltaRequests: 1,
		lastInputItems: 0,
		lastDeltaInputItems: 0,
		lastPreviousResponseId: "server-context",
	});
});

test("malformed provider JSON fails without an HTTP fallback and releases the socket listeners", async () => {
	const wire = transport(true),
		fetch = vi.fn<typeof globalThis.fetch>(async () => {
			throw new Error("Malformed JSON must not trigger another provider request");
		});
	const result = await stream(model, initial, {
		apiKey: token,
		sessionId: "malformed-provider-json",
		transport: "websocket",
		fetch,
	}).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain("Invalid Codex WebSocket JSON");
	expect(fetch).not.toHaveBeenCalled();
	expect(wire.requests).toHaveLength(1);
	const socket = wire.sockets[0];
	if (!socket) throw new Error("The provider socket was not created");
	expect(socket.readyState).toBe(3);
	for (const event of ["open", "message", "error", "close"]) expect(getEventListeners(socket, event)).toEqual([]);
});
