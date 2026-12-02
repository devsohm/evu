import { openAICompletionsApi } from "../api/openai/completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../model-registry.ts";
import { QWEN_TOKEN_PLAN_INDIVIDUAL_CN_MODELS } from "./qwen-token-plan-individual-cn.models.ts";

export function qwenTokenPlanIndividualCnProvider(): Provider<"openai-completions"> {
	return createProvider({
		id: "qwen-token-plan-individual-cn",
		name: "Qwen Token Plan Individual CN",
		baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
		models: Object.values(QWEN_TOKEN_PLAN_INDIVIDUAL_CN_MODELS),
		api: openAICompletionsApi(),
		auth: {
			apiKey: envApiKeyAuth("Qwen Token Plan Individual CN API key", [
				"QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
				"QWEN_TOKEN_PLAN_CN_API_KEY",
			]),
		},
	});
}
