import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ConverseStreamCommandInput } from "@aws-sdk/client-bedrock-runtime";
import { Type } from "typebox";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { markStrictToolLimitsExceeded } from "../src/api/shared/strict-tool-limits.ts";
import { cleanupSessionResources } from "../src/session-resources.ts";
type Middleware = (next: (args: unknown) => Promise<unknown>) => (args: unknown) => Promise<unknown>;
const sdk = vi.hoisted(() => ({
	configs: [] as Record<string, unknown>[],
	requests: [] as unknown[],
	middleware: [] as { handler: Middleware; options: { step: string; name: string } }[],
	send: vi.fn(),
}));
vi.mock("@aws-sdk/client-bedrock-runtime", async (importOriginal) => {
	const original = await importOriginal<typeof import("@aws-sdk/client-bedrock-runtime")>();
	return {
		...original,
		BedrockRuntimeClient: class {
			constructor(config: Record<string, unknown>) {
				sdk.configs.push(config);
			}
			middlewareStack = {
				add: (handler: Middleware, options: { step: string; name: string }) =>
					sdk.middleware.push({ handler, options }),
			};
			send(command: { input: unknown }) {
				sdk.requests.push(command.input);
				return sdk.send();
			}
		},
	};
});

import { BedrockRuntimeServiceException } from "@aws-sdk/client-bedrock-runtime";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { HttpRequest } from "@smithy/core/transport";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import { bedrockClient } from "../src/api/bedrock/client.ts";
import { stream, streamSimple, type BedrockOptions } from "../src/api/bedrock/converse-stream.ts";
const model: Model<"bedrock-converse-stream"> = {
	api: "bedrock-converse-stream",
	provider: "bedrock",
	id: "us.anthropic.claude-opus-4-8",
	name: "Claude Opus 4.8",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	reasoning: true,
	input: ["text", "image"],
	contextWindow: 100000,
	maxTokens: 8192,
	cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 3 },
	compat: { supportsStrictMode: true },
};
const context = normalizeContext({
	systemPrompt: "Be precise",
	messages: [{ role: "user", content: "hello", timestamp: 0 }],
});
function response(events: object[]) {
	return {
		$metadata: { httpStatusCode: 200, requestId: "request-1" },
		stream: (async function* () {
			yield* events;
		})(),
	};
}
beforeEach(() => {
	sdk.configs.length = sdk.requests.length = sdk.middleware.length = 0;
	sdk.send
		.mockReset()
		.mockImplementation(async () =>
			response([
				{ messageStart: { role: "assistant" } },
				{ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "answer" } } },
				{ contentBlockStop: { contentBlockIndex: 0 } },
				{ messageStop: { stopReason: "end_turn" } },
			]),
		);
});
afterEach(() => vi.unstubAllEnvs());
async function payload(m = model, options: BedrockOptions = {}): Promise<ConverseStreamCommandInput> {
	let captured: ConverseStreamCommandInput | undefined;
	await stream(m, context, {
		...options,
		onPayload: (value) => {
			captured = value as ConverseStreamCommandInput;
			throw new Error("captured");
		},
	}).result();
	if (!captured) throw new Error("Request was not built");
	return captured;
}
describe("Bedrock adapter", () => {
	it("sends the replacement payload returned by an application hook", async () => {
		const replacement: ConverseStreamCommandInput = {
			modelId: "routed-model",
			messages: [{ role: "user", content: [{ text: "replacement input" }] }],
			inferenceConfig: { maxTokens: 17 },
		};
		const onPayload = vi.fn(() => replacement);
		const result = await stream(model, context, { onPayload }).result();
		expect(onPayload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelId: model.id }), model);
		expect(sdk.requests).toEqual([replacement]);
		expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "answer" }] });
	});
	it("simple mode uses model defaults when no options object is supplied", async () => {
		expect((await streamSimple(model, context).result()).stopReason).toBe("stop");
		expect(sdk.requests).toEqual([
			expect.objectContaining({ modelId: model.id, inferenceConfig: { maxTokens: 8192 } }),
		]);
	});
	it("reports an SDK response without a request ID using an empty header record", async () => {
		sdk.send.mockResolvedValue({
			...response([{ messageStart: { role: "assistant" } }, { messageStop: { stopReason: "end_turn" } }]),
			$metadata: { httpStatusCode: 200 },
		});
		const onResponse = vi.fn();
		const result = await stream(model, context, { onResponse }).result();
		expect(onResponse).toHaveBeenCalledExactlyOnceWith({ status: 200, headers: {} }, model);
		expect(result.stopReason).toBe("stop");
	});
	it("forwards an adaptive effort mapping and scoped long-cache default", async () => {
		const request = await payload(
			{ ...model, thinkingLevelMap: { high: "max" } },
			{ reasoning: "high", env: { EVU_CACHE_RETENTION: "long" } },
		);
		expect(request.additionalModelRequestFields).toMatchObject({ output_config: { effort: "max" } });
		expect(request.system).toEqual([{ text: "Be precise" }, { cachePoint: { type: "default", ttl: "1h" } }]);
	});
	it.each(["profile", "custom-endpoint"] as const)("resolves an unconfigured region through %s", (mode) => {
		vi.stubEnv("AWS_REGION", undefined);
		vi.stubEnv("AWS_DEFAULT_REGION", undefined);
		vi.stubEnv("AWS_PROFILE", mode === "profile" ? "fixture-profile" : undefined);
		bedrockClient(mode === "profile" ? model : { ...model, baseUrl: "https://gateway.invalid" }, {});
		if (mode === "profile") {
			expect(sdk.configs[0]).toMatchObject({ profile: "fixture-profile" });
			expect(sdk.configs[0]).not.toHaveProperty("region");
			expect(sdk.configs[0]).not.toHaveProperty("endpoint");
		} else expect(sdk.configs[0]).toMatchObject({ endpoint: "https://gateway.invalid", region: "us-east-1" });
	});
	it("retains SDK endpoint configuration when it cannot infer an endpoint region", () => {
		vi.stubEnv("AWS_REGION", undefined);
		vi.stubEnv("AWS_DEFAULT_REGION", undefined);
		vi.stubEnv("AWS_PROFILE", undefined);
		bedrockClient({ ...model, baseUrl: "not a URL" }, {});
		expect(sdk.configs[0]).toMatchObject({ endpoint: "not a URL", region: "us-east-1" });
	});
	it("response middleware forwards non-HTTP SDK results without inventing response headers", async () => {
		const onResponse = vi.fn();
		const built = bedrockClient(model, { onResponse });
		const middleware = sdk.middleware.find((entry) => entry.options.step === "deserialize");
		if (!middleware) throw new Error("Response observation middleware must be installed");
		for (const response of [
			undefined,
			null,
			{ statusCode: 200 },
			{ statusCode: "200", headers: {} },
			{ statusCode: 200, headers: null },
		]) {
			const result = { response, output: { saved: true } };
			expect(await middleware.handler(async () => result)({})).toBe(result);
		}
		expect(built.observedResponse()).toBe(false);
		expect(onResponse).not.toHaveBeenCalled();
	});
	it("custom-header middleware leaves SDK arguments without a header bag intact", async () => {
		bedrockClient(model, { headers: { "x-fixture": "value" } });
		const middleware = sdk.middleware.find((entry) => entry.options.step === "build");
		if (!middleware) throw new Error("Custom header middleware must be installed");
		for (const args of [{}, { request: null }, { request: { body: "unserialized" } }]) {
			const next = vi.fn(async (value) => value);
			expect(await middleware.handler(next)(args)).toBe(args);
			expect(next).toHaveBeenCalledExactlyOnceWith(args);
		}
	});
	it.each([false, true])("passes scoped static credentials with an optional session token: %s", async (temporary) => {
		vi.stubEnv("AWS_PROFILE", undefined);
		vi.stubEnv("AWS_SESSION_TOKEN", undefined);
		const env = {
			AWS_ACCESS_KEY_ID: "fixture-access",
			AWS_SECRET_ACCESS_KEY: "fixture-secret",
			AWS_SESSION_TOKEN: temporary ? "fixture-session" : "",
		};
		expect((await stream(model, context, { env, identity: { userAgent: "short" } }).result()).stopReason).toBe("stop");
		expect(sdk.configs[0]).toMatchObject({
			customUserAgent: [["evu"]],
			credentials: {
				accessKeyId: "fixture-access",
				secretAccessKey: "fixture-secret",
				...(temporary ? { sessionToken: "fixture-session" } : {}),
			},
		});
		if (!temporary) expect(sdk.configs[0].credentials).not.toHaveProperty("sessionToken");
	});
	it("routes both HTTP agents through the scoped proxy without opening a connection", async () => {
		bedrockClient(model, { env: { HTTPS_PROXY: "http://127.0.0.1:3128", NO_PROXY: "" } });
		const handler = sdk.configs[0].requestHandler;
		if (!(handler instanceof NodeHttpHandler)) throw new Error("The proxy requires a Node HTTP handler");
		try {
			await expect(
				handler.handle(
					new HttpRequest({ protocol: "http:", hostname: "provider.invalid", method: "GET", path: "/", headers: {} }),
					{ abortSignal: AbortSignal.abort() },
				),
			).rejects.toMatchObject({ name: "AbortError" });
			const config = await handler.httpHandlerConfigs();
			expect(config.httpAgent).toBeInstanceOf(HttpProxyAgent);
			expect(config.httpsAgent).toBeInstanceOf(HttpsProxyAgent);
			if (!(config.httpAgent instanceof HttpProxyAgent) || !(config.httpsAgent instanceof HttpsProxyAgent))
				throw new Error("Both proxy agents must be configured");
			expect(config.httpAgent.proxy.href).toBe("http://127.0.0.1:3128/");
			expect(config.httpsAgent.proxy.href).toBe("http://127.0.0.1:3128/");
		} finally {
			handler.destroy();
		}
	});
	it.each([
		{ baseUrl: "https://bedrock-runtime.ap-south-1.amazonaws.com", options: {}, region: "ap-south-1" },
		{ baseUrl: "https://gateway.invalid", options: {}, region: "us-east-1" },
		{ baseUrl: "https://gateway.invalid", options: { region: "eu-west-3" }, region: "eu-west-3" },
		{
			baseUrl: "https://gateway.invalid",
			options: { env: { AWS_DEFAULT_REGION: "ca-central-1" } },
			region: "ca-central-1",
		},
	])("selects $region outside Node for $baseUrl", ({ baseUrl, options, region }) => {
		vi.stubGlobal("process", undefined);
		try {
			bedrockClient({ ...model, baseUrl }, options);
		} finally {
			vi.unstubAllGlobals();
		}
		expect(sdk.configs[0]).toMatchObject({ region, endpoint: baseUrl });
	});
	it("a browser process shim with a profile uses a concrete region without Node's profile loader", () => {
		vi.stubGlobal("process", { env: { AWS_PROFILE: "browser-profile" }, versions: {} });
		try {
			bedrockClient(model, { identity: { userAgent: "short" } });
		} finally {
			vi.unstubAllGlobals();
		}
		expect(sdk.configs[0]).toMatchObject({ profile: "browser-profile", region: "us-east-1" });
		expect(sdk.configs[0]).not.toHaveProperty("endpoint");
		expect(sdk.configs[0]).not.toHaveProperty("requestHandler");
	});
	it("shares session fallback state and restores strict sampling after session cleanup", async () => {
		const sessionId = "bedrock-remembered-limit";
		const transcript = normalizeContext({
			messages: context.messages,
			tools: [
				{
					name: "lookup",
					description: "Look up an item",
					parameters: Type.Object({ id: Type.String() }),
					constrainedSampling: { type: "json_schema", strict: "prefer" },
				},
			],
		});
		markStrictToolLimitsExceeded(sessionId);
		try {
			expect((await stream(model, transcript, { sessionId }).result()).stopReason).toBe("stop");
			cleanupSessionResources(sessionId);
			expect((await stream(model, transcript, { sessionId }).result()).stopReason).toBe("stop");
			const requests = sdk.requests as ConverseStreamCommandInput[];
			expect(requests[0].toolConfig?.tools?.[0]).not.toHaveProperty("toolSpec.strict");
			expect(requests[1].toolConfig?.tools?.[0]).toMatchObject({ toolSpec: { strict: true } });
		} finally {
			cleanupSessionResources(sessionId);
		}
	});
	it("retries a strict-schema capacity rejection once while preserving required constraints", async () => {
		const failure = new BedrockRuntimeServiceException({
			name: "ValidationException",
			message: "The compiled grammar is too large",
			$fault: "client",
			$metadata: { httpStatusCode: 400 },
		});
		sdk.send.mockRejectedValueOnce(failure);
		const parameters = Type.Object({ text: Type.String(), limit: Type.Optional(Type.Number()) });
		const result = await stream(
			model,
			normalizeContext({
				tools: [
					{
						name: "flexible",
						description: "Read",
						parameters,
						constrainedSampling: { type: "json_schema", strict: "prefer" },
					},
					{
						name: "required",
						description: "Write",
						parameters,
						constrainedSampling: { type: "json_schema", strict: "require" },
					},
				],
				messages: [{ role: "user", content: "work", timestamp: 0 }],
			}),
		).result();
		expect(result.stopReason).toBe("stop");
		const requests = sdk.requests as ConverseStreamCommandInput[];
		expect(requests).toHaveLength(2);
		expect(requests[0].toolConfig?.tools?.[0]).toMatchObject({ toolSpec: { strict: true } });
		expect(requests[1].toolConfig?.tools?.[0]).toMatchObject({ toolSpec: { inputSchema: { json: parameters } } });
		expect(requests[1].toolConfig?.tools?.[0]).not.toHaveProperty("toolSpec.strict");
		expect(requests[1].toolConfig?.tools?.[1]).toMatchObject({ toolSpec: { strict: true } });
		expect(result.diagnostics?.[0].type).toBe("bedrock_strict_tools_fallback");
	});
	it("streams tool input without exposing private parser state", async () => {
		const frames = [
			{ messageStart: { role: "assistant" } },
			{ contentBlockStart: { contentBlockIndex: 7, start: { toolUse: { toolUseId: "call-1", name: "read" } } } },
			{ contentBlockDelta: { contentBlockIndex: 7, delta: { toolUse: { input: '{"path":"file"}' } } } },
			{ contentBlockStop: { contentBlockIndex: 7 } },
			{ messageStop: { stopReason: "tool_use" } },
		];
		sdk.send.mockResolvedValue({
			$metadata: { httpStatusCode: 200 },
			stream: (async function* () {
				for (const frame of frames) {
					await new Promise((resolve) => setImmediate(resolve));
					yield frame;
				}
			})(),
		});
		const snapshots = [];
		for await (const event of stream(model, context))
			if (event.type === "toolcall_start" || event.type === "toolcall_delta" || event.type === "toolcall_end")
				snapshots.push(structuredClone(event.partial.content[0]));
		expect(snapshots).toEqual([
			{ type: "toolCall", id: "call-1", name: "read", arguments: {} },
			{
				type: "toolCall",
				id: "call-1",
				name: "read",
				arguments: { path: "file" },
			},
			{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "file" } },
		]);
	});
	it("preserves profile precedence, bearer authentication and ARN region routing", async () => {
		vi.stubEnv("AWS_ACCESS_KEY_ID", "ambient");
		vi.stubEnv("AWS_SECRET_ACCESS_KEY", "ambient-secret");
		vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", undefined);
		const env = { NO_PROXY: "*", AWS_BEDROCK_FORCE_HTTP1: "0", AWS_BEDROCK_SKIP_AUTH: "0" };
		await stream(model, context, { profile: "explicit", apiKey: "bearer", region: "eu-west-1", env }).result();
		expect(sdk.configs[0]).toEqual({
			profile: "explicit",
			customUserAgent: [["evu", "0.1.0-rc.2"]],
			region: "eu-west-1",
			token: { token: "bearer" },
			authSchemePreference: ["httpBearerAuth"],
		});
		await stream(
			{
				...model,
				id: "arn:aws-us-gov:bedrock:us-gov-west-1:1:application-inference-profile/id",
				baseUrl: "https://proxy.invalid",
			},
			context,
			{ env: { ...env, AWS_PROFILE: "scoped" }, region: "eu-west-1" },
		).result();
		expect(sdk.configs[1]).toEqual({
			customUserAgent: [["evu", "0.1.0-rc.2"]],
			profile: "scoped",
			endpoint: "https://proxy.invalid",
			region: "us-gov-west-1",
		});
	});
	it("resolves the client user-agent mode once during client setup", async () => {
		let reads = 0;
		const result = await stream(model, context, {
			identity: {
				get userAgent() {
					return { custom: `bedrock-client-${++reads}` };
				},
			},
		}).result();
		expect({ reads, agent: sdk.configs[0].customUserAgent, stop: result.stopReason }).toEqual({
			reads: 1,
			agent: "bedrock-client-1",
			stop: "stop",
		});
	});
	it("selects adaptive and budget reasoning while respecting GovCloud restrictions", async () => {
		expect((await payload(model, { reasoning: "xhigh" })).additionalModelRequestFields).toEqual({
			thinking: { type: "adaptive", display: "summarized", block_binding: { prefix_mismatch_behavior: "drop_block" } },
			output_config: { effort: "xhigh" },
			anthropic_beta: ["thinking-binding-controls-2026-08-01"],
		});
		expect(
			(await payload(model, { reasoning: "medium", region: "us-gov-east-1" })).additionalModelRequestFields,
		).toEqual({ thinking: { type: "adaptive" }, output_config: { effort: "medium" } });
		expect(
			(
				await payload(
					{ ...model, id: "us.anthropic.claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
					{ reasoning: "high", thinkingBudgets: { high: 3000 }, interleavedThinking: false },
				)
			).additionalModelRequestFields,
		).toEqual({ thinking: { type: "enabled", budget_tokens: 3000, display: "summarized" } });
		expect(
			(await payload({ ...model, id: "global.openai.gpt-6-sol", name: "GPT-6" }, { reasoning: "max" }))
				.additionalModelRequestFields,
		).toEqual({ reasoning: { effort: "max" } });
	});
	it("keeps raw callbacks ordered and bills cache writes at their recorded retention", async () => {
		const frames = [
			{ messageStart: { role: "assistant" } },
			{ contentBlockDelta: { contentBlockIndex: 0, delta: { text: "answer" } } },
			{
				metadata: {
					usage: {
						inputTokens: 100,
						outputTokens: 20,
						cacheWriteInputTokens: 1000000,
						cacheReadInputTokens: 10,
						totalTokens: 1000130,
						cacheDetails: [
							{ ttl: "1h", inputTokens: 400000 },
							{ ttl: "5m", inputTokens: 600000 },
						],
					},
				},
			},
			{ messageStop: { stopReason: "end_turn" } },
		];
		sdk.send.mockResolvedValue(response(frames));
		const received: unknown[] = [],
			responses: unknown[] = [];
		const result = await stream(model, context, {
			onResponse: (value) => {
				responses.push(value);
			},
			onProviderStreamEvent: (item) => {
				received.push(item);
			},
		}).result();
		expect(received).toEqual(frames);
		expect(received[0]).toBe(frames[0]);
		expect(responses).toEqual([{ status: 200, headers: { "x-amzn-requestid": "request-1" } }]);
		expect(result).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "answer" }],
			usage: { cacheWrite: 1000000, cacheWrite1h: 400000, totalTokens: 1000130 },
		});
		expect(result.usage.cost.cacheWrite).toBeCloseTo(3.4, 12);
	});
	it("joins redacted bytes even when a stream fails before its block stop", async () => {
		sdk.send.mockResolvedValue({
			$metadata: { httpStatusCode: 200, requestId: "request-1" },
			stream: (async function* () {
				yield { messageStart: { role: "assistant" } };
				yield {
					contentBlockDelta: {
						contentBlockIndex: 0,
						delta: { reasoningContent: { redactedContent: new Uint8Array([1, 2]) } },
					},
				};
				yield {
					contentBlockDelta: {
						contentBlockIndex: 0,
						delta: { reasoningContent: { redactedContent: new Uint8Array([3, 4]) } },
					},
				};
				throw new Error("disconnected");
			})(),
		});
		const result = await stream(model, context).result();
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "[Reasoning redacted]", thinkingSignature: "AQIDBA==", redacted: true },
		]);
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "disconnected",
			diagnostics: [{ type: "bedrock_response_failure", details: { requestId: "request-1" } }],
		});
	});
	it("records provider failure metadata without treating transport names as provider codes", async () => {
		sdk.send.mockRejectedValue(
			new BedrockRuntimeServiceException({
				name: "ValidationException",
				message: "invalid",
				$fault: "client",
				$metadata: { httpStatusCode: 400, requestId: "request-2" },
			}),
		);
		const result = await stream(model, context).result();
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "Validation error: invalid",
			diagnostics: [
				{
					type: "bedrock_response_failure",
					details: { status: 400, errorCode: "ValidationException", requestId: "request-2" },
				},
			],
		});
		sdk.send.mockRejectedValue(new Error("network failed"));
		expect((await stream(model, context).result()).diagnostics).toBeUndefined();
	});
	it("retains request correlation when the fallback response callback throws", async () => {
		const result = await stream(model, context, {
			onResponse: () => {
				throw new Error("callback failed");
			},
		}).result();
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: "callback failed",
			diagnostics: [{ type: "bedrock_response_failure", details: { requestId: "request-1" } }],
		});
	});
	it("protects signing headers while forwarding allowed headers through simple mode", async () => {
		await streamSimple(model, context, {
			headers: { authorization: "bad", "X-Amz-Date": "bad", HOST: "bad", "x-custom": "yes" },
		}).result();
		const registration = sdk.middleware.find((row) => row.options.step === "build");
		if (!registration) throw new Error("No build middleware");
		const args = { request: { headers: { authorization: "signed", host: "real" } } };
		await registration.handler(async (value: unknown) => value)(args);
		expect(args.request.headers).toEqual({ authorization: "signed", host: "real", "x-custom": "yes" });
	});
	it("sends strict tool schemas and excludes tools when requested", async () => {
		const toolContext = normalizeContext({
			...context,
			tools: [
				{
					name: "read",
					description: "Read",
					parameters: Type.Object({ path: Type.String() }),
					constrainedSampling: { type: "json_schema", strict: "require" },
				},
			],
		});
		await stream(model, toolContext, {
			toolChoice: "any",
			requestMetadata: { run: "one" },
			cacheRetention: "long",
		}).result();
		expect(sdk.requests[0]).toMatchObject({
			toolConfig: { tools: [{ toolSpec: { strict: true } }], toolChoice: { any: {} } },
			system: [{ text: "Be precise" }, { cachePoint: { type: "default", ttl: "1h" } }],
			requestMetadata: { run: "one" },
		});
		await stream(model, toolContext, { toolChoice: "none" }).result();
		expect((sdk.requests[1] as ConverseStreamCommandInput).toolConfig).toBeUndefined();
	});
});

