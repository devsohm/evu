import { anthropicMessagesApi } from "../api/anthropic/messages.lazy.ts";
import { openAICompletionsApi } from "../api/openai/completions.lazy.ts";
import { openrouterImagesApi } from "../api/openrouter/images.lazy.ts";
import { typesafeSystemOneApi } from "../api/typesafe/system-one.lazy.ts";
import { envApiKeyAuth, lazyOAuth } from "../auth/helpers.ts";
import { loadOpenRouterOAuth } from "../auth/oauth/load.ts";
import { createProvider, type Provider, type RefreshModelsContext } from "../model-registry.ts";
import type { AnyModel } from "../types.ts";
import { isModelType } from "../utils/model-operations.ts";
import { OPENROUTER_CLASSIFIER_MODELS, OPENROUTER_IMAGE_MODELS, OPENROUTER_MODELS } from "./openrouter.models.ts";
import { type OpenRouterModel, openRouterCost } from "./openrouter-api.ts";

const baseUrl = "https://openrouter.ai/api/v1";
export async function personalizeOpenRouterCatalog(
	catalog: readonly AnyModel[],
	context: RefreshModelsContext,
): Promise<readonly AnyModel[]> {
	let key: string | undefined;
	if (context.credential?.type === "oauth") key = context.credential.access;
	else key = context.credential?.key;
	if (!key) return catalog;
	const response = await fetch(`${(context.baseUrl ?? baseUrl).replace(/\/+$/, "")}/models/user`, {
		headers: { accept: "application/json", authorization: `Bearer ${key}` },
		signal: AbortSignal.any([context.signal, AbortSignal.timeout(15000)]),
	});
	if ([401, 403, 404].includes(response.status)) return catalog;
	if (!response.ok) throw new Error(`OpenRouter model list request failed: ${response.status}`);
	const body: unknown = await response.json();
	if (!body || typeof body !== "object" || !("data" in body) || !Array.isArray(body.data))
		throw new Error("Invalid OpenRouter model list response");
	const allowed = new Map<string, OpenRouterModel>();
	for (const entry of body.data as unknown[]) {
		if (!entry || typeof entry !== "object" || !("id" in entry) || typeof entry.id !== "string") continue;
		allowed.set(entry.id, entry as OpenRouterModel);
	}
	return catalog.flatMap((model): AnyModel[] => {
		if (!isModelType(model, "chat")) return [model];
		const entry = allowed.get(model.id);
		if (!entry) return [];
		return [
			{
				...model,
				contextWindow: entry.top_provider?.context_length || entry.context_length || model.contextWindow,
				maxTokens: entry.top_provider?.max_completion_tokens || model.maxTokens,
				cost: entry.pricing ? openRouterCost(entry.pricing) : model.cost,
			},
		];
	});
}
export function openrouterProvider(): Provider<"anthropic-messages" | "openai-completions"> {
	return createProvider<"anthropic-messages" | "openai-completions">({
		id: "openrouter",
		name: "OpenRouter",
		baseUrl,
		models: [
			...Object.values(OPENROUTER_MODELS),
			...Object.values(OPENROUTER_IMAGE_MODELS),
			...Object.values(OPENROUTER_CLASSIFIER_MODELS),
		],
		auth: {
			apiKey: envApiKeyAuth("OpenRouter API key", ["OPENROUTER_API_KEY"]),
			oauth: lazyOAuth({ name: "OpenRouter OAuth", loginLabel: "Sign in with OpenRouter", load: loadOpenRouterOAuth }),
		},
		api: { "anthropic-messages": anthropicMessagesApi(), "openai-completions": openAICompletionsApi() },
		images: { "openrouter-images": openrouterImagesApi() },
		classifiers: { "typesafe-system-one": typesafeSystemOneApi() },
	});
}
