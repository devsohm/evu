import { expect, test } from "vitest";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { stream } from "../src/api/mistral/conversations.ts";
import { MistralConversationsCompatSchema } from "../src/providers/compat-schema.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"mistral-conversations"> = {
	id: "strict-controls",
	name: "Strict controls",
	api: "mistral-conversations",
	provider: "mistral",
	baseUrl: "https://offline.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const parameters = Type.Object({ path: Type.String(), limit: Type.Optional(Type.Number()) });

test.each([
	{ name: "absent", compat: undefined, enabled: false },
	{ name: "disabled", compat: { supportsStrictMode: false }, enabled: false },
	{ name: "enabled", compat: { supportsStrictMode: true }, enabled: true },
])("preferred Mistral strict sampling follows the $name model capability", async ({ compat, enabled }) => {
	const payloads: unknown[] = [];
	const response = await stream(
		{ ...model, compat },
		normalizeContext({
			messages: [],
			tools: [
				{
					name: "read",
					description: "Read a file",
					parameters,
					constrainedSampling: { type: "json_schema", strict: "prefer" },
				},
			],
		}),
		{
			apiKey: "offline",
			fetch: async (_url, request) => {
				payloads.push(JSON.parse(String(request?.body)));
				return new Response('data: {"choices":[{"finish_reason":"stop","delta":{}}]}\n\ndata: [DONE]\n\n');
			},
		},
	).result();
	expect(response.stopReason).toBe("stop");
	expect(payloads).toHaveLength(1);
	expect(payloads[0]).toMatchObject({
		tools: [
			{
				function: {
					strict: enabled,
					parameters: { required: enabled ? ["path", "limit"] : ["path"] },
				},
			},
		],
	});
	expect(parameters.required).toEqual(["path"]);
});

test("required Mistral strict sampling fails before transport when the model does not enable it", async () => {
	let requests = 0;
	const response = await stream(
		model,
		normalizeContext({
			messages: [],
			tools: [
				{
					name: "read",
					description: "Read a file",
					parameters,
					constrainedSampling: { type: "json_schema", strict: "require" },
				},
			],
		}),
		{
			apiKey: "offline",
			fetch: async () => {
				requests++;
				throw new Error("A rejected capability must not be sent");
			},
		},
	).result();
	expect(response.stopReason).toBe("error");
	expect(response.errorMessage).toContain("strict");
	expect(requests).toBe(0);
});

test("the Mistral compatibility schema defaults strict sampling to disabled", () => {
	expect(Value.Default(MistralConversationsCompatSchema, {})).toMatchObject({ supportsStrictMode: false });
});
