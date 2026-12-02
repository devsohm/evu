import type { ToolCall, Usage } from "@evu/ai";
import { raceWithAbortSignal } from "@evu/ai/utils/abort";
import type { JsonValue } from "@evu/core/json";
import { OutputBuffer, type OutputSkip } from "@evu/core/output";
import {
	asRequestId,
	asRunId,
	asStepKey,
	type CancelReason,
	type GateDecision,
	NotAppliedError,
	type RunId,
	type RunOutcome,
	RunSuspendedError,
	type StepContext,
	type StepKey,
	type StepOutcome,
	type StepPolicy,
	type StreamId,
	type ToolPark,
	type WaitChildrenOutcome,
} from "@evu/engine";
import type { ShellOutputWindow } from "@evu/env";
import type { TelemetryContext } from "@evu/telemetry";
import { readAllowedTools } from "../extensions/builtin.ts";
import { mergeRawUsage, readAgentConfig } from "../history/snapshots.ts";
import { buildConversationView } from "../history/views.ts";
import { recordAgentSpanEvent } from "../telemetry.ts";
import type {
	ConversationHandle,
	LiveToolProgress,
	ToolApi,
	ToolCallContext,
	ToolCaller,
	ToolDiagnostic,
	ToolRegistration,
	ToolReplayPolicy,
	ToolResult,
} from "../types.ts";
import { createTurnHookApi, type TurnHookContext } from "./hooks.ts";
import { canonicalJson, submitToStream } from "./submissions.ts";
import {
	type AgentTurnDeps,
	applyOutputLimitsWithMeta,
	CANCEL_COMPENSATION_TIMEOUT_MS,
	errorMessage,
	headSeqOf,
	isEngineControlError,
	isPlainObject,
	mergeParkCheckpoint,
	prepareAndValidateToolArgs,
	validateStructuredOutput,
} from "./tool-waves.ts";

const HAS_JOURNAL_STEP = Symbol.for("evu.engine.hasJournalStep");

function queryJournalStep(ctx: StepContext, key: StepKey): boolean | undefined {
	return (ctx as unknown as Record<symbol, ((stepKey: StepKey) => boolean) | undefined>)[HAS_JOURNAL_STEP]?.(key);
}

function isValidToolPark(value: unknown): value is ToolPark {
	if (!isPlainObject(value)) return false;
	if (value.kind === "sleep") {
		const validUntil = value.until === undefined || (typeof value.until === "number" && Number.isFinite(value.until));
		const validSignals =
			value.signals === undefined ||
			(Array.isArray(value.signals) && value.signals.every((s) => typeof s === "string" && s.length > 0));
		return validUntil && validSignals;
	}
	if (value.kind === "wait") {
		return (
			Array.isArray(value.on) &&
			value.on.every((id) => typeof id === "string" && id.length > 0) &&
			(value.policy === "failFast" || value.policy === "allSettled" || value.policy === "any")
		);
	}
	return false;
}

export const NESTED_TOOL_HANDLER = "ark.nested_tool";
const MAX_TOOL_RESUMES = 64;
const CALLER_CANCELLED_GATE_REASON = "__ark_caller_cancelled__";
const INVALID_ARGS_GATE_REASON = "__ark_invalid_arguments__:";
export function defaultToolReplay(engine: AgentTurnDeps["engine"]): ToolReplayPolicy {
	return engine.capabilities.durable ? "unsafe" : "safe";
}

const DEFAULT_TOOL_OUTPUT_WINDOW: ShellOutputWindow = {
	maxBytes: 50 * 1024,
	maxLines: 2000,
	minIntervalMs: 50,
	bytesPerSecond: 256 * 1024,
};

export interface ToolRunnerStepState {
	readonly activeTools: readonly string[];
	readonly allowedCeiling: ReadonlySet<string> | undefined;
	readonly hasBeforeTool: boolean;
	readonly hasAfterTool: boolean;
	readonly defaultToolReplay?: ToolReplayPolicy;
	readonly telemetry?: TelemetryContext;
	readonly onToolProgress: (entry: LiveToolProgress) => void;
}

