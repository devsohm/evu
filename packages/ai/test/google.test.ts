import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
const sdk = vi.hoisted(() => ({
	clients: [] as Record<string, unknown>[],
	requests: [] as unknown[],
	chunks: [] as object[],
	request: vi.fn(),
}));
vi.mock("@google/genai", async (importOriginal) => {
	const original = await importOriginal<typeof import("@google/genai")>();
	return {
		...original,
		GoogleGenAI: class {
			constructor(config: Record<string, unknown>) {
				sdk.clients.push(config);
			}
			models = {
				generateContentStream: async (params: unknown) => {
					sdk.requests.push(params);
					await sdk.request();
					return (async function* () {
						yield* sdk.chunks;
					})();
				},
			};
		},
	};
});
import * as google from "../src/api/google/generative-ai.ts";
import * as vertex from "../src/api/google/vertex.ts";
import { googleGenerativeAIApi } from "../src/api/google/generative-ai.lazy.ts";
import { convertMessages, convertTools, formatGooglePromptBlockError } from "../src/api/google/shared.ts";
import { formatUserAgent } from "../src/utils/identity.ts";
const model: Model<"google-generative-ai"> = {
	api: "google-generative-ai",
	id: "gemini-3-flash-preview",
	provider: "google",
	name: "Test",
	baseUrl: "https://provider.invalid/v1beta",
	reasoning: true,
	input: ["text", "image"],
	contextWindow: 100_000,
	maxTokens: 4096,
	cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 3 },
};
const vertexModel: Model<"google-vertex"> = {
	...model,
	api: "google-vertex",
	provider: "vertex",
	baseUrl: "https://{location}-aiplatform.googleapis.com",
};
const context = normalizeContext({
	systemPrompt: "Be precise",
	messages: [{ role: "user", content: "hello", timestamp: 0 }],
});
beforeEach(() => {
	sdk.clients.length = sdk.requests.length = 0;
	sdk.request.mockReset();
	sdk.chunks = [
		{
			responseId: "first",
			candidates: [{ content: { parts: [{ thought: true, text: "plan", thoughtSignature: "c2ln" }] } }],
		},
		{
			responseId: "second",
			candidates: [
				{
					content: {
						parts: [
							{ thought: true, text: " more" },
							{ text: "answer", thoughtSignature: "dGV4dA==" },
						],
					},
					finishReason: "STOP",
				},
			],
			usageMetadata: {
				promptTokenCount: 100,
				cachedContentTokenCount: 20,
				candidatesTokenCount: 30,
				thoughtsTokenCount: 5,
				totalTokenCount: 135,
			},
		},
	];
});
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});
it("formats prompt feedback when the service omits the block reason", () => {
	expect(formatGooglePromptBlockError("Google", {})).toBe("Google prompt blocked: unknown reason");
});
describe("Google adapters", () => {
	it.each([
		{ thinking: { enabled: true }, expected: { includeThoughts: true } },
		{ thinking: { enabled: true, level: "LOW" }, expected: { includeThoughts: true, thinkingLevel: "LOW" } },
	] satisfies { thinking: NonNullable<google.GoogleOptions["thinking"]>; expected: object }[])(
		"forwards zero temperature and explicit thinking controls: $thinking",
		async ({ thinking, expected }) => {
			expect(
				(await google.stream(model, context, { apiKey: "test", temperature: 0, thinking }).result()).stopReason,
			).toBe("stop");
			expect(sdk.requests).toMatchObject([{ config: { temperature: 0, thinkingConfig: expected } }]);
		},
	);
	it.each([
		{ id: "gemini-3-flash-preview", thinking: { includeThoughts: true, thinkingLevel: "HIGH" } },
		{ id: "custom-reasoner", thinking: { includeThoughts: true, thinkingBudget: -1 } },
	])("simple thinking controls choose the documented mode for $id", async ({ id, thinking }) => {
		expect(
			(await google.streamSimple({ ...model, id }, context, { apiKey: "test", reasoning: "high" }).result()).stopReason,
		).toBe("stop");
		expect(sdk.requests).toMatchObject([{ config: { thinkingConfig: thinking } }]);
	});
	it.each(["stream", "streamSimple"] as const)(
		"Vertex %s without credentials reports missing project routing",
		async (operation) => {
			vi.stubEnv("GOOGLE_CLOUD_PROJECT", undefined);
			vi.stubEnv("GCLOUD_PROJECT", undefined);
			try {
				expect(await vertex[operation](vertexModel, context).result()).toMatchObject({
					stopReason: "error",
					errorMessage: expect.stringContaining("requires a project ID"),
				});
				expect(sdk.requests).toEqual([]);
			} finally {
				vi.unstubAllEnvs();
			}
		},
	);
	it("Vertex recognizes a versioned path and sends a replacement payload intact", async () => {
		const replacement = {
			model: "replacement",
			contents: [{ role: "user", parts: [{ text: "Replacement input" }] }],
			config: { temperature: 0 },
		};
		const result = await vertex
			.stream({ ...vertexModel, baseUrl: "/v1/projects/fixture" }, context, {
				apiKey: "test",
				onPayload: () => replacement,
			})
			.result();
		expect(result.stopReason).toBe("stop");
		expect(sdk.clients).toMatchObject([{ httpOptions: { baseUrl: "/v1/projects/fixture", apiVersion: "" } }]);
		expect(sdk.requests).toEqual([replacement]);
	});
	it("Vertex retains SDK version handling for an unversioned proxy URL", async () => {
		const result = await vertex
			.stream({ ...vertexModel, baseUrl: "https://gateway.invalid/custom" }, context, { apiKey: "test" })
			.result();
		expect(result.stopReason).toBe("stop");
		expect(sdk.clients).toMatchObject([
			{ apiVersion: "v1", httpOptions: { baseUrl: "https://gateway.invalid/custom" } },
		]);
		expect(sdk.clients[0]?.httpOptions).not.toHaveProperty("apiVersion");
	});
	it.each(["stream", "streamSimple"] as const)(
		"%s keeps the Google API key selected before client setup",
		async (operation) => {
			let reads = 0;
			const result = await google[operation](model, context, {
				get apiKey() {
					return ++reads === 1 ? "first-key" : "replacement-key";
				},
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(sdk.clients[0]).toMatchObject({ apiKey: "first-key" });
			expect(reads).toBe(1);
		},
	);
	it.each(["stream", "streamSimple"] as const)(
		"%s selects identity after dynamic request headers",
		async (operation) => {
			const options = {
				apiKey: "test",
				identity: { userAgent: { custom: "initial-client" } },
				get headers() {
					options.identity = { userAgent: { custom: "selected-client" } };
					return {};
				},
			} satisfies google.GoogleOptions;
			expect((await google[operation](model, context, options).result()).stopReason).toBe("stop");
			expect(sdk.clients[0]).toMatchObject({
				httpOptions: { headers: { "User-Agent": "selected-client" } },
			});
		},
	);
	it("ends a continuation response at the length limit while retaining partial output", async () => {
		sdk.chunks = [{ candidates: [{ content: { parts: [{ text: "partial answer" }] }, finishReason: "CONTINUATION" }] }];
		const result = await google.stream(model, context, { apiKey: "test" }).result();
		expect(result).toMatchObject({
			stopReason: "length",
			rawStopReason: "CONTINUATION",
			content: [{ type: "text", text: "partial answer" }],
		});
		expect(result.errorMessage).toBeUndefined();
		expect(sdk.requests).toMatchObject([{ config: { automaticContinuation: false } }]);
	});
	it.each([
		["MAX_TOKENS", "length"],
		["BLOCKLIST", "error"],
		["PROHIBITED_CONTENT", "error"],
		["SPII", "error"],
	] as const)("retains partial content when Google terminates with %s", async (finishReason, stopReason) => {
		sdk.chunks = [{ candidates: [{ content: { parts: [{ text: "partial" }] }, finishReason }] }];
		const result = await google.stream(model, context, { apiKey: "test" }).result();
		expect(result).toMatchObject({
			stopReason,
			rawStopReason: finishReason,
			content: [{ type: "text", text: "partial" }],
		});
	});
	it("reports an unrecognized provider finish reason instead of silently treating it as success", async () => {
		sdk.chunks = [{ candidates: [{ content: { parts: [{ text: "partial" }] }, finishReason: "FUTURE_TERMINATION" }] }];
		const result = await google.stream(model, context, { apiKey: "test" }).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("Unhandled stop reason: FUTURE_TERMINATION");
	});
	it("omits tool declarations when the caller supplies no tools", () => {
		expect(convertTools([])).toBeUndefined();
		expect(convertTools([], true)).toBeUndefined();
	});
	it("retains own property names in legacy schemas without changing JSON-schema declarations", () => {
		const parameters = Type.Object(
			Object.fromEntries([
				["__proto__", Type.String()],
				["normal", Type.Number()],
			]),
		);
		const tool = { name: "inspect", description: "Inspect input", parameters };
		const legacy = convertTools([tool], true)?.[0]?.functionDeclarations[0]?.parameters;
		expect(JSON.parse(JSON.stringify(legacy))).toEqual({
			type: "object",
			properties: { ["__proto__"]: { type: "string" }, normal: { type: "number" } },
			required: ["__proto__", "normal"],
		});
		expect(Object.hasOwn(parameters.properties, "__proto__")).toBe(true);
		expect(convertTools([tool])?.[0]?.functionDeclarations[0]?.parametersJsonSchema).toEqual(parameters);
	});
	it("streams signed thinking and text through the lazy adapter with billed usage", async () => {
		const events: string[] = [],
			raw: unknown[] = [];
		const stream = googleGenerativeAIApi().stream(model, context, {
			apiKey: "test",
			onProviderStreamEvent: async (chunk) => {
				raw.push(chunk);
			},
		});
		for await (const event of stream) events.push(event.type);
		const result = await stream.result();
		expect(result.content).toEqual([
			{ type: "thinking", thinking: "plan more", thinkingSignature: "c2ln" },
			{ type: "text", text: "answer", textSignature: "dGV4dA==" },
		]);
		expect(events).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"done",
		]);
		expect(result.responseId).toBe("first");
		expect(result.usage).toMatchObject({
			input: 80,
			output: 35,
			cacheRead: 20,
			cacheWrite: 0,
			reasoning: 5,
			totalTokens: 135,
			cost: { cacheWrite: 0 },
		});
		expect(result.usage.cost.input).toBeCloseTo(0.00016, 12);
		expect(result.usage.cost.output).toBeCloseTo(0.00028, 12);
		expect(result.usage.cost.cacheRead).toBeCloseTo(0.00001, 12);
		expect(result.usage.cost.total).toBeCloseTo(0.00045, 12);
		expect(raw).toEqual(sdk.chunks);
		expect(raw[0]).toBe(sdk.chunks[0]);
		expect(sdk.clients[0]).toMatchObject({
			httpOptions: { baseUrl: model.baseUrl, apiVersion: "", headers: { "User-Agent": formatUserAgent() } },
		});
	});
	it("keeps tool signatures, repairs duplicate IDs and emits complete arguments once", async () => {
		sdk.chunks = [
			{
				candidates: [
					{
						content: {
							parts: [
								{ functionCall: { id: "same", name: "read", args: { path: "one" } }, thoughtSignature: "c2ln" },
								{ functionCall: { id: "same", name: "read", args: { path: "two" } } },
							],
						},
						finishReason: "STOP",
					},
				],
			},
		];
		const stream = google.stream(model, context, { apiKey: "test" }),
			deltas: string[] = [];
		for await (const event of stream) if (event.type === "toolcall_delta") deltas.push(event.delta);
		const result = await stream.result();
		expect(result.stopReason).toBe("toolUse");
		expect(deltas).toEqual(['{"path":"one"}', '{"path":"two"}']);
		expect(result.content[0]).toEqual({
			type: "toolCall",
			id: "same",
			name: "read",
			arguments: { path: "one" },
			thoughtSignature: "c2ln",
		});
		expect(result.content[1]).toMatchObject({
			type: "toolCall",
			id: expect.stringMatching(/^read_\d+_\d+$/),
			arguments: { path: "two" },
		});
	});
	it.each(["google", "vertex"])("retains partial content and raw safety failures on %s", async (adapter) => {
		sdk.chunks = [{ candidates: [{ content: { parts: [{ text: "partial" }] }, finishReason: "SAFETY" }] }];
		const stream =
			adapter === "google"
				? google.stream(model, context, { apiKey: "test" })
				: vertex.stream(vertexModel, context, { apiKey: "test" });
		const result = await stream.result();
		expect(result).toMatchObject({
			stopReason: "error",
			rawStopReason: "SAFETY",
			errorMessage: "Provider stopped with: SAFETY",
			content: [{ type: "text", text: "partial" }],
		});
	});
	it("rejects early EOF and propagates observer failures", async () => {
		sdk.chunks = [{ candidates: [{ content: { parts: [{ text: "partial" }] } }] }];
		expect(await google.stream(model, context, { apiKey: "test" }).result()).toMatchObject({
			stopReason: "error",
			errorMessage: "Google stream ended without a finish reason after receiving 1 chunk",
			content: [{ type: "text", text: "partial" }],
		});
		expect(
			await google
				.stream(model, context, {
					apiKey: "test",
					onProviderStreamEvent: () => {
						throw new Error("observer failed");
					},
				})
				.result(),
		).toMatchObject({ stopReason: "error", errorMessage: "observer failed", content: [] });
	});
	it.each(["google", "vertex"] as const)("%s does not send an already cancelled request", async (adapter) => {
		const controller = new AbortController();
		controller.abort();
		const options = { apiKey: "test", signal: controller.signal };
		const result = await (adapter === "google"
			? google.stream(model, context, options)
			: vertex.stream(vertexModel, context, options)
		).result();
		expect(result).toMatchObject({ stopReason: "aborted", errorMessage: "Request aborted", content: [] });
		expect(sdk.requests).toEqual([]);
	});
	it.each(["google", "vertex"] as const)("%s retains received text after cancellation", async (adapter) => {
		const controller = new AbortController();
		sdk.chunks = [{ candidates: [{ content: { parts: [{ text: "Received before cancellation" }] } }] }];
		const options = {
			apiKey: "test",
			signal: controller.signal,
			onProviderStreamEvent: () => controller.abort(),
		};
		const result = await (adapter === "google"
			? google.stream(model, context, options)
			: vertex.stream(vertexModel, context, options)
		).result();
		expect(result).toMatchObject({
			stopReason: "aborted",
			errorMessage: "Request was aborted",
			content: [{ type: "text", text: "Received before cancellation" }],
		});
		expect(sdk.requests).toHaveLength(1);
	});
	it("reports missing request credentials and routing before a model call", async () => {
		vi.stubEnv("GOOGLE_CLOUD_LOCATION", undefined);
		expect(await google.stream(model, context).result()).toMatchObject({
			stopReason: "error",
			errorMessage: "No API key for provider: google",
			content: [],
		});
		expect(await vertex.stream(vertexModel, context, { project: "fixture", env: {} }).result()).toMatchObject({
			stopReason: "error",
			errorMessage: "Vertex AI requires a location. Set GOOGLE_CLOUD_LOCATION or pass location in options.",
			content: [],
		});
		expect(sdk.clients).toEqual([]);
		expect(sdk.requests).toEqual([]);
	});
	it("honors payload replacement and distinguishes Flash Lite budgets", async () => {
		await google
			.streamSimple({ ...model, id: "gemini-2.5-flash-lite" }, context, {
				apiKey: "test",
				reasoning: "minimal",
				onPayload: (payload) => ({ ...(payload as object), custom: true }),
			})
			.result();
		await vertex
			.streamSimple({ ...vertexModel, id: "gemini-2.5-flash-lite" }, context, { apiKey: "test", reasoning: "minimal" })
			.result();
		expect(sdk.requests).toMatchObject([
			{ custom: true, config: { thinkingConfig: { includeThoughts: true, thinkingBudget: 512 } } },
			{ config: { thinkingConfig: { includeThoughts: true, thinkingBudget: 512 } } },
		]);
	});
	it("uses the Pro thinking budget for a custom route that also names Flash Lite", async () => {
		const result = await google
			.streamSimple({ ...model, id: "gemini-2.5-pro-2.5-flash-lite" }, context, {
				apiKey: "test",
				reasoning: "minimal",
			})
			.result();
		expect(result.stopReason).toBe("stop");
		expect(sdk.requests).toMatchObject([{ config: { thinkingConfig: { thinkingBudget: 128 } } }]);
	});
	it("uses scoped ADC credentials and omits generated endpoint placeholders", async () => {
		const result = await vertex
			.stream(vertexModel, context, {
				apiKey: "<authenticated>",
				env: {
					GOOGLE_CLOUD_PROJECT: "project",
					GOOGLE_CLOUD_LOCATION: "global",
					GOOGLE_APPLICATION_CREDENTIALS: "/test/key.json",
				},
			})
			.result();
		expect(result.stopReason).toBe("stop");
		expect(sdk.clients).toEqual([
			{
				vertexai: true,
				project: "project",
				location: "global",
				apiVersion: "v1",
				googleAuthOptions: { keyFilename: "/test/key.json" },
				httpOptions: { fetch: globalThis.fetch, headers: { "User-Agent": formatUserAgent() } },
			},
		]);
	});
	it("captures Vertex routing before reading dynamic request headers", async () => {
		const options: vertex.GoogleVertexOptions = {
			project: "first-project",
			location: "global",
			env: {},
			get headers() {
				options.project = "replacement-project";
				return {};
			},
		};
		expect((await vertex.stream(vertexModel, context, options).result()).stopReason).toBe("stop");
		expect(sdk.clients[0]).toMatchObject({ project: "first-project", location: "global" });
		expect(options.project).toBe("replacement-project");
	});
	it("reports missing Vertex routing before accessing request headers", async () => {
		vi.stubEnv("GOOGLE_CLOUD_PROJECT", undefined);
		vi.stubEnv("GCLOUD_PROJECT", undefined);
		const result = await vertex
			.stream(vertexModel, context, {
				env: {},
				get headers(): never {
					throw new Error("Request headers are unavailable");
				},
			})
			.result();
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage:
				"Vertex AI requires a project ID. Set GOOGLE_CLOUD_PROJECT/GCLOUD_PROJECT or pass project in options.",
		});
		expect(sdk.clients).toEqual([]);
	});
	it("uses Vertex API keys without ADC and avoids doubling versioned base paths", async () => {
		await vertex
			.stream({ ...vertexModel, baseUrl: "https://proxy.invalid/v1/projects/project/locations/global" }, context, {
				apiKey: " test ",
				headers: { "User-Agent": "custom", "x-test": "value" },
			})
			.result();
		expect(sdk.clients[0]).toEqual({
			vertexai: true,
			apiKey: "test",
			apiVersion: "v1",
			httpOptions: {
				fetch: globalThis.fetch,
				baseUrl: "https://proxy.invalid/v1/projects/project/locations/global",
				baseUrlResourceScope: "COLLECTION",
				apiVersion: "",
				headers: { "User-Agent": "custom", "x-test": "value" },
			},
		});
	});
	it("passes custom fetch to Google and Vertex key and project clients", async () => {
		expect(() => google.streamSimple(model, context)).toThrow("No API key for provider: google");
		const fetch = async () => new Response();
		expect((await google.streamSimple(model, context, { apiKey: "test", fetch }).result()).stopReason).toBe("stop");
		expect((await vertex.streamSimple(vertexModel, context, { apiKey: "test", fetch }).result()).stopReason).toBe(
			"stop",
		);
		expect(
			(await vertex.stream(vertexModel, context, { project: "project", location: "global", env: {}, fetch }).result())
				.stopReason,
		).toBe("stop");
		expect(sdk.clients).toHaveLength(3);
		for (const client of sdk.clients) expect(client).toMatchObject({ httpOptions: { fetch } });
	});
	it("keeps signed empty replay parts and nests image tool results", async () => {
		const prior: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: 1,
			stopReason: "toolUse",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			content: [
				{ type: "thinking", thinking: "", thinkingSignature: "c2ln" },
				{ type: "toolCall", id: "a:b", name: "read", arguments: {} },
			],
		};
		expect(
			convertMessages(
				model,
				normalizeContext({
					messages: [
						prior,
						{
							role: "toolResult",
							toolCallId: "a:b",
							toolName: "read",
							isError: false,
							timestamp: 2,
							content: [{ type: "image", mimeType: "image/png", data: "AA==" }],
						},
					],
				}),
			),
		).toEqual([
			{
				role: "model",
				parts: [
					{ text: "", thought: true, thoughtSignature: "c2ln" },
					{ functionCall: { id: "a:b", name: "read", args: {} } },
				],
			},
			{
				role: "user",
				parts: [
					{
						functionResponse: {
							id: "a:b",
							name: "read",
							response: { output: "(see attached image)" },
							parts: [{ inlineData: { mimeType: "image/png", data: "AA==" } }],
						},
					},
				],
			},
		]);
	});
	it("retries SDK throttling only when explicitly enabled", async () => {
		vi.useFakeTimers();
		sdk.request
			.mockRejectedValueOnce(Object.assign(new Error("throttled"), { status: 429 }))
			.mockResolvedValue(undefined);
		const result = google.stream(model, context, { apiKey: "test", maxRetries: 1 }).result();
		await vi.advanceTimersByTimeAsync(500);
		expect((await result).stopReason).toBe("stop");
		expect(sdk.requests).toHaveLength(2);
	});
});

