import type { Api, AssistantMessage, Message, Model, ModelThinkingLevel, Tool, ToolCall } from "@evu/ai";
import { calculateContextTokens } from "@evu/ai/utils/estimate";
import { toToolDeclaration } from "@evu/ai/utils/transcript";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@evu/core/context";
import type { JsonValue } from "@evu/core/json";
import {
	type AppendRange,
	asRequestId,
	asRunId,
	asStepKey,
	type CommitEffect,
	type EventDraft,
	ExpectedHeadMismatchError,
	type InboxId,
	type InboxRecord,
	type RunHandler,
	type RunId,
	type StepContext,
} from "@evu/engine";
import type { TelemetryContext } from "@evu/telemetry";
import { readAllowedTools } from "../extensions/builtin.ts";
import { createAssistantEvent } from "../history/entries.ts";
import {
	addUsageTotals,
	LIVE_PARTIAL_SNAPSHOT_KIND,
	normalizeNonNegativeMs,
	PROVIDER_SESSION_SNAPSHOT_KIND,
	readAgentConfig,
	readForegroundUsageTotals,
	USAGE_SNAPSHOT_KIND,
} from "../history/snapshots.ts";
import { recordAgentSpanEvent } from "../telemetry.ts";
import type {
	CompactionPolicy,
	CompactionSettings,
	ContextView,
	ExtensionSelector,
	FollowUpMode,
	LiveProgress,
	LiveToolProgress,
	ModelRef,
	SteeringMode,
	ToolExecutionMode,
	ToolRegistration,
	ToolReplayPolicy,
	TurnOutput,
} from "../types.ts";
import {
	COMPACTION_HANDLER,
	estimateViewContextTokens,
	resolveCompactionPolicy,
	selectCompactionCut,
} from "./compaction.ts";
import { readModelContext } from "./context.ts";
import {
	runAfterResponseHook,
	runAfterRunHook,
	runAfterToolsHook,
	runBeforeRequestHook,
	runOnYieldHook,
	type TurnHookContext,
} from "./hooks.ts";
import { MAX_DEFERRED_POLLS, runModelStep } from "./model-step.ts";
import { planSystemEntries, renderSections, replaySections } from "./prompt.ts";
import {
	AGENT_TURN_HANDLER,
	buildPlacementEffects,
	claimSubmissionForPlacement,
	type PlacedSubmissionInfo,
	readSubmissionRecord,
	type SubmissionInboxPayload,
	updateSubmissionState,
} from "./submissions.ts";
import { createToolExecutor, defaultToolReplay } from "./tool-runner.ts";
import {
	type AgentTurnDeps,
	type AgentTurnInput,
	errorMessage,
	executeToolWavesAndControls,
	headSeqOf,
	isEngineControlError,
	isSuspendOrLeaseError,
	RUN_CANCELLED,
	unwrapStep,
} from "./tool-waves.ts";

export type { AgentTurnDeps, AgentTurnInput };

const DEFAULT_STEERING_MODE: SteeringMode = "one-at-a-time";
const COMPACTION_NUM_KEYS = [
	"reserveTokens",
	"keepRecentTokens",
	"backgroundTokens",
	"backgroundThresholdRatio",
	"blockingThresholdRatio",
] as const;

function projectCompactionLeaf(
	raw: Omit<CompactionSettings, "modelOverrides">,
): Omit<CompactionSettings, "modelOverrides"> {
	const out: Record<string, unknown> = {};
	if (raw.enabled !== undefined) out.enabled = raw.enabled;
	for (const key of COMPACTION_NUM_KEYS) {
		const val = raw[key];
		if (val !== undefined && Number.isFinite(val)) out[key] = val;
	}
	return out as Omit<CompactionSettings, "modelOverrides">;
}

interface PinnedTurnInit {
	readonly maxSteps: number | null;
	readonly steeringMode: SteeringMode;
	readonly followUpMode: FollowUpMode;
	readonly extensions?: ExtensionSelector;
	readonly toolRoundTermination?: "all";
}

interface PinnedStepConfig {
	readonly modelRef?: ModelRef;
	readonly offeredNames: readonly string[];
	readonly thinkingLevel: ModelThinkingLevel;
	readonly maxRetries: number;
	readonly retryBaseMs: number;
	readonly retryEnabled: boolean;
	readonly maxAgentDelayMs: number;
	// Legacy preparation records can omit the poll limit.
	readonly maxDeferredPolls?: number | null;
	readonly toolExecution?: ToolExecutionMode;
	readonly defaultToolReplay?: ToolReplayPolicy;
	readonly extensions?: ExtensionSelector;
	readonly livePartialThrottleMs: number;
	readonly steeringMode: SteeringMode;
	readonly followUpMode: FollowUpMode;
	readonly policy: CompactionPolicy;
	readonly compactionSettings?: CompactionSettings;
	readonly hasBeforeRequest: boolean;
	readonly hasAfterResponse: boolean;
	readonly hasAfterTools: boolean;
	readonly hasOnYield: boolean;
	readonly hasBeforeTool: boolean;
	readonly hasAfterTool: boolean;
	readonly allowedCeiling?: readonly string[];
}

interface DrainStepResult {
	readonly effects: readonly CommitEffect[];
	readonly placedItems: readonly PlacedSubmissionInfo[];
	readonly count: number;
	readonly touched: number;
	readonly hasModelContent: boolean;
	readonly onlyWrites: boolean;
	readonly timestamp: number;
}