export function createToolExecutor(host: TurnHookContext, getStepState: () => ToolRunnerStepState) {
	const { deps, streamId, resolvedEnv } = host;

	function applyToolOutputLimits(tool: ToolRegistration, processed: ToolResult): ToolResult {
		if (!processed.output) return processed;
		const limited = applyOutputLimitsWithMeta(processed.output, tool.outputLimits);
		const nextDiags =
			limited.truncated && !processed.diagnostics?.some((d) => d.code === "truncated")
				? [
						...(processed.diagnostics ?? []),
						{ severity: "info" as const, code: "truncated", message: "Tool output was truncated." },
					]
				: processed.diagnostics;
		return {
			...processed,
			output: limited.blocks,
			...(nextDiags ? { diagnostics: nextDiags } : {}),
		};
	}

	function postProcessToolResult(tool: ToolRegistration, rawResult: ToolResult): ToolResult {
		const processed = validateStructuredOutput(tool.structuredOutputSchema, rawResult, tool.structuredOutputRequired);
		return applyToolOutputLimits(tool, processed);
	}

	function cancelledToolResult(): ToolResult {
		return {
			isError: true,
			output: [{ type: "text", text: "Tool cancelled" }],
			diagnostics: [{ severity: "warning", code: "tool_cancelled", message: "aborted" }],
		};
	}

	async function runToolCancelHook(
		toolCtx: StepContext,
		call: ToolCall,
		tool: ToolRegistration,
		stepBaseKey: string,
		callCtx: ToolCallContext,
	): Promise<void> {
		if (!tool.cancel) return;
		const cancelMs = deps.cancelTimeoutMs ?? CANCEL_COMPENSATION_TIMEOUT_MS;
		const ctrl = new AbortController();
		const timer = setTimeout(() => ctrl.abort(new Error("Cancel timed out")), cancelMs);
		timer.unref?.();
		try {
			const cleanup = tool.cancel(
				callCtx,
				buildToolApi(toolCtx, call, tool, ctrl.signal, `${stepBaseKey}:cancel`, false).api,
				ctrl.signal,
			);
			await raceWithAbortSignal(Promise.resolve(cleanup), ctrl.signal);
		} catch (error) {
			deps.telemetryMetrics?.reports.add(1, { "evu.report_type": "tool_cancel_error" });
			deps.onReport?.({ type: "tool_cancel_error", error, detail: tool.name });
		} finally {
			clearTimeout(timer);
		}
	}

	async function finalizeToolResult(
		tool: ToolRegistration,
		callCtx: ToolCallContext,
		rawResult: ToolResult,
		scopeTag: string,
		signal: AbortSignal,
	): Promise<ToolResult> {
		let processed = validateStructuredOutput(tool.structuredOutputSchema, rawResult, tool.structuredOutputRequired);
		const afterHooks = host.getReader().toolHooks;
		if (afterHooks.some((h) => h.afterTool !== undefined)) {
			const hookApi = createTurnHookApi(host, scopeTag);
			for (const h of afterHooks) {
				if (!h.afterTool) continue;
				const next = await h.afterTool(callCtx, processed, hookApi, signal);
				if (signal.aborted) throw new Error("aborted");
				if (next !== undefined) processed = next;
			}
		}
		return postProcessToolResult(tool, processed);
	}

	function isToolAbortedError(error: unknown): boolean {
		return (
			typeof error === "object" && error !== null && (error as { __evuToolAborted?: unknown }).__evuToolAborted === true
		);
	}

	function wrapToolExecute(tool: ToolRegistration, onInnerSignal?: (sig: AbortSignal) => void) {
		const wrappers = host.getReader().toolWrappers;
		let fn = async (a: Record<string, unknown>, api: ToolApi, c: ToolCallContext, sig: AbortSignal) => {
			onInnerSignal?.(sig);
			return tool.execute(a, api, c, sig);
		};
		for (let i = wrappers.length - 1; i >= 0; i--) {
			const wrapper = wrappers[i]!;
			if (wrapper.targetTool !== undefined && wrapper.targetTool !== tool.name) continue;
			if (wrapper.allowPark) {
				fn = wrapper(fn, tool);
				continue;
			}
			const inner = fn;
			fn = async (a: Record<string, unknown>, api: ToolApi, c: ToolCallContext, sig: AbortSignal) => {
				let innerParkCanonical: string | undefined;
				const guardedInner = async (
					ia: Record<string, unknown>,
					iapi: ToolApi,
					ic: ToolCallContext,
					isig: AbortSignal,
				): Promise<ToolResult> => {
					const innerRes = await inner(ia, iapi, ic, isig);
					if (innerRes.park !== undefined) {
						innerParkCanonical = canonicalJson(innerRes.park as unknown as JsonValue);
					}
					return innerRes;
				};
				const wrappedFn = wrapper(guardedInner, tool);
				const outerRes = await wrappedFn(a, api, c, sig);
				if (outerRes.park !== undefined) {
					const outerParkCanonical = canonicalJson(outerRes.park as unknown as JsonValue);
					if (innerParkCanonical === undefined || outerParkCanonical !== innerParkCanonical) {
						return {
							isError: true,
							output: [{ type: "text", text: `Tool wrapper forged a park directive for "${tool.name}".` }],
							diagnostics: [{ severity: "error", code: "forged_park", message: tool.name }],
						};
					}
				}
				return outerRes;
			};
		}
		return fn;
	}

	async function runToolDirect(
		toolCtx: StepContext,
		call: ToolCall,
		tool: ToolRegistration,
		caller: ToolCaller,
		stepBaseKey: string,
		parentCallId: string,
		activeSignal: AbortSignal,
	): Promise<ToolResult> {
		let currentArgs: Record<string, unknown> = call.arguments;
		function makeCallCtx(argsObj: Record<string, unknown> = currentArgs): ToolCallContext {
			return {
				callId: call.id,
				name: call.name,
				arguments: argsObj,
				caller,
				parentCallId,
				invocationKey: stepBaseKey,
				resumeCount: 0,
			};
		}
		const cancelDirect = async (): Promise<ToolResult> => {
			await runToolCancelHook(toolCtx, call, tool, stepBaseKey, makeCallCtx());
			return cancelledToolResult();
		};
		if (activeSignal.aborted) return cancelDirect();

		const finalizeDirectResult = async (rawResult: ToolResult, callCtx: ToolCallContext): Promise<ToolResult> => {
			try {
				return await finalizeToolResult(tool, callCtx, rawResult, `${stepBaseKey}:after_tool`, activeSignal);
			} catch (error) {
				if (isEngineControlError(error)) throw error;
				if (activeSignal.aborted) return cancelledToolResult();
				const msg = errorMessage(error);
				return {
					isError: true,
					output: [{ type: "text", text: `afterTool hook failed: ${msg}` }],
					diagnostics: [{ severity: "error", code: "after_tool_failed", message: msg }],
				};
			}
		};

		const validated = prepareAndValidateToolArgs(tool, call, call.arguments);
		if (!validated.ok) return finalizeDirectResult(validated.result, makeCallCtx(call.arguments));
		currentArgs = validated.args;

		const hooks = host.getReader().toolHooks;
		if (hooks.some((h) => h.beforeTool !== undefined)) {
			const hookApi = createTurnHookApi(host, `${stepBaseKey}:before_tool`);
			for (const h of hooks) {
				if (!h.beforeTool) continue;
				try {
					const dec = await h.beforeTool(makeCallCtx(), tool, hookApi, activeSignal);
					if (activeSignal.aborted) return cancelDirect();
					if (!dec) continue;
					if (dec.decision === "deny") {
						return finalizeDirectResult(
							{
								isError: true,
								output: [{ type: "text", text: `Tool denied: ${dec.reason}` }],
								diagnostics: [{ severity: "warning", code: "tool_denied", message: dec.reason }],
							},
							makeCallCtx(),
						);
					}
					if (dec.decision === "park") {
						return finalizeDirectResult(
							{
								isError: true,
								output: [{ type: "text", text: "Nested direct tool execution cannot park in beforeTool." }],
								diagnostics: [{ severity: "error", code: "nested_park_unsupported", message: call.name }],
							},
							makeCallCtx(),
						);
					}
					if (dec.args) {
						const revalidated = prepareAndValidateToolArgs(tool, call, dec.args);
						if (!revalidated.ok) return finalizeDirectResult(revalidated.result, makeCallCtx());
						currentArgs = revalidated.args;
					}
				} catch (error) {
					if (isEngineControlError(error)) throw error;
					if (activeSignal.aborted) return cancelDirect();
					const msg = errorMessage(error);
					return finalizeDirectResult(
						{
							isError: true,
							output: [{ type: "text", text: `Tool hook failed: ${msg}` }],
							diagnostics: [{ severity: "error", code: "before_tool_failed", message: msg }],
						},
						makeCallCtx(),
					);
				}
			}
		}

		const callCtx = makeCallCtx();
		const parentTel = getStepState().telemetry ?? toolCtx.telemetry ?? deps.telemetry;
		let lastInnerSignal: AbortSignal | undefined;
		const runDirectBody = async (span?: TelemetryContext): Promise<ToolResult> => {
			const built = buildToolApi(toolCtx, call, tool, activeSignal, `${stepBaseKey}:direct`, false, parentCallId, span);
			const directStart = deps.now();
			try {
				const raw = await wrapToolExecute(tool, (sig) => {
					lastInnerSignal = sig;
				})(currentArgs, built.api, callCtx, activeSignal);
				let result = built.finalizeExtra(raw);
				if (result.park) {
					return {
						isError: true,
						output: [{ type: "text", text: "Nested direct tool execution cannot park." }],
						diagnostics: [{ severity: "error", code: "nested_park_unsupported", message: call.name }],
					};
				}
				if (result.durationMs === undefined) {
					result = { ...result, durationMs: Math.max(0, deps.now() - directStart) };
				}
				return result;
			} finally {
				deps.telemetryMetrics?.phaseDuration.record(Math.max(0, deps.now() - directStart), {
					"evu.phase": "tool",
				});
			}
		};
		let result: ToolResult;
		try {
			result = parentTel
				? await parentTel.startSpan(
						{
							name: "evu.agent.tool",
							attributes: {
								"evu.stream_id": streamId,
								"tool.name": tool.name,
								"tool.call_id": call.id,
								"tool.caller": caller,
							},
						},
						(span) => runDirectBody(span),
					)
				: await runDirectBody(undefined);
		} catch (error) {
			if (isEngineControlError(error)) throw error;
			if (activeSignal.aborted) return cancelDirect();
			const msg = errorMessage(error);
			const failedDirect: ToolResult = {
				isError: true,
				output: [{ type: "text", text: msg }],
				diagnostics: [{ severity: "error", code: "tool_failed", message: msg }],
			};
			if (lastInnerSignal?.aborted || isToolAbortedError(error)) return postProcessToolResult(tool, failedDirect);
			return finalizeDirectResult(failedDirect, callCtx);
		}
		if (result.diagnostics?.some((d) => d.code === "nested_park_unsupported")) {
			return finalizeDirectResult(result, callCtx);
		}
		if (activeSignal.aborted) return cancelDirect();
		if (lastInnerSignal?.aborted) return postProcessToolResult(tool, result);
		return finalizeDirectResult(result, callCtx);
	}

	function buildToolApi(
		toolCtx: StepContext,
		call: ToolCall,
		tool: ToolRegistration,
		activeSignal: AbortSignal,
		invocationKey: string,
		allowSteps: boolean,
		parentCallId?: string,
		toolTelemetry?: TelemetryContext,
	): { readonly api: ToolApi; readonly finalizeExtra: (raw: ToolResult) => ToolResult } {
		let apiCounter = 0;
		const stepState = getStepState();
		const limitsObj = tool.outputLimits === false ? undefined : tool.outputLimits;
		const retainMode = limitsObj?.keep ?? (tool.outputLimits === undefined ? "tail" : "head");
		const outputBuffer = new OutputBuffer({
			maxBytes: limitsObj?.maxBytes ?? DEFAULT_TOOL_OUTPUT_WINDOW.maxBytes,
			maxLines: limitsObj?.maxLines ?? DEFAULT_TOOL_OUTPUT_WINDOW.maxLines,
			retain: retainMode,
		});
		const outputWindow: ShellOutputWindow | undefined =
			tool.outputLimits === false || retainMode === "head"
				? undefined
				: {
						maxBytes: limitsObj?.maxBytes ?? DEFAULT_TOOL_OUTPUT_WINDOW.maxBytes,
						maxLines: limitsObj?.maxLines ?? DEFAULT_TOOL_OUTPUT_WINDOW.maxLines,
						minIntervalMs: DEFAULT_TOOL_OUTPUT_WINDOW.minIntervalMs,
						bytesPerSecond: DEFAULT_TOOL_OUTPUT_WINDOW.bytesPerSecond,
					};
		const emittedDiagnostics: ToolDiagnostic[] = [];
		let nestedUsage: Usage | undefined;
		let latestDetails: JsonValue | undefined;
		let lastProgressEmit = -Infinity;
		const activeTelemetry = toolTelemetry ?? stepState.telemetry ?? toolCtx.telemetry ?? deps.telemetry;

		const pushProgress = (force: boolean) => {
			const onProgress = getStepState().onToolProgress;
			const nowMs = deps.now();
			if (!force && nowMs - lastProgressEmit < 50) return;
			lastProgressEmit = nowMs;
			const snap = outputBuffer.snapshot();
			onProgress({
				callId: call.id,
				name: call.name,
				arguments: call.arguments,
				status: "running",
				output: snap.text,
				droppedBytes: snap.droppedBytes,
				droppedLines: snap.droppedLines,
				...(latestDetails !== undefined ? { details: latestDetails } : {}),
				...(emittedDiagnostics.length > 0 ? { diagnostics: [...emittedDiagnostics] } : {}),
				...(parentCallId !== undefined ? { parentCallId } : {}),
			});
		};

		const openConversation = (targetStreamId: StreamId): ConversationHandle => {
			if (deps.openConversation) return deps.openConversation(targetStreamId);
			return {
				streamId: targetStreamId,
				getConfig: () => readAgentConfig(deps.engine.events, targetStreamId, deps.defaultConfig),
				view: (viewOpts) => buildConversationView(deps.engine, targetStreamId, deps.defaultConfig, viewOpts),
				submit: (content, submitOpts) =>
					submitToStream(deps.engine, targetStreamId, content, submitOpts ?? {}, deps.now, (sid, seq) => {
						deps.onEventsAppended?.(sid, seq, seq);
					}),
				async abort(reason = "conversation_aborted", abortOpts) {
					await deps.engine.execution.cancelStream?.(targetStreamId, reason, abortOpts);
				},
				async waitForIdle(waitSignal?: AbortSignal) {
					const active = (await deps.engine.execution.inspect()).filter(
						(r) => r.streamId === targetStreamId && r.state !== "terminal",
					);
					await Promise.all(active.map((r) => deps.engine.execution.waitForRun(r.runId, waitSignal)));
				},
			};
		};

		const api: ToolApi = {
			streamId,
			runId: toolCtx.runId,
			models: deps.models,
			env: resolvedEnv,
			...(activeTelemetry !== undefined ? { telemetry: activeTelemetry } : {}),
			activeTools: stepState.activeTools,
			registry: host.getReader(),
			events: deps.engine.events,
			stepCtx: toolCtx,
			now: deps.now,
			...(outputWindow !== undefined ? { outputWindow } : {}),
			getAgentConfig: () => readAgentConfig(deps.engine.events, streamId, deps.defaultConfig),
			conversation: openConversation,
			emitOutput(stream, text, skipped?: OutputSkip) {
				outputBuffer.push(text, skipped);
				deps.streamSink.emit(streamId, { type: "tool_output", callId: call.id, stream, text });
				pushProgress(false);
			},
			emitDetails(details) {
				latestDetails = details;
				deps.streamSink.emit(streamId, { type: "tool_details", callId: call.id, details });
				pushProgress(true);
			},
			retainedOutput() {
				return outputBuffer.snapshot();
			},
			diagnostic(diag) {
				emittedDiagnostics.push(diag);
				pushProgress(true);
			},
			async executeTool(nestedName, nestedArgs, nestedOpts) {
				const allowedCeiling = getStepState().allowedCeiling;
				const nestedTool = host.getReader().getTool(nestedName);
				const nestedCaller = nestedOpts?.caller ?? "tool";
				if (
					!nestedTool ||
					!nestedTool.callers.includes(nestedCaller) ||
					(allowedCeiling && !allowedCeiling.has(nestedTool.name))
				) {
					return {
						isError: true,
						output: [{ type: "text", text: `Tool "${nestedName}" is unavailable for caller "${nestedCaller}".` }],
						diagnostics: [{ severity: "error", code: "tool_unavailable", message: nestedName }],
					};
				}
				const explicitKey = nestedOpts?.invocationKey;
				const nestedIndex = explicitKey === undefined ? apiCounter++ : undefined;
				const nestedKey = explicitKey ?? `${invocationKey}:nested:${nestedIndex}`;
				const nestedCallId =
					explicitKey !== undefined ? `${call.id}:${explicitKey}` : `${call.id}:nested:${nestedIndex}`;
				const spawnParkingChild = allowSteps && nestedOpts?.allowParking === true && nestedOpts?.signal !== undefined;
				const callerCancelled = nestedOpts?.signal?.aborted && !(nestedOpts.signal.reason instanceof RunSuspendedError);
				if (
					!callerCancelled &&
					(nestedOpts?.wait === false || (!allowSteps && nestedOpts?.durable === true) || spawnParkingChild)
				) {
					const targetCtx = nestedOpts?.stepCtx ?? toolCtx;
					const childPayload: NestedToolRunInput = {
						streamId,
						toolName: nestedName,
						args: nestedArgs,
						caller: nestedCaller,
						parentCallId: call.id,
						callId: nestedCallId,
						...(nestedOpts?.allowParking === true ? { allowParking: true } : {}),
						...(nestedOpts?.deadlineAt !== undefined ? { deadlineAt: nestedOpts.deadlineAt } : {}),
					};
					const nestedIsBackground = nestedOpts?.wait === false;
					const child = spawnParkingChild
						? await targetCtx.spawnChild<JsonValue, JsonValue>(
								asStepKey(`${nestedKey}:child`),
								NESTED_TOOL_HANDLER,
								childPayload as unknown as JsonValue,
								{ streamId, isBackground: nestedIsBackground },
							)
						: await api.spawnChild<JsonValue, JsonValue>(NESTED_TOOL_HANDLER, childPayload as unknown as JsonValue, {
								streamId,
								isBackground: nestedIsBackground,
							});
					if (nestedOpts?.wait === false) {
						return {
							output: [{ type: "text", text: `Started background tool "${nestedName}" (run ${child.runId}).` }],
							details: { runId: child.runId, pending: true },
						};
					}
					const cancelSig = nestedOpts?.signal;
					const cancelChild = async () => {
						if (cancelSig?.reason instanceof RunSuspendedError) return;
						try {
							await deps.engine.execution.cancel(child.runId, "timeout");
						} catch {}
					};
					const onCancelSig = () => {
						void cancelChild();
					};
					if (cancelSig) {
						if (cancelSig.aborted) {
							await cancelChild();
						} else {
							cancelSig.addEventListener("abort", onCancelSig, { once: true });
						}
					}
					let joined: RunOutcome<JsonValue>;
					try {
						joined = await child.join();
					} finally {
						cancelSig?.removeEventListener("abort", onCancelSig);
					}
					if (cancelSig?.aborted && !(cancelSig.reason instanceof RunSuspendedError)) return cancelledToolResult();
					if (joined.status === "completed") {
						const nestedResult = joined.value as unknown as ToolResult;
						if (nestedResult.usage) {
							nestedUsage = mergeRawUsage(nestedUsage, nestedResult.usage);
						}
						return nestedResult;
					}
					if (joined.status === "cancelled") {
						return cancelledToolResult();
					}
					return {
						isError: true,
						output: [{ type: "text", text: joined.error.message }],
						diagnostics: [{ severity: "error", code: "tool_failed", message: joined.error.message }],
					};
				}
				const nestedCall: ToolCall = {
					type: "toolCall",
					id: nestedCallId,
					name: nestedName,
					arguments: nestedArgs as unknown as ToolCall["arguments"],
				};
				const targetCtx = nestedOpts?.stepCtx ?? toolCtx;
				const nestedSignal = nestedOpts?.signal ? AbortSignal.any([activeSignal, nestedOpts.signal]) : activeSignal;
				const nestedResult = await targetCtx.scope(nestedKey, (nestedCtx) =>
					allowSteps
						? executeSingleTool(
								nestedCtx,
								nestedCall,
								nestedTool,
								nestedCaller,
								nestedKey,
								call.id,
								nestedSignal,
								nestedOpts?.allowParking === true,
							)
						: runToolDirect(nestedCtx, nestedCall, nestedTool, nestedCaller, nestedKey, call.id, nestedSignal),
				);
				if (nestedResult.usage) {
					nestedUsage = mergeRawUsage(nestedUsage, nestedResult.usage);
				}
				return nestedResult;
			},
			async spawnChild<I extends JsonValue, R extends JsonValue = JsonValue>(
				handler: string,
				childInput: I,
				childOptions: {
					readonly streamId?: StreamId;
					readonly pinned?: JsonValue;
					readonly startSeq?: number;
					readonly isBackground?: boolean;
					readonly abandonOnRestart?: boolean;
					readonly restartLimit?: number;
				} = {},
			) {
				const idx = apiCounter++;
				const childStreamId = childOptions.streamId ?? streamId;
				const childRunId = asRunId(`child:${toolCtx.runId}:${invocationKey}:${idx}`);
				const stream = await deps.engine.events.getStream(childStreamId);
				const startSeq = childOptions.startSeq ?? headSeqOf(stream);
				const started = await deps.engine.execution.startRun({
					streamId: childStreamId,
					runId: childRunId,
					requestId: asRequestId(`childreq:${toolCtx.runId}:${invocationKey}:${idx}`),
					handler,
					input: childInput,
					pinned: childOptions.pinned ?? toolCtx.pinned,
					startSeq,
					parentRunId: toolCtx.runId,
					isBackground: childOptions.isBackground ?? childStreamId === streamId,
					abandonOnRestart: childOptions.abandonOnRestart,
					restartLimit: childOptions.restartLimit,
				});
				return {
					runId: started.runId,
					join: () => deps.engine.execution.waitForRun<R>(started.runId, activeSignal),
					cancel: (reason?: CancelReason) => deps.engine.execution.cancel(started.runId, reason),
				};
			},
			waitChildren: async (runIds, policy = "allSettled"): Promise<WaitChildrenOutcome> => {
				if (allowSteps) {
					return toolCtx.waitChildren(asStepKey(`${invocationKey}:wait:${apiCounter++}`), runIds, policy);
				}
				if (activeSignal.aborted) {
					return { status: "cancelled", reason: "run_cancelled" };
				}
				if (runIds.length === 0) {
					return { status: "settled", ended: [] };
				}
				const awaitOne = async (runId: RunId) => {
					const outcome = await deps.engine.execution.waitForRun(runId, activeSignal);
					return { runId, outcome };
				};
				try {
					if (policy === "any") {
						const first = await new Promise<{ readonly runId: RunId; readonly outcome: RunOutcome }>(
							(resolve, reject) => {
								let settled = false;
								for (const runId of runIds) {
									void awaitOne(runId).then(
										(res) => {
											if (!settled) {
												settled = true;
												resolve(res);
											}
										},
										(err) => {
											if (!settled) {
												settled = true;
												reject(err);
											}
										},
									);
								}
							},
						);
						return { status: "settled", ended: [first] };
					}
					if (policy === "failFast") {
						const allResults = await Promise.all(
							runIds.map(async (runId) => {
								const settled = await awaitOne(runId);
								if (settled.outcome.status !== "completed") {
									void Promise.allSettled(
										runIds
											.filter((other) => other !== runId)
											.map((other) => deps.engine.execution.cancel(other, "run_cancelled")),
									);
								}
								return settled;
							}),
						);
						return { status: "settled", ended: allResults };
					}
					const allResults = await Promise.all(runIds.map(awaitOne));
					return { status: "settled", ended: allResults };
				} catch (error) {
					if (activeSignal.aborted) {
						return { status: "cancelled", reason: "run_cancelled" };
					}
					throw error;
				}
			},
			readSnapshot: (kind, upToSeq) => deps.engine.events.getSnapshot(streamId, kind, upToSeq),
			async putSnapshot(kind, value, seq) {
				const stream = await deps.engine.events.getStream(streamId);
				await deps.engine.events.putSnapshot(streamId, kind, seq ?? headSeqOf(stream), value);
			},
			getRecord: (namespace, key) => deps.engine.events.getRecord(namespace, key),
			compareAndSetRecord: (namespace, key, expectedVersion, value) =>
				deps.engine.events.compareAndSetRecord(namespace, key, expectedVersion, value),
		};
		return {
			api,
			finalizeExtra(raw: ToolResult): ToolResult {
				let next = raw;
				if (emittedDiagnostics.length > 0) {
					const existing = next.diagnostics ?? [];
					const seen = new Set(existing.map((d) => `${d.severity}\0${d.code}\0${d.message}`));
					const deduped = emittedDiagnostics.filter((d) => !seen.has(`${d.severity}\0${d.code}\0${d.message}`));
					if (deduped.length > 0) {
						next = { ...next, diagnostics: [...deduped, ...existing] };
					}
				}
				if (next.usage === undefined && nestedUsage !== undefined) {
					next = { ...next, usage: nestedUsage };
				}
				return next;
			},
		};
	}

	async function executeSingleTool(
		toolCtx: StepContext,
		call: ToolCall,
		tool: ToolRegistration,
		caller: ToolCaller,
		stepBaseKey: string,
		parentCallId: string | undefined,
		callerSignal?: AbortSignal,
		allowCodemodeParking = false,
		deadlineAt?: number,
	): Promise<ToolResult> {
		const capUntil = (until: number | undefined): number | undefined =>
			deadlineAt === undefined ? until : until === undefined ? deadlineAt : Math.min(until, deadlineAt);
		const isDeadlineReached = (parkUntil: number | undefined): boolean =>
			deadlineAt !== undefined && (parkUntil === undefined || deadlineAt <= parkUntil) && deps.now() >= deadlineAt;
		const timeoutResult = (): ToolResult => ({
			isError: true,
			output: [{ type: "text", text: "Tool timed out" }],
			diagnostics: [{ severity: "error", code: "tool_timeout", message: "timeout" }],
		});
		const combineSignal = (base: AbortSignal): AbortSignal =>
			callerSignal && callerSignal !== base ? AbortSignal.any([base, callerSignal]) : base;
		let currentArgs: Record<string, unknown> = call.arguments;
		const reportToolStatus = (status: LiveToolProgress["status"]) => {
			getStepState().onToolProgress({
				callId: call.id,
				name: call.name,
				arguments: currentArgs,
				status,
				output: "",
				droppedBytes: 0,
				droppedLines: 0,
				...(parentCallId !== undefined ? { parentCallId } : {}),
			});
		};
		const emitToolEnd = (status: "completed" | "failed" | "cancelled" | "denied" | "uncertain") => {
			reportToolStatus(status);
			deps.streamSink.emit(streamId, { type: "tool_end", callId: call.id, status });
		};
		const finishWithAfterTool = async (
			rawResult: ToolResult,
			callCtx: ToolCallContext,
			defaultStatus: "completed" | "failed" | "denied" | "uncertain",
		): Promise<ToolResult> => {
			let processed: ToolResult;
			if (getStepState().hasAfterTool) {
				const afterOutcome = await toolCtx.step<JsonValue>(
					asStepKey(`${stepBaseKey}:after_tool`),
					"safe",
					async (signal) => {
						if (callerSignal?.aborted && !signal.aborted) {
							return { __arkCallerCancelled: true } as unknown as JsonValue;
						}
						try {
							return (await finalizeToolResult(
								tool,
								callCtx,
								rawResult,
								`${stepBaseKey}:after_tool`,
								combineSignal(signal),
							)) as unknown as JsonValue;
						} catch (error) {
							if (!isEngineControlError(error) && callerSignal?.aborted && !signal.aborted) {
								return { __arkCallerCancelled: true } as unknown as JsonValue;
							}
							throw error;
						}
					},
					{ kind: "custom" },
				);
				if (afterOutcome.status === "cancelled") {
					emitToolEnd("cancelled");
					return {
						isError: true,
						output: [{ type: "text", text: `Tool afterTool cancelled: ${afterOutcome.reason}` }],
						diagnostics: [{ severity: "warning", code: "tool_cancelled", message: afterOutcome.reason }],
					};
				}
				if (afterOutcome.status === "failed") {
					emitToolEnd("failed");
					return {
						isError: true,
						output: [{ type: "text", text: `afterTool hook failed: ${afterOutcome.error.message}` }],
						diagnostics: [{ severity: "error", code: "after_tool_failed", message: afterOutcome.error.message }],
					};
				}
				if (isPlainObject(afterOutcome.value) && afterOutcome.value.__arkCallerCancelled === true) {
					emitToolEnd("cancelled");
					return cancelledToolResult();
				}
				processed = afterOutcome.value as unknown as ToolResult;
			} else {
				processed = postProcessToolResult(tool, rawResult);
			}
			const finalStatus =
				defaultStatus === "denied" || defaultStatus === "uncertain"
					? defaultStatus
					: processed.isError
						? "failed"
						: "completed";
			emitToolEnd(finalStatus);
			return processed;
		};

		const initialValidation = prepareAndValidateToolArgs(tool, call, call.arguments);
		if (!initialValidation.ok) {
			return finishWithAfterTool(
				initialValidation.result,
				{
					callId: call.id,
					name: call.name,
					arguments: call.arguments,
					caller,
					...(parentCallId ? { parentCallId } : {}),
					invocationKey: stepBaseKey,
					resumeCount: 0,
				},
				"failed",
			);
		}
		currentArgs = initialValidation.args;

		const invokeCancel = (callCtx: ToolCallContext): Promise<void> =>
			runToolCancelHook(toolCtx, call, tool, stepBaseKey, callCtx);

		deps.streamSink.emit(streamId, { type: "tool_start", callId: call.id, name: call.name });
		reportToolStatus("running");

		if (getStepState().hasBeforeTool) {
			const gateDecision = await toolCtx.gate(asStepKey(`${stepBaseKey}:gate`), async (signal) => {
				const abortDecision = () =>
					signal.aborted
						? ({ decision: "deny", reason: "cancelled" } as const)
						: callerSignal?.aborted
							? ({ decision: "deny", reason: CALLER_CANCELLED_GATE_REASON } as const)
							: undefined;
				const preAbort = abortDecision();
				if (preAbort) return preAbort;
				const gateSignal = combineSignal(signal);
				let args = currentArgs;
				const hookApi = createTurnHookApi(host, `${stepBaseKey}:gate`);
				for (const h of host.getReader().toolHooks) {
					if (!h.beforeTool) continue;
					try {
						const dec = await h.beforeTool(
							{
								callId: call.id,
								name: call.name,
								arguments: args,
								caller,
								...(parentCallId ? { parentCallId } : {}),
								invocationKey: stepBaseKey,
								resumeCount: 0,
							},
							tool,
							hookApi,
							gateSignal,
						);
						const postAbort = abortDecision();
						if (postAbort) return postAbort;
						if (!dec) continue;
						if (dec.decision === "deny") {
							return { decision: "deny", reason: dec.reason };
						}
						if (dec.decision === "park") {
							if (caller === "codemode" && !allowCodemodeParking) {
								return { decision: "deny", reason: "Tool parking is not supported inside codemode scripts." };
							}
							const validSignals =
								Array.isArray(dec.signals) && dec.signals.every((s) => typeof s === "string" && s.length > 0);
							const validUntil =
								dec.until === undefined || (typeof dec.until === "number" && Number.isFinite(dec.until));
							if (!validSignals || !validUntil || (dec.signals.length === 0 && dec.until === undefined)) {
								return {
									decision: "deny",
									reason: `${INVALID_ARGS_GATE_REASON}${JSON.stringify({
										isError: true,
										output: [{ type: "text", text: "Invalid beforeTool park directive." }],
										diagnostics: [{ severity: "error", code: "invalid_park", message: tool.name }],
									})}`,
								};
							}
							const cappedUntil = capUntil(dec.until);
							return {
								decision: "park",
								signals: dec.signals,
								...(cappedUntil !== undefined ? { until: cappedUntil } : {}),
							};
						}
						if (dec.args) {
							const revalidated = prepareAndValidateToolArgs(tool, call, dec.args);
							if (!revalidated.ok) {
								return {
									decision: "deny",
									reason: `${INVALID_ARGS_GATE_REASON}${JSON.stringify(revalidated.result)}`,
								};
							}
							args = revalidated.args;
						}
					} catch (error) {
						if (isEngineControlError(error)) throw error;
						const catchAbort = abortDecision();
						if (catchAbort) return catchAbort;
						return {
							decision: "deny",
							reason: `beforeTool hook threw: ${errorMessage(error)}`,
						};
					}
				}
				return { decision: "allow", payload: args as unknown as JsonValue };
			});
			if (gateDecision.decision === "deny") {
				const deniedCtx: ToolCallContext = {
					callId: call.id,
					name: call.name,
					arguments: currentArgs,
					caller,
					...(parentCallId ? { parentCallId } : {}),
					invocationKey: stepBaseKey,
					resumeCount: 0,
				};
				if (gateDecision.reason === CALLER_CANCELLED_GATE_REASON || toolCtx.signal.aborted) {
					await invokeCancel(deniedCtx);
					emitToolEnd("cancelled");
					return cancelledToolResult();
				}
				if (gateDecision.reason.startsWith(INVALID_ARGS_GATE_REASON)) {
					return finishWithAfterTool(
						JSON.parse(gateDecision.reason.slice(INVALID_ARGS_GATE_REASON.length)) as ToolResult,
						deniedCtx,
						"failed",
					);
				}
				return finishWithAfterTool(
					{
						isError: true,
						output: [{ type: "text", text: `Tool denied: ${gateDecision.reason}` }],
						diagnostics: [{ severity: "warning", code: "tool_denied", message: gateDecision.reason }],
					},
					deniedCtx,
					"denied",
				);
			}
			currentArgs = gateDecision.payload as Record<string, unknown>;
		}

		let checkpoint: JsonValue | undefined;
		let resumeCount = 0;
		let finalResult!: ToolResult;

		for (;;) {
			const callCtx: ToolCallContext = {
				callId: call.id,
				name: call.name,
				arguments: currentArgs,
				caller,
				...(parentCallId ? { parentCallId } : {}),
				invocationKey: stepBaseKey,
				...(checkpoint !== undefined ? { checkpoint } : {}),
				resumeCount,
			};

			const effectiveReplay = tool.replayExplicit ? tool.replay : (getStepState().defaultToolReplay ?? tool.replay);
			const policy: StepPolicy<JsonValue> =
				effectiveReplay === "safe"
					? "safe"
					: {
							kind: "once",
							...(effectiveReplay === "once" && tool.reconcile
								? { reconcile: (started, signal) => tool.reconcile!(started, currentArgs, signal) }
								: {}),
						};

			let lastInnerSignal: AbortSignal | undefined;
			const invokeWrapped = async (signal: AbortSignal): Promise<ToolResult> => {
				const startMs = deps.now();
				const parentTel = getStepState().telemetry ?? toolCtx.telemetry ?? deps.telemetry;
				const runBody = async (span?: TelemetryContext): Promise<ToolResult> => {
					const built = buildToolApi(
						toolCtx,
						call,
						tool,
						signal,
						`${stepBaseKey}:r${resumeCount}`,
						tool.managesOwnSteps,
						parentCallId,
						span,
					);
					try {
						const raw = await wrapToolExecute(tool, (sig) => {
							lastInnerSignal = sig;
						})(currentArgs, built.api, callCtx, signal);
						const merged = built.finalizeExtra(raw);
						return merged.durationMs !== undefined
							? merged
							: { ...merged, durationMs: Math.max(0, deps.now() - startMs) };
					} finally {
						deps.telemetryMetrics?.phaseDuration.record(Math.max(0, deps.now() - startMs), {
							"evu.phase": "tool",
						});
					}
				};
				return parentTel
					? parentTel.startSpan(
							{
								name: "evu.agent.tool",
								attributes: {
									"evu.stream_id": streamId,
									"tool.name": tool.name,
									"tool.call_id": call.id,
									"tool.caller": caller,
								},
							},
							(span) => runBody(span),
						)
					: runBody(undefined);
			};

			let result: ToolResult;
			if (tool.managesOwnSteps) {
				const execSignal = combineSignal(toolCtx.signal);
				if (execSignal.aborted) {
					await invokeCancel(callCtx);
					emitToolEnd("cancelled");
					return cancelledToolResult();
				}
				try {
					result = await invokeWrapped(execSignal);
					if (execSignal.aborted) throw new Error("aborted");
					if (lastInnerSignal?.aborted) {
						result = postProcessToolResult(tool, result);
						emitToolEnd(result.isError ? "failed" : "completed");
						return result;
					}
				} catch (error) {
					if (isEngineControlError(error)) throw error;
					if (execSignal.aborted) {
						await invokeCancel(callCtx);
						emitToolEnd("cancelled");
						return {
							isError: true,
							output: [{ type: "text", text: "Tool cancelled" }],
							diagnostics: [{ severity: "warning", code: "tool_cancelled", message: "aborted" }],
						};
					}
					const msg = errorMessage(error);
					const failedRes: ToolResult = {
						isError: true,
						output: [{ type: "text", text: msg }],
						diagnostics: [{ severity: "error", code: "tool_failed", message: msg }],
					};
					if (lastInnerSignal?.aborted || isToolAbortedError(error)) {
						emitToolEnd("failed");
						return postProcessToolResult(tool, failedRes);
					}
					return finishWithAfterTool(failedRes, callCtx, "failed");
				}
			} else {
				const execOutcome: StepOutcome<JsonValue> = await toolCtx.step<JsonValue>(
					asStepKey(`${stepBaseKey}:exec:${resumeCount}`),
					policy,
					async (signal) => {
						if (callerSignal?.aborted && !signal.aborted) {
							return { __arkCallerCancelled: true } as unknown as JsonValue;
						}
						const execSignal = combineSignal(signal);
						try {
							const out = await invokeWrapped(execSignal);
							if (execSignal.aborted && policy === "safe") {
								throw new Error("aborted");
							}
							if (lastInnerSignal?.aborted && !execSignal.aborted) {
								return { __arkWrapperAborted: true, result: out } as unknown as JsonValue;
							}
							return out as unknown as JsonValue;
						} catch (error) {
							if (isEngineControlError(error)) throw error;
							if (callerSignal?.aborted && !signal.aborted && policy === "safe") {
								return { __arkCallerCancelled: true } as unknown as JsonValue;
							}
							if ((lastInnerSignal?.aborted || isToolAbortedError(error)) && !execSignal.aborted) {
								const msg = errorMessage(error);
								return {
									__arkWrapperAborted: true,
									result: {
										isError: true,
										output: [{ type: "text", text: msg }],
										diagnostics: [{ severity: "error", code: "tool_failed", message: msg }],
									},
								} as unknown as JsonValue;
							}
							if (policy !== "safe" && !execSignal.aborted) {
								throw new NotAppliedError(errorMessage(error));
							}
							throw error;
						}
					},
					{ kind: "tool" },
				);

				if (execOutcome.status === "cancelled") {
					await invokeCancel(callCtx);
					emitToolEnd("cancelled");
					return {
						isError: true,
						output: [{ type: "text", text: `Tool cancelled: ${execOutcome.reason}` }],
						diagnostics: [{ severity: "warning", code: "tool_cancelled", message: execOutcome.reason }],
					};
				}
				if (execOutcome.status === "uncertain") {
					if (callerSignal?.aborted || toolCtx.signal.aborted) {
						await invokeCancel(callCtx);
						emitToolEnd("uncertain");
						return {
							isError: true,
							output: [
								{
									type: "text",
									text: `Tool execution outcome is uncertain (${execOutcome.reason}) and was not automatically replayed.`,
								},
							],
							details: { uncertain: true, reason: execOutcome.reason },
							diagnostics: [{ severity: "error", code: "tool_uncertain", message: execOutcome.reason }],
						};
					}
					return finishWithAfterTool(
						{
							isError: true,
							output: [
								{
									type: "text",
									text: `Tool execution outcome is uncertain (${execOutcome.reason}) and was not automatically replayed.`,
								},
							],
							details: { uncertain: true, reason: execOutcome.reason },
							diagnostics: [{ severity: "error", code: "tool_uncertain", message: execOutcome.reason }],
						},
						callCtx,
						"uncertain",
					);
				}
				if (execOutcome.status === "failed") {
					return finishWithAfterTool(
						{
							isError: true,
							output: [{ type: "text", text: execOutcome.error.message }],
							diagnostics: [{ severity: "error", code: "tool_failed", message: execOutcome.error.message }],
						},
						callCtx,
						"failed",
					);
				}
				if (isPlainObject(execOutcome.value) && execOutcome.value.__arkCallerCancelled === true) {
					await invokeCancel(callCtx);
					emitToolEnd("cancelled");
					return {
						isError: true,
						output: [{ type: "text", text: "Tool cancelled" }],
						diagnostics: [{ severity: "warning", code: "tool_cancelled", message: "aborted" }],
					};
				}
				if (isPlainObject(execOutcome.value) && execOutcome.value.__arkWrapperAborted === true) {
					const wrappedRes = postProcessToolResult(tool, execOutcome.value.result as unknown as ToolResult);
					emitToolEnd(wrappedRes.isError ? "failed" : "completed");
					return wrappedRes;
				}
				result = execOutcome.value as unknown as ToolResult;
			}

			if (!result.park) {
				finalResult = result;
				break;
			}

			if (caller === "codemode" && !allowCodemodeParking) {
				return finishWithAfterTool(
					{
						isError: true,
						output: [{ type: "text", text: "Tool parking is not supported inside codemode scripts." }],
						diagnostics: [{ severity: "error", code: "codemode_park_unsupported", message: tool.name }],
					},
					callCtx,
					"failed",
				);
			}

			if (resumeCount >= MAX_TOOL_RESUMES) {
				return finishWithAfterTool(
					{
						isError: true,
						output: [{ type: "text", text: `Tool exceeded maximum park resume limit (${MAX_TOOL_RESUMES}).` }],
						diagnostics: [{ severity: "error", code: "max_tool_resumes", message: String(MAX_TOOL_RESUMES) }],
					},
					callCtx,
					"failed",
				);
			}

			const park = result.park;
			if (!isValidToolPark(park)) {
				return finishWithAfterTool(
					{
						isError: true,
						output: [{ type: "text", text: "Invalid tool park directive." }],
						diagnostics: [{ severity: "error", code: "invalid_park", message: tool.name }],
					},
					callCtx,
					"failed",
				);
			}
			checkpoint = park.checkpoint;
			reportToolStatus("parked");
			recordAgentSpanEvent(getStepState().telemetry ?? toolCtx.telemetry ?? deps.telemetry, "checkpoint", {
				"tool.name": tool.name,
			});
			const parkedCallCtx: ToolCallContext = {
				...callCtx,
				...(checkpoint !== undefined ? { checkpoint } : {}),
			};
			if (park.kind === "sleep") {
				const effectiveUntil = capUntil(park.until);
				if (park.signals && park.signals.length === 1) {
					const timeoutMs = effectiveUntil !== undefined ? Math.max(0, effectiveUntil - deps.now()) : undefined;
					const sigOut = await toolCtx.waitForSignal(
						asStepKey(`${stepBaseKey}:park:${resumeCount}`),
						park.signals[0]!,
						timeoutMs,
					);
					if (sigOut.status === "cancelled") {
						await invokeCancel(parkedCallCtx);
						emitToolEnd("cancelled");
						return {
							isError: true,
							output: [{ type: "text", text: `Parked tool cancelled: ${sigOut.reason}` }],
							diagnostics: [{ severity: "warning", code: "tool_cancelled", message: sigOut.reason }],
						};
					}
					if (sigOut.status === "timed_out" && isDeadlineReached(park.until)) {
						await invokeCancel(parkedCallCtx);
						emitToolEnd("failed");
						return timeoutResult();
					}
					if (sigOut.status === "signaled") {
						checkpoint = mergeParkCheckpoint(checkpoint, {
							signalName: park.signals[0]!,
							signalValue: sigOut.value,
						});
					}
				} else if (park.signals && park.signals.length > 1) {
					const wanted = park.signals;
					const multiParkGateKey = (attempt: number): StepKey =>
						asStepKey(`${stepBaseKey}:park:${resumeCount}${attempt === 0 ? "" : `:${attempt}`}`);
					let signaled = false;
					for (let multiAttempt = 0; ; multiAttempt++) {
						const suffix = multiAttempt === 0 ? "" : `:${multiAttempt}`;
						const gateDec = await toolCtx.gate(multiParkGateKey(multiAttempt), async (): Promise<GateDecision> => {
							const pending = await deps.engine.execution.listInbox("run", toolCtx.runId, "pending");
							const match = pending.find((item) => item.name !== undefined && wanted.includes(item.name));
							if (match?.name) {
								return { decision: "allow", payload: { signalName: match.name } };
							}
							if (effectiveUntil !== undefined && deps.now() >= effectiveUntil) {
								return { decision: "allow", payload: { timedOut: true } };
							}
							return {
								decision: "park",
								signals: wanted,
								...(effectiveUntil !== undefined ? { until: effectiveUntil } : {}),
							};
						});
						if (toolCtx.signal.aborted) {
							await invokeCancel(parkedCallCtx);
							emitToolEnd("cancelled");
							return {
								isError: true,
								output: [{ type: "text", text: "Parked tool cancelled" }],
								diagnostics: [{ severity: "warning", code: "tool_cancelled", message: "aborted" }],
							};
						}
						if (
							gateDec.decision === "allow" &&
							isPlainObject(gateDec.payload) &&
							typeof gateDec.payload.signalName === "string"
						) {
							const signalName = gateDec.payload.signalName;
							const consumed = await toolCtx.waitForSignal(
								asStepKey(`${stepBaseKey}:park_consume:${resumeCount}${suffix}`),
								signalName,
								0,
							);
							if (consumed.status === "cancelled") {
								await invokeCancel(parkedCallCtx);
								emitToolEnd("cancelled");
								return {
									isError: true,
									output: [{ type: "text", text: `Parked tool cancelled: ${consumed.reason}` }],
									diagnostics: [{ severity: "warning", code: "tool_cancelled", message: consumed.reason }],
								};
							}
							if (consumed.status === "signaled") {
								checkpoint = mergeParkCheckpoint(checkpoint, {
									signalName,
									signalValue: consumed.value,
								});
								signaled = true;
								break;
							}
							if (effectiveUntil !== undefined) {
								const expiredKey = asStepKey(`${stepBaseKey}:park_expired:${resumeCount}${suffix}`);
								const hasRecorded = queryJournalStep(toolCtx, expiredKey);
								if (
									hasRecorded === true ||
									toolCtx.patched(`ark:tool:park_expired:${stepBaseKey}:${resumeCount}${suffix}`)
								) {
									const expired = await toolCtx.step<boolean>(
										expiredKey,
										"safe",
										async () => deps.now() >= effectiveUntil,
										{ kind: "custom" },
									);
									if (expired.status === "completed" && expired.value) {
										break;
									}
								} else if (
									hasRecorded !== undefined
										? queryJournalStep(toolCtx, multiParkGateKey(multiAttempt + 1)) !== true
										: deps.now() >= effectiveUntil
								) {
									break;
								}
							}
							continue;
						}
						break;
					}
					if (!signaled && isDeadlineReached(park.until)) {
						await invokeCancel(parkedCallCtx);
						emitToolEnd("failed");
						return timeoutResult();
					}
				} else if (effectiveUntil !== undefined) {
					await toolCtx.sleepUntil(asStepKey(`${stepBaseKey}:park:${resumeCount}`), effectiveUntil);
					if (toolCtx.signal.aborted) {
						await invokeCancel(parkedCallCtx);
						emitToolEnd("cancelled");
						return {
							isError: true,
							output: [{ type: "text", text: "Sleeping tool cancelled" }],
							diagnostics: [{ severity: "warning", code: "tool_cancelled", message: "aborted" }],
						};
					}
					if (isDeadlineReached(park.until)) {
						await invokeCancel(parkedCallCtx);
						emitToolEnd("failed");
						return timeoutResult();
					}
				} else {
					return finishWithAfterTool(
						{
							isError: true,
							output: [{ type: "text", text: "Invalid sleep park: requires signals or until timestamp." }],
							diagnostics: [{ severity: "error", code: "invalid_park", message: tool.name }],
						},
						callCtx,
						"failed",
					);
				}
			} else {
				const waitOut = await toolCtx.waitChildren(
					asStepKey(`${stepBaseKey}:park:${resumeCount}`),
					park.on,
					park.policy,
				);
				if (waitOut.status === "cancelled") {
					await invokeCancel(parkedCallCtx);
					emitToolEnd("cancelled");
					return {
						isError: true,
						output: [{ type: "text", text: `Waiting tool cancelled: ${waitOut.reason}` }],
						diagnostics: [{ severity: "warning", code: "tool_cancelled", message: waitOut.reason }],
					};
				}
				checkpoint = mergeParkCheckpoint(checkpoint, {
					children: waitOut.ended as unknown as JsonValue,
				});
			}
			resumeCount++;
		}

		const finalCallCtx: ToolCallContext = {
			callId: call.id,
			name: call.name,
			arguments: currentArgs,
			caller,
			...(parentCallId ? { parentCallId } : {}),
			invocationKey: stepBaseKey,
			...(checkpoint !== undefined ? { checkpoint } : {}),
			resumeCount,
		};
		return finishWithAfterTool(finalResult, finalCallCtx, "completed");
	}

	return { executeSingleTool };
}

