import { expect, test } from "vitest";
import { assembleCatalog } from "../catalog/assemble.ts";
import { buildModelsDevCatalog, parseModelsDev, type ModelsDevV2Model } from "../catalog/sources/models-dev.ts";
import { getSupportedThinkingLevels } from "../src/model-registry.ts";

function entry(id: string, toggle: boolean, canonical_id?: string): ModelsDevV2Model {
	return {
		id,
		name: id,
		type: "chat",
		canonical_id,
		modalities: { input: ["text"], output: ["text"] },
		capabilities: {
			tools: { supported: true },
			reasoning: { supported: true, toggle, effort: ["low", "medium", "high"] },
		},
		api: {},
	};
}

test.each([true, false])("the canonical lab toggle governs hosted Claude, toggle=%s", (toggle) => {
	const raw = {
		anthropic: { models: { "claude-sonnet-5-5": entry("claude-sonnet-5-5", toggle) } },
		"github-copilot": {
			models: { "claude-sonnet-5.5": entry("claude-sonnet-5.5", false, "anthropic/claude-sonnet-5-5") },
		},
		"amazon-bedrock": {
			models: { "us.anthropic.hosted": entry("us.anthropic.hosted", false, "anthropic/claude-sonnet-5-5") },
		},
	};
	const source = parseModelsDev(raw);
	expect(source["amazon-bedrock"].models?.["us.anthropic.hosted"].canonical_id).toBe("anthropic/claude-sonnet-5-5");
	const catalog = assembleCatalog(
		buildModelsDevCatalog(source),
		{ chat: [], images: [], classifiers: [] },
		{ chat: [], classifiers: [] },
		[],
	);
	for (const [provider, id] of [
		["anthropic", "claude-sonnet-5-5"],
		["github-copilot", "claude-sonnet-5.5"],
		["amazon-bedrock", "us.anthropic.hosted"],
	]) {
		const model = catalog[provider].find((model) => model.id === id);
		if (!model || model.type !== "chat") throw new Error("Missing generated chat model");
		expect(getSupportedThinkingLevels(model).includes("off")).toBe(toggle);
	}
});

test.each(["anthropic/claude-sonnet-5.5-batch", "anthropic/claude-sonnet-5.5:fast"])(
	"gateway variant %s resolves the canonical toggle",
	(id) => {
		const source = buildModelsDevCatalog(
			parseModelsDev({ anthropic: { models: { "claude-sonnet-5-5": entry("claude-sonnet-5-5", false) } } }),
		);
		const base = source.models[0];
		const catalog = assembleCatalog(
			source,
			{ chat: [], images: [], classifiers: [] },
			{ chat: [{ ...base, provider: "vercel-ai-gateway", id }], classifiers: [] },
			[],
		);
		const model = catalog["vercel-ai-gateway"][0];
		if (model.type !== "chat") throw new Error("Expected a generated chat model");
		expect(model.thinkingLevelMap?.off).toBeNull();
	},
);