it("ignores unmatched block stops and mismatched reasoning deltas without corrupting text", async () => {
	sdk.send.mockResolvedValue(
		response([
			{ messageStart: { role: "assistant" } },
			{ contentBlockDelta: { contentBlockIndex: 1, delta: { text: "kept" } } },
			{
				contentBlockDelta: {
					contentBlockIndex: 1,
					delta: { reasoningContent: { text: "ignored", signature: "ignored" } },
				},
			},
			{ contentBlockStop: { contentBlockIndex: 999 } },
			{ contentBlockStop: { contentBlockIndex: 1 } },
			{ messageStop: { stopReason: "end_turn" } },
		]),
	);
	const run = stream(model, context),
		events = [];
	for await (const event of run) events.push(event.type);
	expect(events).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
	expect(await run.result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "kept" }] });
});

it("derives total usage when the provider omits it and defaults absent cache counts to zero", async () => {
	sdk.send.mockResolvedValue(
		response([
			{ messageStart: { role: "assistant" } },
			{ metadata: { usage: { inputTokens: 3, outputTokens: 2, cacheDetails: [{ ttl: "1h" }] } } },
			{ messageStop: { stopReason: "end_turn" } },
		]),
	);
	expect(await stream(model, context).result()).toMatchObject({
		stopReason: "stop",
		usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, totalTokens: 5 },
	});
});

