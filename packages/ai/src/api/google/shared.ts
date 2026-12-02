import {
	type Content,
	type FinishReason,
	type GenerateContentParameters,
	type GenerateContentResponse,
	type GenerateContentResponsePromptFeedback,
	FunctionCallingConfigMode,
	type GoogleGenAI,
	type Part,
	ThinkingLevel as SdkLevel,
	type ThinkingConfig,
} from "@google/genai";
import { observeProviderResponse } from "../../internal/response.ts";
import { createToolCallIdAllocator } from "../../internal/tool-call-ids.ts";
import { clampThinkingLevel } from "../../model-registry.ts";
import type {
	Api,
	FetchFunction,
	Model,
	StopReason,
	StreamOptions,
	ThinkingBudgets,
	ThinkingLevel,
	Tool,
	TranscriptContext,
} from "../../types.ts";
import { retryProviderRequest } from "../../utils/provider-retry.ts";
import { sanitizeSurrogates } from "../../utils/sanitize-unicode.ts";
import { collapseSystemMessages, withoutInitialSystemMessage } from "../../utils/transcript.ts";
import { getJsonSchemaToolParameters, resolveJsonSchemaStrictSampling } from "../shared/constrained-sampling.ts";
import { getToolCallIds, transformMessages } from "../shared/transform-messages.ts";
export type { GoogleApiThinkingLevel, ResolvedGoogleThinkingLevel } from "../shared/options.ts";
import type { GoogleApiThinkingLevel, ResolvedGoogleThinkingLevel } from "../shared/options.ts";

type GoogleApi = "google-generative-ai" | "google-vertex";

export function getGoogleBudget<T extends GoogleApi>(
	model: Model<T>,
	resolvedLevel: ResolvedGoogleThinkingLevel,
	customBudgets?: ThinkingBudgets,
): number {
	const level = resolvedLevel === "xhigh" ? "high" : resolvedLevel;
	const custom = customBudgets?.[level];
	if (custom !== undefined) return custom;
	const pro = model.id.includes("2.5-pro"),
		flash = model.id.includes("2.5-flash");
	if (!pro && !flash) return -1;
	return {
		minimal: !pro && model.id.includes("2.5-flash-lite") ? 512 : 128,
		low: 2048,
		medium: 8192,
		high: pro ? 32768 : 24576,
	}[level];
}

export function formatGooglePromptBlockError(
	providerName: string,
	feedback: GenerateContentResponsePromptFeedback,
): string {
	let message = `${providerName} prompt blocked: ${feedback.blockReason ?? "unknown reason"}`;
	if (feedback.blockReasonMessage) message += `. ${feedback.blockReasonMessage}`;
	const ratings: string[] = [];
	for (const rating of feedback.safetyRatings ?? []) {
		if (!rating.category) continue;
		ratings.push(rating.probability ? `${rating.category} (${rating.probability})` : rating.category);
	}
	if (ratings.length) message += `. Safety rating${ratings.length === 1 ? "" : "s"}: ${ratings.join(", ")}`;
	return message;
}

