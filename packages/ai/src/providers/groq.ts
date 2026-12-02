import { openAICompletionsApi } from "../api/openai/completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../model-registry.ts";
import { GROQ_MODELS } from "./groq.models.ts";

export function groqProvider(): Provider<"openai-completions"> {
	const auth = envApiKeyAuth("Groq API key", ["GROQ_API_KEY"]);
	return createProvider({
		id: "groq",
		name: "Groq",
		baseUrl: "https://api.groq.com/openai/v1",
		models: Object.values(GROQ_MODELS),
		api: openAICompletionsApi(),
		auth: { apiKey: auth },
	});
}