const longToolId = "r".repeat(64);
it.each([
	{ scenario: "normalization collisions", turns: [["read.a", "read/a", longToolId + "a", longToolId + "b"]] },
	{ scenario: "reused original IDs", turns: [["read_a"], ["read_a"]] },
])("replays distinct Google tool IDs without changing native IDs for $scenario", ({ turns }) => {
	const nativeId = "read_a";
	const native = { api: model.api, provider: model.provider, model: model.id };
	const calls = (ids: string[]) => ids.map((id) => ({ type: "toolCall" as const, id, name: "read", arguments: {} }));
	const results = (ids: string[]) =>
		ids.map((id) => ({
			role: "toolResult" as const,
			toolCallId: id,
			toolName: "read",
			content: [],
			isError: false,
			timestamp: 1,
		}));
	const transcript = normalizeContext({
		messages: [
			...turns.flatMap((ids) => [fauxAssistantMessage(calls(ids), { stopReason: "toolUse" }), ...results(ids)]),
			{ ...fauxAssistantMessage(calls([nativeId]), { stopReason: "toolUse" }), ...native },
			...results([nativeId]),
		],
	});
	const sent = convertMessages(model, transcript);
	const parts = sent.flatMap((message) => message.parts ?? []);
	const callIds = parts.filter((part) => part.functionCall).map((part) => part.functionCall?.id);
	const resultIds = parts.filter((part) => part.functionResponse).map((part) => part.functionResponse?.id);
	expect(callIds).toHaveLength(turns.flat().length + 1);
	expect(new Set(callIds).size).toBe(callIds.length);
	expect(callIds.at(-1)).toBe(nativeId);
	for (const id of callIds) expect(id).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
	expect(resultIds).toEqual(callIds);
	expect(convertMessages(model, transcript)).toEqual(sent);
});