export interface NestedToolRunInput {
	readonly streamId: StreamId;
	readonly toolName: string;
	readonly args: Record<string, unknown>;
	readonly caller: ToolCaller;
	readonly parentCallId?: string;
	readonly callId: string;
	readonly allowParking?: boolean;
	readonly deadlineAt?: number;
}

export function createNestedToolHandler(deps: AgentTurnDeps) {
	return {
		name: NESTED_TOOL_HANDLER,
		version: 1,
		async run(ctx: StepContext, rawInput: JsonValue): Promise<JsonValue> {
			const input = rawInput as unknown as NestedToolRunInput;
			const prepStep = await ctx.step<JsonValue>(
				asStepKey("nested:prepare"),
				"safe",
				async () => {
					const cfg = await readAgentConfig(deps.engine.events, input.streamId, deps.defaultConfig);
					const reader = deps.registry.reader(cfg.extensions);
					const ceiling = readAllowedTools(cfg.metadata);
					return {
						extensions: (cfg.extensions ?? null) as JsonValue,
						allowedCeiling: (ceiling ? [...ceiling] : null) as JsonValue,
						hasBeforeTool: reader.toolHooks.some((h) => h.beforeTool !== undefined),
						hasAfterTool: reader.toolHooks.some((h) => h.afterTool !== undefined),
						defaultToolReplay: cfg.defaultToolReplay ?? defaultToolReplay(deps.engine),
					};
				},
				{ kind: "custom" },
			);
			if (prepStep.status !== "completed") {
				return {
					isError: true,
					output: [{ type: "text", text: "Tool cancelled" }],
					diagnostics: [{ severity: "warning", code: "tool_cancelled", message: "aborted" }],
				} as unknown as JsonValue;
			}
			const pinned = prepStep.value as {
				readonly extensions: import("../types.ts").ExtensionSelector | null;
				readonly allowedCeiling: readonly string[] | null;
				readonly hasBeforeTool: boolean;
				readonly hasAfterTool: boolean;
				readonly defaultToolReplay: ToolReplayPolicy | null;
			};
			const allowedCeiling = pinned.allowedCeiling ? new Set(pinned.allowedCeiling) : undefined;
			const reader = deps.registry.reader(pinned.extensions ?? undefined);
			const tool = reader.getTool(input.toolName);
			if (!tool || !tool.callers.includes(input.caller) || (allowedCeiling && !allowedCeiling.has(tool.name))) {
				const unavailable: ToolResult = {
					isError: true,
					output: [{ type: "text", text: `Tool "${input.toolName}" is unavailable for caller "${input.caller}".` }],
					diagnostics: [{ severity: "error", code: "tool_unavailable", message: input.toolName }],
				};
				return unavailable as unknown as JsonValue;
			}
			const resolvedEnv = deps.resolveEnv ? await deps.resolveEnv(input.streamId) : deps.env;
			const executor = createToolExecutor(
				{
					ctx,
					deps,
					streamId: input.streamId,
					resolvedEnv,
					getReader: () => reader,
				},
				() => ({
					activeTools: [tool.name],
					allowedCeiling,
					hasBeforeTool: pinned.hasBeforeTool,
					hasAfterTool: pinned.hasAfterTool,
					...(pinned.defaultToolReplay !== null ? { defaultToolReplay: pinned.defaultToolReplay } : {}),
					...(ctx.telemetry ? { telemetry: ctx.telemetry } : {}),
					onToolProgress: () => {},
				}),
			);
			const call: ToolCall = {
				type: "toolCall",
				id: input.callId,
				name: tool.name,
				arguments: input.args as unknown as ToolCall["arguments"],
			};
			const result = await executor.executeSingleTool(
				ctx,
				call,
				tool,
				input.caller,
				"nested",
				input.parentCallId,
				undefined,
				input.allowParking === true,
				input.deadlineAt,
			);
			return result as unknown as JsonValue;
		},
	};
}
