import { expect, test } from "vitest";
import { buildOpenRouterCatalog } from "../catalog/sources/openrouter.ts";
import { getAiGatewayCost } from "../catalog/sources/vercel-ai-gateway.ts";

test("OpenRouter catalogs prefer input modality metadata and distinguish input from output", () => {
	const model = { name: "Catalog fixture", supported_parameters: ["tools"] };
	const catalog = buildOpenRouterCatalog(
		[
			{ ...model, id: "explicit-image", architecture: { input_modalities: ["text", "image"] } },
			{ ...model, id: "output-image", architecture: { modality: "text->text+image" } },
			{ ...model, id: "legacy-image", architecture: { modality: "text+image->text" } },
		],
		[],
		[],
	);
	expect(catalog.chat.map((entry) => entry.input)).toEqual([["text", "image"], ["text"], ["text", "image"]]);
});

test("AI Gateway pricing restores base rates in gaps and after bounded tiers", () => {
	const pricing = getAiGatewayCost({
		input: 0.000001,
		output: 0.000002,
		input_tiers: [
			{ min: 1000, max: 2000, cost: 0.000003 },
			{ min: 3000, max: 4000, cost: 0.000005 },
		],
		output_tiers: [{ min: 1500, max: 2500, cost: 0.000004 }],
	});
	expect(pricing.input).toBe(1);
	expect(pricing.tiers?.map((tier) => [tier.inputTokensAbove + 1, tier.input, tier.output])).toEqual([
		[1000, 3, 2],
		[1500, 3, 4],
		[2000, 1, 4],
		[2500, 1, 2],
		[3000, 5, 2],
		[4000, 1, 2],
	]);
});
