import { afterEach, expect, test, vi } from "vitest";
import { Value } from "typebox/value";
import { stream as anthropicStream, streamSimple as anthropicSimple } from "../src/api/anthropic/messages.ts";
import { stream as evuStream } from "../src/api/evu/messages.ts";
import { stream as azureStream, streamSimple as azureSimple } from "../src/api/azure/responses.ts";
import { classify as cloudflareClassify } from "../src/api/cloudflare/workers-ai-system-one.ts";
import { stream as googleStream } from "../src/api/google/generative-ai.ts";
import { stream as vertexStream } from "../src/api/google/vertex.ts";
import { stream as mistralStream, streamSimple as mistralSimple } from "../src/api/mistral/conversations.ts";
import { stream as completionsStream } from "../src/api/openai/completions.ts";
import { classify as decisionsClassify } from "../src/api/openai/decisions.ts";
import { classify as systemOneClassify } from "../src/api/typesafe/system-one.ts";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { anthropicOAuth } from "../src/auth/oauth/anthropic.ts";
import { pollOAuthDeviceCodeFlow } from "../src/auth/oauth/device-code.ts";
import { kimiCodingOAuth } from "../src/auth/oauth/kimi-coding.ts";
import {
	loadAnthropicOAuth,
	loadGitHubCopilotOAuth,
	loadKimiCodingOAuth,
	loadOpenAICodexOAuth,
	loadOpenRouterOAuth,
	loadXaiOAuth,
} from "../src/auth/oauth/load.ts";
import { openaiCodexOAuth } from "../src/auth/oauth/openai-codex.ts";
import { openRouterOAuth } from "../src/auth/oauth/openrouter.ts";
import type { OAuthAuth, OAuthCredential } from "../src/auth/types.ts";
import { createModels, createProvider } from "../src/model-registry.ts";
import { InMemoryModelsStore, type ModelsStoreEntry, type ModelsStoreOperationOptions } from "../src/model-store.ts";
import { fauxAssistantMessage, fauxProvider } from "../src/providers/faux.ts";
import type {
	ClassifierApi,
	ClassifierModel,
	Model,
	SimpleStreamOptions,
	Tool,
	ToolCall,
	Usage,
} from "../src/types.ts";
import { extractDiagnosticError, formatThrownValue } from "../src/utils/diagnostics.ts";
import { formatProviderError, normalizeProviderError, withCauseDetail } from "../src/utils/error-body.ts";
import { getAttributionHeaders } from "../src/utils/identity.ts";
import { applyOpenRouterReportedCost } from "../src/utils/openrouter-cost.ts";
import { isContextOverflow } from "../src/utils/overflow.ts";
import { StreamingJsonParser } from "../src/utils/streaming-json.ts";
import { getCurrentSystemPrompt, normalizeContext, resolveTranscriptTools } from "../src/utils/transcript.ts";
import { StringEnum } from "../src/utils/string-enum.ts";

const model: Model<"mistral-conversations"> = {
	id: "boundary-model",
	name: "Boundary model",
	api: "mistral-conversations",
	provider: "mistral",
	baseUrl: "https://offline.invalid/v1",
	reasoning: false,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] });
const azure: Model<"azure-openai-responses"> = { ...model, api: "azure-openai-responses", provider: "azure" };
const anthropic: Model<"anthropic-messages"> = { ...model, api: "anthropic-messages", provider: "anthropic" };
const completions: Model<"openai-completions"> = { ...model, api: "openai-completions", provider: "openai" };
const remote: Model<"ark-messages"> = { ...model, api: "ark-messages", provider: "remote", compat: undefined };
const google: Model<"google-generative-ai"> = {
	...model,
	id: "gemini-3-flash",
	api: "google-generative-ai",
	provider: "google",
	compat: undefined,
};

