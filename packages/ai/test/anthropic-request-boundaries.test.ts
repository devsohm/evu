import { expect, test } from "vitest";
import { Type } from "typebox";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import { anthropicReply, anthropicRequest } from "../src/api/anthropic/request.ts";
import type { AssistantMessage, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import type { AnthropicOptions } from "../src/api/shared/options.ts";

const model: Model<"anthropic-messages"> = {
	id: "wire-fixture",
	name: "Wire fixture",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://provider.invalid",
	reasoning: true,
	input: ["text", "image"],
	maxTokens: 1000,
	contextWindow: 10000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const tool: Tool = { name: "read", description: "Read a value", parameters: Type.Object({}) };
function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return { ...fauxAssistantMessage(content), api: model.api, provider: model.provider, model: model.id };
}

test.each([null, undefined])(
	"an imported tool call with %s input serializes an empty object without changing history",
	(arguments_) => {
		const imported = {
			...assistant([]),
			content: [{ type: "toolCall", id: "missing-input", name: "read", arguments: arguments_ }],
		};
		const before = structuredClone(imported);
		const reply: unknown = Reflect.apply(anthropicReply, undefined, [model, imported, false]);
		expect(reply).toEqual([
			{ role: "assistant", content: [{ type: "tool_use", id: "missing-input", name: "read", input: {} }] },
		]);
		expect(imported).toEqual(before);
	},
);

test("a trailing instruction update receives the cache marker without becoming a user message", () => {
	const context = normalizeContext({
		messages: [
			{ role: "user", content: "Start", timestamp: 0 },
			{ role: "system", content: "Use the updated instructions", timestamp: 1 },
		],
	});
	const before = structuredClone(context);
	const { body } = anthropicRequest(model, context, { cacheRetention: "short" }, false, false);
	expect(body.messages).toEqual([
		{ role: "user", content: "Start" },
		{
			role: "system",
			content: [{ type: "text", text: "Use the updated instructions", cache_control: { type: "ephemeral" } }],
		},
	]);
	expect(context).toEqual(before);
});

test("multimodal user input drops blank text, sanitizes text and places its cache marker on the final image", () => {
	const context = normalizeContext({
		messages: [
			{ role: "user", content: [{ type: "text", text: " \n " }], timestamp: 0 },
			{
				role: "user",
				content: [
					{ type: "text", text: "  " },
					{ type: "text", text: "Describe\ud800" },
					{ type: "image", data: "AA==", mimeType: "image/png" },
				],
				timestamp: 1,
			},
		],
	});
	const before = structuredClone(context);
	expect(anthropicRequest(model, context, { cacheRetention: "long" }, false, false).body.messages).toEqual([
		{
			role: "user",
			content: [
				{ type: "text", text: "Describe" },
				{
					type: "image",
					source: { type: "base64", media_type: "image/png", data: "AA==" },
					cache_control: { type: "ephemeral", ttl: "1h" },
				},
			],
		},
	]);
	expect(context).toEqual(before);
});

test("tool IDs from a different provider are normalized consistently in calls, results and reply serialization", () => {
	const prior = {
		...assistant([{ type: "toolCall", id: "foreign/call:1", name: "read", arguments: { path: "data" } }]),
		provider: "different-provider",
	};
	const context = normalizeContext({
		tools: [tool],
		messages: [
			prior,
			{
				role: "toolResult",
				toolCallId: "foreign/call:1",
				toolName: "read",
				content: [{ type: "text", text: "result" }],
				isError: false,
				timestamp: 1,
			},
		],
	});
	const before = structuredClone(context);
	const body = anthropicRequest(model, context, { cacheRetention: "none" }, false, false).body;
	expect(body.messages).toEqual([
		{ role: "assistant", content: [{ type: "tool_use", id: "foreign_call_1", name: "read", input: { path: "data" } }] },
		{
			role: "user",
			content: [{ type: "tool_result", tool_use_id: "foreign_call_1", is_error: false, content: "result" }],
		},
	]);
	expect(anthropicReply(model, prior, false)).toEqual([body.messages[0]]);
	expect(context).toEqual(before);
});

test.each([
	{ label: "disabled", options: { thinkingEnabled: false }, thinking: { type: "disabled" } },
	{
		label: "budget",
		options: { thinkingEnabled: true, thinkingBudgetTokens: 1536, thinkingDisplay: "omitted" },
		thinking: { type: "enabled", budget_tokens: 1536, display: "omitted" },
	},
	{
		label: "adaptive",
		options: { thinkingEnabled: true, effort: "medium" },
		thinking: { type: "adaptive", display: "summarized" },
	},
] satisfies { label: string; options: AnthropicOptions; thinking: object }[])(
	"explicit $label reasoning and provider controls reach the request",
	({ label, options, thinking }) => {
		const context = normalizeContext({ messages: [{ role: "user", content: "answer", timestamp: 0 }] });
		const body = anthropicRequest(
			{ ...model, compat: { forceAdaptiveThinking: label === "adaptive" } },
			context,
			{ ...options, metadata: { user_id: "request-owner" }, toolChoice: { type: "tool", name: "read" } },
			false,
			false,
		).body;
		expect(body.thinking).toEqual(thinking);
		expect(body.metadata).toEqual({ user_id: "request-owner" });
		expect(body.tool_choice).toEqual({ type: "tool", name: "read" });
		if (label === "adaptive") expect(body.output_config).toEqual({ effort: "medium" });
	},
);

test.each([false, true])(
	"successful image tool results preserve images and add a caption only when needed, text=%s",
	(withText) => {
		const context = normalizeContext({
			tools: [tool],
			messages: [
				{ role: "user", content: "Run", timestamp: 0 },
				assistant([{ type: "toolCall", id: "picture", name: "read", arguments: {} }]),
				{
					role: "toolResult",
					toolCallId: "picture",
					toolName: "read",
					isError: false,
					timestamp: 1,
					content: [
						...(withText ? [{ type: "text" as const, text: "image result" }] : []),
						{ type: "image", data: "AA==", mimeType: "image/png" },
					],
				},
			],
		});
		const before = structuredClone(context);
		const body = anthropicRequest(model, context, { cacheRetention: "none" }, false, false).body;
		expect(body.messages.at(-1)).toMatchObject({
			role: "user",
			content: [
				{
					type: "tool_result",
					content: [
						{ type: "text", text: withText ? "image result" : "(see attached image)" },
						{ type: "image", source: { type: "base64", media_type: "image/png", data: "AA==" } },
					],
				},
			],
		});
		expect(context).toEqual(before);
	},
);

test.each([false, true])(
	"unsigned reasoning follows allowEmptySignature=%s without retaining empty blocks",
	(allowEmptySignature) => {
		const reply = assistant([
			{ type: "thinking", thinking: "", thinkingSignature: " " },
			{ type: "thinking", thinking: "Reason\ud800", thinkingSignature: "" },
			{ type: "text", text: "answer" },
		]);
		const before = structuredClone(reply);
		expect(anthropicReply({ ...model, compat: { allowEmptySignature } }, reply, false)).toEqual([
			{
				role: "assistant",
				content: [
					allowEmptySignature
						? { type: "thinking", thinking: "Reason", signature: "" }
						: { type: "text", text: "Reason" },
					{ type: "text", text: "answer" },
				],
			},
		]);
		expect(reply).toEqual(before);
	},
);

test("signed and redacted reasoning survives replay without changing its signature", () => {
	const reply = assistant([
		{ type: "thinking", thinking: "signed", thinkingSignature: "signed-proof" },
		{ type: "thinking", thinking: "", redacted: true, thinkingSignature: "opaque-data" },
		{ type: "text", text: "answer" },
	]);
	expect(anthropicReply(model, reply, false)).toEqual([
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "signed", signature: "signed-proof" },
				{ type: "redacted_thinking", data: "opaque-data" },
				{ type: "text", text: "answer" },
			],
		},
	]);
});

