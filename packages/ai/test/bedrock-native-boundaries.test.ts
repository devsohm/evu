import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { EventStreamCodec } from "@smithy/core/event-streams";
import { expect, test } from "vitest";
import { stream } from "../src/api/bedrock/converse-stream.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const context = normalizeContext({ messages: [{ role: "user", content: "Respond", timestamp: 0 }] });
const options = {
	env: {
		AWS_BEDROCK_SKIP_AUTH: "1",
		AWS_BEDROCK_FORCE_HTTP1: "1",
		AWS_REGION: "us-east-1",
		NO_PROXY: "127.0.0.1",
	},
};
async function endpoint(reply: (response: ServerResponse) => void) {
	let requests = 0;
	const server = createServer((request, response) => {
		request.resume();
		request.once("end", () => {
			requests++;
			reply(response);
		});
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (address === null || typeof address === "string") throw new Error("The HTTP fixture did not acquire a port");
	const model: Model<"bedrock-converse-stream"> = {
		api: "bedrock-converse-stream",
		provider: "bedrock",
		id: "boundary-model",
		name: "Boundary model",
		baseUrl: `http://127.0.0.1:${address.port}`,
		reasoning: false,
		input: ["text"],
		contextWindow: 32000,
		maxTokens: 1024,
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	};
	return {
		model,
		get requests() {
			return requests;
		},
		async [Symbol.asyncDispose]() {
			server.closeAllConnections();
			await new Promise<void>((resolve) => server.close(() => resolve()));
		},
	};
}
function eventStream(events: readonly [string, unknown][]): Buffer {
	const codec = new EventStreamCodec(
		(bytes) => new TextDecoder().decode(bytes),
		(text) => new TextEncoder().encode(text),
	);
	return Buffer.concat(
		events.map(([type, value]) =>
			codec.encode({
				headers: {
					":message-type": { type: "string", value: "event" },
					":event-type": { type: "string", value: type },
					":content-type": { type: "string", value: "application/json" },
				},
				body: new TextEncoder().encode(JSON.stringify(value)),
			}),
		),
	);
}

test("native Bedrock honors an explicit zero retry limit", async () => {
	await using host = await endpoint((response) => {
		response.writeHead(429, { "content-type": "application/json" });
		response.end(JSON.stringify({ message: "Try again later" }));
	});
	const result = await stream(host.model, context, { ...options, maxRetries: 0 }).result();
	expect(result.stopReason).toBe("error");
	expect(host.requests).toBe(1);
});

test.each([
	{ inputTokens: 0, outputTokens: 0, totalTokens: 0, expected: 0 },
	{ inputTokens: 0, outputTokens: 4, totalTokens: 0, expected: 4 },
	{ inputTokens: 3, outputTokens: 0, totalTokens: 0, expected: 3 },
])("native Bedrock usage keeps $inputTokens input and $outputTokens output tokens", async ({ expected, ...usage }) => {
	const body = eventStream([
		["messageStart", { role: "assistant" }],
		["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Ready" } }],
		["contentBlockStop", { contentBlockIndex: 0 }],
		["messageStop", { stopReason: "end_turn" }],
		["metadata", { usage }],
	]);
	await using server = await endpoint((response) => {
		response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
		response.end(body);
	});
	const result = await stream(server.model, context, options).result();
	expect(result).toMatchObject({
		stopReason: "stop",
		content: [{ type: "text", text: "Ready" }],
		usage: { input: usage.inputTokens, output: usage.outputTokens, totalTokens: expected },
	});
	expect(result.usage.cost.total).toBe((usage.inputTokens + 2 * usage.outputTokens) / 1_000_000);
	expect(server.requests).toBe(1);
});

test("native Bedrock ignores empty deltas without losing a later text block or its finish reason", async () => {
	const body = eventStream([
		["messageStart", { role: "assistant" }],
		["contentBlockDelta", { contentBlockIndex: 0, delta: {} }],
		["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Ready" } }],
		["contentBlockStop", { contentBlockIndex: 0 }],
		["messageStop", { stopReason: "end_turn" }],
	]);
	await using server = await endpoint((response) => {
		response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
		response.end(body);
	});
	const result = await stream(server.model, context, options).result();
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
	expect(server.requests).toBe(1);
});

