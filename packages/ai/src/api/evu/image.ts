import type {
	AssistantImages,
	ImagesContext,
	ImagesFunction,
	ImagesOptions,
	ImagesOutputContent,
	Usage,
} from "../../types.ts";
import { postProviderJson } from "../../internal/json-request.ts";
import { parseCanonicalUsage } from "../../internal/canonical-usage.ts";
import { formatProviderError, normalizeProviderError } from "../../utils/error-body.ts";
import { isRecord } from "../shared/classifier-shared.ts";

export interface EvuImageOptions extends ImagesOptions {
	sessionId?: string;
}
export type EvuImageRequest = {
	model: string;
	context: ImagesContext;
	options?: Pick<EvuImageOptions, "aspectRatio" | "size" | "sessionId" | "metadata">;
};
export type EvuImageResponse = { output: ImagesOutputContent[]; usage?: Usage; responseId?: string };

function outputBlocks(value: unknown): ImagesOutputContent[] {
	if (!Array.isArray(value)) throw new Error("Evu Image returned an unexpected response");
	const blocks: ImagesOutputContent[] = [];
	for (const [index, block] of value.entries()) {
		if (!isRecord(block)) throw new Error(`Evu Image returned an invalid output block at index ${index}`);
		switch (block.type) {
			case "text":
				if (typeof block.text !== "string")
					throw new Error(`Evu Image returned an invalid text block at index ${index}`);
				blocks.push({ type: "text", text: block.text });
				break;
			case "image": {
				const data = typeof block.data === "string" ? block.data : "";
				const encoded = data.replace(/[ \t\r\n\f]/g, "");
				const remainder = encoded.length % 4;
				if (
					typeof block.mimeType !== "string" ||
					!block.mimeType ||
					!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded) ||
					remainder === 1 ||
					(remainder !== 0 && encoded.endsWith("="))
				)
					throw new Error(`Evu Image returned an invalid image block at index ${index}`);
				blocks.push({ type: "image", data, mimeType: block.mimeType });
				break;
			}
			default:
				throw new Error(`Evu Image returned an unknown output block type at index ${index}`);
		}
	}
	return blocks;
}

export const generateImages: ImagesFunction<EvuImageOptions> = async (model, context, options) => {
	const result: AssistantImages = {
		api: model.api,
		provider: model.provider,
		model: model.id,
		output: [],
		stopReason: "stop",
		timestamp: Date.now(),
	};
	try {
		if (model.api !== "ark-image") throw new Error(`Unsupported image API: ${model.api}`);
		if (context.input.some((block) => block.type === "image") && !model.input.includes("image"))
			throw new Error(`Evu Image model ${model.id} does not support image input`);
		const url = new URL("image", `${model.baseUrl.replace(/\/+$/u, "")}/`);
		const wireOptions: NonNullable<EvuImageRequest["options"]> = {};
		for (const key of ["aspectRatio", "size", "sessionId"] as const)
			if (options?.[key] !== undefined) wireOptions[key] = options[key];
		if (options?.metadata !== undefined) wireOptions.metadata = options.metadata;
		const request: EvuImageRequest = {
			model: model.id,
			context: { input: context.input },
			...(Object.keys(wireOptions).length ? { options: wireOptions } : {}),
		};
		if (!options?.apiKey) throw new Error(`No API key for provider: ${model.provider}`);
		const apiKey = options.apiKey;
		const body = await postProviderJson({
			label: "Evu Image",
			url,
			model,
			body: request,
			options,
			apiKey,
			observe: true,
		});
		if (!isRecord(body)) throw new Error("Evu Image returned an unexpected response");
		if (typeof body.responseId === "string" && body.responseId) result.responseId = body.responseId;
		const usage = parseCanonicalUsage(body.usage, model);
		if (usage) result.usage = usage;
		result.output = outputBlocks(body.output);
	} catch (error) {
		result.stopReason = options?.signal?.aborted ? "aborted" : "error";
		result.errorMessage = formatProviderError(normalizeProviderError(error), "Evu Image error");
	}
	return result;
};
