import { Type, type Usage } from "@evu/ai";
import { raceWithAbortSignal } from "@evu/ai/utils/abort";
import {
	type CodemodeDeclaredGlobal,
	type CodemodeDeclaredTool,
	type CodemodeHostCall,
	type CodemodeOutcome,
	renderToolSample,
	toCodemodeIdentifier,
} from "@evu/codemode";
import { CODEMODE_SOURCE_GRAMMAR, CodemodeSourceError, parseCodemodeSource } from "@evu/codemode/source";
import type { JsonValue } from "@evu/core/json";
import {
	acknowledgeCachedScope,
	asStepKey,
	DuplicateStepKeyError,
	LeaseLostError,
	ReplayDivergenceError,
	RunSuspendedError,
	type StepContext,
} from "@evu/engine";
import { defineExtension, defineTool, section } from "../../extensions/registry.ts";
import { rankDocuments } from "../../history/search.ts";
import { CODEMODE_STORE_SNAPSHOT_KIND } from "../../history/snapshots.ts";
import type { Extension, ToolDiagnostic, ToolNamespace, ToolRegistration, ToolResult } from "../../types.ts";
import {
	CODEMODE_TOOL_NAME,
	type CodemodeCustomGlobal,
	type CodemodeExtensionOptions,
	DEFAULT_CODEMODE_INLINE_BUDGET,
	DEFAULT_MAX_CONCURRENT_MODELS,
	DEFAULT_MAX_OUTPUT_LINES,
	DEFAULT_MAX_OUTPUT_TOKENS,
	declarationOf,
	filterCodemodeTools,
	isPlainRecord,
	namespacesOf,
	normalizeCustomGlobals,
	readStoreObject,
	renderCodemodeSection,
} from "./describe.ts";
import {
	type CodemodeGlobalOutcome,
	createModelConcurrencyGate,
	dispatchCodemodeModelGlobal,
	mergeUsage,
} from "./models.ts";
import { formatCodemodeResult } from "./output.ts";

export {
	CODEMODE_TOOL_NAME,
	type CodemodeCustomGlobal,
	type CodemodeExtensionOptions,
	DEFAULT_CODEMODE_INLINE_BUDGET,
	DEFAULT_MAX_CONCURRENT_MODELS,
	DEFAULT_MAX_OUTPUT_LINES,
	DEFAULT_MAX_OUTPUT_TOKENS,
	namespacesOf,
};

function isEngineControlError(error: unknown): boolean {
	return (
		error instanceof LeaseLostError ||
		error instanceof RunSuspendedError ||
		error instanceof ReplayDivergenceError ||
		error instanceof DuplicateStepKeyError
	);
}

function resolveCodemodeActiveTools(cfg: {
	readonly activeTools?: readonly string[];
	readonly unlockedTools?: readonly string[];
}): readonly string[] | undefined {
	return cfg.activeTools ? [...cfg.activeTools, ...(cfg.unlockedTools ?? [])] : undefined;
}

