import { expect, test } from "vitest";
import { stream as anthropic } from "../src/api/anthropic/messages.ts";
import { stream as google } from "../src/api/google/generative-ai.ts";
import { stream as mistral } from "../src/api/mistral/conversations.ts";
import { stream as codex } from "../src/api/openai/codex-responses.ts";
import { stream as completions } from "../src/api/openai/completions.ts";
import { stream as responses } from "../src/api/openai/responses.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { AssistantMessage, Model, StreamOptions } from "../src/types.ts";
import type { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model = {
	id: "public-stream-state",
	name: "Public stream state",
	api: "openai-completions",
	provider: "offline",
	baseUrl: "https://provider.invalid/v1",
	reasoning: false,
	input: ["text"],
	contextWindow: 4096,
	maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} satisfies Model<"openai-completions">;
const context = normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }] });
const options = { apiKey: "offline", maxRetries: 0 };
function sse(events: object[], named = false): Response {
	return new Response(
		events
			.map((event) => `${named && "type" in event ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}
type Observe = NonNullable<StreamOptions["onProviderStreamEvent"]>;
const cases: {
	name: string;
	mutate: AssistantMessage["stopReason"];
	expected: string;
	run(observe: Observe): AssistantMessageEventStream;
}[] = [
	{
		name: "Anthropic",
		mutate: "aborted",
		expected: "An unknown error occurred",
		run: (onProviderStreamEvent) =>
			anthropic({ ...model, api: "anthropic-messages" }, context, {
				...options,
				onProviderStreamEvent,
				fetch: async () =>
					sse(
						[
							{ type: "message_delta", delta: { stop_reason: "end_turn" } },
							{ type: "message_stop", id: "after-stop" },
						],
						true,
					),
			}),
	},
	{
		name: "Mistral",
		mutate: "aborted",
		expected: "An unknown error occurred",
		run: (onProviderStreamEvent) =>
			mistral({ ...model, api: "mistral-conversations" }, context, {
				...options,
				onProviderStreamEvent,
				fetch: async () =>
					sse([
						{ choices: [{ delta: { content: "ready" }, finish_reason: "stop" }] },
						{ id: "after-stop", choices: [] },
					]),
			}),
	},
	{
		name: "Google",
		mutate: "aborted",
		expected: "An unknown error occurred",
		run: (onProviderStreamEvent) =>
			google({ ...model, api: "google-generative-ai" }, context, {
				...options,
				onProviderStreamEvent,
				fetch: async () =>
					sse([
						{ candidates: [{ content: { role: "model", parts: [{ text: "ready" }] }, finishReason: "STOP" }] },
						{ responseId: "after-stop" },
					]),
			}),
	},
	{
		name: "Chat Completions",
		mutate: "error",
		expected: "Provider returned an error stop reason",
		run: (onProviderStreamEvent) =>
			completions(model, context, {
				...options,
				onProviderStreamEvent,
				fetch: async () =>
					sse([
						{ choices: [{ delta: { content: "ready" }, finish_reason: "stop" }] },
						{ id: "after-stop", choices: [] },
					]),
			}),
	},
];

test.each(cases)(
	"$name does not report success after its exposed partial loses a valid terminal state",
	async (scenario) => {
		const started = Promise.withResolvers<AssistantMessage>();
		let mutated = false;
		const response = scenario.run(async (event) => {
			if (typeof event !== "object" || event === null) return;
			if (
				!("id" in event && event.id === "after-stop") &&
				!("responseId" in event && event.responseId === "after-stop")
			)
				return;
			const partial = await started.promise;
			partial.stopReason = scenario.mutate;
			delete partial.rawStopReason;
			delete partial.errorMessage;
			mutated = true;
		});
		const terminal: string[] = [];
		for await (const event of response) {
			if (event.type === "start") started.resolve(event.partial);
			if (event.type === "done" || event.type === "error") terminal.push(event.type);
		}
		expect(mutated).toBe(true);
		expect(terminal).toEqual(["error"]);
		expect(await response.result()).toMatchObject({ stopReason: "error", errorMessage: scenario.expected });
	},
);

test.each(["Codex", "Responses"] as const)(
	"%s rejects a pending partial restored during transport cleanup",
	async (name) => {
		const started = Promise.withResolvers<AssistantMessage>();
		let cleanups = 0;
		const requestOptions = {
			...options,
			apiKey:
				"test." + btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline" } })) + ".test",
			fetch: async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(
								new TextEncoder().encode('data: {"type":"response.completed","response":{"status":"completed"}}\n\n'),
							);
						},
						async cancel() {
							cleanups++;
							(await started.promise).stopReason = "pending";
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		};
		const response =
			name === "Codex"
				? codex({ ...model, api: "openai-codex-responses" }, context, { ...requestOptions, transport: "sse" })
				: responses({ ...model, api: "openai-responses" }, context, requestOptions);
		const terminal: string[] = [];
		for await (const event of response) {
			if (event.type === "start") started.resolve(event.partial);
			if (event.type === "done" || event.type === "error") terminal.push(event.type);
		}
		expect(cleanups).toBe(1);
		expect(terminal).toEqual(["error"]);
		expect(await response.result()).toMatchObject({
			stopReason: "error",
			errorMessage:
				name === "Codex"
					? "Codex stream ended without a stop reason"
					: "OpenAI Responses stream ended without a stop reason",
		});
	},
);

test("Mistral finalizes saved arguments after a caller replaces the provisional tool", async () => {
	const started = Promise.withResolvers<AssistantMessage>();
	const response = mistral({ ...model, api: "mistral-conversations" }, context, {
		...options,
		fetch: async () =>
			sse([
				{
					choices: [
						{
							delta: {
								content: [{ type: "provider.extension", value: 3 }],
								tool_calls: [{ id: "call", function: { name: "inspect", arguments: "{}" } }],
							},
							finish_reason: "tool_calls",
						},
					],
				},
				{ id: "after-stop", choices: [] },
			]),
		async onProviderStreamEvent(event) {
			if (typeof event === "object" && event !== null && "id" in event && event.id === "after-stop") {
				(await started.promise).content[0] = {
					type: "toolCall",
					id: "replacement",
					name: "inspect",
					arguments: { caller: true },
				};
			}
		},
	});
	const emitted: string[] = [];
	for await (const event of response) {
		if (event.type === "start") started.resolve(event.partial);
		emitted.push(event.type);
	}
	expect(await response.result()).toMatchObject({
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "replacement", name: "inspect", arguments: {} }],
	});
	expect(emitted).toEqual(["start", "toolcall_start", "toolcall_delta", "toolcall_end", "done"]);
});

test.each([false, true])(
	"grammar-call finalization closes saved input once with a duplicate partial: %s",
	async (duplicate) => {
		const started = Promise.withResolvers<AssistantMessage>();
		const response = completions(
			{ ...model, compat: { supportsOpenAIGrammarTools: true } },
			normalizeContext({
				tools: [
					{
						name: "source",
						description: "Source",
						parameters: { type: "object", properties: { source: { type: "string" } }, required: ["source"] },
						constrainedSampling: { type: "grammar", variants: { openai_regex: ".*" } },
					},
				],
				messages: [{ role: "user", content: "hello", timestamp: 0 }],
			}),
			{
				...options,
				fetch: async () =>
					sse([
						{
							choices: [
								{
									delta: { tool_calls: [{ index: 0, id: "call", custom: { name: "source", input: "" } }] },
									finish_reason: "tool_calls",
								},
							],
						},
						{ id: "after-stop", choices: [] },
					]),
				async onProviderStreamEvent(event) {
					if (typeof event === "object" && event !== null && "id" in event && event.id === "after-stop") {
						const partial = await started.promise;
						const block = partial.content[0];
						if (block?.type !== "toolCall") throw new Error("Expected a provisional tool call");
						block.arguments = { source: 42 };
						if (duplicate) partial.content.push(block);
					}
				},
			},
		);
		const deltas: string[] = [],
			terminal: string[] = [];
		let endings = 0;
		for await (const event of response) {
			if (event.type === "start") started.resolve(event.partial);
			if (event.type === "toolcall_delta") deltas.push(event.delta);
			if (event.type === "toolcall_end") endings++;
			if (event.type === "done" || event.type === "error") terminal.push(event.type);
		}
		const result = await response.result();
		expect(result.stopReason).toBe(duplicate ? "error" : "toolUse");
		expect(result.content).toHaveLength(duplicate ? 2 : 1);
		for (const block of result.content)
			expect(block).toMatchObject({ type: "toolCall", id: "call", name: "source", arguments: { source: 42 } });
		expect(endings).toBe(1);
		expect(terminal).toEqual([duplicate ? "error" : "done"]);
		expect(JSON.parse(deltas.join(""))).toEqual({ source: "" });
	},
);

test("a caller replacing a provisional Mistral tool with text retains that text in the final response", async () => {
	const started = Promise.withResolvers<AssistantMessage>();
	const response = mistral({ ...model, api: "mistral-conversations" }, context, {
		...options,
		fetch: async () =>
			sse([
				{
					choices: [
						{
							delta: { tool_calls: [{ id: "call", function: { name: "inspect", arguments: "{}" } }] },
							finish_reason: "tool_calls",
						},
					],
				},
				{ id: "after-stop", choices: [] },
			]),
		async onProviderStreamEvent(event) {
			if (typeof event === "object" && event !== null && "id" in event && event.id === "after-stop")
				(await started.promise).content[0] = { type: "text", text: "caller replacement" };
		},
	});
	for await (const event of response) if (event.type === "start") started.resolve(event.partial);
	expect(await response.result()).toMatchObject({
		stopReason: "toolUse",
		content: [{ type: "text", text: "caller replacement" }],
	});
});

test("prompt caching marks the synthetic result of an unanswered tool call", async () => {
	const previous = {
		...fauxAssistantMessage([{ type: "toolCall", id: "pending", name: "inspect", arguments: {} }], {
			stopReason: "toolUse",
		}),
		api: model.api,
		provider: model.provider,
		model: model.id,
	};
	let request: unknown;
	const response = completions(
		{ ...model, compat: { cacheControlFormat: "anthropic", requiresNonNullAssistantContent: false } },
		normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 0 }, previous] }),
		{
			...options,
			fetch: async (_url, init) => {
				request = JSON.parse(String(init?.body));
				return sse([{ choices: [{ delta: { content: "ready" }, finish_reason: "stop" }] }]);
			},
		},
	);
	expect(await response.result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "ready" }] });
	expect(request).toMatchObject({
		messages: [
			{ role: "user", content: "hello" },
			{ role: "assistant", content: null, tool_calls: [{ id: "pending", function: { name: "inspect" } }] },
			{
				role: "tool",
				tool_call_id: "pending",
				content: [{ type: "text", text: "No result provided", cache_control: { type: "ephemeral" } }],
			},
		],
	});
});