export function createAgentTurnHandler(deps: AgentTurnDeps): RunHandler<JsonValue, JsonValue> {
	return {
		name: AGENT_TURN_HANDLER,
		version: 1,
		async run(ctx: StepContext, rawInput: JsonValue): Promise<JsonValue> {
			const input = rawInput as unknown as AgentTurnInput;
			const streamId = input.streamId;
			const baseTelemetry =
				input.telemetryCarrier && deps.telemetry?.propagation
					? deps.telemetry.propagation.extract(input.telemetryCarrier)
					: (ctx.telemetry ?? deps.telemetry);

			const executeTurnBody = async (runSpan?: TelemetryContext): Promise<JsonValue> => {
				const resolvedEnv = deps.resolveEnv ? await deps.resolveEnv(streamId) : deps.env;
				const placedSubmissionIds = new Set<string>();
				let stepIndex = 0;
				let completedSteps = 0;
				let lastAssistant: AssistantMessage | undefined;
				let lastAssistantSeq: number | undefined;
				let yieldedAnswerSeq: number | undefined;
				let terminatedBy: string | undefined;
				let runStatus: "completed" | "failed" | "cancelled" = "completed";
				let runError: string | undefined;
				let engineControlError: unknown;
				let sessionId: string | undefined;
				let currentActiveTools: readonly string[] = [];
				let currentAllowedCeiling: ReadonlySet<string> | undefined;
				let currentHasBeforeTool = false;
				let currentHasAfterTool = false;
				const engineDefaultToolReplay = defaultToolReplay(deps.engine);
				let currentDefaultToolReplay: ToolReplayPolicy | undefined =
					deps.defaultConfig.defaultToolReplay ?? engineDefaultToolReplay;
				let currentExtensionSelection: ExtensionSelector | undefined = deps.defaultConfig.extensions;
				let currentTurnSpan: TelemetryContext | undefined = runSpan;
				const dynamicAddedTools = new Set<string>();
				const liveTools = new Map<string, LiveToolProgress>();

				const publishLiveProgress = async (progress: LiveProgress): Promise<void> => {
					const withTools: LiveProgress =
						liveTools.size > 0 && progress.tools === undefined
							? { ...progress, tools: [...liveTools.values()] }
							: progress;
					deps.streamSink.emit(streamId, {
						type: "live_update",
						payload: withTools as unknown as JsonValue,
					});
					try {
						const stream = await deps.engine.events.getStream(streamId);
						await deps.engine.events.putSnapshot(
							streamId,
							LIVE_PARTIAL_SNAPSHOT_KIND,
							headSeqOf(stream),
							withTools as unknown as JsonValue,
						);
					} catch {}
				};

				const clearLivePartialBestEffort = async (runFailure?: string) => {
					liveTools.clear();
					const cleared: LiveProgress = {
						active: false,
						...(runFailure !== undefined ? { runFailure } : {}),
					};
					deps.streamSink.emit(streamId, {
						type: "live_update",
						payload: cleared as unknown as JsonValue,
					});
					try {
						const stream = await deps.engine.events.getStream(streamId);
						await deps.engine.events.putSnapshot(
							streamId,
							LIVE_PARTIAL_SNAPSHOT_KIND,
							headSeqOf(stream),
							cleared as unknown as JsonValue,
						);
					} catch {}
				};

				const hookHost: TurnHookContext = {
					ctx,
					deps,
					streamId,
					resolvedEnv,
					getReader: () => deps.registry.reader(currentExtensionSelection),
				};
				const { executeSingleTool } = createToolExecutor(hookHost, () => ({
					activeTools: currentActiveTools,
					allowedCeiling: currentAllowedCeiling,
					hasBeforeTool: currentHasBeforeTool,
					hasAfterTool: currentHasAfterTool,
					...(currentDefaultToolReplay !== undefined ? { defaultToolReplay: currentDefaultToolReplay } : {}),
					...(currentTurnSpan !== undefined ? { telemetry: currentTurnSpan } : {}),
					onToolProgress: (entry) => {
						liveTools.set(entry.callId, entry);
						void publishLiveProgress({ active: true, step: stepIndex, tools: [...liveTools.values()] });
					},
				}));

				async function ensureProviderSession(): Promise<void> {
					const fallbackId = await ctx.uuid(asStepKey("provider_session:uuid"));
					const { value } = unwrapStep(
						await ctx.step<JsonValue>(
							asStepKey("provider_session"),
							"safe",
							async () => {
								const existing = await deps.engine.events.getSnapshot<JsonValue>(
									streamId,
									PROVIDER_SESSION_SNAPSHOT_KIND,
								);
								if (existing && typeof existing.value === "string") return existing.value;
								return fallbackId;
							},
							{
								kind: "custom",
								commit: (val) => [
									{
										kind: "snapshot",
										streamId,
										snapshotKind: PROVIDER_SESSION_SNAPSHOT_KIND,
										value: val,
									},
								],
							},
						),
					);
					sessionId = value as string;
					deps.trackProviderSession?.(sessionId);
				}

				async function drainInbox(
					tag: string,
					filter: (item: InboxRecord) => boolean,
					mode: "one-at-a-time" | "all",
				): Promise<{
					readonly placed: number;
					readonly touched: number;
					readonly hasModelContent: boolean;
					readonly onlyWrites: boolean;
				}> {
					let stepResult!: { readonly value: JsonValue; readonly appendRanges?: readonly AppendRange[] };
					for (let attempt = 0; ; attempt++) {
						try {
							const outcome = await ctx.step<JsonValue>(
								asStepKey(attempt === 0 ? `inbox:${tag}` : `inbox:${tag}:r${attempt}`),
								"safe",
								async (): Promise<JsonValue> => {
									const pending = await deps.engine.execution.listInbox("stream", streamId, "pending");
									const matching = pending.filter(filter);
									const ts = deps.now();
									if (matching.length === 0) {
										const empty: DrainStepResult = {
											effects: [],
											placedItems: [],
											count: 0,
											touched: 0,
											hasModelContent: false,
											onlyWrites: true,
											timestamp: ts,
										};
										return empty as unknown as JsonValue;
									}

									const abortedIds: InboxId[] = [];
									const staleIds: InboxId[] = [];
									const active: InboxRecord[] = [];
									let cachedHeadSeq: number | undefined;
									let runningHeadSeq: number | undefined;
									let activeAppends = 0;
									for (const item of matching) {
										const payload = item.payload as unknown as SubmissionInboxPayload;
										if (payload?.expectedHeadSeq !== undefined) {
											if (cachedHeadSeq === undefined) {
												cachedHeadSeq = headSeqOf(await deps.engine.events.getStream(streamId));
												runningHeadSeq = cachedHeadSeq + activeAppends;
											}
											if (payload.expectedHeadSeq !== runningHeadSeq) {
												staleIds.push(item.id);
												if (payload.submissionId) {
													await updateSubmissionState(deps.engine, payload.submissionId, {
														state: "unanswered",
														reason: "stale_head",
														updatedAt: ts,
													});
												}
												continue;
											}
										}
										if (payload?.submissionId) {
											const claimed = await claimSubmissionForPlacement(deps.engine, payload.submissionId, {
												state: "placed",
												runId: ctx.runId,
												inboxId: item.id,
												updatedAt: ts,
											});
											if (claimed === "aborted") {
												abortedIds.push(item.id);
												continue;
											}
										}
										active.push(item);
										if (item.kind !== "continue") {
											activeAppends++;
											if (runningHeadSeq !== undefined) {
												runningHeadSeq++;
											}
										}
										if (mode === "one-at-a-time" && item.kind !== "write") break;
									}

									const selected = active;
									const expectedAppendHead = selected.some(
										(item) => (item.payload as unknown as SubmissionInboxPayload)?.expectedHeadSeq !== undefined,
									)
										? cachedHeadSeq
										: undefined;
									const placement = await buildPlacementEffects(
										deps.engine,
										streamId,
										selected,
										ctx.runId,
										ts,
										expectedAppendHead,
									);
									const effects: CommitEffect[] = [...placement.effects];
									if (abortedIds.length > 0) {
										effects.push({ kind: "inbox.withdraw", ids: abortedIds, reason: "aborted" });
									}
									if (staleIds.length > 0) {
										effects.push({ kind: "inbox.withdraw", ids: staleIds, reason: "stale_head" });
									}
									const result: DrainStepResult = {
										effects,
										placedItems: placement.placedItems,
										count: selected.length,
										touched: selected.length + abortedIds.length + staleIds.length,
										hasModelContent: placement.hasModelContent,
										onlyWrites: selected.every((item) => item.kind === "write"),
										timestamp: ts,
									};
									return result as unknown as JsonValue;
								},
								{
									kind: "inbox",
									commit: (val) => [...(val as unknown as DrainStepResult).effects],
								},
							);
							if (outcome.status === "failed" && outcome.error.code === "precondition_failed" && attempt < 8) continue;
							stepResult = unwrapStep(outcome);
							break;
						} catch (error) {
							if (error instanceof ExpectedHeadMismatchError && attempt < 8) {
								continue;
							}
							throw error;
						}
					}
					const { value, appendRanges } = stepResult;

					const val = value as unknown as DrainStepResult;
					const baseSeq = appendRanges?.[0]?.firstSeq;
					for (const item of val.placedItems) {
						if (!item.isWrite) placedSubmissionIds.add(item.submissionId);
						const placedSeq =
							baseSeq !== undefined && item.eventOffset !== undefined ? baseSeq + item.eventOffset : undefined;
						await updateSubmissionState(deps.engine, item.submissionId, {
							state: item.isWrite ? "done" : "placed",
							runId: ctx.runId,
							inboxId: item.inboxId,
							...(placedSeq !== undefined ? { placedSeq } : {}),
							updatedAt: val.timestamp,
						});
					}
					if (val.count > 0) {
						recordAgentSpanEvent(runSpan, "submission", { "evu.count": val.count });
					}
					return {
						placed: val.count,
						touched: val.touched,
						hasModelContent: val.hasModelContent,
						onlyWrites: val.onlyWrites,
					};
				}

				try {
					await ensureProviderSession();

					const turnInit = unwrapStep(
						await ctx.step<JsonValue>(
							asStepKey("turn:init"),
							"safe",
							async (): Promise<JsonValue> => {
								const cfg = await readAgentConfig(deps.engine.events, streamId, deps.defaultConfig);
								const rawMaxSteps = cfg.maxStepsPerTurn;
								const maxSteps =
									rawMaxSteps === null || rawMaxSteps === Number.POSITIVE_INFINITY
										? null
										: rawMaxSteps !== undefined && Number.isFinite(rawMaxSteps)
											? Math.max(1, Math.floor(rawMaxSteps))
											: 64;
								const pinned: PinnedTurnInit = {
									maxSteps,
									steeringMode: cfg.steeringMode ?? DEFAULT_STEERING_MODE,
									followUpMode: cfg.followUpMode ?? "one-at-a-time",
									...(cfg.extensions !== undefined ? { extensions: cfg.extensions } : {}),
									toolRoundTermination: "all",
								};
								return pinned as unknown as JsonValue;
							},
							{ kind: "custom" },
						),
					).value as unknown as PinnedTurnInit;
					currentExtensionSelection = turnInit.extensions;
					const withinStepLimit = (idx: number): boolean => turnInit.maxSteps === null || idx < turnInit.maxSteps;

					let initialDrained = await drainInbox(
						"initial",
						(item) => item.state === "pending" && item.mode !== "followUp",
						turnInit.steeringMode,
					);
					if (!initialDrained.hasModelContent) {
						const followInitial = await drainInbox(
							"initial:followup",
							(item) => item.state === "pending",
							turnInit.followUpMode,
						);
						initialDrained = {
							placed: initialDrained.placed + followInitial.placed,
							touched: initialDrained.touched + followInitial.touched,
							hasModelContent: initialDrained.hasModelContent || followInitial.hasModelContent,
							onlyWrites: initialDrained.onlyWrites && followInitial.onlyWrites,
						};
					}

					let skipModelTurn = false;
					if (initialDrained.placed > 0 && initialDrained.onlyWrites) {
						skipModelTurn = true;
					} else if ((initialDrained.touched > 0 || input.fromInbox === true) && !initialDrained.hasModelContent) {
						const checkVal = unwrapStep(
							await ctx.step<JsonValue>(
								asStepKey("turn:check_content"),
								"safe",
								async () => {
									const v = await readModelContext(deps.engine.events, streamId);
									const last = v.messages.findLast((m) => m.role !== "system");
									return !last || (last.role === "assistant" && last.stopReason !== "toolUse");
								},
								{ kind: "custom" },
							),
						).value;
						if (checkVal === true) {
							skipModelTurn = true;
						}
					}

					let backgroundCompactionRunId: RunId | undefined;
					const refreshBackgroundCompaction = async (): Promise<void> => {
						if (backgroundCompactionRunId) {
							const bg = await deps.engine.execution.getRun(backgroundCompactionRunId);
							if (!bg || bg.state === "terminal") {
								backgroundCompactionRunId = undefined;
							}
						}
						if (!backgroundCompactionRunId) {
							try {
								const activeRuns = await deps.engine.execution.inspect();
								const found = activeRuns.find(
									(r) => r.streamId === streamId && r.handlerName === COMPACTION_HANDLER && r.state !== "terminal",
								);
								if (found) backgroundCompactionRunId = found.runId;
							} catch {}
						}
					};
					const cancelActiveBackgroundCompaction = async (stepKey: string): Promise<void> => {
						const cancelled = unwrapStep(
							await ctx.step<boolean>(
								asStepKey(stepKey),
								"safe",
								async (signal) => {
									await refreshBackgroundCompaction();
									if (!backgroundCompactionRunId) return false;
									const bgId = backgroundCompactionRunId;
									backgroundCompactionRunId = undefined;
									try {
										const bg = await deps.engine.execution.getRun(bgId);
										if (bg && bg.state !== "terminal") {
											await deps.engine.execution.cancel(bgId, "run_cancelled");
											await deps.engine.execution.waitForRun(bgId, signal);
										}
									} catch {}
									return true;
								},
								{ kind: "custom" },
							),
						).value;
						if (cancelled) backgroundCompactionRunId = undefined;
					};
					const backgroundThresholdFor = (mdl: Model<Api>, pol: CompactionPolicy): number =>
						pol.backgroundTokens !== undefined
							? Math.max(0, mdl.contextWindow - pol.reserveTokens - pol.backgroundTokens)
							: Math.floor(mdl.contextWindow * pol.backgroundThresholdRatio);

					for (; !skipModelTurn && withinStepLimit(stepIndex); stepIndex++) {
						if (ctx.signal.aborted) throw RUN_CANCELLED;

						const pinnedStep = unwrapStep(
							await ctx.step<JsonValue>(
								asStepKey(`step:${stepIndex}:prepare`),
								"safe",
								async (): Promise<JsonValue> => {
									const cfg = await readAgentConfig(deps.engine.events, streamId, deps.defaultConfig);
									const rdr = deps.registry.reader(cfg.extensions);
									const rawCeiling = readAllowedTools(cfg.metadata);
									const ceilingSet = rawCeiling ? new Set(rawCeiling) : undefined;
									const baseActive = cfg.modelTools
										? [...cfg.modelTools]
										: cfg.activeTools
											? [...cfg.activeTools]
											: undefined;
									const unlocked = cfg.unlockedTools ?? [];
									const mergedActive =
										baseActive || unlocked.length > 0 || dynamicAddedTools.size > 0
											? [
													...(baseActive ?? rdr.toolsForCaller("model", undefined, false).map((t) => t.name)),
													...unlocked,
													...dynamicAddedTools,
												]
											: undefined;
									const offered = rdr
										.toolsForCaller("model", mergedActive, false)
										.filter((t) => !ceilingSet || ceilingSet.has(t.name));
									const mdl = cfg.model ? deps.models.getModel(cfg.model.provider, cfg.model.modelId) : undefined;
									const rawMaxRetries = cfg.maxRetries ?? 3;
									const rawMaxDeferredPolls = cfg.maxDeferredPolls;
									const compactionSettings: CompactionSettings | undefined = cfg.compaction
										? {
												...projectCompactionLeaf(cfg.compaction),
												...(cfg.compaction.modelOverrides
													? {
															modelOverrides: Object.fromEntries(
																Object.entries(cfg.compaction.modelOverrides).map(([k, v]) => [
																	k,
																	projectCompactionLeaf(v),
																]),
															),
														}
													: {}),
											}
										: undefined;
									const pinned: PinnedStepConfig = {
										...(cfg.model ? { modelRef: cfg.model } : {}),
										offeredNames: offered.map((t) => t.name),
										thinkingLevel: cfg.thinkingLevel ?? "off",
										maxRetries: Number.isFinite(rawMaxRetries) ? Math.max(1, Math.floor(rawMaxRetries)) : 3,
										retryBaseMs: normalizeNonNegativeMs(cfg.retryBaseMs, 500),
										retryEnabled: cfg.retryEnabled !== false,
										maxAgentDelayMs: normalizeNonNegativeMs(cfg.maxAgentDelayMs, 30_000),
										maxDeferredPolls:
											rawMaxDeferredPolls === null
												? null
												: typeof rawMaxDeferredPolls === "number" &&
														Number.isFinite(rawMaxDeferredPolls) &&
														rawMaxDeferredPolls >= 0
													? Math.floor(rawMaxDeferredPolls)
													: MAX_DEFERRED_POLLS,
										...(cfg.toolExecution !== undefined ? { toolExecution: cfg.toolExecution } : {}),
										defaultToolReplay: cfg.defaultToolReplay ?? engineDefaultToolReplay,
										...(cfg.extensions !== undefined ? { extensions: cfg.extensions } : {}),
										livePartialThrottleMs: normalizeNonNegativeMs(cfg.livePartialThrottleMs, 150),
										steeringMode: cfg.steeringMode ?? DEFAULT_STEERING_MODE,
										followUpMode: cfg.followUpMode ?? "one-at-a-time",
										policy: resolveCompactionPolicy(mdl, deps.defaultConfig.compaction, cfg.compaction),
										...(compactionSettings !== undefined ? { compactionSettings } : {}),
										hasBeforeRequest: rdr.generationHooks.some((h) => h.beforeRequest !== undefined),
										hasAfterResponse: rdr.generationHooks.some((h) => h.afterResponse !== undefined),
										hasAfterTools: rdr.generationHooks.some((h) => h.afterTools !== undefined),
										hasOnYield: rdr.generationHooks.some((h) => h.onYield !== undefined),
										hasBeforeTool: rdr.toolHooks.some((h) => h.beforeTool !== undefined),
										hasAfterTool: rdr.toolHooks.some((h) => h.afterTool !== undefined),
										...(rawCeiling !== undefined ? { allowedCeiling: rawCeiling } : {}),
									};
									return pinned as unknown as JsonValue;
								},
								{ kind: "custom" },
							),
						).value as unknown as PinnedStepConfig;

						const config = await readAgentConfig(deps.engine.events, streamId, deps.defaultConfig);
						const allowedCeiling =
							pinnedStep.allowedCeiling !== undefined ? new Set(pinnedStep.allowedCeiling) : undefined;
						currentAllowedCeiling = allowedCeiling;
						const modelRef = pinnedStep.modelRef;
						const model: Model<Api> | undefined = modelRef
							? deps.models.getModel(modelRef.provider, modelRef.modelId)
							: undefined;
						if (!model) {
							throw new Error(
								modelRef
									? `Model "${modelRef.provider}/${modelRef.modelId}" is not registered.`
									: "No model configured for conversation.",
							);
						}

						currentExtensionSelection = pinnedStep.extensions;
						currentDefaultToolReplay = pinnedStep.defaultToolReplay;
						const reader = deps.registry.reader(currentExtensionSelection);
						currentHasBeforeTool = pinnedStep.hasBeforeTool;
						currentHasAfterTool = pinnedStep.hasAfterTool;
						const offeredRegs: ToolRegistration[] = [];
						for (const name of pinnedStep.offeredNames) {
							const reg = reader.getTool(name);
							if (reg) offeredRegs.push(reg);
						}
						const offeredSet = new Set(offeredRegs.map((t) => t.name));
						currentActiveTools = offeredRegs.map((t) => t.name);
						const explicitDeferred = config.deferredTools ? new Set(config.deferredTools) : undefined;
						const deferredRegs = reader.tools.filter(
							(t) =>
								t.callers.includes("model") &&
								!offeredSet.has(t.name) &&
								(!allowedCeiling || allowedCeiling.has(t.name)) &&
								(explicitDeferred ? explicitDeferred.has(t.name) : t.deferred),
						);
						const offeredDecls: Tool[] = offeredRegs.map((t) => ({
							...toToolDeclaration({ name: t.name, description: t.description, parameters: t.parameters }),
							...(t.constrainedSampling !== undefined ? { constrainedSampling: t.constrainedSampling } : {}),
						}));

						let view = await readModelContext(deps.engine.events, streamId);
						const syncSystemEntries = async (syncKey: string, currentView: ContextView): Promise<ContextView> => {
							unwrapStep(
								await ctx.step<JsonValue>(
									asStepKey(syncKey),
									"safe",
									async (signal) => {
										const shown = replaySections(currentView.messages);
										const allSections = [
											...(config.systemPrompt
												? [{ key: "system", tag: false, priority: -1000, render: () => config.systemPrompt }]
												: []),
											...reader.sections,
										].sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
										const desired = await renderSections(
											allSections,
											reader.sectionWrappers,
											{
												streamId,
												config,
												model,
												view: currentView,
												tools: offeredRegs,
												deferredTools: deferredRegs,
												registry: reader,
												...(resolvedEnv !== undefined ? { env: resolvedEnv } : {}),
												shown,
											},
											shown,
											(error, sec) => {
												deps.telemetryMetrics?.reports.add(1, { "evu.report_type": "section_error" });
												recordAgentSpanEvent(runSpan, "report", { "evu.report_type": "section_error" });
												deps.onReport?.({ type: "section_error", error, detail: sec.key });
											},
											withAbortSignal(signal, BACKGROUND_CONTEXT),
										);
										const ts = deps.now();
										const drafts = planSystemEntries(currentView, desired, offeredDecls, ts);
										return drafts as unknown as JsonValue;
									},
									{
										kind: "custom",
										commit: (val) => {
											const drafts = val as unknown as EventDraft[];
											return drafts.length > 0 ? [{ kind: "append", streamId, events: drafts }] : [];
										},
									},
								),
							);
							return readModelContext(deps.engine.events, streamId);
						};

						view = await syncSystemEntries(`step:${stepIndex}:system`, view);

						const policy = pinnedStep.policy;
						const compactAction = unwrapStep(
							await ctx.step<JsonValue>(
								asStepKey(`step:${stepIndex}:compact_check`),
								"safe",
								async () => {
									await refreshBackgroundCompaction();
									if (!policy.enabled || model.contextWindow <= 0 || view.entries.length < 2) {
										return "none";
									}
									if (!selectCompactionCut(view, policy.keepRecentTokens)) {
										return "none";
									}
									const est = estimateViewContextTokens(view);
									const blockingAt = Math.floor(model.contextWindow * policy.blockingThresholdRatio);
									const backgroundAt = backgroundThresholdFor(model, policy);
									if (est >= blockingAt) return "blocking";
									if (est >= backgroundAt && !backgroundCompactionRunId) return "background";
									return "none";
								},
								{ kind: "custom" },
							),
						).value;
						if (compactAction === "blocking") {
							await publishLiveProgress({
								active: true,
								step: stepIndex,
								compaction: { active: true, reason: "threshold" },
							});
							await cancelActiveBackgroundCompaction(`step:${stepIndex}:cancel_bg_compact:blocking`);
							const child = await ctx.spawnChild(
								asStepKey(`step:${stepIndex}:compact_blocking`),
								COMPACTION_HANDLER,
								{ streamId, reason: "threshold" },
								{ streamId, isBackground: false },
							);
							const compactOutcome = await child.join();
							if (compactOutcome.status === "cancelled") throw RUN_CANCELLED;
							if (compactOutcome.status === "failed") {
								await publishLiveProgress({
									active: false,
									step: stepIndex,
									compaction: { active: false, reason: "threshold", error: compactOutcome.error.message },
								});
								throw new Error(`Blocking compaction failed: ${compactOutcome.error.message}`);
							}
							view = await readModelContext(deps.engine.events, streamId);
							view = await syncSystemEntries(`step:${stepIndex}:system:post_compact`, view);
						} else if (compactAction === "background") {
							const child = await ctx.spawnChild(
								asStepKey(`step:${stepIndex}:compact_bg`),
								COMPACTION_HANDLER,
								{ streamId, reason: "threshold" },
								{ streamId, isBackground: true },
							);
							backgroundCompactionRunId = child.runId;
						}

						let requestMessages: readonly Message[] = view.messages;
						let requestTools: readonly Tool[] = offeredDecls;
						let toolsOverridden = false;
						let requestModel: Model<Api> = model;
						let thinkingLevel: ModelThinkingLevel = pinnedStep.thinkingLevel;

						const updatedBeforeReq = await runBeforeRequestHook(
							hookHost,
							pinnedStep.hasBeforeRequest,
							`step:${stepIndex}:before_request`,
							stepIndex,
							{
								messages: requestMessages,
								tools: requestTools,
								toolsOverridden,
								model: requestModel,
								thinkingLevel,
								view,
							},
						);
						requestMessages = updatedBeforeReq.messages;
						requestTools = updatedBeforeReq.tools;
						toolsOverridden = updatedBeforeReq.toolsOverridden;
						requestModel = updatedBeforeReq.model;
						thinkingLevel = updatedBeforeReq.thinkingLevel;
						view = updatedBeforeReq.view;

						const runTurnStepWork = async (turnSpan?: TelemetryContext) => {
							const stepStartMs = deps.now();
							const prevSpan = currentTurnSpan;
							currentTurnSpan = turnSpan ?? runSpan;
							try {
								const modelStepResult = await runModelStep({
									host: hookHost,
									...(currentTurnSpan !== undefined ? { turnTelemetry: currentTurnSpan } : {}),
									stepIndex,
									config,
									pinnedCompaction: pinnedStep.compactionSettings,
									sessionId,
									baseModel: model,
									baseThinkingLevel: pinnedStep.thinkingLevel,
									offeredDecls,
									hasBeforeRequest: pinnedStep.hasBeforeRequest,
									maxRetries: pinnedStep.retryEnabled ? pinnedStep.maxRetries : 1,
									retryBaseMs: pinnedStep.retryBaseMs,
									maxAgentDelayMs: pinnedStep.maxAgentDelayMs,
									...(pinnedStep.maxDeferredPolls !== undefined
										? { maxDeferredPolls: pinnedStep.maxDeferredPolls }
										: {}),
									livePartialThrottleMs: pinnedStep.livePartialThrottleMs,
									initialMessages: requestMessages,
									initialTools: requestTools,
									initialToolsOverridden: toolsOverridden,
									initialModel: requestModel,
									initialThinkingLevel: thinkingLevel,
									initialView: view,
									publishLiveProgress,
									clearLivePartialBestEffort,
									cancelActiveBackgroundCompaction,
									syncSystemEntries,
								});
								return modelStepResult;
							} finally {
								currentTurnSpan = prevSpan;
								deps.telemetryMetrics?.phaseDuration.record(Math.max(0, deps.now() - stepStartMs), {
									"evu.phase": "turn",
								});
							}
						};
						const modelStepResult = runSpan
							? await runSpan.startSpan(
									{ name: "evu.agent.turn", attributes: { "evu.stream_id": streamId, "evu.step": stepIndex } },
									(span) => runTurnStepWork(span),
								)
							: await runTurnStepWork(undefined);
						const assistantMessage = modelStepResult.assistantMessage;
						const providerToolNames = modelStepResult.providerToolNames;
						requestTools = modelStepResult.requestTools;
						requestModel = modelStepResult.requestModel;
						view = modelStepResult.view;

						const executableToolNames =
							providerToolNames !== undefined
								? new Set(providerToolNames.filter((name) => !allowedCeiling || allowedCeiling.has(name)))
								: new Set(requestTools.map((t) => t.name));
						currentActiveTools = [...executableToolNames];

						const committedAssistant = assistantMessage;
						const commitAssistant = await ctx.step<JsonValue>(
							asStepKey(`step:${stepIndex}:commit_assistant`),
							"safe",
							async () => {
								const currentUsage = await readForegroundUsageTotals(deps.engine.events, streamId);
								const nextUsage = addUsageTotals(currentUsage, committedAssistant.usage, {
									modelKey: `${requestModel.provider}/${requestModel.id}`,
								});
								return {
									message: committedAssistant as unknown as JsonValue,
									usage: nextUsage as unknown as JsonValue,
								};
							},
							{
								kind: "custom",
								commit: (val) => {
									const data = val as { readonly message: JsonValue; readonly usage: JsonValue };
									return [
										{
											kind: "append",
											streamId,
											events: [createAssistantEvent(data.message as unknown as AssistantMessage, stepIndex, ctx.runId)],
										},
										{
											kind: "snapshot",
											streamId,
											snapshotKind: USAGE_SNAPSHOT_KIND,
											value: data.usage,
										},
										{
											kind: "snapshot",
											streamId,
											snapshotKind: LIVE_PARTIAL_SNAPSHOT_KIND,
											value: { active: false },
										},
									];
								},
							},
						);
						if (commitAssistant.status !== "completed") {
							await clearLivePartialBestEffort();
						}
						const committedAssistantStep = unwrapStep(commitAssistant);

						completedSteps++;
						lastAssistant = committedAssistant;
						lastAssistantSeq = committedAssistantStep.appendRanges?.[0]?.lastSeq;

						if (committedAssistant.stopReason === "error") {
							runStatus = "failed";
							runError = committedAssistant.errorMessage ?? "Model returned error";
							break;
						}
						if (committedAssistant.stopReason === "aborted") {
							throw RUN_CANCELLED;
						}

						const toolCalls =
							committedAssistant.stopReason === "toolUse"
								? committedAssistant.content.filter((block): block is ToolCall => block.type === "toolCall")
								: [];

						if (pinnedStep.hasAfterResponse) {
							const term = await runAfterResponseHook(hookHost, stepIndex, committedAssistant, toolCalls);
							if (term !== undefined) {
								terminatedBy = term;
								break;
							}
						}

						if (toolCalls.length > 0) {
							const waveExec = await executeToolWavesAndControls({
								ctx,
								deps,
								reader,
								streamId,
								stepIndex,
								toolCalls,
								toolExecution: pinnedStep.toolExecution,
								cwd: config.cwd ?? resolvedEnv?.cwd,
								executableToolNames,
								allowedCeiling,
								dynamicAddedTools,
								executeSingleTool,
								cancelActiveBackgroundCompaction,
							});
							let controlTerminate = waveExec.controlTerminate;
							if (
								turnInit.toolRoundTermination === "all" &&
								waveExec.allToolResults.some(({ result }) => !result.control?.terminate)
							) {
								controlTerminate = undefined;
							}

							if (pinnedStep.hasAfterTools) {
								const afterTerm = await runAfterToolsHook(hookHost, stepIndex, toolCalls, waveExec.allToolResults);
								if (afterTerm !== undefined) {
									controlTerminate = afterTerm;
								}
							}

							if (controlTerminate) {
								terminatedBy = controlTerminate;
								break;
							}

							if (withinStepLimit(stepIndex + 1)) {
								await drainInbox(
									`step:${stepIndex}:steer`,
									(item) => item.state === "pending" && item.mode === "steer",
									pinnedStep.steeringMode,
								);
							}
							continue;
						}

						const settlePlacedSubmissions = async (ids: readonly string[]) => {
							const doneAt = deps.now();
							for (const subId of ids) {
								placedSubmissionIds.delete(subId);
								try {
									await updateSubmissionState(deps.engine, subId, {
										state: "done",
										answerSeq: lastAssistantSeq,
										updatedAt: doneAt,
									});
								} catch {}
							}
						};

						if (withinStepLimit(stepIndex + 1)) {
							const previouslyPlaced = [...placedSubmissionIds];
							const steerDrained = await drainInbox(
								`step:${stepIndex}:steer_yield`,
								(item) => item.state === "pending" && item.mode === "steer",
								pinnedStep.steeringMode,
							);
							if (steerDrained.hasModelContent) {
								await settlePlacedSubmissions(previouslyPlaced);
								continue;
							}
						}

						yieldedAnswerSeq = lastAssistantSeq;
						let yieldContinue = false;
						if (pinnedStep.hasOnYield) {
							yieldContinue = await runOnYieldHook(hookHost, stepIndex, committedAssistant, lastAssistantSeq!);
						}
						if (yieldContinue) {
							yieldedAnswerSeq = undefined;
							continue;
						}

						if (withinStepLimit(stepIndex + 1)) {
							const previouslyPlaced = [...placedSubmissionIds];
							const followDrained = await drainInbox(
								`step:${stepIndex}:followup`,
								(item) => item.state === "pending",
								pinnedStep.followUpMode,
							);
							if (followDrained.hasModelContent) {
								await settlePlacedSubmissions(previouslyPlaced);
								yieldedAnswerSeq = undefined;
								continue;
							}
						}

						const shouldCompactPost = unwrapStep(
							await ctx.step<JsonValue>(
								asStepKey(`step:${stepIndex}:compact_post_check`),
								"safe",
								async () => {
									await refreshBackgroundCompaction();
									const postPolicy =
										requestModel === model
											? policy
											: resolveCompactionPolicy(
													requestModel,
													deps.defaultConfig.compaction,
													pinnedStep.compactionSettings,
												);
									const usageTokens = calculateContextTokens(committedAssistant.usage);
									if (
										!postPolicy.enabled ||
										requestModel.contextWindow <= 0 ||
										usageTokens < backgroundThresholdFor(requestModel, postPolicy) ||
										backgroundCompactionRunId !== undefined
									) {
										return false;
									}
									const postView = await readModelContext(deps.engine.events, streamId);
									return selectCompactionCut(postView, postPolicy.keepRecentTokens) !== undefined;
								},
								{ kind: "custom" },
							),
						).value;
						if (shouldCompactPost === true) {
							const bg = await ctx.spawnChild(
								asStepKey(`step:${stepIndex}:compact_post`),
								COMPACTION_HANDLER,
								{ streamId, reason: "threshold" },
								{ streamId, isBackground: true },
							);
							backgroundCompactionRunId = bg.runId;
						}

						break;
					}

					if (
						!skipModelTurn &&
						runStatus === "completed" &&
						terminatedBy === undefined &&
						turnInit.maxSteps !== null &&
						stepIndex >= turnInit.maxSteps
					) {
						runStatus = "failed";
						runError = "turn_limit";
					}
				} catch (error) {
					if (isEngineControlError(error)) {
						engineControlError = error;
						if (!isSuspendOrLeaseError(error)) {
							runStatus = "failed";
							runError = errorMessage(error);
						}
						throw error;
					}
					if (error === RUN_CANCELLED || ctx.signal.aborted) {
						runStatus = "cancelled";
					} else {
						runStatus = "failed";
						runError = errorMessage(error);
					}
				} finally {
					if (!isSuspendOrLeaseError(engineControlError)) {
						let startContinuation = false;
						try {
							if (runStatus !== "completed") {
								await clearLivePartialBestEffort(runStatus === "failed" ? runError : undefined);
							} else if (liveTools.size > 0) {
								await clearLivePartialBestEffort();
							}
							await runAfterRunHook(hookHost, {
								runStatus,
								lastAssistant,
								lastAssistantSeq,
								runError,
								engineControlError,
							});

							const settledAt = deps.now();
							const answerPreserved = runStatus === "cancelled" && yieldedAnswerSeq !== undefined;
							const terminalState = runStatus === "completed" || answerPreserved ? "done" : "unanswered";
							for (const subId of placedSubmissionIds) {
								try {
									await updateSubmissionState(deps.engine, subId, {
										state: terminalState,
										...(terminalState === "done" && lastAssistantSeq !== undefined
											? { answerSeq: lastAssistantSeq }
											: {}),
										...(terminalState === "done" ? {} : runError ? { reason: runError } : { reason: "aborted" }),
										updatedAt: settledAt,
									});
								} catch {}
							}

							let remaining: readonly InboxRecord[] = [];
							try {
								remaining = await deps.engine.execution.listInbox("stream", streamId, "pending");
							} catch {}
							const toWithdraw: InboxId[] = [];
							let shouldContinueAfterFailure = false;
							let shouldContinueAfterComplete = false;
							for (const item of remaining) {
								const payload = item.payload as unknown as SubmissionInboxPayload;
								const subId = payload?.submissionId;
								let subState: string | undefined;
								if (subId) {
									try {
										subState = (await readSubmissionRecord(deps.engine, subId))?.record.state;
									} catch {}
								}
								if (subState === "unanswered") {
									toWithdraw.push(item.id);
									continue;
								}
								if (runStatus === "cancelled") {
									if ((item.policy.onAbort ?? "withdraw") === "withdraw") {
										toWithdraw.push(item.id);
										if (subId) {
											try {
												await updateSubmissionState(deps.engine, subId, {
													state: "unanswered",
													reason: "aborted",
													updatedAt: settledAt,
												});
											} catch {}
										}
									}
								} else if (runStatus === "failed") {
									const failPolicy = item.policy.afterFailedRun ?? "keep";
									if (failPolicy === "withdraw") {
										toWithdraw.push(item.id);
										if (subId) {
											try {
												await updateSubmissionState(deps.engine, subId, {
													state: "unanswered",
													reason: "failed_run",
													updatedAt: settledAt,
												});
											} catch {}
										}
									} else if (failPolicy === "continue") {
										shouldContinueAfterFailure = true;
									}
								} else {
									shouldContinueAfterComplete = true;
								}
							}
							if (toWithdraw.length > 0) {
								if (!ctx.signal.aborted && !engineControlError) {
									try {
										await ctx.step<JsonValue>(
											asStepKey("inbox:cleanup"),
											"safe",
											async () => toWithdraw as unknown as JsonValue,
											{
												kind: "inbox",
												commit: (val) => [{ kind: "inbox.withdraw", ids: val as InboxId[], reason: runStatus }],
											},
										);
									} catch (error) {
										if (isEngineControlError(error)) throw error;
									}
								} else {
									try {
										await deps.engine.execution.withdrawInbox?.(toWithdraw, runStatus);
									} catch {}
								}
							}
							startContinuation = (shouldContinueAfterFailure && runStatus === "failed") || shouldContinueAfterComplete;
						} finally {
							deps.streamSink.emit(streamId, { type: "turn_done" });
						}
						if (startContinuation) {
							try {
								const stream = await deps.engine.events.getStream(streamId);
								await deps.engine.execution.startRun({
									streamId,
									runId: asRunId(`run:${streamId}:continue:${ctx.runId}`),
									requestId: asRequestId(`continue:${ctx.runId}`),
									handler: AGENT_TURN_HANDLER,
									input: { streamId, fromInbox: true },
									pinned: { streamId },
									startSeq: headSeqOf(stream),
								});
							} catch {}
						}
					}
				}

				if (runStatus === "cancelled") {
					throw ctx.signal.reason ?? new Error("Run cancelled");
				}
				if (runStatus === "failed") {
					throw new Error(runError || "Agent turn failed");
				}

				const output: TurnOutput = {
					...(lastAssistantSeq !== undefined ? { lastAssistantSeq } : {}),
					...(lastAssistant ? { stopReason: lastAssistant.stopReason } : {}),
					...(terminatedBy ? { terminatedBy } : {}),
					steps: completedSteps,
				};
				return output as unknown as JsonValue;
			};

			deps.telemetryMetrics?.activeRuns.add(1);
			try {
				if (baseTelemetry) {
					return await baseTelemetry.startSpan(
						{
							name: "evu.agent.run",
							attributes: { "evu.stream_id": streamId, "evu.run_id": ctx.runId },
						},
						(span) => executeTurnBody(span),
					);
				}
				return await executeTurnBody(undefined);
			} finally {
				deps.telemetryMetrics?.activeRuns.add(-1);
			}
		},
	};
}
