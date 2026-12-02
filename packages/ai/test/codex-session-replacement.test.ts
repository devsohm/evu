import { once } from "node:events";
import { expect, test } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import {
	closeOpenAICodexWebSocketSessions,
	getOpenAICodexWebSocketDebugStats,
	resetOpenAICodexWebSocketDebugStats,
	stream,
} from "../src/api/openai/codex-responses.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

test.each(["session", "all"] as const)(
	"closing %s sockets cannot let an old request remove its replacement connection",
	async (selection) => {
		const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("The server must have a TCP address");
		const session = "replace-" + selection;
		const secondStarted = Promise.withResolvers<void>();
		const cancel = new AbortController();
		const model: Model<"openai-codex-responses"> = {
			api: "openai-codex-responses",
			provider: "openai-codex",
			id: "offline",
			name: "Offline",
			baseUrl: `http://127.0.0.1:${address.port}`,
			reasoning: false,
			input: ["text"],
			contextWindow: 32000,
			maxTokens: 1024,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		let firstSocket: WebSocket | undefined,
			secondSocket: WebSocket | undefined,
			connections = 0,
			requests = 0;
		server.on("connection", (socket) => {
			const number = ++connections;
			if (number === 1) firstSocket = socket;
			else secondSocket = socket;
			socket.on("message", () => {
				requests++;
				if (number === 1) socket.send('{"type":"response.created","response":{"id":"old"}}');
				else if (requests === 2) secondStarted.resolve();
				else socket.send('{"type":"response.completed","response":{"id":"reused","status":"completed"}}');
			});
		});
		const run = () =>
			stream(model, normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] }), {
				apiKey: "a." + btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "one" } })) + ".b",
				transport: "websocket-cached",
				sessionId: session,
				signal: cancel.signal,
				websocketConnectTimeoutMs: 1000,
				fetch: async () => {
					throw new Error("This scenario must use its WebSocket connection");
				},
			});
		try {
			const first = run();
			expect((await first[Symbol.asyncIterator]().next()).value?.type).toBe("start");
			if (!firstSocket) throw new Error("The old connection did not arrive");
			// Delay the old peer's close acknowledgement until its replacement is registered.
			firstSocket.pause();
			closeOpenAICodexWebSocketSessions(selection === "session" ? session : undefined);
			const second = run();
			await secondStarted.promise;
			firstSocket.resume();
			expect(await first.result()).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringContaining("WebSocket closed"),
			});
			if (!secondSocket) throw new Error("The replacement did not arrive");
			secondSocket.send('{"type":"response.completed","response":{"id":"replacement","status":"completed"}}');
			expect(await second.result()).toMatchObject({ stopReason: "stop", responseId: "replacement" });
			expect(getOpenAICodexWebSocketDebugStats(session)).toMatchObject({ connectionsCreated: 2 });
			resetOpenAICodexWebSocketDebugStats(session);
			expect(await run().result()).toMatchObject({ stopReason: "stop", responseId: "reused" });
			expect(connections).toBe(2);
			expect(requests).toBe(3);
			expect(getOpenAICodexWebSocketDebugStats(session)).toMatchObject({ connectionsCreated: 0, connectionsReused: 1 });
		} finally {
			cancel.abort();
			closeOpenAICodexWebSocketSessions(session);
			resetOpenAICodexWebSocketDebugStats(session);
			for (const socket of server.clients) socket.terminate();
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		}
	},
);
