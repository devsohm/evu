import { expect, test } from "vitest";
import { assembleCatalog } from "../catalog/assemble.ts";
import { buildModelsDevCatalog } from "../catalog/sources/models-dev.ts";
import { getModel as getBuiltinModel, streamSimple } from "../src/compat.ts";
import { calculateCost, clampThinkingLevel, getSupportedThinkingLevels } from "../src/model-registry.ts";
import type { Usage } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const specifications = [
	{
		id: "gpt-6.2-astra",
		name: "GPT-6.2 Astra",
		codexWindow: 272000,
		cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
	},
	{
		id: "gpt-6.2-sol",
		name: "GPT-6.2 Sol",
		codexWindow: 500000,
		cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
	},
] as const;
const providers = ["openai", "azure", "openai-codex"] as const;
const cases = specifications.flatMap((spec) => providers.map((provider) => ({ ...spec, provider })));
const usage = (cached: number): Usage => ({
	input: 200000,
	output: 100000,
	cacheRead: cached,
	cacheWrite: 0,
	totalTokens: 300000 + cached,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

test.each(cases)("$provider/$id exposes its context, thinking controls and token-price boundary", (spec) => {
	const model = getBuiltinModel(spec.provider, spec.id);
	if (!model) throw new Error(`The catalog is missing ${spec.provider}/${spec.id}`);
	expect(model).toMatchObject({
		name: spec.name,
		reasoning: true,
		input: ["text", "image"],
		maxTokens: 128000,
		contextWindow: spec.provider === "azure" ? 1050000 : spec.provider === "openai-codex" ? spec.codexWindow : 272000,
		cost: spec.cost,
	});
	expect(getSupportedThinkingLevels(model)).toEqual([
		...(spec.provider === "openai-codex" ? ["minimal"] : []),
		"low",
		"medium",
		"high",
		"xhigh",
		"max",
	]);
	expect(clampThinkingLevel(model, "off")).toBe(spec.provider === "openai-codex" ? "minimal" : "low");
	expect(model.promptCache).toBeUndefined();
	if (spec.provider !== "azure")
		expect(model.compat).toMatchObject({
			supportsToolSearch: true,
			supportsAdditionalTools: true,
			supportsMidConvoSystemMessages: true,
		});
	if (spec.provider === "openai" || spec.provider === "openai-codex")
		expect(model.compat).toMatchObject({ supportsMidConvoEffort: true });
	const standard = calculateCost(model, usage(72000)),
		extended = calculateCost(model, usage(72001));
	expect(standard.input).toBeCloseTo(spec.cost.input * 0.2, 10);
	expect(standard.output).toBeCloseTo(spec.cost.output * 0.1, 10);
	expect(standard.cacheRead).toBeCloseTo(spec.cost.cacheRead * 0.072, 10);
	expect(extended.input).toBeCloseTo(spec.cost.input * 0.4, 10);
	expect(extended.output).toBeCloseTo(spec.cost.output * 0.15, 10);
	expect(extended.cacheRead).toBeCloseTo(spec.cost.cacheRead * 0.144002, 10);
});

test.each(cases)("$provider/$id forwards supported reasoning efforts through the streaming API", async (spec) => {
	const catalog = getBuiltinModel(spec.provider, spec.id);
	if (!catalog) throw new Error(`The catalog is missing ${spec.provider}/${spec.id}`);
	const model = { ...catalog, baseUrl: "https://models.example.test/v1" },
		transcript = normalizeContext({ messages: [{ role: "user", content: "Respond briefly", timestamp: 1 }] }),
		token = `a.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "model-fixture" } }))}.b`;
	for (const reasoning of ["minimal", "max"] as const) {
		const sent: unknown[] = [];
		const response = await streamSimple(model, transcript, {
			apiKey: token,
			reasoning,
			transport: "sse",
			fetch: async (_url, init) => {
				const body = init?.body;
				if (typeof body === "string") sent.push(JSON.parse(body));
				else if (body instanceof Uint8Array) {
					const bytes = new Headers(init?.headers).get("content-encoding") === "zstd" ? zstdDecompressSync(body) : body;
					sent.push(JSON.parse(new TextDecoder().decode(bytes)));
				} else throw new Error("The request has no readable JSON body");
				const events = [
					{
						type: "response.output_item.done",
						output_index: 0,
						item: {
							type: "message",
							id: "reply",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "Ready", annotations: [] }],
						},
					},
					{ type: "response.completed", response: { id: "response", status: "completed", output: [] } },
				];
				return new Response(
					events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
					{
						headers: { "content-type": "text/event-stream" },
					},
				);
			},
		}).result();
		expect(response.stopReason).toBe("stop");
		expect(response.content.map((block) => (block.type === "text" ? block.text : block.type))).toEqual(["Ready"]);
		expect(sent).toHaveLength(1);
		const effort = reasoning === "minimal" ? "low" : "max";
		if (spec.provider === "openai") {
			expect(sent[0]).toMatchObject({
				model: spec.id,
				reasoning: { effort: "medium" },
				input: expect.arrayContaining([{ type: "configuration_update", reasoning: { effort } }]),
			});
			expect(response.providerThinkingLevel).toBe(effort);
		} else {
			expect(sent[0]).toMatchObject({ model: spec.id, reasoning: { effort } });
			if (spec.provider === "openai-codex") {
				expect(sent[0]).toMatchObject({
					input: expect.not.arrayContaining([expect.objectContaining({ type: "configuration_update" })]),
				});
				expect(response.providerThinkingLevel).toBe(effort);
			}
		}
	}
});

test.each(specifications)("catalog generation retains $id provider-specific context limits and costs", (spec) => {
	const source = buildModelsDevCatalog({
		openai: {
			models: {
				[spec.id]: {
					name: spec.name,
					tool_call: true,
					reasoning: true,
					apis: { responses: { base_url: "https://api.openai.com/v1" } },
					cost: {
						input: spec.cost.input,
						output: spec.cost.output,
						cache_read: spec.cost.cacheRead,
						cache_write: spec.cost.cacheWrite,
					},
					limit: { context: 1000000, output: 128000 },
				},
			},
		},
	});
	const generated = assembleCatalog(
		source,
		{ chat: [], images: [], classifiers: [] },
		{ chat: [], classifiers: [] },
		[],
	);
	for (const provider of providers) {
		const model = generated[provider]?.find((item) => item.id === spec.id);
		expect(model).toMatchObject({
			provider,
			id: spec.id,
			cost: spec.cost,
			contextWindow: provider === "azure" ? 1050000 : provider === "openai-codex" ? spec.codexWindow : 272000,
			thinkingLevelMap: { off: null, minimal: provider === "openai-codex" ? "low" : null, max: "max" },
		});
	}
});
import { zstdDecompressSync } from "node:zlib";
