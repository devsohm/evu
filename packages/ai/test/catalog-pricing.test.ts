import { expect, it } from "vitest";
import { buildModelsDevCatalog, parseModelsDev, type ModelsDevV2Model } from "../catalog/sources/models-dev.ts";
import { calculateCost } from "../src/model-registry.ts";
import type { AnyModel, ModelCost } from "../src/types.ts";

const base = { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 };
const cases = [
	{
		name: "an output override without a price does not create a tier",
		cost: {
			text: {
				input: { price: 2 },
				output: { price: 8, overrides: [{ when: { context: { gt: 100 } } }] },
			},
		},
		expected: base,
	},
	{
		name: "an input cache override can create a tier without a token price",
		cost: {
			text: {
				input: { price: 2, overrides: [{ when: { context: { gt: 100 } }, cache: { read: 1 } }] },
				output: { price: 8 },
			},
		},
		expected: { ...base, tiers: [{ ...base, inputTokensAbove: 100, cacheRead: 1 }] },
	},
	...(["input", "output"] as const).map((kind) => ({
		name: `an empty ${kind} unit is not a token price`,
		cost: { text: { input: { price: 2 }, output: { price: 8 }, [kind]: { unit: "", price: 2 } } },
		expected: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	})),
	{
		name: "a zero output price is an explicit tier",
		cost: {
			text: {
				input: { price: 2 },
				output: { price: 8, overrides: [{ when: { context: { gte: 100 } }, price: 0 }] },
			},
		},
		expected: { ...base, tiers: [{ ...base, inputTokensAbove: 99, output: 0 }] },
	},
	{
		name: "a null strict threshold falls back to the inclusive threshold",
		cost: {
			text: {
				input: { price: 2, overrides: [{ when: { context: { gt: null, gte: 100 } }, price: 5 }] },
				output: { price: 8 },
			},
		},
		expected: { ...base, tiers: [{ ...base, inputTokensAbove: 99, input: 5 }] },
	},
] satisfies { name: string; cost: ModelsDevV2Model["cost"]; expected: ModelCost }[];

function pricedModel(cost: ModelsDevV2Model["cost"]) {
	const model: ModelsDevV2Model = {
		id: "priced",
		name: "Priced model",
		type: "chat",
		modalities: { input: ["text"], output: ["text"] },
		capabilities: { tools: { supported: true }, reasoning: { supported: false } },
		api: { "chat-completions": { base_url: "https://catalog.invalid/v1" } },
		cost,
	};
	const source = parseModelsDev({ cerebras: { models: { priced: model } } });
	return buildModelsDevCatalog(source).models[0];
}

function costAt(model: AnyModel, input: number, cacheRead = 0, cacheWrite = 0) {
	return calculateCost(model, {
		input,
		output: 1,
		cacheRead,
		cacheWrite,
		totalTokens: input + cacheRead + cacheWrite + 1,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	});
}

it.each(cases)("normalizes catalog pricing: $name", ({ cost, expected }) => {
	expect(pricedModel(cost).cost).toEqual(expected);
});

it.each([
	{ context: { gt: 100 }, inputs: [99, 100, 101], outputRates: [8, 8, 0] },
	{ context: { gte: 100 }, inputs: [99, 100, 101], outputRates: [8, 0, 0] },
	{ context: { gt: null, gte: 100 }, inputs: [99, 100, 101], outputRates: [8, 0, 0] },
	{ context: { gt: 0, gte: 100 }, inputs: [0, 1], outputRates: [8, 0] },
	{ context: { gte: 0 }, inputs: [0, 1], outputRates: [0, 0] },
])("prices the selected context comparison at its boundary: $context", ({ context, inputs, outputRates }) => {
	const model = pricedModel({
		text: {
			input: { price: 2 },
			output: { price: 8, overrides: [{ when: { context }, price: 0 }] },
		},
	});
	for (const [index, input] of inputs.entries())
		expect(costAt(model, input).output).toBeCloseTo(outputRates[index] / 1_000_000, 12);
});

it.each([true, false])(
	"retains independent price overrides across later thresholds (input first: %s)",
	(inputFirst) => {
		const model = pricedModel({
			text: {
				input: {
					price: 2,
					overrides: [{ when: { context: { gt: inputFirst ? 100 : 200 } }, price: 5, cache: { read: 1, write: 3 } }],
				},
				output: { price: 8, overrides: [{ when: { context: { gt: inputFirst ? 200 : 100 } }, price: 15 }] },
			},
		});
		expect(costAt(model, 99).input).toBeCloseTo((2 * 99) / 1_000_000, 12);
		const middle = costAt(model, 101);
		expect(middle.input).toBeCloseTo(((inputFirst ? 5 : 2) * 101) / 1_000_000, 12);
		expect(middle.output).toBeCloseTo((inputFirst ? 8 : 15) / 1_000_000, 12);
		const final = costAt(model, 151, 25, 25);
		expect(final.input).toBeCloseTo((5 * 151) / 1_000_000, 12);
		expect(final.output).toBeCloseTo(15 / 1_000_000, 12);
		expect(final.cacheRead).toBeCloseTo(25 / 1_000_000, 12);
		expect(final.cacheWrite).toBeCloseTo((3 * 25) / 1_000_000, 12);
	},
);
