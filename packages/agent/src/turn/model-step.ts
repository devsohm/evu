import type { Api, AssistantMessage, Message, Model, ModelThinkingLevel, SimpleStreamOptions, Tool } from "@evu/ai";
import { isContextOverflow } from "@evu/ai/utils/overflow";
import { isRetryableAssistantError, retryDelayMs } from "@evu/ai/utils/retry";
import { StreamingJsonParser } from "@evu/ai/utils/streaming-json";
import type { JsonValue } from "@evu/core/json";
import { asStepKey } from "@evu/engine";
import type { TelemetryContext, TelemetrySpan } from "@evu/telemetry";
import { createAssistantEvent } from "../history/entries.ts";
import {
	addUsageTotals,
	DEFERRED_REQUEST_SNAPSHOT_KIND,
	LIVE_PARTIAL_SNAPSHOT_KIND,
	readForegroundUsageTotals,
	USAGE_SNAPSHOT_KIND,
} from "../history/snapshots.ts";
import type {
	AgentConfig,
	BeforeProviderRequestDecision,
	CompactionSettings,
	ContextView,
	LiveProgress,
} from "../types.ts";
import { COMPACTION_HANDLER, resolveCompactionPolicy } from "./compaction.ts";
import { readModelContext } from "./context.ts";
import { createTurnHookApi, runBeforeRequestHook, type TurnHookContext } from "./hooks.ts";
import { headSeqOf, isPlainObject, RUN_CANCELLED } from "./tool-waves.ts";

export const MAX_DEFERRED_POLLS = 120;
const MIN_DEFERRED_POLL_MS = 100;

export interface RunModelStepParams {
	readonly host: TurnHookContext;
	readonly turnTelemetry?: TelemetryContext;
	readonly stepIndex: number;
	readonly config: AgentConfig;
	readonly pinnedCompaction?: CompactionSettings;
	readonly sessionId: string | undefined;
	readonly baseModel: Model<Api>;
	readonly baseThinkingLevel: ModelThinkingLevel;
	readonly offeredDecls: readonly Tool[];
	readonly hasBeforeRequest: boolean;
	readonly maxRetries: number;
	readonly retryBaseMs: number;
	readonly maxAgentDelayMs: number;
	readonly maxDeferredPolls?: number | null;
	readonly livePartialThrottleMs: number;
	readonly initialMessages: readonly Message[];
	readonly initialTools: readonly Tool[];
	readonly initialToolsOverridden: boolean;
	readonly initialModel: Model<Api>;
	readonly initialThinkingLevel: ModelThinkingLevel;
	readonly initialView: ContextView;
	readonly publishLiveProgress: (progress: LiveProgress) => Promise<void>;
	readonly clearLivePartialBestEffort: () => Promise<void>;
	readonly cancelActiveBackgroundCompaction: (stepKey: string) => Promise<void>;
	readonly syncSystemEntries: (syncKey: string, currentView: ContextView) => Promise<ContextView>;
}

function applyToolOverrideToMessages(messages: readonly Message[], tools: readonly Tool[]): Message[] {
	const next: Message[] = [];
	let attached = false;
	for (const message of messages) {
		if (message.role !== "system") {
			next.push(message);
			continue;
		}
		const { toolsAdded: _a, toolsRemoved: _r, ...rest } = message;
		if (!attached && tools.length > 0) {
			next.push({ ...rest, toolsAdded: [...tools] });
			attached = true;
		} else {
			next.push(rest);
		}
	}
	if (!attached && tools.length > 0) {
		next.unshift({ role: "system", content: "", toolsAdded: [...tools], timestamp: 0 });
	}
	return next;
}

export interface RunModelStepResult {
	readonly assistantMessage: AssistantMessage;
	readonly providerToolNames: readonly string[] | undefined;
	readonly requestTools: readonly Tool[];
	readonly requestModel: Model<Api>;
	readonly view: ContextView;
}

