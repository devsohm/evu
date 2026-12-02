import {
	Type,
	type AnyModel,
	type ClassifierContext,
	type ImagesContext,
	type ModelType,
	type ModelTypeMap,
	type Usage,
} from "@evu/ai";
import type { CodemodeHostCall, CodemodeOutcome } from "@evu/codemode";
import type { JsonValue } from "@evu/core/json";
import type { TelemetryContext, TelemetrySpan } from "@evu/telemetry";
import { mergeRawUsage } from "../../history/snapshots.ts";
import type { HookRuntimeApi, ModelRef, ToolApi, ToolCallContext, ToolRegistration, ToolResult } from "../../types.ts";
import { isPlainRecord } from "./describe.ts";

export type CodemodeGlobalOutcome = CodemodeOutcome & {
	readonly __usage?: Usage;
	readonly __generatedImages?: number;
};

export interface CodemodeModelGate {
	acquire(stepSignal: AbortSignal): Promise<void>;
	release(): void;
}

export interface CodemodeModelDispatchContext {
	readonly api: ToolApi;
	readonly defaultModel?: ModelRef;
	readonly startedAt: number;
	readonly isModelAllowed: (provider: string, id: string) => boolean;
	readonly gate: CodemodeModelGate;
}

function withOptionalSpan<T>(
	telemetry: TelemetryContext | undefined,
	name: string,
	attributes: Record<string, string | number | boolean>,
	fn: (span?: TelemetrySpan) => Promise<T>,
): Promise<T> {
	return telemetry ? telemetry.startSpan({ name, attributes }, (span) => fn(span)) : fn(undefined);
}

function publicModel(model: AnyModel): JsonValue {
	const copy = { ...model } as Record<string, unknown>;
	delete copy.headers;
	return JSON.parse(JSON.stringify(copy)) as JsonValue;
}

function parseModelType(value: unknown): ModelType {
	if (value === "chat" || value === "image" || value === "classifier") return value;
	throw new Error(`Unknown model type ${JSON.stringify(value)}. Use "chat", "image", or "classifier".`);
}

function resolveTypedModel<T extends "classifier" | "image">(
	fnName: string,
	type: T,
	candidate: unknown,
	api: ToolApi,
	isModelAllowed: CodemodeModelDispatchContext["isModelAllowed"],
): ModelTypeMap[T] {
	if (!isPlainRecord(candidate) || typeof candidate.provider !== "string" || typeof candidate.id !== "string") {
		throw new Error(`${fnName}() expects a ${type} model object with { provider, id }.`);
	}
	const found = api.models.getModelOfType(type, candidate.provider, candidate.id);
	if (!found) {
		throw new Error(`Unknown ${type} model "${candidate.provider}/${candidate.id}".`);
	}
	if (!isModelAllowed(found.provider, found.id)) {
		throw new Error(`Model "${found.provider}/${found.id}" is not allowed in codemode.`);
	}
	return found;
}

export function mergeUsage(base: Usage | undefined, delta: Usage): Usage {
	return mergeRawUsage(base, delta)!;
}

export function createModelConcurrencyGate(maxConcurrent: number): CodemodeModelGate {
	let active = 0;
	const waiters = new Set<{ resolve: () => void; readonly reject: (err: unknown) => void }>();
	function wakeNext(): void {
		const next = waiters.values().next().value;
		if (next) {
			waiters.delete(next);
			next.resolve();
		}
	}
	return {
		async acquire(stepSignal: AbortSignal) {
			while (active >= maxConcurrent) {
				if (stepSignal.aborted) {
					throw stepSignal.reason;
				}
				await new Promise<void>((resolve, reject) => {
					const waiter = { resolve, reject };
					const onAbort = () => {
						waiters.delete(waiter);
						reject(stepSignal.reason);
					};
					waiter.resolve = () => {
						stepSignal.removeEventListener("abort", onAbort);
						resolve();
					};
					waiters.add(waiter);
					stepSignal.addEventListener("abort", onAbort, { once: true });
				});
			}
			if (stepSignal.aborted) {
				wakeNext();
				throw stepSignal.reason;
			}
			active++;
		},
		release() {
			active--;
			wakeNext();
		},
	};
}

