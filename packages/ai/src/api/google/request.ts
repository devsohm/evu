import type { GenerateContentConfig, GenerateContentParameters } from "@google/genai";
import { clampThinkingLevel } from "../../model-registry.ts";
import type { Model, SimpleStreamOptions, TranscriptContext } from "../../types.ts";
import { sanitizeSurrogates } from "../../utils/sanitize-unicode.ts";
import { getSystemMessageText } from "../../utils/text.ts";
import { getCurrentTools, getInitialSystemMessage } from "../../utils/transcript.ts";
import {
	convertMessages,
	convertTools,
	getDisabledGoogleThinkingConfig,
	getGoogleBudget,
	resolveGoogleFunctionCallingMode,
	resolveGoogleThinkingLevel,
	supportsGoogleStrictToolSampling,
	toGoogleSdkThinkingLevel,
	toGoogleThinkingLevel,
	usesGoogleThinkingLevel,
} from "./shared.ts";
import type { GoogleOptions } from "../shared/options.ts";
import { buildBaseOptions } from "../shared/simple-options.ts";
type GoogleModel = Model<"google-generative-ai" | "google-vertex">;
export function googleRequest(
	model: GoogleModel,
	context: TranscriptContext,
	options: GoogleOptions,
	signal = options.signal,
): GenerateContentParameters {
	const tools = getCurrentTools(context.messages),
		system = getInitialSystemMessage(context.messages);
	const strict = supportsGoogleStrictToolSampling(model);
	const mode = tools.length ? resolveGoogleFunctionCallingMode(tools, options.toolChoice, strict) : undefined;
	const systemText = system ? getSystemMessageText(system) : "";
	const config: GenerateContentConfig = {
		...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
		...(options.maxTokens !== undefined ? { maxOutputTokens: options.maxTokens } : {}),
		...(systemText ? { systemInstruction: sanitizeSurrogates(systemText) } : {}),
		...(tools.length ? { tools: convertTools(tools, false, strict) } : {}),
		...(mode !== undefined ? { toolConfig: { functionCallingConfig: { mode } } } : {}),
		// The caller controls additional requests after a token-limit response.
		automaticContinuation: false,
	};
	if (model.reasoning && options.thinking) {
		config.thinkingConfig = options.thinking.enabled
			? {
					includeThoughts: true,
					...(options.thinking.level !== undefined
						? { thinkingLevel: toGoogleSdkThinkingLevel(options.thinking.level) }
						: options.thinking.budgetTokens !== undefined
							? { thinkingBudget: options.thinking.budgetTokens }
							: {}),
				}
			: getDisabledGoogleThinkingConfig(model);
	}
	if (signal) {
		if (signal.aborted) throw new Error("Request aborted");
		config.abortSignal = signal;
	}
	return { model: model.id, contents: convertMessages(model, context), config };
}
export function googleSimpleOptions(
	model: GoogleModel,
	context: TranscriptContext,
	options: SimpleStreamOptions,
	apiKey?: string,
): GoogleOptions {
	const base = { ...buildBaseOptions(model, context, options, apiKey), toolChoice: options.toolChoice };
	const level = options.reasoning ? clampThinkingLevel(model, options.reasoning) : "off";
	if (level === "off") return { ...base, thinking: { enabled: false } };
	const resolved = resolveGoogleThinkingLevel(model, level);
	if (usesGoogleThinkingLevel(model))
		return { ...base, thinking: { enabled: true, level: toGoogleThinkingLevel(resolved) } };
	const budget = getGoogleBudget(model, resolved, options.thinkingBudgets);
	return { ...base, thinking: { enabled: true, budgetTokens: budget } };
}
