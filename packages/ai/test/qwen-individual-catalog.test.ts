import { expect, test } from "vitest";
import { buildModelsDevCatalog } from "../catalog/sources/models-dev.ts";
import { qwenTokenPlanIndividualProvider } from "../src/providers/qwen-token-plan-individual.ts";
import { qwenTokenPlanIndividualCnProvider } from "../src/providers/qwen-token-plan-individual-cn.ts";

test.each([
	["International", qwenTokenPlanIndividualProvider, "alibaba-token-plan", "qwencloudapi.com"],
	["China", qwenTokenPlanIndividualCnProvider, "alibaba-token-plan-cn", "qianwenaiapi.com"],
] as const)(
	"%s exposes the current model and tolerates an incomplete source catalog",
	(_region, create, source, domain) => {
		const provider = create();
		expect(provider.getModels().find((model) => model.id === "qwen4-max")).toMatchObject({
			id: "qwen4-max",
			provider: provider.id,
			api: "openai-completions",
			baseUrl: `https://token-plan.maas.${domain}/compatible-mode/v1`,
			reasoning: true,
			input: ["text", "image"],
			contextWindow: 1_000_000,
			maxTokens: 262_144,
		});
		const models = buildModelsDevCatalog({
			[source]: {
				models: {
					"qwen4-max": { tool_call: true },
					"qwen3.8-max": { tool_call: true, status: "deprecated" },
					"deepseek-v4-pro": { tool_call: false },
					"unlisted-model": { tool_call: true },
				},
			},
		}).models.filter((model) => model.provider === provider.id);
		expect(models.map((model) => model.id)).toEqual(["qwen4-max"]);
	},
);
