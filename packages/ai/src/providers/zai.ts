import { openAICompletionsApi } from "../api/openai/completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../model-registry.ts";
import { ZAI_MODELS } from "./zai.models.ts";

export function zaiProvider(): Provider<"openai-completions"> {
	const auth = envApiKeyAuth("Z.AI API key", ["ZAI_API_KEY"]);
	return createProvider({
		id: "zai",
		name: "Z.AI",
		baseUrl: "https://api.z.ai/api/coding/paas/v4",
		models: Object.values(ZAI_MODELS),
		api: openAICompletionsApi(),
		auth: { apiKey: auth },
	});
}