function spreadArgs(args: unknown): readonly unknown[] {
	return Array.isArray(args) ? args : [];
}

function parseOptionalProvider(providerArg: unknown): string | undefined {
	if (providerArg === undefined || providerArg === null) return undefined;
	if (typeof providerArg === "string") return providerArg;
	throw new Error("provider must be a string");
}

function makeModelHookApi(api: ToolApi): HookRuntimeApi {
	return {
		streamId: api.streamId,
		runId: api.runId,
		events: api.events,
		models: api.models,
		env: api.env,
		registry: api.registry,
		stepCtx: api.stepCtx,
		getAgentConfig: () => api.getAgentConfig(),
		async appendEvents(drafts) {
			const res = await api.events.append(api.streamId, drafts);
			return { firstSeq: res.firstSeq, lastSeq: res.lastSeq };
		},
		spawnChild: (handler, input, opts) => api.spawnChild(handler, input, opts),
	};
}

async function runModelToolHooks(
	api: ToolApi,
	toolName: string,
	callId: string,
	args: ModelRef,
	stepSignal: AbortSignal,
	run: (args: ModelRef) => Promise<CodemodeGlobalOutcome>,
): Promise<CodemodeGlobalOutcome> {
	const hooks = api.registry.toolHooks;
	if (hooks.length === 0) return run(args);
	let callCtx: ToolCallContext = {
		callId,
		name: toolName,
		arguments: { ...args },
		caller: "codemode",
		resumeCount: 0,
	};
	const syntheticTool: ToolRegistration = {
		name: toolName,
		description: `Codemode model helper ${toolName}`,
		parameters: Type.Object({ provider: Type.String(), modelId: Type.String() }),
		callers: ["codemode"],
		deferred: false,
		replay: "safe",
		executionMode: "parallel",
		managesOwnSteps: false,
		execute: async () => ({}),
	};
	const assertNotAborted = () => {
		if (stepSignal.aborted) throw stepSignal.reason;
	};
	const hookApi = makeModelHookApi(api);
	for (const h of hooks) {
		if (!h.beforeTool) continue;
		assertNotAborted();
		const dec = await h.beforeTool(callCtx, syntheticTool, hookApi, stepSignal);
		assertNotAborted();
		if (!dec) continue;
		if (dec.decision === "deny") {
			return { ok: false, message: `Tool denied: ${dec.reason}` };
		}
		if (dec.decision === "park") {
			return { ok: false, message: "Tool parking is not supported for codemode model helpers." };
		}
		if (dec.args !== undefined) {
			const { provider, modelId } = dec.args;
			if (typeof provider !== "string" || typeof modelId !== "string") {
				throw new Error("Codemode model helper arguments must be { provider, modelId }.");
			}
			args = { provider, modelId };
			callCtx = { ...callCtx, arguments: { ...args } };
		}
	}
	assertNotAborted();
	const outcome = await run(args);
	assertNotAborted();
	if (hooks.some((h) => h.afterTool !== undefined)) {
		const initialAsResult: ToolResult = outcome.ok
			? { output: [{ type: "text", text: JSON.stringify(outcome.value) }] }
			: { isError: true, output: [{ type: "text", text: outcome.message }] };
		let asResult: ToolResult = initialAsResult;
		for (const h of hooks) {
			if (!h.afterTool) continue;
			assertNotAborted();
			const next = await h.afterTool(callCtx, asResult, hookApi, stepSignal);
			assertNotAborted();
			if (next !== undefined) asResult = next;
		}
		if (asResult !== initialAsResult) {
			const resultText =
				asResult.output
					?.filter((b): b is { type: "text"; text: string } => b.type === "text")
					.map((b) => b.text)
					.join("\n") ?? "";
			if (asResult.isError) {
				return {
					ok: false,
					message: resultText || "Blocked by afterTool hook",
					...(outcome.__usage !== undefined ? { __usage: outcome.__usage } : {}),
					...(outcome.__generatedImages !== undefined ? { __generatedImages: outcome.__generatedImages } : {}),
				};
			}
			let nextValue: unknown = asResult.structured;
			if (nextValue === undefined) {
				try {
					nextValue = JSON.parse(resultText);
				} catch {
					nextValue = resultText;
				}
			}
			return {
				ok: true,
				value: nextValue,
				...(outcome.__usage !== undefined ? { __usage: outcome.__usage } : {}),
				...(outcome.__generatedImages !== undefined ? { __generatedImages: outcome.__generatedImages } : {}),
			};
		}
	}
	return outcome;
}