function sse(events: readonly unknown[], suffix = "\n\n"): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}`).join("\n\n") + suffix, {
		headers: { "content-type": "text/event-stream" },
	});
}
function usage(): Usage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
	};
}
function classifier(api: ClassifierApi): ClassifierModel<ClassifierApi> {
	return { ...model, api, type: "classifier", input: ["text", "image"], compat: undefined };
}
const classification = { state: { ready: true }, questions: {} };

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

test.each([
	{ body: null, detail: "unexpected response" },
	{ body: { success: false }, detail: "request failed" },
	{ body: { success: false, errors: [{ message: 7 }, null] }, detail: "request failed" },
	{ body: { success: true, result: null }, detail: "unexpected response" },
	{ body: { success: true, result: { state: "Completed", result: null } }, detail: "unexpected response" },
])("Cloudflare classifiers reject an unusable response envelope: $body", async ({ body, detail }) => {
	const result = await cloudflareClassify(classifier("cloudflare-workers-ai-system-one"), classification, {
		apiKey: "offline",
		fetch: async () => Response.json(body),
	});
	expect(result).toMatchObject({ stopReason: "error", answers: {}, errorMessage: expect.stringContaining(detail) });
});

test.each([null, { answers: null }, { answers: {}, usage: {} }])(
	"System One handles incomplete response data without inventing usage: %j",
	async (body) => {
		const result = await systemOneClassify(classifier("typesafe-system-one"), classification, {
			apiKey: "offline",
			fetch: async () => Response.json(body),
		});
		expect(result).toMatchObject({ stopReason: body?.answers ? "stop" : "error", answers: {} });
		expect(result.usage).toBeUndefined();
	},
);

test("a classifier without a key reports authentication failure before using the transport", async () => {
	let requests = 0;
	const result = await systemOneClassify(classifier("typesafe-system-one"), classification, {
		fetch: async () => {
			requests++;
			return Response.json({ answers: {} });
		},
	});
	expect(result).toMatchObject({ stopReason: "error", answers: {}, errorMessage: "No API key for provider: mistral" });
	expect(requests).toBe(0);
});

test.each([
	{ run: systemOneClassify, api: "openai-decisions" },
	{ run: decisionsClassify, api: "typesafe-system-one" },
])("direct classifier adapters reject the unrelated API $api", async ({ run, api }) => {
	const result = await run(classifier(api), classification);
	expect(result).toMatchObject({
		stopReason: "error",
		answers: {},
		errorMessage: `Unsupported classifier API: ${api}`,
	});
});

test("Decisions rejects an answer of the wrong question type while retaining billed usage", async () => {
	const result = await decisionsClassify(
		classifier("openai-decisions"),
		{ state: {}, questions: { rank: { type: "score", instructions: "Rank", criteria: ["Low", "High"] } } },
		{
			apiKey: "offline",
			fetch: async () =>
				Response.json({ answers: [{ name: "rank", type: "predicate", probability: 1 }], usage: { input_tokens: 2 } }),
		},
	);
	expect(result).toMatchObject({
		stopReason: "error",
		answers: {},
		errorMessage: "OpenAI Decisions did not return a score answer for rank",
		usage: { input: 2, output: 0, totalTokens: 2 },
	});
});

test("cancelling a Decisions transport returns an aborted result", async () => {
	const controller = new AbortController();
	const result = await decisionsClassify(classifier("openai-decisions"), classification, {
		apiKey: "offline",
		signal: controller.signal,
		fetch: async () => {
			controller.abort(new Error("Classification cancelled"));
			throw controller.signal.reason;
		},
	});
	expect(result).toMatchObject({ stopReason: "aborted", answers: {}, errorMessage: "Request aborted" });
});

test("System One rejects unsupported images before transport and sends JPEG assets for supported input", async () => {
	let requests = 0;
	const options = {
		apiKey: "offline",
		fetch: async (_url: Parameters<typeof fetch>[0], init?: RequestInit) => {
			requests++;
			expect(JSON.parse(String(init?.body))).toMatchObject({
				state: ["<image-1>", classification.state],
				assets: { "<image-1>": { type: "image", format: "jpeg", data_base64: "AA==" } },
			});
			return Response.json({ answers: {} });
		},
	};
	const images = [{ type: "image", mimeType: "image/jpeg", data: "AA==" }] satisfies NonNullable<
		Parameters<typeof systemOneClassify>[1]["images"]
	>;
	const rejected = await systemOneClassify(
		{ ...classifier("typesafe-system-one"), input: ["text"] },
		{ ...classification, images },
		options,
	);
	expect(rejected).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringContaining("does not support image"),
	});
	expect(requests).toBe(0);
	const accepted = await systemOneClassify(classifier("typesafe-system-one"), { ...classification, images }, options);
	expect(accepted.stopReason).toBe("stop");
	expect(requests).toBe(1);
});

test("Cloudflare's images envelope rejects unsupported image formats", async () => {
	let requests = 0;
	const result = await cloudflareClassify(
		{ ...classifier("cloudflare-workers-ai-system-one"), id: "@cf/cloudflare/clef-test" },
		{ ...classification, images: [{ type: "image", mimeType: "image/gif", data: "AA==" }] },
		{
			apiKey: "offline",
			fetch: async () => {
				requests++;
				return Response.json({ result: { answers: {} } });
			},
		},
	);
	expect(result).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("PNG, JPEG, and WebP") });
	expect(requests).toBe(0);
});

test("Cloudflare's asset envelope remains available for models outside the Clef family", async () => {
	const result = await cloudflareClassify(
		classifier("cloudflare-workers-ai-system-one"),
		{ ...classification, images: [{ type: "image", mimeType: "image/png", data: "AA==" }] },
		{
			apiKey: "offline",
			fetch: async (_url, init) => {
				expect(JSON.parse(String(init?.body))).toMatchObject({
					input: { assets: { "<image-1>": { type: "image", format: "png", data_base64: "AA==" } } },
				});
				return Response.json({ result: { answers: {} } });
			},
		},
	);
	expect(result).toMatchObject({ stopReason: "stop", answers: {} });
});

test("Mistral and Azure direct streaming APIs report missing keys in their public failure forms", async () => {
	expect(await mistralStream(model, context).result()).toMatchObject({
		stopReason: "error",
		errorMessage: "No API key for provider: mistral",
	});
	expect(() => mistralSimple(model, context)).toThrow("No API key for provider: mistral");
	expect(await azureStream(azure, context).result()).toMatchObject({
		stopReason: "error",
		errorMessage: "No API key for provider: azure",
	});
	expect(() => azureSimple(azure, context)).toThrow("No API key for provider: azure");
	expect(await anthropicStream(anthropic, context).result()).toMatchObject({
		stopReason: "error",
		errorMessage: "No API key for provider: anthropic",
	});
	expect(() => anthropicSimple(anthropic, context)).toThrow("No API key for provider: anthropic");
});

test("Anthropic retains sparse tool blocks, appends a first signature, and accepts usage-only message updates", async () => {
	const wire = [
		{ type: "message_start", message: { id: "sparse", model: anthropic.id, usage: {} } },
		{ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "Reason" } },
		{ type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "signed" } },
		{ type: "content_block_stop", index: 0 },
		{ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call", name: "inspect" } },
		{ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
		{ type: "content_block_stop", index: 1 },
		{ type: "message_delta", delta: { stop_reason: null }, usage: { output_tokens: 2 } },
		{ type: "message_delta", delta: { stop_reason: "tool_use" } },
		{ type: "message_stop" },
	];
	const result = await anthropicStream(anthropic, context, {
		apiKey: "offline",
		fetch: async () =>
			new Response(wire.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("")),
	}).result();
	expect(result).toMatchObject({
		stopReason: "toolUse",
		content: [
			{ type: "thinking", thinking: "Reason", thinkingSignature: "signed" },
			{ type: "toolCall", id: "call", name: "inspect", arguments: {} },
		],
		usage: { output: 2, totalTokens: 2 },
	});
});

test("Anthropic inline tools ignore empty updates while preserving system text and explicit tool choice", async () => {
	const tool: Tool = {
		name: "inspect",
		description: "Inspect",
		parameters: { type: "object", definitions: { argument: { type: "string" } } },
	};
	let body: unknown;
	const result = await anthropicStream(
		{
			...anthropic,
			reasoning: true,
			compat: {
				supportsMidConvoSystemMessages: true,
				supportsMidConvoToolChanges: true,
				supportsCacheControlOnTools: false,
				forceAdaptiveThinking: true,
			},
		},
		normalizeContext({
			systemPrompt: "Instructions",
			tools: [tool],
			messages: [
				{ role: "user", content: " ", timestamp: 1 },
				{ role: "system", content: "", timestamp: 2 },
				{ role: "user", content: "Hello", timestamp: 3 },
			],
		}),
		{
			apiKey: "offline",
			thinkingEnabled: true,
			toolChoice: "auto",
			fetch: async (_url, init) => {
				body = JSON.parse(String(init?.body));
				const wire = [{ type: "message_delta", delta: { stop_reason: "end_turn" } }, { type: "message_stop" }];
				return new Response(wire.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toMatchObject({
		system: [{ type: "text", text: "Instructions" }],
		messages: [{ role: "user", content: [{ type: "text", text: "Hello" }] }],
		tools: [{ name: "inspect", input_schema: { properties: {}, definitions: { argument: { type: "string" } } } }, {}],
		tool_choice: { type: "auto" },
		thinking: { type: "adaptive" },
	});
	expect(body).not.toHaveProperty("output_config");
	if (typeof body !== "object" || body === null || !("tools" in body) || !Array.isArray(body.tools))
		throw new Error("Expected inline tool definitions");
	expect(body.tools[0]).not.toHaveProperty("cache_control");
});

test("Anthropic's transport failure reports a non-Error rejection", async () => {
	const result = await anthropicStream(anthropic, context, {
		apiKey: "offline",
		fetch: async () => {
			throw "Connection unavailable";
		},
	}).result();
	expect(result).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringContaining("Connection unavailable"),
	});
});

test("Mistral consumes usage-only frames and optional content fragments before final tool calls", async () => {
	const response = mistralStream(model, context, {
		apiKey: "offline",
		fetch: async () =>
			sse([
				{ choices: [], usage: {} },
				{
					choices: [
						{
							delta: {
								content: [
									{ type: "thinking" },
									{ type: "thinking", thinking: [{}, { text: "Consider" }] },
									{ type: "text" },
									{ type: "text", text: "Ready" },
								],
								tool_calls: [{ function: { name: "inspect", arguments: { path: "main.ts" } } }],
							},
						},
					],
				},
				{ choices: [{ delta: {}, finish_reason: "tool_calls" }] },
			]),
	});
	const emitted: string[] = [];
	for await (const event of response) emitted.push(event.type);
	expect(await response.result()).toMatchObject({
		stopReason: "toolUse",
		content: [
			{ type: "thinking", thinking: "Consider" },
			{ type: "text", text: "Ready" },
			{
				type: "toolCall",
				id: expect.stringMatching(/^[a-zA-Z0-9]{9}$/),
				name: "inspect",
				arguments: { path: "main.ts" },
			},
		],
		usage: { input: 0, output: 0, cacheRead: 0, totalTokens: 0 },
	});
	expect(emitted).toEqual([
		"start",
		"thinking_start",
		"thinking_delta",
		"thinking_end",
		"text_start",
		"text_delta",
		"text_end",
		"toolcall_start",
		"toolcall_delta",
		"toolcall_end",
		"done",
	]);
});

test.each([
	{ reason: "length", stopReason: "length" },
	{ reason: "model_length", stopReason: "length" },
	{ reason: "provider_extension", stopReason: "error" },
])("Mistral retains the provider stop reason $reason", async ({ reason, stopReason }) => {
	const result = await mistralStream(model, context, {
		apiKey: "offline",
		fetch: async () => sse([{ choices: [{ delta: { content: "Partial" }, finish_reason: reason }] }]),
	}).result();
	expect(result).toMatchObject({ stopReason, rawStopReason: reason, content: [{ type: "text", text: "Partial" }] });
	if (stopReason === "error") expect(result.errorMessage).toBe(`Provider stopped with: ${reason}`);
});

test("Mistral notices cancellation even when the final wire frame is already buffered", async () => {
	const controller = new AbortController();
	const result = await mistralStream(model, context, {
		apiKey: "offline",
		signal: controller.signal,
		onProviderStreamEvent() {
			controller.abort();
		},
		fetch: async () =>
			sse([{ choices: [{ delta: { content: "Partial" }, finish_reason: "stop" }] }], "\n\ndata: [DONE]\n\n"),
	}).result();
	expect(result).toMatchObject({
		stopReason: "aborted",
		errorMessage: "Request was aborted",
		content: [{ type: "text", text: "Partial" }],
	});
});

test("Mistral's HTTP failures preserve the status text when the server sends an empty error body", async () => {
	const result = await mistralStream(model, context, {
		apiKey: "offline",
		fetch: async () => new Response("", { status: 503, statusText: "Offline for maintenance" }),
	}).result();
	expect(result).toMatchObject({
		stopReason: "error",
		errorMessage: "Mistral API error (503): Offline for maintenance",
	});
});

test.each([
	{
		label: "a model without reasoning support",
		reasoning: "low",
		supportsReasoning: false,
		map: undefined,
		expected: {},
	},
	{
		label: "a reasoning model without an effort map",
		reasoning: "low",
		supportsReasoning: true,
		map: undefined,
		expected: { prompt_mode: "reasoning" },
	},
	{
		label: "an effort map without a low override",
		reasoning: "low",
		supportsReasoning: true,
		map: { off: "none" },
		expected: { reasoning_effort: "high" },
	},
	{
		label: "a null off mapping without a requested effort",
		reasoning: undefined,
		supportsReasoning: true,
		map: { off: null },
		expected: {},
	},
] satisfies {
	label: string;
	reasoning: SimpleStreamOptions["reasoning"];
	supportsReasoning: boolean;
	map: Model<"mistral-conversations">["thinkingLevelMap"];
	expected: Record<string, string>;
}[])("Mistral simple requests handle $label", async ({ reasoning, supportsReasoning, map, expected }) => {
	let body: unknown;
	const result = await mistralSimple({ ...model, reasoning: supportsReasoning, thinkingLevelMap: map }, context, {
		apiKey: "offline",
		reasoning,
		fetch: async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]);
		},
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toMatchObject(expected);
	if (!("prompt_mode" in expected)) expect(body).not.toHaveProperty("prompt_mode");
	if (!("reasoning_effort" in expected)) expect(body).not.toHaveProperty("reasoning_effort");
});

test("Mistral reuses normalized cross-provider call IDs and discards failed assistant history", async () => {
	const call = { type: "toolCall", id: "external-tool-id", name: "inspect", arguments: {} } satisfies ToolCall;
	const prior = fauxAssistantMessage([call]);
	let body: unknown;
	const result = await mistralStream(
		model,
		normalizeContext({
			messages: [
				{ ...fauxAssistantMessage([{ type: "text", text: "Failed attempt" }]), stopReason: "error" },
				prior,
				{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [], isError: false, timestamp: 1 },
				prior,
			],
		}),
		{
			apiKey: "offline",
			toolChoice: "auto",
			fetch: async (_url, init) => {
				body = JSON.parse(String(init?.body));
				return sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]);
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toMatchObject({
		tool_choice: "auto",
		messages: [
			{ role: "assistant", tool_calls: [{ id: expect.stringMatching(/^[a-zA-Z0-9]{9}$/) }] },
			{
				role: "tool",
				tool_call_id: expect.stringMatching(/^[a-zA-Z0-9]{9}$/),
				content: [{ type: "text", text: "(no tool output)" }],
			},
			{ role: "assistant", tool_calls: [{ id: expect.stringMatching(/^[a-zA-Z0-9]{9}$/) }] },
			{
				role: "tool",
				tool_call_id: expect.stringMatching(/^[a-zA-Z0-9]{9}$/),
				content: [{ type: "text", text: "[tool error] No result provided" }],
			},
		],
	});
	if (typeof body !== "object" || body === null || !("messages" in body) || !Array.isArray(body.messages))
		throw new Error("Expected a transcript request");
	const ids = body.messages.map((message) => message.tool_call_id ?? message.tool_calls[0].id);
	expect(ids[0]).toBe(ids[1]);
	expect(ids[2]).toBe(ids[3]);
	expect(ids[0]).not.toBe(ids[2]);
});

test("Azure summary-only reasoning uses medium effort, disables prompt caching, and forwards caller headers", async () => {
	let body: unknown;
	const result = await azureStream({ ...azure, reasoning: true, compat: { promptCacheKeyMode: "disabled" } }, context, {
		apiKey: "offline",
		env: {},
		reasoningSummary: "detailed",
		sessionId: "session",
		headers: { "x-caller": "application" },
		fetch: async (_url, init) => {
			body = JSON.parse(String(init?.body));
			expect(new Headers(init?.headers).get("x-caller")).toBe("application");
			return sse([{ type: "response.completed", response: { id: "summary", status: "completed" } }]);
		},
	}).result();
	expect(result).toMatchObject({ stopReason: "stop", responseId: "summary" });
	expect(body).toMatchObject({ reasoning: { effort: "medium", summary: "detailed" } });
	expect(body).not.toHaveProperty("prompt_cache_key");
});

test("Azure simple requests omit reasoning for models without that capability", async () => {
	let body: unknown;
	const result = await azureSimple({ ...azure, reasoning: false }, context, {
		apiKey: "offline",
		reasoning: "low",
		env: {},
		fetch: async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return sse([{ type: "response.completed", response: { status: "completed" } }]);
		},
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(body).not.toHaveProperty("reasoning");
});

test("Azure does not request disabled reasoning when the model maps off to null", async () => {
	let body: unknown;
	const result = await azureStream({ ...azure, reasoning: true, thinkingLevelMap: { off: null } }, context, {
		apiKey: "offline",
		env: {},
		fetch: async (_url, init) => {
			body = JSON.parse(String(init?.body));
			return sse([{ type: "response.completed", response: { status: "completed" } }]);
		},
	}).result();
	expect(result.stopReason).toBe("stop");
	expect(body).not.toHaveProperty("reasoning");
});

test("Azure preserves cancellation after a terminal provider event", async () => {
	const controller = new AbortController();
	const result = await azureStream(azure, context, {
		apiKey: "offline",
		env: {},
		signal: controller.signal,
		onProviderStreamEvent() {
			controller.abort();
		},
		fetch: async () => sse([{ type: "response.completed", response: { status: "completed" } }]),
	}).result();
	expect(result).toMatchObject({ stopReason: "aborted", errorMessage: expect.any(String) });
});

test.each([
	{
		endpoint: "https://api.z.ai/api/coding/paas/v4",
		expected: { thinking: { type: "enabled", clear_thinking: false } },
	},
	{ endpoint: "https://api.together.xyz/v1", expected: { reasoning: { enabled: true } } },
])("completion proxies detect reasoning defaults from the endpoint $endpoint", async ({ endpoint, expected }) => {
	let body: unknown;
	const result = await completionsStream(
		{ ...completions, provider: "custom-proxy", baseUrl: endpoint, reasoning: true },
		context,
		{
			apiKey: "offline",
			reasoningEffort: "low",
			fetch: async (_url, init) => {
				body = JSON.parse(String(init?.body));
				return sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]);
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toMatchObject(expected);
	expect(body).not.toHaveProperty("reasoning_effort");
});

test("OpenRouter Anthropic completions mark the system and final user content for caching", async () => {
	let body: unknown;
	const result = await completionsStream(
		{ ...completions, provider: "openrouter", id: "anthropic/claude-test" },
		normalizeContext({ systemPrompt: "Instructions", messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
		{
			apiKey: "offline",
			fetch: async (_url, init) => {
				body = JSON.parse(String(init?.body));
				return sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]);
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toMatchObject({
		messages: [
			{ role: "system", content: [{ type: "text", text: "Instructions", cache_control: { type: "ephemeral" } }] },
			{ role: "user", content: [{ type: "text", text: "Hello", cache_control: { type: "ephemeral" } }] },
		],
	});
});

test.each([false, true])(
	"completion tools advertise strict mode only when their definition requests it (%s)",
	async (required) => {
		const tool: Tool = {
			name: "inspect",
			description: "Inspect a path",
			parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
			...(required
				? {
						constrainedSampling: { type: "json_schema", strict: "require" } satisfies NonNullable<
							Tool["constrainedSampling"]
						>,
					}
				: {}),
		};
		let body: unknown;
		const result = await completionsStream(
			{ ...completions, compat: { supportsStrictMode: true } },
			normalizeContext({ messages: [], tools: [tool] }),
			{
				apiKey: "offline",
				fetch: async (_url, init) => {
					body = JSON.parse(String(init?.body));
					return sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]);
				},
			},
		).result();
		expect(result.stopReason).toBe("stop");
		expect(body).toMatchObject({ tools: [{ function: { name: "inspect", strict: required } }] });
	},
);

test("completion history skips empty messages and bridges tool output before the next user turn", async () => {
	const selected: Model<"openai-completions"> = {
		...completions,
		reasoning: true,
		compat: {
			requiresAssistantAfterToolResult: true,
			requiresReasoningContentOnAssistantMessages: true,
			requiresToolResultName: true,
		},
	};
	let body: unknown;
	const result = await completionsStream(
		selected,
		normalizeContext({
			messages: [
				{ role: "user", content: [], timestamp: 0 },
				fauxAssistantMessage([]),
				fauxAssistantMessage([{ type: "text", text: "Before" }]),
				fauxAssistantMessage([{ type: "toolCall", id: "foreign-call", name: "inspect", arguments: {} }]),
				{
					role: "toolResult",
					toolCallId: "foreign-call",
					toolName: "inspect",
					content: [],
					isError: false,
					timestamp: 1,
				},
				{ role: "user", content: "Continue", timestamp: 2 },
			],
		}),
		{
			apiKey: "offline",
			fetch: async (_url, init) => {
				body = JSON.parse(String(init?.body));
				return sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]);
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
	expect(body).toMatchObject({
		messages: [
			{ role: "assistant", content: "Before", reasoning_content: "" },
			{ role: "assistant", content: "", reasoning_content: "", tool_calls: [{ id: "foreign-call" }] },
			{ role: "tool", tool_call_id: "foreign-call", name: "inspect", content: "(no tool output)" },
			{ role: "assistant", content: "I have processed the tool results." },
			{ role: "user", content: "Continue" },
		],
	});
});

test("completions accept a gateway header after an explicit authorization removal and omit session_id by configuration", async () => {
	const result = await completionsStream(
		{ ...completions, compat: { sendSessionAffinityHeaders: true, sessionAffinityFormat: "openai-nosession" } },
		context,
		{
			headers: { authorization: null, "cf-aig-authorization": "Bearer gateway-token" },
			sessionId: "shared-session",
			fetch: async (_url, init) => {
				const headers = new Headers(init?.headers);
				expect(headers.get("authorization")).toBeNull();
				expect(headers.get("cf-aig-authorization")).toBe("Bearer gateway-token");
				expect(headers.get("session_id")).toBeNull();
				expect(headers.get("x-session-affinity")).toBe("shared-session");
				return sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]);
			},
		},
	).result();
	expect(result.stopReason).toBe("stop");
});

test("completion streams skip non-object wire frames and can infer a tool stop for endpoints without finish reasons", async () => {
	const result = await completionsStream({ ...completions, compat: { supportsFinishReason: false } }, context, {
		apiKey: "offline",
		fetch: async () =>
			sse([
				null,
				"heartbeat",
				{ choices: [{ delta: { tool_calls: [{ id: "call", function: { name: "inspect", arguments: "{}" } }] } }] },
			]),
	}).result();
	expect(result).toMatchObject({
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "call", name: "inspect", arguments: {} }],
	});
});

test("Google accepts an empty usage frame and supplies empty names and arguments for incomplete wire calls", async () => {
	const result = await googleStream(google, context, {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async () =>
			sse([
				{ usageMetadata: {} },
				{ candidates: [{ content: { role: "model", parts: [{ functionCall: {} }] }, finishReason: "STOP" }] },
			]),
	}).result();
	expect(result).toMatchObject({
		stopReason: "toolUse",
		content: [{ type: "toolCall", name: "", arguments: {} }],
		usage: { input: 0, output: 0, reasoning: 0, cacheRead: 0, totalTokens: 0 },
	});
});

test("Google Vertex reports a stream with no finish reason and preserves partial content", async () => {
	const result = await vertexStream({ ...google, api: "google-vertex" }, context, {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async () => sse([{ candidates: [{ content: { role: "model", parts: [{ text: "Partial" }] } }] }]),
	}).result();
	expect(result).toMatchObject({
		stopReason: "error",
		errorMessage: "Google Vertex stream ended without a finish reason after receiving 1 chunk",
		content: [{ type: "text", text: "Partial" }],
	});
});

test("remote requests honor debug, long caching, and a replacement payload", async () => {
	const replacement = { request: "application-owned" };
	const result = await evuStream(remote, context, {
		apiKey: "offline",
		debug: true,
		env: { EVU_CACHE_RETENTION: "long" },
		onPayload(payload) {
			expect(payload).toMatchObject({ options: { cacheRetention: "long" } });
			return replacement;
		},
		fetch: async (url, init) => {
			expect(String(url)).toBe("https://offline.invalid/v1/messages?debug=1");
			expect(JSON.parse(String(init?.body))).toEqual(replacement);
			return sse([{ type: "done", reason: "stop", usage: usage() }]);
		},
	}).result();
	expect(result.stopReason).toBe("stop");
});

test.each([": heartbeat\n\n", "data: [DONE]\n\n", "data: \n\n"])(
	"remote SSE skips a non-event frame %j before a final response",
	async (prefix) => {
		vi.stubGlobal(
			"fetch",
			async () => new Response(prefix + `data: ${JSON.stringify({ type: "done", reason: "stop", usage: usage() })}`),
		);
		expect(await evuStream(remote, context, { apiKey: "offline" }).result()).toMatchObject({ stopReason: "stop" });
	},
);

test.each([": last heartbeat", "data: [DONE]", "data: "])(
	"remote SSE reports a missing terminal event after an unterminated non-event %j",
	async (body) => {
		const result = await evuStream(remote, context, {
			apiKey: "offline",
			fetch: async () => new Response(body),
		}).result();
		expect(result).toMatchObject({ stopReason: "error", errorMessage: "remote stream ended without a terminal event" });
	},
);

test("remote transport errors without bodies and non-Error rejections become stream failures", async () => {
	const missing = await evuStream(remote, context, {
		apiKey: "offline",
		fetch: async () => new Response(null),
	}).result();
	expect(missing).toMatchObject({ stopReason: "error", errorMessage: "remote response has no body" });
	const rejected = await evuStream(remote, context, {
		apiKey: "offline",
		fetch: async () => {
			throw "Network unavailable";
		},
	}).result();
	expect(rejected).toMatchObject({ stopReason: "error", errorMessage: "Network unavailable" });
});

test.each(
	["plain refusal", JSON.stringify({ error: [] }), "x".repeat(8300)].map((body) => ({ body, length: body.length })),
)("remote HTTP diagnostics retain a bounded unstructured refusal body of length $length", async ({ body }) => {
	const result = await evuStream(remote, context, {
		apiKey: "offline",
		fetch: async () => new Response(body, { status: 400, statusText: "Bad Request" }),
	}).result();
	expect(result.stopReason).toBe("error");
	expect(result.diagnostics?.[0]?.details).toMatchObject({
		status: 400,
		body: body.length > 8192 ? body.slice(0, 8192) + "…" : body,
	});
});

test("stored API-key environment overrides merge without modifying saved credentials", async () => {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("faux", async () => ({
		type: "api_key",
		key: "saved",
		env: { KEEP: "kept", CHANGE: "old" },
	}));
	const models = createModels({ credentials });
	models.setProvider({
		...fauxProvider().provider,
		auth: {
			apiKey: {
				name: "Application key",
				resolve: async ({ credential }) => ({ auth: { apiKey: credential?.key }, env: credential?.env }),
			},
		},
	});
	expect(await models.getAuth("faux", { env: { CHANGE: "new", ADDED: "added" } })).toEqual({
		auth: { apiKey: "saved" },
		env: { KEEP: "kept", CHANGE: "new", ADDED: "added" },
	});
	expect(await credentials.read("faux")).toEqual({
		type: "api_key",
		key: "saved",
		env: { KEEP: "kept", CHANGE: "old" },
	});
});

test.each([false, true])(
	"a provider without API-key authentication does not accept an absent or saved key (%s)",
	async (saved) => {
		const credentials = new InMemoryCredentialStore();
		if (saved) await credentials.modify("faux", async () => ({ type: "api_key", key: "unused" }));
		const models = createModels({ credentials });
		models.setProvider({ ...fauxProvider().provider, auth: {} });
		expect(await models.getAuth("faux")).toBeUndefined();
	},
);

test("a concurrent key replacement prevents an expired OAuth token from being refreshed or reused", async () => {
	const credentials = new InMemoryCredentialStore();
	const expired: OAuthCredential = { type: "oauth", access: "expired", refresh: "old", expires: 0 };
	await credentials.modify("faux", async () => expired);
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const replacement = credentials.modify("faux", async () => {
		entered.resolve();
		await release.promise;
		return { type: "api_key", key: "replacement" };
	});
	await entered.promise;
	const oauth: OAuthAuth = {
		name: "Offline account",
		login: async () => expired,
		refresh: async () => {
			throw new Error("A replaced account must not be refreshed");
		},
		toAuth: async (credential) => ({ apiKey: credential.access }),
	};
	const models = createModels({ credentials });
	models.setProvider({ ...fauxProvider().provider, auth: { oauth } });
	const resolving = models.getAuth("faux");
	await Promise.resolve();
	release.resolve();
	await replacement;
	expect(await resolving).toBeUndefined();
	expect(await credentials.read("faux")).toEqual({ type: "api_key", key: "replacement" });
});

test("resolved endpoint configuration changes the outgoing request while retaining the catalog model", async () => {
	const models = createModels();
	models.setProvider(
		createProvider({
			id: "mistral",
			models: [model],
			auth: {
				apiKey: {
					name: "Proxy",
					resolve: async () => ({ auth: { apiKey: "offline", baseUrl: "https://proxy.invalid/custom" } }),
				},
			},
			api: { "mistral-conversations": { stream: mistralStream, streamSimple: mistralSimple } },
		}),
	);
	const result = await models.complete(model, context, {
		fetch: async (url) => {
			expect(String(url)).toBe("https://proxy.invalid/custom/v1/chat/completions");
			return sse([{ choices: [{ delta: {}, finish_reason: "stop" }] }]);
		},
	});
	expect(result.stopReason).toBe("stop");
	expect(model.baseUrl).toBe("https://offline.invalid/v1");
	expect(models.getModel("mistral", model.id)?.baseUrl).toBe("https://offline.invalid/v1");
});

test("a provider replacement prevents catalog publication after an accepted storage write finishes late", async () => {
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	class Store extends InMemoryModelsStore {
		writes = 0;
		override async write(id: string, entry: ModelsStoreEntry, options?: ModelsStoreOperationOptions): Promise<void> {
			await super.write(id, entry, options);
			this.writes++;
			entered.resolve();
			await release.promise;
		}
	}
	const store = new Store(),
		models = createModels({ modelsStore: store }),
		replacement = fauxProvider(),
		persisted = { ...replacement.getModel(), id: "late-catalog-model" };
	let updates = 0;
	models.setProvider({
		...replacement.provider,
		async refreshModels(context) {
			await Promise.all([
				context.publish({
					persist: { models: [persisted] },
					update() {
						updates++;
					},
				}),
				context.publish({
					persist: { models: [] },
					update() {
						updates++;
					},
				}),
			]);
		},
	});
	const refreshing = models.refresh({ allowNetwork: false });
	await entered.promise;
	models.setProvider(replacement.provider);
	expect(await refreshing).toMatchObject({ aborted: false, errors: new Map() });
	release.resolve();
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(updates).toBe(0);
	expect(store.writes).toBe(1);
	expect((await store.read("faux"))?.models).toEqual([persisted]);
	expect(models.getModels("faux")).toEqual([replacement.getModel()]);
});

test("unbundled OAuth loaders derive credentials using their real provider implementations", async () => {
	vi.stubGlobal("fetch", async () => {
		throw new Error("Credential derivation must remain offline");
	});
	const credential: OAuthCredential = {
		type: "oauth",
		access: "offline",
		refresh: "refresh",
		expires: Number.MAX_SAFE_INTEGER,
	};
	for (const load of [loadAnthropicOAuth, loadOpenAICodexOAuth, loadOpenRouterOAuth, loadXaiOAuth])
		expect(await (await load()).toAuth(credential)).toEqual({ apiKey: "offline" });
	expect(await (await loadKimiCodingOAuth()).toAuth(credential)).toEqual({
		headers: { Authorization: "Bearer offline" },
	});
	expect(await (await loadGitHubCopilotOAuth()).toAuth(credential)).toEqual({
		apiKey: "offline",
		baseUrl: "https://api.individual.githubcopilot.com",
	});
});

test("device polling can complete without optional timing fields and rejects an already cancelled caller", async () => {
	let polls = 0;
	const poll = async () => {
		polls++;
		return { status: "complete", value: "approved" } satisfies Awaited<
			ReturnType<Parameters<typeof pollOAuthDeviceCodeFlow<string>>[0]["poll"]>
		>;
	};
	expect(await pollOAuthDeviceCodeFlow({ poll, signal: new AbortController().signal })).toBe("approved");
	await expect(pollOAuthDeviceCodeFlow({ poll, signal: AbortSignal.abort() })).rejects.toThrow("Login cancelled");
	expect(polls).toBe(1);
});

test.each([false, true])("expired device polling reports its timeout after slow_down=%s", async (slowed) => {
	vi.useFakeTimers();
	vi.setSystemTime(0);
	let polls = 0;
	await expect(
		pollOAuthDeviceCodeFlow({
			expiresInSeconds: slowed ? 1 : 0,
			signal: new AbortController().signal,
			poll: async () => {
				polls++;
				vi.setSystemTime(1000);
				return { status: "slow_down" };
			},
		}),
	).rejects.toThrow(slowed ? "timed out after one or more slow_down responses" : "Device flow timed out");
	expect(polls).toBe(slowed ? 1 : 0);
	expect(vi.getTimerCount()).toBe(0);
});

test.each([null, {}, { verification_uri: 4, verification_uri_complete: "not a URL" }])(
	"Kimi rejects untrusted or missing device verification URLs: %j",
	async (body) => {
		vi.stubGlobal("fetch", async () => Response.json(body));
		await expect(
			kimiCodingOAuth.login({ signal: new AbortController().signal, prompt: async () => "", notify() {} }),
		).rejects.toThrow("Invalid Kimi Code device authorization response");
	},
);

test.each([{}, { error: "unsupported" }, { error: "slow_down" }])(
	"Kimi handles sparse polling errors: %j",
	async (body) => {
		vi.useFakeTimers();
		let calls = 0;
		vi.stubGlobal("fetch", async () => {
			calls++;
			if (calls === 1)
				return Response.json({
					device_code: "device",
					user_code: "user",
					verification_uri: "https://auth.kimi.com/device",
					verification_uri_complete: "https://auth.kimi.com/device?code=user",
					interval: 1,
					expires_in: 60,
				});
			if (calls === 2) return Response.json(body, { status: 400 });
			return Response.json({ error: "expired_token" }, { status: 400 });
		});
		const failed = expect(
			kimiCodingOAuth.login({ signal: new AbortController().signal, prompt: async () => "", notify() {} }),
		).rejects.toThrow(
			body.error === "slow_down" ? "authorization expired" : "device token request failed (status 400)",
		);
		await vi.advanceTimersByTimeAsync(body.error === "slow_down" ? 7000 : 1000);
		await failed;
		expect(calls).toBe(body.error === "slow_down" ? 3 : 2);
	},
);

test("Anthropic manual query input requires an actual code field", async () => {
	let requests = 0;
	vi.stubGlobal("fetch", async () => {
		requests++;
		return Response.json({});
	});
	await expect(
		anthropicOAuth.login({
			signal: new AbortController().signal,
			prompt: async (prompt) => (prompt.type === "select" ? "copy_code" : "xcode=ignored"),
			notify() {},
		}),
	).rejects.toThrow("Missing authorization code");
	expect(requests).toBe(0);
});

test("Anthropic manual query input accepts a code without a supplied state and handles stackless transport failures", async () => {
	let request: unknown;
	vi.stubGlobal("fetch", async (_url: unknown, init?: RequestInit) => {
		request = JSON.parse(String(init?.body));
		return Response.json({ access_token: "access", refresh_token: "refresh", expires_in: 3600 });
	});
	expect(
		await anthropicOAuth.login({
			signal: new AbortController().signal,
			prompt: async (prompt) => (prompt.type === "select" ? "copy_code" : "code=accepted"),
			notify() {},
		}),
	).toMatchObject({ access: "access" });
	expect(request).toMatchObject({ code: "accepted" });
	const failure = new Error("Offline");
	delete failure.stack;
	vi.stubGlobal("fetch", async () => {
		throw failure;
	});
	await expect(
		anthropicOAuth.refresh(
			{ type: "oauth", access: "access", refresh: "refresh", expires: 0 },
			new AbortController().signal,
		),
	).rejects.toThrow("details=Error: Offline");
});

test.each(["", "https://callback.invalid/?state=missing", "xcode=ignored"])(
	"OpenRouter refuses manual input %j without exchanging a token",
	async (input) => {
		let requests = 0;
		vi.stubGlobal("fetch", async () => {
			requests++;
			return Response.json({ key: "unused" });
		});
		await expect(
			openRouterOAuth.login({ signal: new AbortController().signal, prompt: async () => input, notify() {} }),
		).rejects.toThrow("Missing authorization code");
		expect(requests).toBe(0);
	},
);

test("OpenRouter cancellation before key exchange does not contact the token endpoint", async () => {
	const controller = new AbortController();
	let requests = 0;
	vi.stubGlobal("fetch", async () => {
		requests++;
		return Response.json({ key: "unused" });
	});
	await expect(
		openRouterOAuth.login({
			signal: controller.signal,
			prompt: async () => "accepted",
			notify(event) {
				if (event.type === "progress" && event.message.startsWith("Exchanging authorization code")) controller.abort();
			},
		}),
	).rejects.toThrow("Login cancelled");
	expect(requests).toBe(0);
});

test("Codex device initialization preserves an HTTP refusal body and refresh reports non-Error transport failures", async () => {
	vi.stubGlobal("fetch", async () => new Response("Login unavailable", { status: 503 }));
	await expect(
		openaiCodexOAuth.login({ signal: new AbortController().signal, prompt: async () => "device_code", notify() {} }),
	).rejects.toThrow("OpenAI Codex device code request failed with status 503: Login unavailable");
	vi.stubGlobal("fetch", async () => {
		throw "Connection unavailable";
	});
	await expect(
		openaiCodexOAuth.refresh(
			{ type: "oauth", access: "old", refresh: "refresh", expires: 0 },
			new AbortController().signal,
		),
	).rejects.toThrow("OpenAI Codex token refresh error: Connection unavailable");
});

test("diagnostics preserve non-Error values and the usable name of an error without a message", () => {
	expect(extractDiagnosticError("Provider unavailable")).toEqual({
		name: "ThrownValue",
		message: "Provider unavailable",
	});
	const named = new Error();
	named.name = "SocketClosed";
	expect(formatThrownValue(named)).toBe("SocketClosed");
	expect(extractDiagnosticError(named)).toMatchObject({ name: "SocketClosed", message: "SocketClosed" });
	const anonymous = new Error("Disconnected");
	anonymous.name = "";
	expect(extractDiagnosticError(anonymous)).toMatchObject({ name: undefined, message: "Disconnected" });
});

test("connection diagnostics use a leaf error's name or code when no message is available", () => {
	const named = new Error();
	named.name = "SocketClosed";
	expect(withCauseDetail(new Error("", { cause: named }))).toBe("SocketClosed");
	const coded = Object.assign(new Error(), { name: "", code: "ECONNRESET" });
	expect(withCauseDetail(new Error("Connection failed", { cause: coded }))).toBe("Connection failed: ECONNRESET");
	const carriesBody = Object.assign(new Error("Service unavailable"), { status: 503 });
	expect(formatProviderError(normalizeProviderError(carriesBody), "Provider")).toBe(
		"Provider (503): Service unavailable",
	);
	const body = Object.assign(new Error("HTTP failure"), { status: 502, body: "Gateway unavailable" });
	expect(formatProviderError(normalizeProviderError(body))).toBe("502: Gateway unavailable");
	expect(normalizeProviderError(Object.assign(new Error("Refused"), { error: {} }))).toMatchObject({
		body: undefined,
		message: "Refused",
	});
});

test.each([
	{ cost: 2, is_byok: true },
	{ cost: 2, is_byok: "yes" },
])("incomplete or invalid OpenRouter billing metadata leaves cost estimates intact: %j", (reported) => {
	const estimated = usage();
	applyOpenRouterReportedCost(estimated, reported);
	expect(estimated.cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 });
});

test("Cerebras's bodyless HTTP 400 overflow signal is specific to that provider", () => {
	const response = {
		...fauxAssistantMessage([]),
		provider: "cerebras",
		stopReason: "error",
		errorMessage: "400 status code (no body)",
	} satisfies Parameters<typeof isContextOverflow>[0];
	expect(isContextOverflow(response)).toBe(true);
	expect(isContextOverflow({ ...response, provider: "other" })).toBe(false);
	expect(isContextOverflow({ ...response, errorMessage: "400 bad request" })).toBe(false);
});

test("empty system history and enum options preserve their public defaults", () => {
	expect(getCurrentSystemPrompt([])).toBe("");
	expect(resolveTranscriptTools(context.messages, "additions")).toEqual({ requestTools: [], foldedSystemMessages: 0 });
	const schema = StringEnum(["up", "down"]);
	expect(schema).not.toHaveProperty("description");
	expect(schema).not.toHaveProperty("default");
	expect(Value.Check(schema, "up")).toBe(true);
	expect(Value.Check(schema, "left")).toBe(false);
	expect(
		getAttributionHeaders(
			{ provider: "opencode", baseUrl: "https://offline.invalid" },
			{ attribution: { name: "Application", url: "https://application.invalid" } },
		),
	).toEqual({ "x-opencode-client": "Application" });
});

test("frequent previews of a wide streamed object retain earlier snapshots and the completed value", () => {
	const expected = Object.fromEntries(Array.from({ length: 2000 }, (_, index) => [`field${index}`, index]));
	const text = JSON.stringify(expected),
		parser = new StreamingJsonParser();
	let retained: unknown, retainedValue: unknown;
	for (const [index, char] of Array.from(text).entries()) {
		parser.append(char);
		const preview = parser.snapshot();
		if (index === 2000) {
			retained = preview;
			retainedValue = structuredClone(preview);
		}
	}
	expect(parser.snapshot()).toEqual(expected);
	expect(retained).toMatchObject({ field0: 0, field1: 1 });
	expect(retained).toEqual(retainedValue);
});
