import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Type, createProvider, fauxAssistantMessage, fauxToolCall, type Model, type ProviderStreams } from "@evu/ai";
import { evuMessagesApi } from "@evu/ai/api/evu/messages.lazy";
import { anthropicMessagesApi } from "@evu/ai/api/anthropic/messages.lazy";
import { bedrockConverseStreamApi } from "@evu/ai/api/bedrock/converse-stream.lazy";
import { googleGenerativeAIApi } from "@evu/ai/api/google/generative-ai.lazy";
import { mistralConversationsApi } from "@evu/ai/api/mistral/conversations.lazy";
import { openAICompletionsApi } from "@evu/ai/api/openai/completions.lazy";
import { openAIResponsesApi } from "@evu/ai/api/openai/responses.lazy";
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@evu/codemode";
import {
	ToolResultEntry,
	createEvu,
	createAssistantEvent,
	createToolResultEvent,
	defineExtension,
	defineTool,
	type ToolResult,
} from "../src/index.ts";
import { createCodemodeExtension } from "../src/integrations/codemode.ts";
import { setupModels, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

const programValue = "program-only-4321";
const modes = ["omitted", "empty", "explicit", "hook", "diagnostic", "error"] as const;
const outputExtension = defineExtension({
	name: "isolated-output",
	tools: [
		defineTool({
			name: "channel",
			description: "Separates model output from the value returned to programs",
			parameters: Type.Object({ mode: Type.Union(modes.map((mode) => Type.Literal(mode))) }),
			structuredOutputSchema: Type.String(),
			structuredOutputRequired: true,
			async execute({ mode }) {
				return {
					structured: programValue,
					details: { ui: "interface-only" },
					...(mode === "empty" ? { output: [] } : {}),
					...(mode === "explicit" ? { output: [{ type: "text" as const, text: JSON.stringify(programValue) }] } : {}),
					...(mode === "diagnostic"
						? { diagnostics: [{ severity: "info" as const, code: "note", message: "Visible diagnostic" }] }
						: {}),
					...(mode === "error" ? { isError: true } : {}),
				};
			},
		}),
	],
	toolHooks: [
		{
			afterTool(call, result) {
				if (call.arguments.mode === "hook")
					return { ...result, output: [{ type: "text", text: "Explicit hook output" }] };
				return undefined;
			},
		},
	],
});

const emptyAdapters: readonly { api: string; streams: () => ProviderStreams; expected: object }[] = [
	{
		api: "openai-responses",
		streams: openAIResponsesApi,
		expected: {
			input: expect.arrayContaining([{ type: "function_call_output", call_id: "program", output: "(no tool output)" }]),
		},
	},
	{
		api: "openai-completions",
		streams: openAICompletionsApi,
		expected: {
			messages: expect.arrayContaining([
				expect.objectContaining({ role: "tool", tool_call_id: "program", content: "(no tool output)" }),
			]),
		},
	},
	{
		api: "anthropic-messages",
		streams: anthropicMessagesApi,
		expected: {
			messages: expect.arrayContaining([
				expect.objectContaining({
					role: "user",
					content: expect.arrayContaining([
						expect.objectContaining({ type: "tool_result", tool_use_id: "program", is_error: false, content: "" }),
					]),
				}),
			]),
		},
	},
	{
		api: "google-generative-ai",
		streams: googleGenerativeAIApi,
		expected: {
			contents: expect.arrayContaining([
				{ role: "user", parts: [{ functionResponse: { name: "channel", response: { output: "" } } }] },
			]),
		},
	},
	{
		api: "bedrock-converse-stream",
		streams: bedrockConverseStreamApi,
		expected: {
			messages: expect.arrayContaining([
				{
					role: "user",
					content: [{ toolResult: { toolUseId: "program", status: "success", content: [{ text: "<empty>" }] } }],
				},
			]),
		},
	},
	{
		api: "mistral-conversations",
		streams: mistralConversationsApi,
		expected: {
			messages: expect.arrayContaining([
				{
					role: "tool",
					toolCallId: expect.stringMatching(/^[a-zA-Z0-9]{9}$/),
					name: "channel",
					content: [{ type: "text", text: "(no tool output)" }],
				},
			]),
		},
	},
	{
		api: "ark-messages",
		streams: evuMessagesApi,
		expected: {
			context: { messages: expect.arrayContaining([expect.objectContaining({ role: "toolResult", content: [] })]) },
		},
	},
];

describe("model and program tool-output isolation", () => {
	it.each([false, true])("keeps program values out of provider content and retries (durable=%s)", async (durable) => {
		const { models, faux, modelRef } = setupModels();
		const captured: unknown[] = [];
		faux.setResponses([
			fauxAssistantMessage(
				modes.map((mode) => fauxToolCall("channel", { mode }, { id: mode })),
				{ stopReason: "toolUse" },
			),
			(context) => {
				captured.push(
					context.messages
						.filter((message) => message.role === "toolResult")
						.map((message) => ({ id: message.toolCallId, content: message.content, isError: message.isError })),
				);
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit exceeded" });
			},
			(context) => {
				captured.push(
					context.messages
						.filter((message) => message.role === "toolResult")
						.map((message) => ({ id: message.toolCallId, content: message.content, isError: message.isError })),
				);
				return fauxAssistantMessage("finished");
			},
		]);
		const evu = await createEvu({
			models,
			model: modelRef,
			durable,
			extensions: [outputExtension],
			config: { retryBaseMs: 0, compaction: { enabled: false } },
		});
		try {
			const result = await evu.prompt(await evu.createConversation(), "Run the channel examples");
			expect(result.text).toBe("finished");
			expect(faux.state.callCount).toBe(3);
			const expected = [
				{ id: "omitted", content: [], isError: false },
				{ id: "empty", content: [], isError: false },
				{ id: "explicit", content: [{ type: "text", text: JSON.stringify(programValue) }], isError: false },
				{ id: "hook", content: [{ type: "text", text: "Explicit hook output" }], isError: false },
				{ id: "diagnostic", content: [{ type: "text", text: "[info:note] Visible diagnostic" }], isError: false },
				{ id: "error", content: [], isError: true },
			];
			expect(captured).toEqual([expected, expected]);
			const entries = result.view.events.filter(ToolResultEntry.is).map((entry) => ToolResultEntry.decode(entry));
			expect(entries).toHaveLength(modes.length);
			expect(entries.map((entry) => entry.data.structured)).toEqual(modes.map(() => programValue));
			expect(entries.map((entry) => entry.data.details)).toEqual(modes.map(() => ({ ui: "interface-only" })));
		} finally {
			await evu.close();
		}
	});

	it.each(emptyAdapters)(
		"gives $api a valid empty result without the program value",
		async ({ api, streams, expected }) => {
			const { models, faux, modelRef } = setupModels();
			const target: Model<string> = {
				id: "channel-model",
				provider: "captured",
				api,
				name: "Captured provider",
				baseUrl: "https://provider.invalid/v1",
				reasoning: false,
				input: ["text"],
				contextWindow: 100_000,
				maxTokens: 1000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			};
			models.setProvider(
				createProvider({
					id: target.provider,
					models: [target],
					api: streams(),
					auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: {} }) } },
				}),
			);
			let payload: unknown;
			let networkCalls = 0;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("channel", { mode: "omitted" }, { id: "program" })], {
					stopReason: "toolUse",
				}),
			]);
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [
					outputExtension,
					defineExtension({
						name: "switch-provider",
						generationHooks: [
							{
								beforeRequest: ({ step }) =>
									step > 0 ? { model: { provider: target.provider, modelId: target.id } } : undefined,
							},
						],
					}),
				],
				config: {
					retryEnabled: false,
					compaction: { enabled: false },
					streamOptions: {
						apiKey: "offline",
						env: {},
						onPayload(value) {
							payload = JSON.parse(JSON.stringify(value));
							throw new Error("Captured offline request");
						},
						fetch: async () => {
							networkCalls++;
							throw new Error("Unexpected network request");
						},
					},
				},
			});
			try {
				await (await evu.submit(await evu.createConversation(), "Run the program-only tool")).wait();
				expect(networkCalls).toBe(0);
				expect(payload).toMatchObject(expected);
				expect(JSON.stringify(payload)).not.toContain(programValue);
			} finally {
				await evu.close();
			}
		},
	);

	it("preserves program values for host APIs and Code Mode across SQLite reopen", async () => {
		const { models, faux, modelRef } = setupModels();
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		let hostResult: ToolResult | undefined;
		const options = {
			storage: join(await makeTempDir("evu-tool-output-"), "channels.sqlite"),
			durable: true,
			models,
			model: modelRef,
			extensions: [
				outputExtension,
				defineExtension({
					name: "host-call",
					tools: [
						defineTool({
							name: "host",
							description: "Consumes a tool result through the host API",
							parameters: Type.Object({}),
							async execute(_args, api) {
								hostResult = await api.executeTool("channel", { mode: "omitted" });
								return { output: [{ type: "text", text: "Host consumed the program value" }] };
							},
						}),
					],
				}),
				createCodemodeExtension({ sandbox, models: false }),
			],
			config: { compaction: { enabled: false } },
		};
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("channel", { mode: "omitted" }, { id: "omitted" }),
					fauxToolCall("channel", { mode: "explicit" }, { id: "explicit" }),
					fauxToolCall("host", {}, { id: "host" }),
					fauxToolCall(
						"codemode",
						{
							code: 'store("program-value", await tools.channel({ mode: "omitted" })); return "Code Mode consumed the program value";',
						},
						{ id: "codemode" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("finished"),
		]);
		let evu = await createEvu(options);
		try {
			const streamId = await evu.createConversation();
			const historicCall = fauxToolCall("channel", { mode: "omitted" }, { id: "historic" });
			await evu.events.append(streamId, [
				createAssistantEvent(fauxAssistantMessage([historicCall], { stopReason: "toolUse" }), 0),
				createToolResultEvent(
					{
						role: "toolResult",
						toolCallId: historicCall.id,
						toolName: historicCall.name,
						content: [{ type: "text", text: JSON.stringify(programValue) }],
						isError: false,
						timestamp: 100,
					},
					{ structured: programValue },
				),
			]);
			await evu.prompt(streamId, "Run program consumers");
			expect(hostResult?.structured).toBe(programValue);
			expect(hostResult?.output).toBeUndefined();
			expect((await evu.events.getSnapshot(streamId, "ark.codemode.store"))?.value).toEqual({
				"program-value": programValue,
			});
			const saved = (await evu.view(streamId)).events.filter(ToolResultEntry.is);
			expect(saved.map((entry) => ToolResultEntry.decode(entry).data.structured)).toEqual([
				programValue,
				programValue,
				programValue,
				undefined,
				undefined,
			]);
			await evu.close();
			evu = await createEvu(options);
			let providerResults: unknown;
			faux.setResponses([
				(context) => {
					providerResults = context.messages
						.filter((message) => message.role === "toolResult")
						.map((message) => ({ id: message.toolCallId, content: message.content }));
					return fauxAssistantMessage("reopened");
				},
			]);
			expect((await evu.prompt(streamId, "Read saved history")).text).toBe("reopened");
			expect(providerResults).toEqual([
				{ id: "historic", content: [{ type: "text", text: JSON.stringify(programValue) }] },
				{ id: "omitted", content: [] },
				{ id: "explicit", content: [{ type: "text", text: JSON.stringify(programValue) }] },
				{ id: "host", content: [{ type: "text", text: "Host consumed the program value" }] },
				{ id: "codemode", content: [{ type: "text", text: "Code Mode consumed the program value" }] },
			]);
			expect((await evu.view(streamId)).events.filter(ToolResultEntry.is)).toEqual(saved);
			expect((await evu.events.getSnapshot(streamId, "ark.codemode.store"))?.value).toEqual({
				"program-value": programValue,
			});
		} finally {
			await evu.close();
			await sandbox.close();
		}
	});
});