export function resolveGoogleThinkingLevel<T extends GoogleApi>(
	model: Model<T>,
	level: ThinkingLevel,
): ResolvedGoogleThinkingLevel {
	const mapped = model.thinkingLevelMap?.[level];
	const resolved = typeof mapped === "string" ? mapped.toLowerCase() : level;
	if (
		resolved === "minimal" ||
		resolved === "low" ||
		resolved === "medium" ||
		resolved === "high" ||
		resolved === "xhigh"
	)
		return resolved;
	throw new Error(
		`Unsupported Google thinking level mapping for ${model.provider}/${model.id}: ${level} -> ${String(mapped)}`,
	);
}
export function usesGoogleThinkingLevel<T extends GoogleApi>(model: Model<T>): boolean {
	const id = model.id.toLowerCase();
	return (
		/gemini-3(?:\.\d+)?-(?:pro|flash)|gemma-?4/.test(id) ||
		(geminiVersion(id) ?? 0) >= 4 ||
		id === "gemini-flash-latest" ||
		id === "gemini-flash-lite-latest"
	);
}
export function toGoogleThinkingLevel(level: ResolvedGoogleThinkingLevel): GoogleApiThinkingLevel {
	const levels = { minimal: "MINIMAL", low: "LOW", medium: "MEDIUM", high: "HIGH", xhigh: "XHIGH" } as const;
	return levels[level];
}
export function toGoogleSdkThinkingLevel(level: GoogleApiThinkingLevel): SdkLevel {
	return SdkLevel[level];
}
export function getDisabledGoogleThinkingConfig<T extends GoogleApi>(model: Model<T>): ThinkingConfig {
	const lowest = usesGoogleThinkingLevel(model) ? clampThinkingLevel(model, "off") : "off";
	return lowest === "off"
		? { thinkingBudget: 0 }
		: { thinkingLevel: toGoogleSdkThinkingLevel(toGoogleThinkingLevel(resolveGoogleThinkingLevel(model, lowest))) };
}
export function isThinkingPart(part: Pick<Part, "thought" | "thoughtSignature">): boolean {
	return part.thought === true;
}
export function retainThoughtSignature(existing: string | undefined, incoming: string | undefined): string | undefined {
	return typeof incoming === "string" && incoming.length > 0 ? incoming : existing;
}
function geminiVersion(id: string): number | undefined {
	const match = /gemini(?:-live)?-(\d+)/i.exec(id);
	return match ? Number.parseInt(match[1], 10) : undefined;
}
export function requiresToolCallId(modelId: string): boolean {
	return modelId.startsWith("claude-") || modelId.startsWith("gpt-oss-") || (geminiVersion(modelId) ?? 0) >= 3;
}
export function convertMessages<T extends GoogleApi>(model: Model<T>, context: TranscriptContext): Content[] {
	const includeIds = requiresToolCallId(model.id);
	const history = withoutInitialSystemMessage(collapseSystemMessages(context).messages);
	let normalizeId: ((id: string) => string) | undefined;
	if (includeIds) {
		const allocateId = createToolCallIdAllocator(history, 64);
		const used = getToolCallIds(history, model);
		normalizeId = (id) => {
			const requireUnused = used.has(id);
			used.add(id);
			return allocateId(id, id.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64), requireUnused);
		};
	}
	const messages = transformMessages(history, model, normalizeId);
	const result: Content[] = [];
	const imagePart = (image: { mimeType: string; data: string }): Part => ({
		inlineData: { mimeType: image.mimeType, data: image.data },
	});
	for (const message of messages) {
		if (message.role === "user") {
			const parts =
				typeof message.content === "string"
					? [{ text: sanitizeSurrogates(message.content) }]
					: message.content.map((block) =>
							block.type === "text" ? { text: sanitizeSurrogates(block.text) } : imagePart(block),
						);
			if (parts.length) result.push({ role: "user", parts });
		} else if (message.role === "assistant") {
			const same = message.provider === model.provider && message.model === model.id;
			// Replaying another model's signature can cause the provider to reject the next request.
			const signature = (value?: string): string | undefined =>
				same && value && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value) ? value : undefined;
			const parts: Part[] = [];
			for (const block of message.content) {
				if (block.type === "toolCall") {
					const thoughtSignature = signature(block.thoughtSignature);
					parts.push({
						functionCall: { name: block.name, args: block.arguments ?? {}, ...(includeIds ? { id: block.id } : {}) },
						...(thoughtSignature ? { thoughtSignature } : {}),
					});
				} else {
					const text = block.type === "text" ? block.text : block.thinking;
					const thoughtSignature = signature(block.type === "text" ? block.textSignature : block.thinkingSignature);
					if (!text.trim() && !thoughtSignature) continue;
					parts.push({
						text: sanitizeSurrogates(text),
						...(block.type === "thinking" && same ? { thought: true } : {}),
						...(thoughtSignature ? { thoughtSignature } : {}),
					});
				}
			}
			if (parts.length) result.push({ role: "model", parts });
		} else if (message.role === "toolResult") {
			const text = message.content
				.filter((block) => block.type === "text")
				.map((block) => block.text)
				.join("\n");
			const images = model.input.includes("image")
				? message.content.filter((block) => block.type === "image").map(imagePart)
				: [];
			const nestedImages = (geminiVersion(model.id) ?? 3) >= 3;
			const value = text.trim() ? sanitizeSurrogates(text) : images.length ? "(see attached image)" : "";
			const response: Part = {
				functionResponse: {
					name: message.toolName,
					response: message.isError ? { error: value } : { output: value },
					...(includeIds ? { id: message.toolCallId } : {}),
					...(images.length && nestedImages ? { parts: images } : {}),
				},
			};
			const last = result.at(-1);
			if (last?.role === "user" && last.parts?.some((part) => part.functionResponse)) last.parts.push(response);
			else result.push({ role: "user", parts: [response] });
			if (images.length && !nestedImages)
				result.push({ role: "user", parts: [{ text: "Tool result image:" }, ...images] });
		}
	}
	return result;
}
const schemaMetadata = new Set([
	"$schema",
	"$id",
	"$anchor",
	"$dynamicAnchor",
	"$vocabulary",
	"$comment",
	"$defs",
	"definitions",
]);
function openApiSchema(value: unknown): unknown {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !schemaMetadata.has(key))
			.map(([key, nested]) => [key, openApiSchema(nested)]),
	);
}
const schemaMaps = new Set([
	"properties",
	"patternProperties",
	"$defs",
	"definitions",
	"dependentSchemas",
	"dependencies",
]);
const schemaChildren = new Set([
	"additionalProperties",
	"unevaluatedProperties",
	"propertyNames",
	"items",
	"prefixItems",
	"additionalItems",
	"unevaluatedItems",
	"contains",
	"allOf",
	"anyOf",
	"oneOf",
	"not",
	"if",
	"then",
	"else",
	"contentSchema",
]);
function geminiSchema(value: unknown, names = false): unknown {
	if (Array.isArray(value)) return value.map((item) => geminiSchema(item));
	if (value === null || typeof value !== "object") return value;
	const result = Object.fromEntries(
		Object.entries(value).map(([key, child]) => [
			key,
			names || schemaChildren.has(key) ? geminiSchema(child) : schemaMaps.has(key) ? geminiSchema(child, true) : child,
		]),
	);
	if (!names && result.enum === undefined && (typeof result.const === "string" || typeof result.const === "number")) {
		result.enum = [result.const];
		delete result.const;
	}
	return result;
}
export function convertTools(
	tools: Tool[],
	useParameters = false,
	supportsStrictMode = true,
): { functionDeclarations: Record<string, unknown>[] }[] | undefined {
	if (!tools.length) return undefined;
	return [
		{
			functionDeclarations: tools.map((tool) => {
				const parameters = getJsonSchemaToolParameters(tool, resolveJsonSchemaStrictSampling(tool, supportsStrictMode));
				return {
					name: tool.name,
					description: tool.description,
					...(useParameters
						? { parameters: openApiSchema(parameters) }
						: { parametersJsonSchema: geminiSchema(parameters) }),
				};
			}),
		},
	];
}
export function supportsGoogleStrictToolSampling<T extends GoogleApi>(model: Model<T>): boolean {
	return model.compat?.supportsStrictMode ?? (geminiVersion(model.id) ?? 0) >= 3;
}
export function mapToolChoice(choice: string): FunctionCallingConfigMode {
	return choice === "none"
		? FunctionCallingConfigMode.NONE
		: choice === "any"
			? FunctionCallingConfigMode.ANY
			: FunctionCallingConfigMode.AUTO;
}
export function resolveGoogleFunctionCallingMode(
	tools: Tool[],
	toolChoice: string | undefined,
	supportsStrictMode: boolean,
): FunctionCallingConfigMode | undefined {
	const strict = tools.some((tool) => resolveJsonSchemaStrictSampling(tool, supportsStrictMode) === true);
	return toolChoice === "none" || toolChoice === "any"
		? mapToolChoice(toolChoice)
		: strict
			? FunctionCallingConfigMode.VALIDATED
			: toolChoice
				? mapToolChoice(toolChoice)
				: undefined;
}
export function mapStopReason(reason: FinishReason): StopReason {
	switch (reason) {
		case "STOP":
			return "stop";
		case "MAX_TOKENS":
		case "CONTINUATION":
			return "length";
		case "BLOCKLIST":
		case "PROHIBITED_CONTENT":
		case "SPII":
		case "SAFETY":
		case "IMAGE_SAFETY":
		case "IMAGE_PROHIBITED_CONTENT":
		case "IMAGE_RECITATION":
		case "IMAGE_OTHER":
		case "RECITATION":
		case "FINISH_REASON_UNSPECIFIED":
		case "OTHER":
		case "LANGUAGE":
		case "MALFORMED_FUNCTION_CALL":
		case "UNEXPECTED_TOOL_CALL":
		case "TOO_MANY_TOOL_CALLS":
		case "NO_IMAGE":
		case "MISSING_THOUGHT_SIGNATURE":
		case "MALFORMED_RESPONSE":
		case "ESCALATION":
		case "PUP_LIMITED_DISABLED":
		case "MODEL_ARMOR":
			return "error";
		default: {
			const unhandled: never = reason;
			throw new Error(`Unhandled stop reason: ${unhandled}`);
		}
	}
}
export function retryGoogleRequest<T>(
	request: () => Promise<T>,
	model: Model<Api>,
	options?: Pick<StreamOptions, "maxRetries" | "maxRetryDelayMs" | "signal" | "onResponse">,
): Promise<T> {
	return retryProviderRequest(
		async () => {
			try {
				return await request();
			} catch (error) {
				if (error instanceof Error && "status" in error && !("headers" in error))
					Object.assign(error, { headers: undefined });
				throw error;
			}
		},
		{
			maxRetries: options?.maxRetries,
			maxRetryDelayMs: options?.maxRetryDelayMs,
			signal: options?.signal,
			onErrorResponse: (response) => options?.onResponse?.(response, model),
		},
	);
}

