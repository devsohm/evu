import { expect, test } from "vitest";
import { createModels } from "../src/model-registry.ts";
import { togetherProvider } from "../src/providers/together.ts";

test("Together exposes the full configured Kimi K3 context and output budget", () => {
	const models = createModels();
	models.setProvider(togetherProvider());
	const model = models.getModel("together", "moonshotai/Kimi-K3");
	expect(model).toMatchObject({
		api: "openai-completions",
		contextWindow: 1_048_576,
		maxTokens: 1_048_576,
	});
});