function isImageBlock(
	value: unknown,
): value is { readonly type: "image"; readonly data: string; readonly mimeType: string } {
	return (
		isPlainRecord(value) &&
		value.type === "image" &&
		typeof value.data === "string" &&
		typeof value.mimeType === "string"
	);
}

function isNonEmptyStringArray(items: readonly unknown[]): boolean {
	return items.length > 0 && items.every((item) => typeof item === "string");
}

function validateClassifierContext(ctxArg: unknown): ClassifierContext {
	if (!isPlainRecord(ctxArg) || !isPlainRecord(ctxArg.state)) {
		throw new Error("models.classify() expects context { state: {...}, questions: {...} }.");
	}
	if (ctxArg.images !== undefined) {
		if (!Array.isArray(ctxArg.images) || !ctxArg.images.every(isImageBlock)) {
			throw new Error("models.classify() context.images must be an array of image blocks.");
		}
	}
	if (!isPlainRecord(ctxArg.questions) || Object.keys(ctxArg.questions).length === 0) {
		throw new Error("models.classify() context.questions must map question IDs to questions.");
	}
	for (const [id, question] of Object.entries(ctxArg.questions)) {
		if (!isPlainRecord(question) || typeof question.instructions !== "string") {
			throw new Error(`models.classify() context.questions.${id} must be a question object with string instructions.`);
		}
		const criteria = question.criteria;
		if (question.type === "choice") {
			if (!isPlainRecord(criteria) || !isNonEmptyStringArray(Object.values(criteria))) {
				throw new Error(`models.classify() context.questions.${id} choice criteria must map labels to strings.`);
			}
		} else if (question.type === "score") {
			if (!Array.isArray(criteria) || !isNonEmptyStringArray(criteria)) {
				throw new Error(`models.classify() context.questions.${id} score criteria must be a non-empty string array.`);
			}
		} else if (question.type === "bool") {
			if (!isPlainRecord(criteria) || typeof criteria.true !== "string" || typeof criteria.false !== "string") {
				throw new Error(
					`models.classify() context.questions.${id} bool criteria must be { true: string, false: string }.`,
				);
			}
		} else {
			throw new Error(`models.classify() context.questions.${id}.type must be "choice", "score", or "bool".`);
		}
	}
	return ctxArg as unknown as ClassifierContext;
}

