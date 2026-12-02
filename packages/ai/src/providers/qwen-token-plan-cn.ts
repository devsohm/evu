import { openAICompletionsApi } from "../api/openai/completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../model-registry.ts";
import { QWEN_TOKEN_PLAN_CN_MODELS } from "./qwen-token-plan-cn.models.ts";

export function qwenTokenPlanCnProvider(): Provider<"openai-completions"> {
	const auth = envApiKeyAuth("Qwen Token Plan Team CN API key", [
		"QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
		"QWEN_TOKEN_PLAN_CN_API_KEY",
	]);
	return createProvider({
		id: "qwen-token-plan-cn",
		name: "Qwen Token Plan Team CN",
		baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1",
		models: Object.values(QWEN_TOKEN_PLAN_CN_MODELS),
		api: openAICompletionsApi(),
		auth: { apiKey: auth },
	});
}