export async function runModelStep(params: RunModelStepParams): Promise<RunModelStepResult> {
	const {
		host,
		stepIndex,
		config,
		sessionId,
		baseModel,
		baseThinkingLevel,
		offeredDecls,
		hasBeforeRequest,
		maxRetries,
		retryBaseMs,
		maxAgentDelayMs,
		livePartialThrottleMs,
		publishLiveProgress,
		clearLivePartialBestEffort,
		cancelActiveBackgroundCompaction,
		syncSystemEntries,
	} = params;
	const { ctx, deps, streamId } = host;
	const activeTelemetry = params.turnTelemetry ?? ctx.telemetry ?? deps.telemetry;

	let view = params.initialView;
	let requestMessages = params.initialMessages;
	let requestTools = params.initialTools;
	let toolsOverridden = params.initialToolsOverridden;
	let requestModel = params.initialModel;
	let thinkingLevel = params.initialThinkingLevel;

	let assistantMessage!: AssistantMessage;
	let providerToolNames: readonly string[] | undefined;
	let overflowRetried = false;
	let callSeq = 0;

	const commitAbortedPartial = async (partial: AssistantMessage | undefined): Promise<void> => {
		if (!partial) return;
		const hasContent = partial.content.length > 0;
		const hasUsage = partial.usage && partial.usage.totalTokens > 0;
		if (!hasContent && !hasUsage) return;
		const abortedMessage: AssistantMessage = {
			...partial,
			stopReason: "aborted",
			...(partial.thinkingLevel === undefined && thinkingLevel !== "off" ? { thinkingLevel } : {}),
		};
		try {
			const res = await deps.engine.events.append(
				streamId,
				[createAssistantEvent(abortedMessage, stepIndex, ctx.runId)],
				{
					idempotency: {
						runId: ctx.runId,
						stepKey: asStepKey(`step:${stepIndex}:aborted_partial`),
						effectIdx: 0,
					},
				},
			);
			deps.onEventsAppended?.(streamId, res.firstSeq, res.lastSeq);
			if (hasUsage) {
				const currentUsage = await readForegroundUsageTotals(deps.engine.events, streamId);
				const nextUsage = addUsageTotals(currentUsage, abortedMessage.usage, {
					modelKey: `${requestModel.provider}/${requestModel.id}`,
				});
				await deps.engine.events.putSnapshot(
					streamId,
					USAGE_SNAPSHOT_KIND,
					res.lastSeq,
					nextUsage as unknown as JsonValue,
				);
			}
			await deps.engine.events.putSnapshot(streamId, LIVE_PARTIAL_SNAPSHOT_KIND, res.lastSeq, { active: false });
		} catch {}
	};

	for (let attempt = 1; attempt <= maxRetries; attempt++) {
		const seqId = callSeq++;
		let latestPartial: AssistantMessage | undefined;
		const modelStepOutcome = await ctx.step<JsonValue>(
			asStepKey(`step:${stepIndex}:model:${seqId}`),
			"safe",
			async (signal) => {
				const modelStartMs = deps.now();
				const executeModelCall = async (span?: TelemetrySpan): Promise<JsonValue> => {
					let providerOptions: SimpleStreamOptions = {
						...(config.streamOptions ?? {}),
						...(thinkingLevel !== "off" ? { reasoning: thinkingLevel } : {}),
						sessionId,
						...(span !== undefined ? { telemetry: span } : {}),
						signal,
					};
					const payloadHooks: NonNullable<SimpleStreamOptions["onPayload"]>[] = [];
					if (providerOptions.onPayload) {
						payloadHooks.push(providerOptions.onPayload);
					}
					let providerMessages = requestMessages;
					let providerTools = requestTools;
					let providerToolsOverridden = toolsOverridden;
					let providerToolsChanged = false;

					const hookApi = createTurnHookApi(host, `step:${stepIndex}:before_provider:${seqId}`);
					for (const h of host.getReader().generationHooks) {
						if (!h.beforeProviderRequest) continue;
						const dec: BeforeProviderRequestDecision | undefined = await h.beforeProviderRequest(
							{
								model: requestModel,
								messages: providerMessages,
								tools: providerTools,
								options: providerOptions,
							},
							hookApi,
							signal,
						);
						if (!dec) continue;
						if (dec.options) {
							const { onPayload: nextOnPayload, ...restOpts } = dec.options;
							if (nextOnPayload) payloadHooks.push(nextOnPayload);
							providerOptions = { ...providerOptions, ...restOpts, signal };
						}
						if (dec.messages) providerMessages = dec.messages;
						if (dec.tools) {
							providerTools = dec.tools;
							providerToolsOverridden = true;
							providerToolsChanged = true;
						}
					}
					if (payloadHooks.length > 0) {
						providerOptions = {
							...providerOptions,
							async onPayload(payload, mdl) {
								let current = payload;
								for (const fn of payloadHooks) {
									const updated = await fn(current, mdl);
									if (updated !== undefined) current = updated;
								}
								return current;
							},
						};
					}

					const eventStream = deps.models.streamSimple(
						requestModel,
						{
							messages: providerToolsOverridden
								? applyToolOverrideToMessages(providerMessages, providerTools)
								: [...providerMessages],
						},
						providerOptions,
					);

					let lastPartialWrite = -Infinity;
					let wroteLivePartial = false;
					let completedNormally = false;
					const toolCallParsers = new Map<
						number,
						{ readonly parser: StreamingJsonParser; callId: string; name?: string }
					>();
					try {
						for await (const ev of eventStream) {
							if (ev.type === "text_delta") {
								deps.streamSink.emit(streamId, { type: "text_delta", text: ev.delta });
							} else if (ev.type === "thinking_delta") {
								deps.streamSink.emit(streamId, { type: "thinking_delta", text: ev.delta });
							} else if (ev.type === "toolcall_start") {
								const block = ev.partial?.content[ev.contentIndex];
								const callId = block?.type === "toolCall" ? block.id : `call_${ev.contentIndex}`;
								const name = block?.type === "toolCall" ? block.name : undefined;
								toolCallParsers.set(ev.contentIndex, {
									parser: new StreamingJsonParser(),
									callId,
									...(name ? { name } : {}),
								});
							} else if (ev.type === "toolcall_delta") {
								let tracked = toolCallParsers.get(ev.contentIndex);
								if (!tracked) {
									const block = ev.partial?.content[ev.contentIndex];
									const callId = block?.type === "toolCall" ? block.id : `call_${ev.contentIndex}`;
									const name = block?.type === "toolCall" ? block.name : undefined;
									tracked = { parser: new StreamingJsonParser(), callId, ...(name ? { name } : {}) };
									toolCallParsers.set(ev.contentIndex, tracked);
								}
								const changes = tracked.parser.append(ev.delta);
								if (changes.length > 0) {
									for (const change of changes) {
										deps.streamSink.emit(streamId, {
											type: "toolcall_delta",
											callId: tracked.callId,
											...(tracked.name ? { name: tracked.name } : {}),
											delta: ev.delta,
											path: change.path,
											value: (change.kind === "set" ? change.value : change.text) as unknown as JsonValue,
										});
									}
								} else {
									deps.streamSink.emit(streamId, {
										type: "toolcall_delta",
										callId: tracked.callId,
										...(tracked.name ? { name: tracked.name } : {}),
										delta: ev.delta,
									});
								}
							} else if (ev.type === "toolcall_end") {
								toolCallParsers.delete(ev.contentIndex);
							}
							if ("partial" in ev && ev.partial) {
								latestPartial = ev.partial;
								if (deps.now() - lastPartialWrite >= livePartialThrottleMs) {
									lastPartialWrite = deps.now();
									await publishLiveProgress({
										active: true,
										step: stepIndex,
										attempt,
										message: ev.partial,
									});
									wroteLivePartial = true;
								}
							}
						}
						const res = await eventStream.result();
						if (res.stopReason !== "error" && res.stopReason !== "aborted" && res.stopReason !== "deferred") {
							completedNormally = true;
						}
						const annotated: AssistantMessage =
							res.thinkingLevel === undefined && thinkingLevel !== "off" ? { ...res, thinkingLevel } : res;
						if (providerToolsChanged) {
							return {
								__arkProviderModelResult: true,
								message: annotated as unknown as JsonValue,
								providerToolNames: providerTools.map((t) => t.name),
							};
						}
						return annotated as unknown as JsonValue;
					} finally {
						deps.telemetryMetrics?.phaseDuration.record(Math.max(0, deps.now() - modelStartMs), {
							"evu.phase": "model",
						});
						if (wroteLivePartial && !completedNormally) {
							await clearLivePartialBestEffort();
						}
					}
				};
				return activeTelemetry
					? activeTelemetry.startSpan(
							{
								name: "evu.agent.model",
								attributes: {
									"evu.stream_id": streamId,
									"evu.step": stepIndex,
									"evu.provider": requestModel.provider,
									"evu.model": requestModel.id,
								},
							},
							executeModelCall,
						)
					: executeModelCall(undefined);
			},
			{ kind: "model" },
		);

		if (modelStepOutcome.status === "cancelled") {
			await commitAbortedPartial(latestPartial);
			throw RUN_CANCELLED;
		}
		if (modelStepOutcome.status === "failed") {
			if (attempt === maxRetries) {
				throw new Error(modelStepOutcome.error.message);
			}
			const delayMs = retryDelayMs({ baseDelayMs: retryBaseMs, maxAgentDelayMs }, attempt);
			await publishLiveProgress({
				active: true,
				step: stepIndex,
				attempt,
				retry: { attempt, delayMs, error: modelStepOutcome.error.message },
			});
			await ctx.sleep(asStepKey(`step:${stepIndex}:model_retry:${seqId}`), delayMs);
			continue;
		}

		const rawModelValue = modelStepOutcome.value;
		let msg: AssistantMessage;
		if (isPlainObject(rawModelValue) && rawModelValue.__arkProviderModelResult === true) {
			msg = rawModelValue.message as unknown as AssistantMessage;
			providerToolNames = rawModelValue.providerToolNames as readonly string[];
		} else {
			msg = rawModelValue as unknown as AssistantMessage;
			providerToolNames = undefined;
		}

		if (msg.stopReason === "aborted" && ctx.signal.aborted) {
			await commitAbortedPartial(msg);
			throw RUN_CANCELLED;
		}

		if (msg.stopReason === "deferred" && msg.deferred) {
			let handle = msg.deferred;
			let pollAttempt = 0;
			let pollFailures = 0;
			const cancelDeferredWithSpan = async () => {
				if (activeTelemetry) {
					await activeTelemetry.startSpan(
						{ name: "evu.agent.deferred.cancel", attributes: { streamId, provider: requestModel.provider } },
						(span) => deps.models.cancelDeferred(requestModel, handle, { telemetry: span }),
					);
				} else {
					await deps.models.cancelDeferred(requestModel, handle);
				}
			};
			const configuredMaxPolls =
				params.maxDeferredPolls !== undefined ? params.maxDeferredPolls : config.maxDeferredPolls;
			const maxPolls =
				configuredMaxPolls === null
					? Number.POSITIVE_INFINITY
					: configuredMaxPolls !== undefined && Number.isFinite(configuredMaxPolls) && configuredMaxPolls >= 0
						? Math.floor(configuredMaxPolls)
						: MAX_DEFERRED_POLLS;
			const writeDeferredState = async (active: boolean): Promise<void> => {
				try {
					const st = await deps.engine.events.getStream(streamId);
					await deps.engine.events.putSnapshot(
						streamId,
						DEFERRED_REQUEST_SNAPSHOT_KIND,
						headSeqOf(st),
						active
							? ({
									active: true,
									runId: ctx.runId,
									provider: requestModel.provider,
									modelId: requestModel.id,
									handle,
								} as unknown as JsonValue)
							: { active: false },
					);
				} catch {}
			};
			try {
				while (msg.stopReason === "deferred") {
					if (pollAttempt >= maxPolls) {
						try {
							await cancelDeferredWithSpan();
						} catch {}
						throw new Error(`Deferred provider response exceeded max polls (${maxPolls})`);
					}
					if (ctx.signal.aborted) {
						try {
							await cancelDeferredWithSpan();
						} catch {}
						throw RUN_CANCELLED;
					}
					const rawDelay = handle.pollAfterMs ?? 1000;
					const pollDelay = Math.max(MIN_DEFERRED_POLL_MS, Number.isFinite(rawDelay) ? rawDelay : 1000);
					await publishLiveProgress({
						active: true,
						step: stepIndex,
						attempt,
						deferred: { pollAttempt, pollAfterMs: pollDelay },
					});
					await writeDeferredState(true);
					await ctx.sleep(asStepKey(`step:${stepIndex}:deferred_sleep:${seqId}:${pollAttempt}`), pollDelay);
					if (ctx.signal.aborted) {
						try {
							await cancelDeferredWithSpan();
						} catch {}
						throw RUN_CANCELLED;
					}
					const pollOutcome = await ctx.step<JsonValue>(
						asStepKey(`step:${stepIndex}:deferred_poll:${seqId}:${pollAttempt}`),
						"safe",
						async (signal) => {
							const fetched = activeTelemetry
								? await activeTelemetry.startSpan(
										{
											name: "evu.agent.deferred.fetch",
											attributes: { streamId, provider: requestModel.provider },
										},
										(span) => deps.models.fetchDeferred(requestModel, handle, { telemetry: span, signal }),
									)
								: await deps.models.fetchDeferred(requestModel, handle, { signal });
							const annotatedFetched: AssistantMessage =
								fetched.thinkingLevel === undefined && thinkingLevel !== "off"
									? { ...fetched, thinkingLevel }
									: fetched;
							return annotatedFetched as unknown as JsonValue;
						},
						{ kind: "model" },
					);
					if (pollOutcome.status === "cancelled") {
						try {
							await cancelDeferredWithSpan();
						} catch {}
						throw RUN_CANCELLED;
					}
					if (pollOutcome.status !== "completed") {
						pollFailures++;
						if (pollFailures >= maxRetries) {
							try {
								await cancelDeferredWithSpan();
							} catch {}
							throw new Error(`Deferred provider poll failed: ${pollOutcome.error.message}`);
						}
						await ctx.sleep(
							asStepKey(`step:${stepIndex}:deferred_retry:${seqId}:${pollAttempt}`),
							retryDelayMs({ baseDelayMs: retryBaseMs, maxAgentDelayMs }, pollFailures),
						);
						pollAttempt++;
						continue;
					}
					const polledMsg = pollOutcome.value as unknown as AssistantMessage;
					if (polledMsg.stopReason === "aborted" && ctx.signal.aborted) {
						try {
							await cancelDeferredWithSpan();
						} catch {}
						await commitAbortedPartial(polledMsg);
						throw RUN_CANCELLED;
					}
					if (
						polledMsg.stopReason === "error" &&
						!isContextOverflow(polledMsg, requestModel.contextWindow) &&
						isRetryableAssistantError(polledMsg) &&
						pollFailures + 1 < maxRetries
					) {
						pollFailures++;
						await ctx.sleep(
							asStepKey(`step:${stepIndex}:deferred_retry:${seqId}:${pollAttempt}`),
							retryDelayMs({ baseDelayMs: retryBaseMs, maxAgentDelayMs }, pollFailures),
						);
						pollAttempt++;
						continue;
					}
					pollFailures = 0;
					msg = polledMsg;
					if (msg.deferred) handle = msg.deferred;
					pollAttempt++;
				}
			} finally {
				await writeDeferredState(false);
			}
		}

		const isOverflow = msg.stopReason === "error" && isContextOverflow(msg, requestModel.contextWindow);
		if (
			isOverflow &&
			!overflowRetried &&
			resolveCompactionPolicy(requestModel, deps.defaultConfig.compaction, params.pinnedCompaction).enabled
		) {
			overflowRetried = true;
			await cancelActiveBackgroundCompaction(`step:${stepIndex}:cancel_bg_compact:overflow`);
			const compactChild = await ctx.spawnChild(
				asStepKey(`step:${stepIndex}:compact_overflow`),
				COMPACTION_HANDLER,
				{ streamId, reason: "overflow" },
				{ streamId, isBackground: false },
			);
			const compactOut = await compactChild.join();
			if (compactOut.status === "cancelled" || ctx.signal.aborted) {
				throw RUN_CANCELLED;
			}
			const compacted =
				compactOut.status === "completed" && isPlainObject(compactOut.value) && compactOut.value.compacted === true;
			if (compacted) {
				view = await readModelContext(deps.engine.events, streamId);
				view = await syncSystemEntries(`step:${stepIndex}:system:overflow`, view);
				requestMessages = view.messages;
				requestTools = offeredDecls;
				toolsOverridden = false;
				requestModel = baseModel;
				thinkingLevel = baseThinkingLevel;
				const updated = await runBeforeRequestHook(
					host,
					hasBeforeRequest,
					`step:${stepIndex}:before_request:overflow`,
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
				requestMessages = updated.messages;
				requestTools = updated.tools;
				toolsOverridden = updated.toolsOverridden;
				requestModel = updated.model;
				thinkingLevel = updated.thinkingLevel;
				view = updated.view;
				attempt--;
				continue;
			}
		}

		if (msg.stopReason === "error" && !isOverflow && isRetryableAssistantError(msg) && attempt < maxRetries) {
			const delayMs = retryDelayMs({ baseDelayMs: retryBaseMs, maxAgentDelayMs }, attempt);
			await publishLiveProgress({
				active: true,
				step: stepIndex,
				attempt,
				retry: { attempt, delayMs, error: msg.errorMessage! },
			});
			await ctx.sleep(asStepKey(`step:${stepIndex}:model_retry:${seqId}`), delayMs);
			continue;
		}

		assistantMessage = msg;
		break;
	}

	return {
		assistantMessage,
		providerToolNames,
		requestTools,
		requestModel,
		view,
	};
}
