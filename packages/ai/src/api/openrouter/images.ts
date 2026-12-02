import { getIdentityHeaders } from "../../utils/identity.ts";
import OpenAI from "openai";
import type {
	ChatCompletion,
	ChatCompletionContentPart,
	ChatCompletionCreateParamsNonStreaming,
} from "openai/resources/chat/completions.js";
import type { AssistantImages, ImagesFunction, ImagesOptions, Usage } from "../../types.ts";
import { formatProviderError, normalizeProviderError } from "../../utils/error-body.ts";
import { observeProviderPayload } from "../../internal/request-hooks.ts";
import { observeProviderResponse } from "../../internal/response.ts";
import { providerHeadersToRecord } from "../../utils/headers.ts";
import { retryProviderRequest } from "../../utils/provider-retry.ts";
import { sanitizeSurrogates } from "../../utils/sanitize-unicode.ts";
import { calculateCost } from "../../model-registry.ts";
import { applyOpenRouterReportedCost } from "../../utils/openrouter-cost.ts";
import { readOpenRouterNativeFinishReason } from "../../utils/openrouter-finish-reason.ts";

type ImageFailure = { message?: string | null; code?: string | number | null };
type ImageResponse = Omit<ChatCompletion, "choices"> & {
	error?: ImageFailure;
	choices?: (ChatCompletion["choices"][number] & { error?: ImageFailure })[];
};
function failureMessage(error: ImageFailure | undefined): string | undefined {
	const message = typeof error?.message === "string" ? error.message.trim() : "";
	if (message) return message;
	const code = error?.code === undefined || error.code === null ? "" : String(error.code).trim();
	return code ? `Provider error (${code})` : undefined;
}

export const generateImages: ImagesFunction<ImagesOptions> = async (model, context, options = {}) => {
	const result: AssistantImages = {
		api: model.api,
		provider: model.provider,
		model: model.id,
		output: [],
		stopReason: "stop",
		timestamp: Date.now(),
	};
	try {
		const apiKey = options.apiKey;
		if (!apiKey) throw new Error(`No API key for provider: ${model.provider}`);
		const headers = options.headers,
			fetch = options.fetch,
			identity = options.identity;
		const client = new OpenAI({
			apiKey,
			baseURL: model.baseUrl,
			dangerouslyAllowBrowser: true,
			fetch,
			defaultHeaders: providerHeadersToRecord(getIdentityHeaders(model, identity), model.headers, headers),
		});
		const content: ChatCompletionContentPart[] = context.input.map((block) =>
			block.type === "text"
				? { type: "text", text: sanitizeSurrogates(block.text) }
				: { type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } },
		);
		const body = {
			model: model.id,
			messages: [{ role: "user" as const, content }],
			stream: false as const,
			modalities: model.output.includes("text") ? ["image", "text"] : ["image"],
			...(options.aspectRatio || options.size
				? {
						image_config: {
							...(options.aspectRatio ? { aspect_ratio: options.aspectRatio } : {}),
							...(options.size ? { image_size: options.size } : {}),
						},
					}
				: {}),
		};
		const replacement = await observeProviderPayload(body, model, options);
		const request = (replacement === undefined ? body : replacement) as ChatCompletionCreateParamsNonStreaming;
		const requestOptions = {
			...(options.signal ? { signal: options.signal } : {}),
			...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
			maxRetries: 0,
		};
		const { pending, response } = await retryProviderRequest(
			async () => {
				const pending = client.chat.completions.create(request, requestOptions);
				return { pending, response: await pending.asResponse() };
			},
			{
				maxRetries: options.maxRetries,
				maxRetryDelayMs: options.maxRetryDelayMs,
				signal: options.signal,
				onErrorResponse: (response) => options.onResponse?.(response, model),
			},
		);
		await observeProviderResponse(response, model, options);
		const data = await pending;
		const imageResponse = data as ImageResponse;
		result.responseId = data.id;
		if (data.usage) {
			const raw = data.usage as typeof data.usage & {
				prompt_tokens_details?: { cache_write_tokens?: number };
				completion_tokens_details?: { image_tokens?: number };
			};
			const cacheWrite = raw.prompt_tokens_details?.cache_write_tokens || 0;
			const cached = raw.prompt_tokens_details?.cached_tokens || 0;
			const cacheRead = cacheWrite > 0 ? Math.max(0, cached - cacheWrite) : cached;
			const input = Math.max(0, (raw.prompt_tokens || 0) - cacheRead - cacheWrite),
				output = raw.completion_tokens || 0;
			const usage: Usage = {
				input,
				output,
				cacheRead,
				cacheWrite,
				reasoning: raw.completion_tokens_details?.reasoning_tokens || 0,
				...(typeof raw.completion_tokens_details?.image_tokens === "number"
					? { imageOutput: raw.completion_tokens_details.image_tokens }
					: {}),
				totalTokens: input + output + cacheRead + cacheWrite,
				cost: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					total: 0,
					totalFromProvider: false,
				},
			};
			calculateCost(model, usage);
			applyOpenRouterReportedCost(usage, raw);
			result.usage = usage;
		}
		const choice = imageResponse.choices?.[0];
		const reported = failureMessage(choice?.error) ?? failureMessage(imageResponse.error);
		if (!choice || reported) {
			result.stopReason = "error";
			result.errorMessage = reported ?? "Provider returned no choices";
			return result;
		}
		const finish = choice.finish_reason as string | null | undefined;
		if (finish && finish !== "stop" && finish !== "end") {
			const native = readOpenRouterNativeFinishReason(choice);
			result.stopReason = "error";
			result.errorMessage = `Provider finish_reason: ${finish}${native && native !== finish ? ` (native_finish_reason: ${native})` : ""}`;
			return result;
		}
		const message = choice.message as (typeof data.choices)[number]["message"] & {
			images?: { image_url?: string | { url?: string } }[];
		};
		const text = message.content;
		if (typeof text === "string" && text.length) result.output.push({ type: "text", text });
		for (const image of message.images ?? []) {
			const url = typeof image.image_url === "string" ? image.image_url : image.image_url?.url;
			if (!url?.startsWith("data:")) continue;
			const parts = url.match(/^data:([^;]+);base64,(.+)$/);
			if (parts) result.output.push({ type: "image", mimeType: parts[1], data: parts[2] });
		}
	} catch (error) {
		result.stopReason = options.signal?.aborted ? "aborted" : "error";
		result.errorMessage = formatProviderError(normalizeProviderError(error));
	}
	return result;
};