test("OAuth tool names are canonicalized in definitions, calls, forced choices and inline tool changes", () => {
	const lookup: Tool = { ...tool, name: "lookup" };
	const toolChoice = { type: "tool", name: "rEaD" } as const;
	const context = normalizeContext({
		tools: [tool, lookup],
		messages: [
			{ role: "user", content: "Run", timestamp: 0 },
			assistant([{ type: "toolCall", id: "call", name: "rEaD", arguments: {} }]),
			{
				role: "toolResult",
				toolCallId: "call",
				toolName: "rEaD",
				isError: false,
				content: [{ type: "text", text: "done" }],
				timestamp: 1,
			},
			{
				role: "system",
				content: "Updated tools",
				timestamp: 2,
				toolsRemoved: [tool, lookup],
				toolsAdded: [{ ...tool, description: "Updated read" }],
			},
		],
	});
	const body = anthropicRequest(
		{ ...model, compat: { supportsMidConvoSystemMessages: true, supportsMidConvoToolChanges: true } },
		context,
		{ cacheRetention: "none", toolChoice },
		true,
		false,
	).body;
	expect(body.tools).toMatchObject([{ name: "Read" }, { name: "lookup" }, { name: "__ark_deferred_placeholder__" }]);
	expect(body.tool_choice).toEqual({ type: "tool", name: "Read" });
	expect(toolChoice.name).toBe("rEaD");
	expect(body.messages[1]).toMatchObject({ role: "assistant", content: [{ type: "tool_use", name: "Read" }] });
	expect(body.messages.at(-1)).toMatchObject({
		role: "system",
		content: [
			{ type: "text" },
			{ type: "tool_removal", tool: { type: "tool_reference", name: "lookup" } },
			{
				type: "tool_addition",
				tool: { type: "tool_definition", definition: { name: "Read", description: "Updated read" } },
			},
		],
	});
});

