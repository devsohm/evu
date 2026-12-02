import { once, getEventListeners } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { EventStreamCodec } from "@smithy/core/event-streams";
import { expect, test, vi } from "vitest";
import { stream } from "../src/api/bedrock/converse-stream.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const codec = new EventStreamCodec(
	(bytes) => new TextDecoder().decode(bytes),
	(text) => new TextEncoder().encode(text),
);
const frame = (type: string, value: object) =>
	codec.encode({
		headers: {
			":message-type": { type: "string", value: "event" },
			":event-type": { type: "string", value: type },
			":content-type": { type: "string", value: "application/json" },
		},
		body: new TextEncoder().encode(JSON.stringify(value)),
	});
const complete = Buffer.concat([
	frame("messageStart", { role: "assistant" }),
	frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Ready" } }),
	frame("contentBlockStop", { contentBlockIndex: 0 }),
	frame("messageStop", { stopReason: "end_turn" }),
]);
const context = normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] });
const env = {
	AWS_BEDROCK_SKIP_AUTH: "1",
	AWS_BEDROCK_FORCE_HTTP1: "1",
	AWS_REGION: "us-east-1",
	NO_PROXY: "127.0.0.1",
};

test.each(["headers", "body"])("Bedrock times out a stalled native %s operation", async (phase) => {
	let response: ServerResponse | undefined;
	const entered = Promise.withResolvers<void>();
	const server = createServer((request, outgoing) => {
		response = outgoing;
		request.resume();
		request.on("end", () => {
			if (phase === "body") {
				outgoing.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
				outgoing.write(frame("messageStart", { role: "assistant" }));
				outgoing.write(frame("contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Ready" } }));
			}
			entered.resolve();
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const caller = new AbortController();
	const model: Model<"bedrock-converse-stream"> = {
		id: "offline",
		name: "Offline",
		api: "bedrock-converse-stream",
		provider: "offline",
		reasoning: false,
		input: ["text"],
		contextWindow: 1000,
		maxTokens: 100,
		baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const timeoutMs = 1500;
	const pending = stream(model, context, { env, signal: caller.signal, timeoutMs, maxRetries: 0 }).result();
	const release = setTimeout(() => {
		if (response === undefined) {
			caller.abort();
		} else if (phase === "headers") {
			response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
			response.end(complete);
		} else {
			response.end(frame("messageStop", { stopReason: "end_turn" }));
		}
	}, timeoutMs + 1000);
	try {
		expect(await Promise.race([entered.promise.then(() => "entered"), pending.then(() => "settled")])).toBe("entered");
		const result = await pending;
		expect(result).toMatchObject({ stopReason: "error", errorMessage: `Request timed out after ${timeoutMs}ms` });
		if (phase === "body") expect(result.content).toEqual([{ type: "text", text: "Ready" }]);
		expect(caller.signal.aborted).toBe(false);
		expect(getEventListeners(caller.signal, "abort")).toEqual([]);
	} finally {
		clearTimeout(release);
		caller.abort();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await pending;
	}
});

test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
	"Bedrock rejects an invalid deadline %s before constructing a native request",
	async (timeoutMs) => {
		const caller = new AbortController();
		const onPayload = vi.fn();
		const model: Model<"bedrock-converse-stream"> = {
			id: "offline",
			name: "Offline",
			api: "bedrock-converse-stream",
			provider: "offline",
			reasoning: false,
			input: ["text"],
			contextWindow: 1000,
			maxTokens: 100,
			baseUrl: "http://127.0.0.1:1",
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const response = stream(model, context, { env, timeoutMs, signal: caller.signal, onPayload, maxRetries: 0 });
		const events: string[] = [];
		for await (const event of response) events.push(event.type);
		expect(await response.result()).toMatchObject({
			stopReason: "error",
			errorMessage: `Invalid timeoutMs: ${String(timeoutMs)}`,
		});
		expect(events).toEqual(["error"]);
		expect(onPayload).not.toHaveBeenCalled();
		expect(caller.signal.aborted).toBe(false);
		expect(getEventListeners(caller.signal, "abort")).toEqual([]);
	},
);
