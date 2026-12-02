import { GoogleGenAI } from "@google/genai";
import type { SimpleStreamOptions, StreamFunction } from "../../types.ts";
import { providerHeadersToRecord } from "../../utils/headers.ts";
import { collapseSystemMessages } from "../../utils/transcript.ts";
import { getIdentityHeaders } from "../../utils/identity.ts";
import { googleRequest, googleSimpleOptions } from "./request.ts";
import { generateGoogleContentStream } from "./shared.ts";
import { googleStream } from "./stream.ts";
import type { GoogleOptions } from "../shared/options.ts";
export type { GoogleOptions } from "../shared/options.ts";
let toolId = 0;
export const stream: StreamFunction<"google-generative-ai", GoogleOptions> = (model, context, options = {}) => {
	const transcript = collapseSystemMessages(context);
	return googleStream(
		model,
		options,
		async (signal) => {
			const apiKey = options.apiKey;
			if (!apiKey) throw new Error(`No API key for provider: ${model.provider}`);
			const headers = options.headers,
				identity = options.identity;
			const client = new GoogleGenAI({
				apiKey,
				httpOptions: {
					// Supplying fetch keeps the SDK from overriding dispatcher timeouts.
					fetch: options.fetch ?? globalThis.fetch,
					...(model.baseUrl ? { baseUrl: model.baseUrl, apiVersion: "" } : {}),
					headers: providerHeadersToRecord(getIdentityHeaders(model, identity), model.headers, headers),
				},
			});
			const params = googleRequest(model, transcript, options, signal);
			return generateGoogleContentStream(client, params, model, options, signal);
		},
		(name) => `${name}_${Date.now()}_${++toolId}`,
	);
};
export const streamSimple: StreamFunction<"google-generative-ai", SimpleStreamOptions> = (
	model,
	context,
	options = {},
) => {
	const apiKey = options.apiKey;
	if (!apiKey) throw new Error(`No API key for provider: ${model.provider}`);
	return stream(model, context, googleSimpleOptions(model, context, options, apiKey));
};