it.each([undefined, "content_filtered"])("an unsupported stop reason %s produces an error", async (stopReason) => {
	sdk.send.mockResolvedValue(response([{ messageStart: { role: "assistant" } }, { messageStop: { stopReason } }]));
	const result = await stream(model, context).result();
	expect(result).toMatchObject({
		stopReason: "error",
		errorMessage: stopReason === undefined ? "An unknown error occurred" : "Provider stopped with: content_filtered",
	});
});

it("closes streamed reasoning with its full signature and preserves thinking event order", async () => {
	sdk.send.mockResolvedValue(
		response([
			{ messageStart: { role: "assistant" } },
			{
				contentBlockDelta: {
					contentBlockIndex: 4,
					delta: { reasoningContent: { text: "Check ", signature: "first-" } },
				},
			},
			{
				contentBlockDelta: {
					contentBlockIndex: 4,
					delta: { reasoningContent: { text: "carefully", signature: "second" } },
				},
			},
			{ contentBlockStop: { contentBlockIndex: 4 } },
			{ metadata: {} },
			{ messageStop: { stopReason: "max_tokens" } },
		]),
	);
	const events = [],
		run = stream(model, context);
	for await (const event of run) events.push(structuredClone(event));
	expect(events.map((event) => event.type)).toEqual([
		"start",
		"thinking_start",
		"thinking_delta",
		"thinking_delta",
		"thinking_end",
		"done",
	]);
	expect(events[4]).toMatchObject({ type: "thinking_end", contentIndex: 0, content: "Check carefully" });
	expect(await run.result()).toMatchObject({
		stopReason: "length",
		rawStopReason: "max_tokens",
		content: [{ type: "thinking", thinking: "Check carefully", thinkingSignature: "first-second" }],
		usage: { input: 0, output: 0, totalTokens: 0 },
	});
});

