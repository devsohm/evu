import { Type } from "typebox";
import { expect, test } from "vitest";
import { bedrockRequest } from "../src/api/bedrock/request.ts";
import { getJsonSchemaToolParameters, makeStrictJsonSchema } from "../src/api/shared/constrained-sampling.ts";
import { azureProvider } from "../src/providers/azure.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { Api, Model, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

function model<A extends Api>(api: A, provider: string, id: string): Model<A> {
	return {
		id,
		name: "Provider boundary fixture",
		api,
		provider,
		baseUrl: "https://provider.invalid/v1",
		input: ["text"],
		reasoning: true,
		contextWindow: 10000,
		maxTokens: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

test.each(["stream", "streamSimple"] as const)(
	"Azure %s preserves the payload hook when its deployment is already the model ID",
	async (operation) => {
		const selected = model("openai-completions", "azure", "deployed-model");
		const requests: { url: string; body: unknown }[] = [];
		const result = await azureProvider()
			[operation](selected, normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }), {
				apiKey: "fixture-key",
				env: { AZURE_OPENAI_DEPLOYMENT_NAME_MAP: "deployed-model=deployed-model" },
				onPayload(payload, original) {
					expect(original.id).toBe("deployed-model");
					if (typeof payload !== "object" || payload === null) throw new Error("Expected request object");
					return { ...payload, temperature: 0.25 };
				},
				fetch: async (url, init) => {
					requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
					return new Response(
						'data: {"choices":[{"index":0,"delta":{"content":"Ready"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
						{
							headers: { "content-type": "text/event-stream" },
						},
					);
				},
			})
			.result();
		expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
		expect(requests).toEqual([
			{
				url: "https://provider.invalid/v1/chat/completions",
				body: expect.objectContaining({ model: "deployed-model", temperature: 0.25, stream: true }),
			},
		]);
		expect(selected.id).toBe("deployed-model");
	},
);

test.each(["", " \n"])(
	"Bedrock omits blank signed reasoning %j while preserving visible assistant text",
	(thinking) => {
		const selected = model("bedrock-converse-stream", "bedrock", "anthropic.claude-sonnet-4-5");
		const assistant = {
			...fauxAssistantMessage([
				{ type: "thinking", thinking, thinkingSignature: "fixture-signature" },
				{ type: "text", text: "Visible answer" },
			]),
			api: selected.api,
			provider: selected.provider,
			model: selected.id,
		};
		const context = normalizeContext({ messages: [assistant] });
		const before = structuredClone(context);
		expect(bedrockRequest(selected, context, { cacheRetention: "none" }).messages).toEqual([
			{ role: "assistant", content: [{ text: "Visible answer" }] },
		]);
		expect(context).toEqual(before);
	},
);

test.each([true, false])(
	"strict sampling rejects a boolean union branch %s without modifying the input schema",
	(branch) => {
		const schema = Type.Unsafe({ type: "object", properties: { input: { anyOf: [branch, { type: "null" }] } } });
		const tool: Tool = { name: "schema", description: "Schema boundary", parameters: schema };
		const before = structuredClone(schema);
		expect(() => makeStrictJsonSchema(schema)).toThrow("boolean schemas are unsupported");
		expect(getJsonSchemaToolParameters(tool, false)).toBe(schema);
		expect(schema).toEqual(before);
	},
);