test.each([
	{ keyword: "minimum", value: Type.Number({ minimum: 1 }) },
	{ keyword: "maximum", value: Type.Number({ maximum: 9 }) },
	{ keyword: "exclusiveMinimum", value: Type.Number({ exclusiveMinimum: 1 }) },
	{ keyword: "exclusiveMaximum", value: Type.Number({ exclusiveMaximum: 9 }) },
	{ keyword: "multipleOf", value: Type.Number({ multipleOf: 2 }) },
	{ keyword: "maxItems", value: Type.Array(Type.Number(), { maxItems: 3 }) },
	{ keyword: "minItems", value: Type.Array(Type.Number(), { minItems: 2 }) },
	{ keyword: "uniqueItems", value: Type.Array(Type.Number(), { uniqueItems: true }) },
	{ keyword: "minProperties", value: Type.Object({ key: Type.String() }, { minProperties: 1 }) },
	{ keyword: "maxProperties", value: Type.Object({ key: Type.String() }, { maxProperties: 1 }) },
	{ keyword: "format", value: Type.String({ format: "uri-reference" }) },
])("unsupported strict $keyword falls back only when strict sampling is preferred", ({ keyword, value }) => {
	const constrained: Tool = {
		...tool,
		parameters: Type.Object({ value }),
		constrainedSampling: { type: "json_schema", strict: "prefer" },
	};
	const context = normalizeContext({
		tools: [constrained],
		messages: [{ role: "user", content: "Run", timestamp: 0 }],
	});
	const before = structuredClone(context);
	const compatible = { ...model, compat: { supportsStrictTools: true } };
	const result = anthropicRequest(compatible, context, { cacheRetention: "none" }, false, false);
	expect(result.preferred).toBe(false);
	expect(result.body.tools?.[0]).not.toHaveProperty("strict");
	const required = normalizeContext({
		tools: [{ ...constrained, constrainedSampling: { type: "json_schema", strict: "require" } }],
		messages: [{ role: "user", content: "Run", timestamp: 0 }],
	});
	expect(() => anthropicRequest(compatible, required, { cacheRetention: "none" }, false, false)).toThrow(keyword);
	expect(context).toEqual(before);
});

test("supported string formats and zero-or-one minimum arrays retain strict sampling", () => {
	for (const value of [
		Type.String({ format: "email" }),
		Type.String({ format: "uuid" }),
		Type.Array(Type.String(), { minItems: 0 }),
		Type.Array(Type.String(), { minItems: 1 }),
	]) {
		const context = normalizeContext({
			tools: [
				{
					...tool,
					parameters: Type.Object({ value }),
					constrainedSampling: { type: "json_schema", strict: "require" },
				},
			],
			messages: [{ role: "user", content: "Run", timestamp: 0 }],
		});
		expect(
			anthropicRequest(
				{ ...model, compat: { supportsStrictTools: true } },
				context,
				{ cacheRetention: "none" },
				false,
				false,
			).body.tools?.[0],
		).toMatchObject({ strict: true });
	}
});

test.each([null, " custom-one, custom-two,custom-one , "])(
	"beta headers explicitly replace automatic features: %j",
	(header) => {
		const context = normalizeContext({ tools: [tool], messages: [{ role: "user", content: "Run", timestamp: 0 }] });
		const body = anthropicRequest(
			{ ...model, headers: { "anthropic-beta": "model-default" } },
			context,
			{ headers: { "Anthropic-Beta": header }, cacheRetention: "none" },
			true,
			false,
		).body;
		expect(body.betas).toEqual(header === null ? undefined : ["custom-one", "custom-two"]);
	},
);