export function createCodemodeTool(options: CodemodeExtensionOptions) {
	const customGlobals = normalizeCustomGlobals(options.globals);
	const customGlobalByName = new Map(customGlobals.map((g) => [g.name, g]));
	const toolName = options.toolName ?? CODEMODE_TOOL_NAME;
	const modelConfig =
		options.models === false
			? undefined
			: options.models === true || options.models === undefined
				? {}
				: options.models;
	const rawMaxConcurrent = modelConfig?.maxConcurrent ?? DEFAULT_MAX_CONCURRENT_MODELS;
	const maxConcurrentModels = Number.isFinite(rawMaxConcurrent)
		? Math.max(1, Math.floor(rawMaxConcurrent))
		: DEFAULT_MAX_CONCURRENT_MODELS;
	const defaultMaxOutputTokens =
		options.maxOutputTokens !== undefined && Number.isFinite(options.maxOutputTokens) && options.maxOutputTokens >= 1
			? Math.floor(options.maxOutputTokens)
			: DEFAULT_MAX_OUTPUT_TOKENS;
	const defaultMaxOutputLines =
		options.maxOutputLines !== undefined && Number.isFinite(options.maxOutputLines) && options.maxOutputLines >= 1
			? Math.floor(options.maxOutputLines)
			: DEFAULT_MAX_OUTPUT_LINES;
	const allowToolParking = options.allowToolParking === true;
	const maxOutputTokensCeiling = Math.max(defaultMaxOutputTokens, 1_000_000);
	const allowedModelSet = modelConfig?.allowedModels
		? new Set(modelConfig.allowedModels.map((m) => `${m.provider}/${m.modelId}`))
		: undefined;
	const isModelAllowed = (provider: string, id: string): boolean =>
		allowedModelSet === undefined || allowedModelSet.has(`${provider}/${id}`);

	return defineTool({
		name: toolName,
		description:
			'Executes JavaScript in a sandbox with durable tool calls (`await tools.<name>(args)`), persistent rewindable `store(key, value)`/`load(key)`, `searchTools`, `describeTool`, `describeNamespace`, and optional model calls (`models.*`, `completeModel`). Optional header: `// @options: {"max_output_tokens": 10000, "timeout_ms": 60000}`.',
		parameters: Type.Object({
			code: Type.String({ description: "JavaScript async function body to execute." }),
			timeoutMs: Type.Optional(Type.Number({ description: "Optional script timeout in milliseconds." })),
		}),
		constrainedSampling: { type: "grammar", variants: { openai_lark: CODEMODE_SOURCE_GRAMMAR } },
		callers: ["model"],
		replay: "safe",
		executionMode: "sequential",
		managesOwnSteps: true,
		outputLimits: false,
		async execute({ code, timeoutMs }, api, call, signal) {
			if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647)) {
				return {
					isError: true,
					output: [{ type: "text", text: "timeoutMs must be a positive finite number up to 2147483647." }],
					diagnostics: [{ severity: "error", code: "invalid_timeout", message: String(timeoutMs) }],
				};
			}
			let parsedSource: ReturnType<typeof parseCodemodeSource>;
			try {
				parsedSource = parseCodemodeSource(code);
			} catch (error) {
				if (error instanceof CodemodeSourceError) {
					return {
						isError: true,
						output: [{ type: "text", text: error.message }],
						diagnostics: [{ severity: "error", code: "invalid_source", message: error.message }],
					};
				}
				throw error;
			}
			const requestedTimeoutMs = timeoutMs ?? parsedSource.options.timeoutMs;
			const effectiveTimeoutMs =
				requestedTimeoutMs !== undefined && options.timeoutMs !== undefined
					? Math.min(requestedTimeoutMs, options.timeoutMs)
					: (requestedTimeoutMs ?? options.timeoutMs);
			const effectiveMaxOutputTokens =
				parsedSource.options.maxOutputTokens !== undefined
					? Math.min(parsedSource.options.maxOutputTokens, maxOutputTokensCeiling)
					: defaultMaxOutputTokens;

			const callKey = call.invocationKey
				? `${api.runId}:${call.invocationKey}:${call.callId}`
				: `${api.runId}:${call.callId}`;
			const resultRecordNamespace = "ark.codemode.result";
			const resultRecordKey = callKey;
			const thrownErrorKey = "__evuCodemodeThrownError";
			const thrownAbortedKey = "__evuCodemodeThrownAborted";
			const abortError = (): unknown => signal.reason ?? new Error("Aborted");
			const toErrorMessage = (error: unknown): string => (error instanceof Error ? error.message : String(error));
			const canPersistResult = typeof api.events.getRecord === "function";
			if (canPersistResult) {
				const cachedResult = await api.events.getRecord<JsonValue>(resultRecordNamespace, resultRecordKey);
				if (cachedResult !== undefined) {
					acknowledgeCachedScope(api.stepCtx, `cm:${call.callId}`);
					if (isPlainRecord(cachedResult.value) && typeof cachedResult.value[thrownErrorKey] === "string") {
						const rethrown = new Error(cachedResult.value[thrownErrorKey]);
						if (cachedResult.value[thrownAbortedKey] === true) {
							Object.assign(rethrown, { __evuToolAborted: true });
						}
						throw rethrown;
					}
					return cachedResult.value as unknown as ToolResult;
				}
			}

			const persistResult = async (value: JsonValue, abortable: boolean): Promise<void> => {
				if (!canPersistResult) return;
				let abortedReason: unknown;
				let aborted = false;
				const resultStep = await api.stepCtx.scope(`cm:${call.callId}:result`, (resCtx) =>
					resCtx.step<JsonValue>(
						asStepKey(`cm:${call.callId}:result`),
						"safe",
						async () => {
							if (abortable && signal.aborted) {
								aborted = true;
								abortedReason = abortError();
								return { [thrownErrorKey]: toErrorMessage(abortedReason), [thrownAbortedKey]: true };
							}
							return value;
						},
						{
							kind: "custom",
							commit: (val) => [
								{
									kind: "record.cas",
									namespace: resultRecordNamespace,
									key: resultRecordKey,
									expectedVersion: null,
									value: val,
								},
							],
						},
					),
				);
				if (resultStep.status === "completed") {
					acknowledgeCachedScope(api.stepCtx, `cm:${call.callId}`);
				}
				if (resultStep.status === "cancelled" && signal.aborted) {
					throw abortError();
				}
				if (aborted) {
					throw abortedReason;
				}
				if (abortable && signal.aborted) {
					const reason = abortError();
					await api.events.compareAndSetRecord(resultRecordNamespace, resultRecordKey, 1, {
						[thrownErrorKey]: toErrorMessage(reason),
						[thrownAbortedKey]: true,
					});
					throw reason;
				}
			};

			let innerResult: ToolResult;
			try {
				if (signal.aborted) {
					throw abortError();
				}
				innerResult = await api.stepCtx.scope(`cm:${call.callId}`, async (cmCtx): Promise<ToolResult> => {
					const startedAt = await cmCtx.now(asStepKey(`cm:${call.callId}:now`));
					const seed = await cmCtx.randomSeed(asStepKey(`cm:${call.callId}:seed`));
					const deadline = effectiveTimeoutMs !== undefined ? startedAt + effectiveTimeoutMs : undefined;
					const remainingTimeoutMs = deadline !== undefined ? deadline - (api.now ? api.now() : Date.now()) : undefined;
					if (remainingTimeoutMs !== undefined && remainingTimeoutMs <= 0) {
						return {
							isError: true,
							output: [{ type: "text", text: "Script timed out: its deadline passed while it was interrupted." }],
							diagnostics: [{ severity: "error", code: "script_timeout", message: "deadline_passed" }],
						};
					}

					const initStep = await cmCtx.step<JsonValue>(
						asStepKey(`cm:${call.callId}:init-store`),
						"safe",
						async () => {
							const cfg = await api.getAgentConfig();
							const storeSnap = await api.readSnapshot<JsonValue>(CODEMODE_STORE_SNAPSHOT_KIND);
							const tools = filterCodemodeTools(
								api.registry.toolsForCaller("codemode", resolveCodemodeActiveTools(cfg), true),
								toolName,
								cfg.metadata,
							);
							const namespaces: ToolNamespace[] = [];
							const seenNamespaces = new Set<string>();
							for (const ext of api.registry.extensions) {
								if (ext.namespace && !seenNamespaces.has(ext.namespace.name)) {
									seenNamespaces.add(ext.namespace.name);
									namespaces.push(ext.namespace);
								}
							}
							return {
								store: readStoreObject(storeSnap?.value) as unknown as JsonValue,
								toolNames: tools.map((t) => t.name),
								namespaces,
							} as unknown as JsonValue;
						},
						{ kind: "custom" },
					);
					if (initStep.status === "cancelled") {
						if (signal.aborted) throw signal.reason ?? new Error("Aborted");
						return {
							isError: true,
							output: [{ type: "text", text: `Codemode cancelled: ${initStep.reason}` }],
							diagnostics: [{ severity: "warning", code: "tool_cancelled", message: initStep.reason }],
						};
					}
					if (initStep.status !== "completed") {
						return {
							isError: true,
							output: [{ type: "text", text: "Codemode initialization failed." }],
							diagnostics: [{ severity: "error", code: "tool_failed", message: "init_failed" }],
						};
					}
					const initData = initStep.value as unknown as {
						readonly store: JsonValue;
						readonly toolNames?: readonly string[];
						readonly namespaces?: readonly ToolNamespace[];
					};
					const initialStore = readStoreObject(initData.store);
					const pinnedNamespaces: readonly ToolNamespace[] = Array.isArray(initData.namespaces)
						? initData.namespaces
						: api.registry.extensions.map((e) => e.namespace).filter((ns): ns is ToolNamespace => ns !== undefined);

					const scriptTools: ToolRegistration[] = [];
					if (Array.isArray(initData.toolNames)) {
						for (const name of initData.toolNames) {
							const reg = api.registry.getTool(name);
							if (reg) scriptTools.push(reg);
						}
					} else {
						const cfg = await api.getAgentConfig();
						scriptTools.push(
							...filterCodemodeTools(
								api.registry.toolsForCaller("codemode", resolveCodemodeActiveTools(cfg), true),
								toolName,
								cfg.metadata,
							),
						);
					}
					const byJsName = new Map<string, ToolRegistration>();
					const byName = new Map<string, ToolRegistration>();
					const declaredTools: CodemodeDeclaredTool[] = scriptTools.map((t) => {
						const jsName = toCodemodeIdentifier(t.name);
						const existing = byJsName.get(jsName);
						if (existing && existing.name !== t.name) {
							throw new Error(
								`Codemode identifier collision: "${existing.name}" and "${t.name}" both map to "${jsName}".`,
							);
						}
						byJsName.set(jsName, t);
						byName.set(t.name, t);
						return { name: t.name, jsName, description: t.description };
					});

					const declaredGlobals: CodemodeDeclaredGlobal[] = [
						{ name: "searchTools", spread: true },
						{ name: "describeTool" },
						{ name: "describeNamespace" },
						...(modelConfig
							? [
									{ name: "completeModel" },
									{ name: "models.getModelsOfType", spread: true },
									{ name: "models.getAvailableOfType", spread: true },
									{ name: "models.getModelOfType", spread: true },
									{ name: "models.classify", spread: true },
									{ name: "models.generateImages", spread: true },
								]
							: []),
						...customGlobals.map((g) => ({ name: g.name, ...(g.spread ? { spread: true } : {}) })),
					];

					const modelGate = createModelConcurrencyGate(maxConcurrentModels);
					let totalUsage: Usage | undefined;
					let generatedImageCount = 0;
					const nestedTruncatedDiagnostics: ToolDiagnostic[] = [];

					if (signal.aborted) {
						throw abortError();
					}
					const execController = new AbortController();
					let fatalControlError: unknown;
					const supervise = (pending: Promise<void>): Promise<void> =>
						pending.catch((error: unknown) => {
							if (signal.aborted || cmCtx.suspendSignal?.aborted) return;
							fatalControlError ??= error;
							execController.abort(fatalControlError);
						});
					const onParentAbort = () => execController.abort(abortError());
					signal.addEventListener("abort", onParentAbort, { once: true });
					const onSuspend = () => execController.abort(new RunSuspendedError(api.runId));
					cmCtx.suspendSignal?.addEventListener("abort", onSuspend, { once: true });

					const recordDivergence = (message: string) => {
						if (fatalControlError === undefined) {
							fatalControlError = new ReplayDivergenceError(api.runId, message, asStepKey(`cm:${call.callId}`));
							execController.abort(fatalControlError);
						}
					};
					const replayChecks: Promise<void>[] = [];
					let fingerprintCheck: Promise<void> | undefined;
					const verifyFingerprint = (fingerprint: string) => {
						if (!canPersistResult) return;
						const p = (async () => {
							const ns = "ark.codemode.fingerprint";
							for (let attempt = 0; attempt < 4; attempt++) {
								const existing = await api.events.getRecord<JsonValue>(ns, callKey);
								if (existing !== undefined) {
									if (existing.value !== fingerprint) {
										recordDivergence(
											`Codemode fingerprint diverged (expected ${String(existing.value)}, got ${fingerprint})`,
										);
									}
									return;
								}
								const cas = await api.events.compareAndSetRecord(ns, callKey, null, fingerprint);
								if (cas.ok) return;
							}
						})();
						fingerprintCheck = supervise(p);
						replayChecks.push(fingerprintCheck);
					};
					let idleChain: Promise<void> = Promise.resolve();
					const verifyIdle = (seq: number, issued: number) => {
						if (!canPersistResult) return;
						const prev = idleChain;
						const p = (async () => {
							try {
								await prev;
							} catch {}
							const ns = "ark.codemode.idle";
							const seqKey = String(seq);
							for (;;) {
								const cur = await api.events.getRecord<JsonValue>(ns, callKey);
								const map: Record<string, number> = isPlainRecord(cur?.value)
									? { ...(cur!.value as Record<string, number>) }
									: {};
								if (Object.hasOwn(map, seqKey)) {
									if (map[seqKey] !== issued) {
										recordDivergence(`Codemode idle divergence at seq ${seq} (expected ${map[seqKey]}, got ${issued})`);
									}
									return;
								}
								map[seqKey] = issued;
								const cas = await api.events.compareAndSetRecord(ns, callKey, cur ? cur.version : null, map);
								if (cas.ok) return;
							}
						})();
						idleChain = supervise(p);
						replayChecks.push(idleChain);
					};

					let assignedDeliverySeq = 0;
					const orderRecordNamespace = "ark.codemode.order";
					const orderRecordKey = callKey;
					const allocateDeliveryOrder = async (hostCallId: number): Promise<number> => {
						if (typeof api.events.getRecord !== "function") {
							return ++assignedDeliverySeq;
						}
						for (;;) {
							const cur = await api.events.getRecord<JsonValue>(orderRecordNamespace, orderRecordKey);
							const existing = Array.isArray(cur?.value) ? (cur.value as number[]) : [];
							const existingIdx = existing.indexOf(hostCallId);
							if (existingIdx >= 0) return existingIdx + 1;
							const next = [...existing, hostCallId];
							const res = await api.events.compareAndSetRecord(
								orderRecordNamespace,
								orderRecordKey,
								cur ? cur.version : null,
								next,
							);
							if (res.ok) return next.length;
						}
					};
					let nextDeliverySeq = 1;
					const deliveryBuffer = new Map<
						number,
						{ readonly nowMs: number; readonly callId: number; readonly outcome: CodemodeOutcome }
					>();
					const pendingCalls: Promise<void>[] = [];

					const emitDelivery = (
						seq: number,
						item: { readonly nowMs: number; readonly callId: number; readonly outcome: CodemodeOutcome },
					) => {
						try {
							run.deliver(seq, item.nowMs, item.callId, item.outcome);
						} catch {}
					};
					const scheduleDelivery = (order: number, nowMs: number, callId: number, outcome: CodemodeOutcome) => {
						assignedDeliverySeq = Math.max(assignedDeliverySeq, order);
						const item = { nowMs, callId, outcome };
						if (order < nextDeliverySeq) {
							emitDelivery(nextDeliverySeq++, item);
							return;
						}
						deliveryBuffer.set(order, item);
						while (deliveryBuffer.has(nextDeliverySeq)) {
							const ready = deliveryBuffer.get(nextDeliverySeq)!;
							deliveryBuffer.delete(nextDeliverySeq);
							emitDelivery(nextDeliverySeq++, ready);
						}
					};

					const run = options.sandbox.start(parsedSource.code, {
						startedAt,
						seed,
						store: initialStore,
						tools: declaredTools,
						globals: declaredGlobals,
						timeoutMs: remainingTimeoutMs,
						signal: execController.signal,
						onStarted(fingerprint: string) {
							verifyFingerprint(fingerprint);
						},
						onIdle(seq: number, issued: number) {
							verifyIdle(seq, issued);
						},
						onCall(hostCall: CodemodeHostCall) {
							const p = (async () => {
								let delivered: CodemodeOutcome = { ok: false, message: "Host call failed" };
								let nowMs = startedAt;
								let order: number | undefined;
								try {
									await fingerprintCheck;
									if (fatalControlError !== undefined) return;
									await cmCtx.scope(`cm:${call.callId}:h:${hostCall.id}`, async (hostCtx) => {
										if (hostCall.target === "tool") {
											delivered = await dispatchToolCall(hostCall, hostCtx);
										} else {
											const outcomeStep = await hostCtx.step<JsonValue>(
												asStepKey("global"),
												"safe",
												async (stepSignal) => {
													const callSignal = AbortSignal.any([stepSignal, execController.signal]);
													try {
														const out = await dispatchGlobalCall(hostCall, callSignal);
														return out as unknown as JsonValue;
													} catch (error) {
														if (isEngineControlError(error) || callSignal.aborted) throw error;
														return {
															ok: false,
															message: error instanceof Error ? error.message : String(error),
														} as unknown as JsonValue;
													}
												},
												{ kind: "tool" },
											);
											if (outcomeStep.status === "completed") {
												const raw = outcomeStep.value as unknown as CodemodeGlobalOutcome;
												if (raw.__usage) {
													totalUsage = mergeUsage(totalUsage, raw.__usage);
												}
												if (typeof raw.__generatedImages === "number" && raw.__generatedImages > 0) {
													generatedImageCount += raw.__generatedImages;
												}
												if (raw.__usage !== undefined || raw.__generatedImages !== undefined) {
													const { __usage: _u, __generatedImages: _g, ...clean } = raw;
													delivered = clean;
												} else {
													delivered = raw;
												}
											} else {
												delivered = { ok: false, message: `Host call ${outcomeStep.status}` };
											}
										}
										nowMs = await hostCtx.now(asStepKey("now"));
										const orderStep = await hostCtx.step<number>(
											asStepKey("order"),
											"safe",
											() => allocateDeliveryOrder(hostCall.id),
											{ kind: "custom" },
										);
										if (orderStep.status === "completed") {
											order = orderStep.value;
										}
									});
								} catch (error) {
									if (isEngineControlError(error)) {
										fatalControlError ??= error;
										execController.abort(fatalControlError);
										return;
									}
									delivered = { ok: false, message: error instanceof Error ? error.message : String(error) };
								} finally {
									if (!execController.signal.aborted && !fatalControlError) {
										const resolvedOrder = order ?? (await allocateDeliveryOrder(hostCall.id));
										scheduleDelivery(resolvedOrder, nowMs, hostCall.id, delivered);
									}
								}
							})();
							pendingCalls.push(supervise(p));
						},
					});

					async function dispatchToolCall(hostCall: CodemodeHostCall, hostCtx: StepContext): Promise<CodemodeOutcome> {
						const targetTool = byName.get(hostCall.name) ?? byJsName.get(hostCall.name);
						if (!targetTool) {
							return { ok: false, message: `Unknown tool "${hostCall.name}"` };
						}
						const args = isPlainRecord(hostCall.args) ? hostCall.args : {};
						const result = await api.executeTool(targetTool.name, args, {
							caller: "codemode",
							signal: execController.signal,
							stepCtx: hostCtx,
							invocationKey: `cm:${call.callId}:h:${hostCall.id}:tool`,
							...(allowToolParking ? { allowParking: true } : {}),
							...(allowToolParking && deadline !== undefined ? { deadlineAt: deadline } : {}),
						});
						if (result.usage) {
							totalUsage = mergeUsage(totalUsage, result.usage);
						}
						if (nestedTruncatedDiagnostics.length < 5 && result.diagnostics?.some((d) => d.code === "truncated")) {
							nestedTruncatedDiagnostics.push({
								severity: "info",
								code: "nested_output_truncated",
								message: `Nested tool "${targetTool.name}" output was truncated.`,
							});
						}
						if (targetTool.structuredOutputSchema && result.structured !== undefined) {
							return { ok: true, value: result.structured };
						}
						if (result.isError) {
							const errText =
								result.output
									?.filter((b): b is { type: "text"; text: string } => b.type === "text")
									.map((b) => b.text)
									.join("\n") ||
								result.diagnostics?.map((d) => d.message).join("\n") ||
								"Tool failed";
							return { ok: false, message: errText };
						}
						if (result.structured !== undefined) {
							return { ok: true, value: result.structured };
						}
						const text =
							result.output
								?.filter((b): b is { type: "text"; text: string } => b.type === "text")
								.map((b) => b.text)
								.join("\n") ?? "";
						return { ok: true, value: text };
					}

					async function dispatchGlobalCall(
						hostCall: CodemodeHostCall,
						stepSignal: AbortSignal,
					): Promise<CodemodeGlobalOutcome> {
						if (hostCall.name === "searchTools") {
							const [query = "", opts = {}] = Array.isArray(hostCall.args) ? hostCall.args : [hostCall.args, {}];
							const searchOpts = isPlainRecord(opts) ? (opts as { limit?: number; namespace?: string }) : {};
							const nsFilter = searchOpts.namespace;
							const filtered = nsFilter
								? (() => {
										const nsFilterId = toCodemodeIdentifier(nsFilter);
										return scriptTools.filter(
											(t) =>
												t.namespace !== undefined &&
												(t.namespace.name === nsFilter || toCodemodeIdentifier(t.namespace.name) === nsFilterId),
										);
									})()
								: scriptTools;
							const matched = rankDocuments(
								String(query),
								filtered.map((t) => ({
									name: t.name,
									text: renderToolSample(declarationOf(t)),
									...(t.namespace
										? {
												namespaceText: [t.namespace.name, t.namespace.description, t.namespace.instructions]
													.filter(Boolean)
													.join(" "),
											}
										: {}),
								})),
								searchOpts.limit ?? 8,
							);
							return {
								ok: true,
								value: matched.map((name) => {
									const found = byName.get(name)!;
									return { name: found.name, jsName: toCodemodeIdentifier(found.name), description: found.description };
								}),
							};
						}

						if (hostCall.name === "describeTool") {
							const name = String(hostCall.args ?? "");
							const target = byName.get(name) ?? byJsName.get(name);
							if (!target) return { ok: false, message: `Unknown tool "${name}"` };
							return { ok: true, value: renderToolSample(declarationOf(target)) };
						}

						if (hostCall.name === "describeNamespace") {
							const nsName = String(hostCall.args ?? "");
							const ns = pinnedNamespaces.find(
								(candidate) =>
									candidate.name === nsName || toCodemodeIdentifier(candidate.name) === toCodemodeIdentifier(nsName),
							);
							if (!ns) return { ok: false, message: `Unknown namespace "${nsName}"` };
							return {
								ok: true,
								value: {
									name: ns.name,
									description: ns.description,
									...(ns.instructions !== undefined ? { instructions: ns.instructions } : {}),
									tools: scriptTools.filter((t) => t.namespace?.name === ns.name).map((t) => t.name),
								},
							};
						}

						if (modelConfig) {
							const modelOutcome = await dispatchCodemodeModelGlobal(hostCall, stepSignal, {
								api,
								...(modelConfig.defaultModel !== undefined ? { defaultModel: modelConfig.defaultModel } : {}),
								startedAt,
								isModelAllowed,
								gate: modelGate,
							});
							if (modelOutcome !== undefined) return modelOutcome;
						}

						const customGlobal = customGlobalByName.get(hostCall.name);
						if (customGlobal) {
							stepSignal.throwIfAborted();
							const val = await raceWithAbortSignal(
								Promise.resolve(customGlobal.execute(hostCall.args, api, stepSignal)),
								stepSignal,
							);
							return { ok: true, value: val };
						}

						return { ok: false, message: `Unknown global "${hostCall.name}"` };
					}

					let result;
					try {
						result = await run.result;
					} finally {
						signal.removeEventListener("abort", onParentAbort);
						cmCtx.suspendSignal?.removeEventListener("abort", onSuspend);
						const suspended = cmCtx.suspendSignal?.aborted === true;
						if (!execController.signal.aborted) {
							execController.abort(new Error("Codemode script finished"));
						}
						if (!suspended) {
							await Promise.allSettled([...pendingCalls, ...replayChecks]);
						}
					}
					if (cmCtx.suspendSignal?.aborted) {
						throw new RunSuspendedError(api.runId);
					}
					if (fatalControlError !== undefined) {
						throw fatalControlError;
					}
					if (signal.aborted) {
						throw abortError();
					}

					if (result.ok && (Object.keys(result.storeWrites.set).length > 0 || result.storeWrites.delete.length > 0)) {
						const forbiddenKeys = new Set(["__proto__", "constructor", "prototype"]);
						const storeStep = await cmCtx.step<JsonValue>(
							asStepKey(`cm:${call.callId}:store`),
							"safe",
							async () => {
								const latestSnap = await api.readSnapshot<JsonValue>(CODEMODE_STORE_SNAPSHOT_KIND);
								if (signal.aborted) throw abortError();
								const nextStore = readStoreObject(latestSnap?.value);
								for (const del of result.storeWrites.delete) {
									if (!forbiddenKeys.has(del)) delete nextStore[del];
								}
								for (const [k, v] of Object.entries(result.storeWrites.set)) {
									if (!forbiddenKeys.has(k)) nextStore[k] = v;
								}
								return nextStore as unknown as JsonValue;
							},
							{
								kind: "custom",
								commit: (val) => [
									{
										kind: "snapshot",
										streamId: api.streamId,
										snapshotKind: CODEMODE_STORE_SNAPSHOT_KIND,
										value: val,
									},
								],
							},
						);
						if (signal.aborted) {
							throw abortError();
						}
						if (storeStep.status !== "completed") {
							return {
								isError: true,
								output: [{ type: "text", text: `Failed to persist codemode store (${storeStep.status}).` }],
								diagnostics: [{ severity: "error", code: "store_failed", message: storeStep.status }],
							};
						}
					}

					const durationMs = Math.max(0, (api.now ? api.now() : Date.now()) - startedAt);
					return formatCodemodeResult(result, {
						callId: call.callId,
						api,
						stepCtx: cmCtx,
						signal,
						effectiveMaxOutputTokens,
						maxOutputLines: defaultMaxOutputLines,
						durationMs,
						generatedImageCount,
						totalUsage,
						nestedDiagnostics: nestedTruncatedDiagnostics,
					});
				});
			} catch (error) {
				if (canPersistResult && !isEngineControlError(error) && !api.stepCtx.signal.aborted) {
					await persistResult(
						{
							[thrownErrorKey]: toErrorMessage(error),
							...(signal.aborted ? { [thrownAbortedKey]: true } : {}),
						},
						false,
					);
				}
				throw error;
			}

			await persistResult(innerResult as unknown as JsonValue, true);
			return innerResult;
		},
	});
}

export function createCodemodeExtension(options: CodemodeExtensionOptions): Extension {
	const toolName = options.toolName ?? CODEMODE_TOOL_NAME;
	const inlineBudget = options.inlineBudget ?? DEFAULT_CODEMODE_INLINE_BUDGET;
	const codemodeTool = createCodemodeTool(options);

	return defineExtension({
		name: "codemode",
		sections: [
			section({
				key: "codemode",
				render(input) {
					if (!input.tools.some((t) => t.name === toolName)) return undefined;
					const scriptTools = filterCodemodeTools(
						input.registry.toolsForCaller("codemode", resolveCodemodeActiveTools(input.config), true),
						toolName,
						input.config.metadata,
					);
					return renderCodemodeSection(scriptTools, input.registry.extensions, inlineBudget);
				},
			}),
		],
		tools: [codemodeTool],
	});
}