test.each([
	{
		code: "ValidationException",
		message: "Data retention mode is unavailable",
		prefix: "Validation error",
		hint: true,
	},
	{
		code: "UnlistedException",
		message: "The request needs a different setting",
		prefix: "UnlistedException",
		hint: false,
	},
])("native Bedrock retains $code details and a bounded request ID", async ({ code, message, prefix, hint }) => {
	await using server = await endpoint((response) => {
		response.writeHead(400, { "content-type": "application/json", "x-amzn-errortype": code, "x-amzn-requestid": "" });
		response.end(JSON.stringify({ message }));
	});
	const result = await stream(server.model, context, options).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toContain(`${prefix}: ${message}`);
	expect(
		result.errorMessage?.includes("https://docs.aws.amazon.com/bedrock/latest/userguide/data-retention.html"),
	).toBe(hint);
	expect(result.diagnostics).toContainEqual(
		expect.objectContaining({
			type: "bedrock_response_failure",
			details: { status: 400, errorCode: code },
		}),
	);
	expect(server.requests).toBe(1);
});

test("native Bedrock keeps streamed JSON arguments when empty and mismatched deltas arrive", async () => {
	const body = eventStream([
		["messageStart", { role: "assistant" }],
		["contentBlockStart", { contentBlockIndex: 0, start: { toolUse: { toolUseId: "", name: "" } } }],
		["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Not a tool argument" } }],
		["contentBlockDelta", { contentBlockIndex: 0, delta: { reasoningContent: { text: "Not a tool argument" } } }],
		["contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: "" } } }],
		["contentBlockDelta", { contentBlockIndex: 0, delta: { toolUse: { input: '{"value":7}' } } }],
		["contentBlockStop", { contentBlockIndex: 0 }],
		["messageStop", { stopReason: "tool_use" }],
	]);
	await using server = await endpoint((response) => {
		response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
		response.end(body);
	});
	const result = await stream(server.model, context, options).result();
	expect(result.stopReason).toBe("toolUse");
	expect(result.content).toEqual([{ type: "toolCall", id: "", name: "", arguments: { value: 7 } }]);
	expect(server.requests).toBe(1);
});

test.each([
	{ status: 409, expected: "409: The extension could not resolve this request" },
	{ status: undefined, expected: "The extension rejected the payload" },
])("a payload-hook failure keeps its response-body details with status $status", async ({ status, expected }) => {
	await using server = await endpoint((response) => response.end());
	const failure = Object.assign(new Error("The extension rejected the payload"), {
		status,
		body: "The extension could not resolve this request",
	});
	const result = await stream(server.model, context, {
		...options,
		onPayload() {
			throw failure;
		},
	}).result();
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toBe(expected);
	expect(result.content).toEqual([]);
	expect(server.requests).toBe(0);
});

test("native Bedrock ignores a content start without a tool and keeps the next text block", async () => {
	const body = eventStream([
		["messageStart", { role: "assistant" }],
		["contentBlockStart", { contentBlockIndex: 7, start: {} }],
		["contentBlockStop", { contentBlockIndex: 7 }],
		["contentBlockDelta", { contentBlockIndex: 0, delta: { text: "Ready" } }],
		["contentBlockStop", { contentBlockIndex: 0 }],
		["messageStop", { stopReason: "end_turn" }],
	]);
	await using server = await endpoint((response) => {
		response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
		response.end(body);
	});
	const result = await stream(server.model, context, options).result();
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
	expect(server.requests).toBe(1);
});

test.each(["user", "assistant"] as const)(
	"native Bedrock preserves known text when imported %s content contains a provider-specific block",
	async (role) => {
		const body = eventStream([
			["messageStart", { role: "assistant" }],
			["messageStop", { stopReason: "end_turn" }],
		]);
		await using server = await endpoint((response) => {
			response.writeHead(200, { "content-type": "application/vnd.amazon.eventstream" });
			response.end(body);
		});
		const content = [
			{ type: "provider-specific", value: "retained in the imported archive" },
			{ type: "text", text: "Visible" },
		];
		const imported: unknown = {
			messages: [
				role === "user"
					? { role, content, timestamp: 0 }
					: {
							...fauxAssistantMessage([]),
							api: server.model.api,
							provider: server.model.provider,
							model: server.model.id,
							content,
						},
			],
		};
		let sent: unknown;
		const response: ReturnType<typeof stream> = Reflect.apply(stream, undefined, [
			server.model,
			imported,
			{
				...options,
				onPayload(payload: unknown) {
					sent = structuredClone(payload);
				},
			},
		]);
		expect(await response.result()).toMatchObject({ stopReason: "stop", content: [] });
		expect(sent).toMatchObject({ messages: [{ role, content: [{ text: "Visible" }] }] });
		expect(server.requests).toBe(1);
	},
);