it("adapts schema constants without rewriting literal objects or property names", () => {
	const literal = { const: "keep", properties: { item: { const: 9 } } };
	const parameters = {
		type: "object",
		properties: {
			tag: { const: "ready" },
			count: { const: 5 },
			flag: { const: false },
			choice: { const: "ready", enum: ["ready", "waiting"] },
			data: { type: "object", default: literal, examples: [literal], "x-info": literal },
			["__proto__"]: { const: "own" },
			const: { const: "named" },
		},
		allOf: [{ properties: { tag: { const: "ready" } } }],
	};
	const before = structuredClone(parameters);
	const declarations = convertTools([{ name: "inspect", description: "Inspect", parameters }]);
	expect(declarations?.[0]?.functionDeclarations[0]?.parametersJsonSchema).toEqual({
		type: "object",
		properties: {
			tag: { enum: ["ready"] },
			count: { enum: [5] },
			flag: { const: false },
			choice: { const: "ready", enum: ["ready", "waiting"] },
			data: { type: "object", default: literal, examples: [literal], "x-info": literal },
			["__proto__"]: { enum: ["own"] },
			const: { enum: ["named"] },
		},
		allOf: [{ properties: { tag: { enum: ["ready"] } } }],
	});
	expect(parameters).toEqual(before);
});
