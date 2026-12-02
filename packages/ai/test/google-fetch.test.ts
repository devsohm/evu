import { afterEach, expect, it, vi } from "vitest";
import { streamSimple as google } from "../src/api/google/generative-ai.ts";
import { streamSimple as vertex } from "../src/api/google/vertex.ts";
import type { FetchFunction, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { isRetryableAssistantError } from "../src/utils/retry.ts";

const transcript = normalizeContext({ messages: [{ role: "user", content: "Count to three", timestamp: 0 }] });
const model: Model<"google-generative-ai"> = {
	id: "gemini-test",
	name: "Test",
	api: "google-generative-ai",
	provider: "test",
	baseUrl: "https://google.invalid/v1",
	reasoning: false,
	input: ["text"],
	contextWindow: 4096,
	maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const providers = [
	{
		name: "Google",
		request: (fetch?: FetchFunction) => google(model, transcript, { apiKey: "fixture", fetch, maxRetries: 0 }),
	},
	{
		name: "Vertex",
		request: (fetch?: FetchFunction) =>
			vertex({ ...model, api: "google-vertex" }, transcript, { apiKey: "fixture", fetch, maxRetries: 0 }),
	},
];

for (const api of ["google-generative-ai", "google-vertex"] as const) {
	it.each([
		{ retryAfter: "0", expected: [429, 202], stopReason: "stop" },
		{ retryAfter: "10", expected: [429], stopReason: "error" },
	])(
		`${api} observes each live response and applies Retry-After $retryAfter`,
		async ({ retryAfter, expected, stopReason }) => {
			const fetch = vi
				.fn<FetchFunction>()
				.mockResolvedValueOnce(
					Response.json({ error: { message: "Busy" } }, { status: 429, headers: { "retry-after": retryAfter } }),
				)
				.mockResolvedValueOnce(
					new Response('data: {"candidates":[{"finishReason":"STOP"}]}\n\n', {
						status: 202,
						headers: { "x-reply": "live" },
					}),
				);
			const onResponse = vi.fn();
			const options = { apiKey: "fixture", fetch, onResponse, maxRetries: 1, maxRetryDelayMs: 1 };
			const result =
				api === "google-generative-ai"
					? google(model, transcript, options)
					: vertex({ ...model, api }, transcript, options);
			expect((await result.result()).stopReason).toBe(stopReason);
			expect(fetch).toHaveBeenCalledTimes(expected.length);
			expect(onResponse.mock.calls.map(([response]) => response.status)).toEqual(expected);
			expect(onResponse.mock.calls[0]?.[0].headers).toMatchObject({ "retry-after": retryAfter });
			if (stopReason === "stop") expect(onResponse.mock.calls[1]?.[0].headers).toMatchObject({ "x-reply": "live" });
		},
	);

	it(`${api} reports a response observer failure when body cancellation also fails`, async () => {
		const onResponse = vi
			.fn()
			.mockRejectedValue(
				Object.assign(new Error("Observer failed"), { status: 503, headers: new Headers({ "retry-after": "0" }) }),
			);
		const cancel = vi.fn().mockRejectedValue(new Error("Response cleanup failed"));
		const fetch = vi.fn<FetchFunction>(
			async () =>
				new Response(new ReadableStream({ pull: (controller) => controller.close(), cancel }, { highWaterMark: 0 }), {
					status: 503,
				}),
		);
		const options = { apiKey: "fixture", fetch, onResponse, maxRetries: 1 };
		const result =
			api === "google-generative-ai"
				? google(model, transcript, options)
				: vertex({ ...model, api }, transcript, options);
		expect(await result.result()).toMatchObject({ stopReason: "error", errorMessage: "Observer failed" });
		expect(fetch).toHaveBeenCalledOnce();
		expect(onResponse).toHaveBeenCalledOnce();
		expect(cancel).toHaveBeenCalledOnce();
	});

	it(`${api} keeps the caller's cancellation when body cleanup fails`, async () => {
		const caller = new AbortController();
		const reason = new Error("Caller declined the response");
		const cancelled = Promise.withResolvers<void>();
		const onProviderStreamEvent = vi.fn();
		const fetch = async () =>
			new Response(
				new ReadableStream(
					{
						pull(controller) {
							controller.enqueue(new TextEncoder().encode('data: {"candidates":[{"finishReason":"STOP"}]}\n\n'));
							controller.close();
						},
						async cancel() {
							cancelled.resolve();
							throw new Error("Response cleanup failed");
						},
					},
					{ highWaterMark: 0 },
				),
			);
		const options = {
			apiKey: "fixture",
			signal: caller.signal,
			fetch,
			onResponse: () => caller.abort(reason),
			onProviderStreamEvent,
		};
		const result =
			api === "google-generative-ai"
				? google(model, transcript, options)
				: vertex({ ...model, api }, transcript, options);
		expect(await result.result()).toMatchObject({ stopReason: "aborted", errorMessage: reason.message });
		await cancelled.promise;
		expect(onProviderStreamEvent).not.toHaveBeenCalled();
	});

	it(`${api} sends extended thinking and shared budgets through the SDK transport`, async () => {
		const cases = [
			{
				id: "gemini-4-hydrogen",
				map: { xhigh: "xhigh" },
				options: { reasoning: "xhigh" },
				expected: { thinkingLevel: "XHIGH" },
			},
			{
				id: "gemini-4-neon",
				map: { xhigh: "XHIGH" },
				options: { reasoning: "xhigh" },
				expected: { thinkingLevel: "XHIGH" },
			},
			{
				id: "gemini-2.5-pro",
				map: { xhigh: "xhigh" },
				options: { reasoning: "xhigh" },
				expected: { thinkingBudget: 32768 },
			},
			{ id: "gemini-2.5-flash-lite", map: {}, options: { reasoning: "minimal" }, expected: { thinkingBudget: 512 } },
			{
				id: "gemini-2.5-flash",
				map: { xhigh: "xhigh" },
				options: { reasoning: "xhigh", thinkingBudgets: { high: 1234 } },
				expected: { thinkingBudget: 1234 },
			},
			{
				id: "custom-budget-model",
				map: { xhigh: "xhigh" },
				options: { reasoning: "xhigh" },
				expected: { thinkingBudget: -1 },
			},
		] as const;
		for (const example of cases) {
			let payload: unknown;
			const transport = vi.fn<FetchFunction>(async (_url, init) => {
				if (typeof init?.body !== "string") throw new Error("Expected a JSON request body");
				payload = JSON.parse(init.body);
				return new Response(
					`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Ready" }] }, finishReason: "STOP" }] })}\n\n`,
					{ headers: { "content-type": "text/event-stream" } },
				);
			});
			const selected = { ...model, id: example.id, reasoning: true, thinkingLevelMap: example.map };
			const options = { apiKey: "fixture", fetch: transport, maxRetries: 0, ...example.options };
			const response =
				api === "google-generative-ai"
					? google(selected, transcript, options)
					: vertex({ ...selected, api }, transcript, options);
			expect(await response.result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
			expect(transport).toHaveBeenCalledOnce();
			expect(payload).toMatchObject({
				generationConfig: { thinkingConfig: { includeThoughts: true, ...example.expected } },
			});
		}
	});

	it(`${api} retains new provider failure reasons as error responses`, async () => {
		for (const finishReason of [
			"MISSING_THOUGHT_SIGNATURE",
			"MALFORMED_RESPONSE",
			"ESCALATION",
			"PUP_LIMITED_DISABLED",
			"MODEL_ARMOR",
		]) {
			const options = {
				apiKey: "fixture",
				maxRetries: 0,
				fetch: async () =>
					new Response(
						`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [] }, finishReason }] })}\n\n`,
						{ headers: { "content-type": "text/event-stream" } },
					),
			};
			const response =
				api === "google-generative-ai"
					? google(model, transcript, options)
					: vertex({ ...model, api }, transcript, options);
			expect(await response.result()).toMatchObject({ stopReason: "error", rawStopReason: finishReason });
		}
	});
}

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

it("Google uses the SDK default endpoint when no base URL is supplied", async () => {
	vi.stubEnv("GOOGLE_GEMINI_BASE_URL", undefined);
	const transport = vi.fn<FetchFunction>(
		async () =>
			new Response(
				`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Ready" }] }, finishReason: "STOP" }] })}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			),
	);
	const result = await google({ ...model, id: "gemini-flash-latest", baseUrl: "" }, transcript, {
		apiKey: "fixture",
		fetch: transport,
		maxRetries: 0,
	}).result();
	expect(transport).toHaveBeenCalledOnce();
	const [url] = transport.mock.calls[0]!;
	expect(url instanceof Request ? url.url : String(url)).toBe(
		"https://generativelanguage.googleapis.com/v1/models/gemini-flash-latest:streamGenerateContent?alt=sse",
	);
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
});

for (const provider of providers) {
	it.each([
		{ chunks: [], message: "stream ended without a finish reason after receiving 0 chunks", retry: true },
		{ chunks: [{}], message: "stream ended without a finish reason after receiving 1 chunk", retry: true },
		{ chunks: [{}, {}], message: "stream ended without a finish reason after receiving 2 chunks", retry: true },
		{ chunks: [{ promptFeedback: { blockReason: "SAFETY" } }], message: "prompt blocked: SAFETY", retry: false },
		{
			chunks: [
				{
					promptFeedback: {
						blockReason: "SAFETY",
						blockReasonMessage: "Policy denied this input",
						safetyRatings: [{ category: "HARM_CATEGORY_HARASSMENT", probability: "HIGH" }],
					},
				},
			],
			message: "prompt blocked: SAFETY. Policy denied this input. Safety rating: HARM_CATEGORY_HARASSMENT (HIGH)",
			retry: false,
		},
		{
			chunks: [
				{
					promptFeedback: {
						blockReason: "OTHER",
						safetyRatings: [
							{},
							{ category: "HARM_CATEGORY_HATE_SPEECH" },
							{ category: "HARM_CATEGORY_HARASSMENT", probability: "LOW" },
						],
					},
				},
				{ promptFeedback: { blockReason: "SAFETY" } },
			],
			message: "prompt blocked: OTHER. Safety ratings: HARM_CATEGORY_HATE_SPEECH, HARM_CATEGORY_HARASSMENT (LOW)",
			retry: false,
		},
		{
			chunks: [{ promptFeedback: { blockReason: "OTHER", safetyRatings: [{}] } }],
			message: "prompt blocked: OTHER",
			retry: false,
		},
	])(
		`${provider.name} reports prompt blocks separately from incomplete streams: $message`,
		async ({ chunks, message, retry }) => {
			const result = await provider
				.request(
					async () =>
						new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
							headers: { "content-type": "text/event-stream" },
						}),
				)
				.result();
			expect(result.stopReason).toBe("error");
			expect(result.errorMessage).toBe(`${provider.name === "Vertex" ? "Google Vertex" : "Google"} ${message}`);
			expect(isRetryableAssistantError(result)).toBe(retry);
		},
	);

	it.each(["custom", "global"] as const)(
		`${provider.name} uses %s fetch without an SDK dispatcher override`,
		async (source) => {
			const transport = vi.fn<FetchFunction>(
				async () => new Response(JSON.stringify({ error: { message: "fixture refusal" } }), { status: 400 }),
			);
			const ambient =
				source === "global"
					? transport
					: vi.fn<FetchFunction>(async () => {
							throw new Error("Unexpected global fetch");
						});
			vi.stubGlobal("fetch", ambient);
			const result = await provider.request(source === "custom" ? transport : undefined).result();
			expect(transport).toHaveBeenCalledOnce();
			const [url, init] = transport.mock.calls[0]!;
			expect(url instanceof Request ? url.url : String(url)).toContain("https://google.invalid/v1");
			expect(init).not.toHaveProperty("dispatcher");
			expect(result).toMatchObject({ stopReason: "error", errorMessage: expect.stringContaining("fixture refusal") });
			if (source === "custom") expect(ambient).not.toHaveBeenCalled();
			expect(globalThis.fetch).toBe(ambient);
		},
	);

	it(`${provider.name} returns partial text once when the SDK supplies a continuation token`, async () => {
		const transport = vi.fn<FetchFunction>(async () => {
			if (transport.mock.calls.length > 1) throw new Error("Unexpected automatic continuation");
			return new Response(
				`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "One, two" }] }, finishReason: "CONTINUATION", continuationToken: "next-part" }] })}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			);
		});
		const result = await provider.request(transport).result();
		expect(transport).toHaveBeenCalledOnce();
		expect(result).toMatchObject({
			stopReason: "length",
			rawStopReason: "CONTINUATION",
			content: [{ type: "text", text: "One, two" }],
		});
		expect(result.errorMessage).toBeUndefined();
	});
}