class ResponseObserverError extends Error {
	constructor(cause: unknown) {
		super("Google response observer failed", { cause });
	}
}

export interface GoogleContentStream {
	source: AsyncIterable<GenerateContentResponse>;
	body?: ReadableStream<Uint8Array> | null;
	signal?: AbortSignal;
}

export async function generateGoogleContentStream(
	client: GoogleGenAI,
	params: GenerateContentParameters,
	model: Model<GoogleApi>,
	options: StreamOptions,
	signal: AbortSignal | undefined,
): Promise<GoogleContentStream> {
	const defaultFetch = options.fetch ?? globalThis.fetch;
	const replacement = await options.onPayload?.(params, model);
	const payload = replacement === undefined ? params : (replacement as GenerateContentParameters);
	const payloadSignal = payload.config?.abortSignal;
	const abortSignal =
		signal && payloadSignal instanceof AbortSignal && signal !== payloadSignal
			? AbortSignal.any([signal, payloadSignal])
			: (signal ?? payloadSignal);
	abortSignal?.throwIfAborted();
	const request = abortSignal === payloadSignal ? payload : { ...payload, config: { ...payload.config, abortSignal } };
	const httpOptions = request.config?.httpOptions;
	if (
		!options.onResponse &&
		!options.maxRetries &&
		!httpOptions?.retryOptions &&
		!(abortSignal && options.onProviderStreamEvent)
	)
		return { source: await client.models.generateContentStream(request), signal: abortSignal };

	const transport = httpOptions?.fetch ?? defaultFetch;
	try {
		return await retryGoogleRequest(
			async () => {
				abortSignal?.throwIfAborted();
				let received: Response | undefined;
				const fetch: FetchFunction = async (input, init) => {
					const response = await transport(input, init);
					try {
						await observeProviderResponse(response, model, options, abortSignal);
					} catch (cause) {
						throw new ResponseObserverError(cause);
					}
					if (init?.signal?.aborted) {
						void response.body?.cancel().catch(() => {});
						init.signal.throwIfAborted();
					}
					received = response;
					return response;
				};
				try {
					const source = await client.models.generateContentStream({
						...request,
						config: {
							...request.config,
							httpOptions: { ...httpOptions, fetch, retryOptions: undefined },
						},
					});
					return { source, body: received?.body, signal: abortSignal };
				} catch (error) {
					// The SDK keeps the error body but drops the HTTP headers.
					if (received && !received.ok && error instanceof Error)
						Object.assign(error, { status: received.status, headers: received.headers });
					throw error;
				}
			},
			model,
			{ maxRetries: options.maxRetries, maxRetryDelayMs: options.maxRetryDelayMs, signal: abortSignal },
		);
	} catch (error) {
		throw error instanceof ResponseObserverError ? error.cause : error;
	}
}