export async function dispatchCodemodeModelGlobal(
	hostCall: CodemodeHostCall,
	stepSignal: AbortSignal,
	ctx: CodemodeModelDispatchContext,
): Promise<CodemodeGlobalOutcome | undefined> {
	const { api, defaultModel, startedAt, isModelAllowed, gate } = ctx;

	if (hostCall.name === "models.getModelsOfType") {
		const [typeArg, providerArg] = spreadArgs(hostCall.args);
		const provider = parseOptionalProvider(providerArg);
		return {
			ok: true,
			value: api.models
				.getModelsOfType(parseModelType(typeArg), provider)
				.filter((m) => isModelAllowed(m.provider, m.id))
				.map(publicModel),
		};
	}

	if (hostCall.name === "models.getAvailableOfType") {
		const [typeArg, providerArg] = spreadArgs(hostCall.args);
		const provider = parseOptionalProvider(providerArg);
		const avail = await api.models.getAvailableOfType(parseModelType(typeArg), provider, {
			signal: stepSignal,
		});
		return { ok: true, value: avail.filter((m) => isModelAllowed(m.provider, m.id)).map(publicModel) };
	}

	if (hostCall.name === "models.getModelOfType") {
		const [typeArg, providerArg, idArg] = spreadArgs(hostCall.args);
		if (typeof providerArg !== "string" || typeof idArg !== "string") {
			throw new Error("models.getModelOfType(type, provider, id) expects three strings.");
		}
		const found = api.models.getModelOfType(parseModelType(typeArg), providerArg, idArg);
		return {
			ok: true,
			value: found === undefined || !isModelAllowed(found.provider, found.id) ? undefined : publicModel(found),
		};
	}

	if (hostCall.name === "models.classify") {
		const [modelArg, ctxArg] = spreadArgs(hostCall.args);
		const model = resolveTypedModel("models.classify", "classifier", modelArg, api, isModelAllowed);
		const classifierCtx = validateClassifierContext(ctxArg);
		return runModelToolHooks(
			api,
			"codemode:models.classify",
			`cm_model:${hostCall.id}`,
			{ provider: model.provider, modelId: model.id },
			stepSignal,
			async (args) => {
				const model = resolveTypedModel(
					"models.classify",
					"classifier",
					{ provider: args.provider, id: args.modelId },
					api,
					isModelAllowed,
				);
				await gate.acquire(stepSignal);
				try {
					const res = await withOptionalSpan(
						api.telemetry,
						"ark.codemode.classify",
						{ provider: model.provider, model: model.id },
						(span) =>
							api.models.classify(model, classifierCtx, {
								...(span !== undefined ? { telemetry: span } : {}),
								signal: stepSignal,
							}),
					);
					if (stepSignal.aborted) throw stepSignal.reason;
					return {
						ok: true,
						value: JSON.parse(JSON.stringify(res)) as JsonValue,
						...(res.usage !== undefined ? { __usage: res.usage } : {}),
					};
				} finally {
					gate.release();
				}
			},
		);
	}

	if (hostCall.name === "models.generateImages") {
		const [modelArg, ctxArg] = spreadArgs(hostCall.args);
		const model = resolveTypedModel("models.generateImages", "image", modelArg, api, isModelAllowed);
		if (
			!isPlainRecord(ctxArg) ||
			!Array.isArray(ctxArg.input) ||
			ctxArg.input.length === 0 ||
			!ctxArg.input.every(
				(item) =>
					typeof item === "string" ||
					(isPlainRecord(item) && item.type === "text" && typeof item.text === "string") ||
					isImageBlock(item),
			)
		) {
			throw new Error("models.generateImages() expects context { input: [...] }.");
		}
		const normalizedContext = {
			...ctxArg,
			input: ctxArg.input.map((item) => (typeof item === "string" ? { type: "text" as const, text: item } : item)),
		} as unknown as ImagesContext;
		return runModelToolHooks(
			api,
			"codemode:models.generateImages",
			`cm_model:${hostCall.id}`,
			{ provider: model.provider, modelId: model.id },
			stepSignal,
			async (args) => {
				const model = resolveTypedModel(
					"models.generateImages",
					"image",
					{ provider: args.provider, id: args.modelId },
					api,
					isModelAllowed,
				);
				await gate.acquire(stepSignal);
				try {
					const res = await withOptionalSpan(
						api.telemetry,
						"ark.codemode.generateImages",
						{ provider: model.provider, model: model.id },
						(span) =>
							api.models.generateImages(model, normalizedContext, {
								...(span !== undefined ? { telemetry: span } : {}),
								signal: stepSignal,
							}),
					);
					if (stepSignal.aborted) throw stepSignal.reason;
					const generatedCount = res.output.filter((item) => item.type === "image").length;
					return {
						ok: true,
						value: JSON.parse(JSON.stringify(res)) as JsonValue,
						...(res.usage !== undefined ? { __usage: res.usage } : {}),
						...(generatedCount > 0 ? { __generatedImages: generatedCount } : {}),
					};
				} finally {
					gate.release();
				}
			},
		);
	}

	if (hostCall.name === "completeModel") {
		const req = isPlainRecord(hostCall.args)
			? (hostCall.args as { readonly prompt?: unknown; readonly system?: unknown; readonly model?: unknown })
			: {};
		if (req.prompt !== undefined && typeof req.prompt !== "string") {
			return { ok: false, message: "completeModel() prompt must be a string." };
		}
		if (req.system !== undefined && typeof req.system !== "string") {
			return { ok: false, message: "completeModel() system must be a string." };
		}
		const agentCfg = await api.getAgentConfig();
		let requestedRef: ModelRef | undefined;
		if (req.model !== undefined) {
			if (
				!isPlainRecord(req.model) ||
				typeof req.model.provider !== "string" ||
				typeof req.model.modelId !== "string"
			) {
				return { ok: false, message: "completeModel() model must be { provider, modelId }." };
			}
			requestedRef = { provider: req.model.provider, modelId: req.model.modelId };
		}
		const ref = requestedRef ?? defaultModel ?? agentCfg.model;
		if (ref && !isModelAllowed(ref.provider, ref.modelId)) {
			return {
				ok: false,
				message: `Model "${ref.provider}/${ref.modelId}" is not allowed in codemode.`,
			};
		}
		const model = ref ? api.models.getModel(ref.provider, ref.modelId) : undefined;
		if (!model) return { ok: false, message: "No model available for completeModel()" };
		const systemText = typeof req.system === "string" ? req.system : undefined;
		const promptText = typeof req.prompt === "string" ? req.prompt : "";
		return runModelToolHooks(
			api,
			"codemode:completeModel",
			`cm_model:${hostCall.id}`,
			{ provider: model.provider, modelId: model.id },
			stepSignal,
			async (args) => {
				if (!isModelAllowed(args.provider, args.modelId)) {
					return { ok: false, message: `Model "${args.provider}/${args.modelId}" is not allowed in codemode.` };
				}
				const model = api.models.getModel(args.provider, args.modelId);
				if (!model) return { ok: false, message: "No model available for completeModel()" };
				await gate.acquire(stepSignal);
				try {
					const messages = [
						...(systemText ? [{ role: "system" as const, content: systemText, timestamp: startedAt }] : []),
						{ role: "user" as const, content: promptText, timestamp: startedAt },
					];
					const response = await withOptionalSpan(
						api.telemetry,
						"ark.codemode.completeModel",
						{ provider: model.provider, model: model.id },
						(span) =>
							api.models.completeSimple(
								model,
								{ messages },
								{
									...(span !== undefined ? { telemetry: span } : {}),
									signal: stepSignal,
								},
							),
					);
					if (stepSignal.aborted) throw stepSignal.reason;
					if (response.stopReason === "error" || response.stopReason === "aborted") {
						return {
							ok: false,
							message: response.errorMessage ?? `Model call ${response.stopReason}`,
							__usage: response.usage,
						};
					}
					const text = response.content
						.filter((b): b is { type: "text"; text: string } => b.type === "text")
						.map((b) => b.text)
						.join("\n");
					return {
						ok: true,
						value: text,
						__usage: response.usage,
					};
				} finally {
					gate.release();
				}
			},
		);
	}

	return undefined;
}