it.each(["user start", "missing stop", "stream failure", "cancelled"] as const)(
	"reports a %s response as a terminal error without a successful completion",
	async (mode) => {
		const controller = new AbortController();
		const exception = new BedrockRuntimeServiceException({
			name: "ModelStreamErrorException",
			message: "stream unavailable",
			$fault: "server",
			$metadata: { httpStatusCode: 503, requestId: "failed-stream" },
		});
		const frames =
			mode === "user start"
				? [{ messageStart: { role: "user" } }]
				: mode === "missing stop"
					? [{ messageStart: { role: "assistant" } }]
					: mode === "stream failure"
						? [{ modelStreamErrorException: exception }]
						: [{ messageStart: { role: "assistant" } }, { messageStop: { stopReason: "end_turn" } }];
		sdk.send.mockResolvedValue(response(frames));
		const run = stream(model, context, {
			signal: controller.signal,
			onProviderStreamEvent(item) {
				if (mode === "cancelled" && item !== null && typeof item === "object" && "messageStop" in item)
					controller.abort();
			},
		});
		const events = [];
		for await (const event of run) events.push(event.type);
		const result = await run.result();
		expect(events.at(-1)).toBe("error");
		expect(events).not.toContain("done");
		expect(result.stopReason).toBe(mode === "cancelled" ? "aborted" : "error");
		expect(result.errorMessage).toContain(
			mode === "user start"
				? "got user message"
				: mode === "missing stop"
					? "without a stop reason"
					: mode === "stream failure"
						? "stream unavailable"
						: "aborted",
		);
		if (mode === "stream failure")
			expect(result.diagnostics).toMatchObject([
				{
					type: "bedrock_response_failure",
					details: { status: 503, errorCode: "ModelStreamErrorException", requestId: "failed-stream" },
				},
			]);
	},
);
