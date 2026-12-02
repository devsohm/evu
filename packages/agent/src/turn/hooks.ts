import type { Api, AssistantMessage, Message, Model, ModelThinkingLevel, Tool, ToolCall, UserMessage } from "@evu/ai";
import { raceWithAbortSignal } from "@evu/ai/utils/abort";
import { toToolDeclaration } from "@evu/ai/utils/transcript";
import type { JsonValue } from "@evu/core/json";
import {
	asRequestId,
	asRunId,
	asStepKey,
	type CancelReason,
	type CommitEffect,
	type EventDraft,
	type RunOutcome,
	type StepContext,
	type StreamId,
} from "@evu/engine";
import type { ExecutionEnv } from "@evu/env";
import { createToolResultEvent, createUserEvent } from "../history/entries.ts";
import { readAgentConfig, YIELD_STATE_SNAPSHOT_KIND } from "../history/snapshots.ts";
import type {
	AfterResponseDecision,
	AfterRunDecision,
	AfterToolsDecision,
	BeforeRequestDecision,
	ContextView,
	HookRuntimeApi,
	OnYieldDecision,
	RegistryReader,
	ToolResult,
} from "../types.ts";
import { readModelContext } from "./context.ts";
import {
	CANCEL_COMPENSATION_TIMEOUT_MS,
	headSeqOf,
	isEngineControlError,
	isPlainObject,
	RUN_CANCELLED,
	terminateLabel,
	toToolResultMessage,
	unwrapStep,
	type AgentTurnDeps,
} from "./tool-waves.ts";

export interface TurnHookContext {
	readonly ctx: StepContext;
	readonly deps: AgentTurnDeps;
	readonly streamId: StreamId;
	readonly resolvedEnv: ExecutionEnv | undefined;
	readonly getReader: () => RegistryReader;
}

export function createTurnHookApi(host: TurnHookContext, scopeTag: string): HookRuntimeApi {
	const { ctx, deps, streamId, resolvedEnv } = host;
	let hookChildSeq = 0;
	return {
		streamId,
		runId: ctx.runId,
		events: deps.engine.events,
		models: deps.models,
		env: resolvedEnv,
		registry: host.getReader(),
		stepCtx: ctx,
		getAgentConfig: () => readAgentConfig(deps.engine.events, streamId, deps.defaultConfig),
		async appendEvents(drafts: readonly EventDraft[]) {
			const res = await deps.engine.events.append(streamId, drafts);
			deps.onEventsAppended?.(streamId, res.firstSeq, res.lastSeq);
			return { firstSeq: res.firstSeq, lastSeq: res.lastSeq };
		},
		async spawnChild<I extends JsonValue, R extends JsonValue = JsonValue>(
			handler: string,
			childInput: I,
			childOptions: {
				readonly streamId?: StreamId;
				readonly pinned?: JsonValue;
				readonly startSeq?: number;
				readonly isBackground?: boolean;
			} = {},
		) {
			const idx = hookChildSeq++;
			const targetStreamId = childOptions.streamId ?? streamId;
			const stream = await deps.engine.events.getStream(targetStreamId);
			const startSeq = childOptions.startSeq ?? headSeqOf(stream);
			const started = await deps.engine.execution.startRun({
				streamId: targetStreamId,
				runId: asRunId(`child:${ctx.runId}:hook:${scopeTag}:${idx}`),
				requestId: asRequestId(`childreq:${ctx.runId}:hook:${scopeTag}:${idx}`),
				handler,
				input: childInput,
				pinned: childOptions.pinned ?? ctx.pinned,
				startSeq,
				parentRunId: ctx.runId,
				isBackground: childOptions.isBackground ?? targetStreamId === streamId,
			});
			return {
				runId: started.runId,
				join: () => deps.engine.execution.waitForRun<R>(started.runId, ctx.signal),
				cancel: (reason?: CancelReason) => deps.engine.execution.cancel(started.runId, reason),
			};
		},
	};
}

export interface BeforeRequestState {
	readonly messages: readonly Message[];
	readonly tools: readonly Tool[];
	readonly toolsOverridden: boolean;
	readonly model: Model<Api>;
	readonly thinkingLevel: ModelThinkingLevel;
	readonly view: ContextView;
}

export async function runBeforeRequestHook(
	host: TurnHookContext,
	hasBeforeRequest: boolean,
	hookStepKey: string,
	stepIndex: number,
	state: BeforeRequestState,
): Promise<BeforeRequestState> {
	if (!hasBeforeRequest) return state;
	const { ctx, deps, streamId } = host;
	const stepOut = unwrapStep(
		await ctx.step<JsonValue>(
			asStepKey(hookStepKey),
			"safe",
			async (signal) => {
				const hookApi = createTurnHookApi(host, hookStepKey);
				let msgs = state.messages;
				let messagesOverridden = false;
				let tls = state.tools;
				let overridden = false;
				let mdl = state.model;
				let think = state.thinkingLevel;
				const extraEvents: EventDraft[] = [];
				for (const h of host.getReader().generationHooks) {
					if (!h.beforeRequest) continue;
					const dec: BeforeRequestDecision | undefined = await h.beforeRequest(
						{ messages: msgs, tools: tls, model: mdl, thinkingLevel: think, step: stepIndex },
						hookApi,
						signal,
					);
					if (!dec) continue;
					if (dec.messages) {
						msgs = dec.messages;
						messagesOverridden = true;
					}
					if (dec.tools) {
						tls = dec.tools;
						overridden = true;
					}
					if (dec.model) {
						const resolved = deps.models.getModel(dec.model.provider, dec.model.modelId);
						if (resolved) mdl = resolved;
					}
					if (dec.thinkingLevel) think = dec.thinkingLevel;
					if (dec.extraEvents?.length) extraEvents.push(...dec.extraEvents);
				}
				return JSON.parse(
					JSON.stringify({
						messages: msgs,
						messagesOverridden,
						hasExtraEvents: extraEvents.length > 0,
						tools: tls.map((t) => ({
							...toToolDeclaration(t),
							...(t.constrainedSampling !== undefined ? { constrainedSampling: t.constrainedSampling } : {}),
						})),
						toolsOverridden: overridden,
						model: { provider: mdl.provider, modelId: mdl.id },
						thinkingLevel: think,
						extraEvents,
					}),
				) as JsonValue;
			},
			{
				kind: "custom",
				commit: (val) => {
					const data = val as unknown as { readonly extraEvents: EventDraft[] };
					return data.extraEvents.length > 0 ? [{ kind: "append", streamId, events: data.extraEvents }] : [];
				},
			},
		),
	);
	const d = stepOut.value as unknown as {
		readonly messages: readonly Message[];
		readonly messagesOverridden?: boolean;
		readonly hasExtraEvents?: boolean;
		readonly tools: readonly Tool[];
		readonly toolsOverridden: boolean;
		readonly model: { readonly provider: string; readonly modelId: string };
		readonly thinkingLevel: ModelThinkingLevel;
	};
	let nextView = state.view;
	let nextMessages: readonly Message[];
	if (d.hasExtraEvents && !d.messagesOverridden) {
		nextView = await readModelContext(deps.engine.events, streamId, stepOut.headSeq);
		nextMessages = nextView.messages;
	} else {
		nextMessages = d.messages;
	}
	return {
		messages: nextMessages,
		tools: d.tools,
		toolsOverridden: d.toolsOverridden,
		model: deps.models.getModel(d.model.provider, d.model.modelId) ?? state.model,
		thinkingLevel: d.thinkingLevel,
		view: nextView,
	};
}

export async function runAfterResponseHook(
	host: TurnHookContext,
	stepIndex: number,
	committedAssistant: AssistantMessage,
	toolCalls: readonly ToolCall[],
): Promise<string | undefined> {
	const { ctx, streamId } = host;
	const d = unwrapStep(
		await ctx.step<JsonValue>(
			asStepKey(`step:${stepIndex}:after_response`),
			"safe",
			async (signal) => {
				const hookApi = createTurnHookApi(host, `step:${stepIndex}:after_response`);
				const extraEvents: EventDraft[] = [];
				let terminate: boolean | string | undefined;
				for (const h of host.getReader().generationHooks) {
					if (!h.afterResponse) continue;
					const dec: AfterResponseDecision | undefined = await h.afterResponse(
						{ message: committedAssistant, step: stepIndex },
						hookApi,
						signal,
					);
					if (!dec) continue;
					if (dec.extraEvents?.length) extraEvents.push(...dec.extraEvents);
					if (dec.terminate) terminate = dec.terminate;
				}
				return { extraEvents, ...(terminate !== undefined ? { terminate } : {}) } as unknown as JsonValue;
			},
			{
				kind: "custom",
				commit: (val) => {
					const data = val as unknown as { readonly extraEvents: EventDraft[] };
					return data.extraEvents.length > 0 ? [{ kind: "append", streamId, events: data.extraEvents }] : [];
				},
			},
		),
	).value as { readonly terminate?: boolean | string };
	if (!d.terminate) return undefined;

	const terminatedBy = terminateLabel(d.terminate, "afterResponse");
	if (toolCalls.length > 0) {
		const termTs = await ctx.now(asStepKey(`step:${stepIndex}:after_response_term_now`));
		unwrapStep(
			await ctx.step<JsonValue>(
				asStepKey(`step:${stepIndex}:after_response_term_tools`),
				"safe",
				async () =>
					toolCalls.map((call) =>
						createToolResultEvent(
							toToolResultMessage(
								call,
								{
									isError: true,
									output: [{ type: "text", text: `Tool skipped: turn terminated (${terminatedBy}).` }],
								},
								termTs,
							),
						),
					) as unknown as JsonValue,
				{
					kind: "custom",
					commit: (val) => [{ kind: "append", streamId, events: val as unknown as EventDraft[] }],
				},
			),
		);
	}
	return terminatedBy;
}

async function spawnAndAwaitHookTasks(
	ctx: StepContext,
	streamId: StreamId,
	stepPrefix: string,
	tasks: NonNullable<AfterToolsDecision["tasks"]>,
): Promise<readonly RunOutcome<JsonValue>[]> {
	const outcomes: RunOutcome<JsonValue>[] = [];
	for (let ti = 0; ti < tasks.length; ti++) {
		const t = tasks[ti]!;
		const targetStreamId = t.streamId ?? streamId;
		const child = await ctx.spawnChild(asStepKey(`${stepPrefix}:${ti}`), t.handler, t.input, {
			streamId: targetStreamId,
			isBackground: t.isBackground ?? false,
		});
		if (t.wait ?? !t.isBackground) {
			const joined = await child.join();
			if (joined.status === "cancelled" && ctx.signal.aborted) {
				throw RUN_CANCELLED;
			}
			outcomes.push(joined);
		}
	}
	return outcomes;
}

export async function runAfterToolsHook(
	host: TurnHookContext,
	stepIndex: number,
	toolCalls: readonly ToolCall[],
	allToolResults: readonly { readonly call: ToolCall; readonly result: ToolResult }[],
): Promise<string | undefined> {
	const { ctx, streamId } = host;
	const d = unwrapStep(
		await ctx.step<JsonValue>(
			asStepKey(`step:${stepIndex}:after_tools`),
			"safe",
			async (signal) => {
				const hookApi = createTurnHookApi(host, `step:${stepIndex}:after_tools`);
				const extraEvents: EventDraft[] = [];
				const tasks: NonNullable<AfterToolsDecision["tasks"]>[number][] = [];
				let terminate: boolean | string | undefined;
				for (const h of host.getReader().generationHooks) {
					if (!h.afterTools) continue;
					const dec = await h.afterTools(
						{ calls: toolCalls, results: allToolResults, step: stepIndex },
						hookApi,
						signal,
					);
					if (!dec) continue;
					if (dec.extraEvents?.length) extraEvents.push(...dec.extraEvents);
					if (dec.tasks?.length) tasks.push(...dec.tasks);
					if (dec.terminate) terminate = dec.terminate;
				}
				return {
					extraEvents,
					tasks,
					...(terminate !== undefined ? { terminate } : {}),
				} as unknown as JsonValue;
			},
			{
				kind: "custom",
				commit: (val) => {
					const data = val as unknown as { readonly extraEvents: EventDraft[] };
					return data.extraEvents.length > 0 ? [{ kind: "append", streamId, events: data.extraEvents }] : [];
				},
			},
		),
	).value as unknown as {
		readonly tasks: NonNullable<AfterToolsDecision["tasks"]>;
		readonly terminate?: boolean | string;
	};
	const outcomes = await spawnAndAwaitHookTasks(ctx, streamId, `step:${stepIndex}:after_tools_task`, d.tasks);
	let terminate: boolean | string | undefined = d.terminate;
	if (!terminate) {
		for (const out of outcomes) {
			if (out.status === "completed" && isPlainObject(out.value)) {
				const taskTerm = out.value.terminate;
				if (taskTerm === true || (typeof taskTerm === "string" && taskTerm.length > 0)) {
					terminate = taskTerm;
					break;
				}
			}
		}
	}
	return terminate ? terminateLabel(terminate, "afterTools") : undefined;
}

function isYieldUserContent(value: unknown): value is UserMessage["content"] {
	return (
		typeof value === "string" ||
		(Array.isArray(value) &&
			value.length > 0 &&
			value.every(
				(item) =>
					isPlainObject(item) &&
					(item.type === "text"
						? typeof item.text === "string"
						: item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string"),
			))
	);
}

async function hasPendingUserInbox(host: TurnHookContext): Promise<boolean> {
	const pending = await host.deps.engine.execution.listInbox("stream", host.streamId, "pending");
	return pending.some((item) => item.kind !== "write");
}

export async function runOnYieldHook(
	host: TurnHookContext,
	stepIndex: number,
	committedAssistant: AssistantMessage,
	answerSeq: number,
): Promise<boolean> {
	const { ctx, streamId } = host;
	const d = unwrapStep(
		await ctx.step<JsonValue>(
			asStepKey(`step:${stepIndex}:on_yield`),
			"safe",
			async (signal) => {
				const hookApi = createTurnHookApi(host, `step:${stepIndex}:on_yield`);
				const extraEvents: EventDraft[] = [];
				const tasks: NonNullable<OnYieldDecision["tasks"]>[number][] = [];
				let action: "continue" | "stop" = "stop";
				let explicitContinue = false;
				let continuation: UserMessage["content"] | undefined;
				for (const h of host.getReader().generationHooks) {
					if (!h.onYield) continue;
					const dec = await h.onYield({ message: committedAssistant, step: stepIndex }, hookApi, signal);
					if (!dec) continue;
					if (dec.extraEvents?.length) extraEvents.push(...dec.extraEvents);
					if (dec.tasks?.length) tasks.push(...dec.tasks);
					if (isYieldUserContent(dec.continue)) {
						if (continuation === undefined) {
							continuation = dec.continue;
						}
					} else if (dec.continue === true || dec.action === "continue") {
						explicitContinue = true;
					}
				}
				if (continuation !== undefined && !(await hasPendingUserInbox(host))) {
					action = "continue";
					extraEvents.push(createUserEvent(continuation, host.deps.now()));
				} else if (explicitContinue) {
					action = "continue";
				}
				return { action, extraEvents, tasks } as unknown as JsonValue;
			},
			{
				kind: "custom",
				commit: (val) => {
					const data = val as unknown as {
						readonly action: "continue" | "stop";
						readonly extraEvents: EventDraft[];
						readonly tasks: readonly unknown[];
					};
					const effects: CommitEffect[] = [];
					if (data.extraEvents.length > 0) {
						effects.push({ kind: "append", streamId, events: data.extraEvents });
					}
					if (data.tasks.length > 0 && data.action !== "continue") {
						effects.push({
							kind: "snapshot",
							streamId,
							snapshotKind: YIELD_STATE_SNAPSHOT_KIND,
							value: { active: true, runId: ctx.runId, answerSeq },
						});
					}
					return effects;
				},
			},
		),
	).value as unknown as {
		readonly action: "continue" | "stop";
		readonly tasks: NonNullable<OnYieldDecision["tasks"]>;
	};
	const outcomes = await spawnAndAwaitHookTasks(ctx, streamId, `step:${stepIndex}:on_yield_task`, d.tasks);
	if (d.tasks.length > 0 && d.action !== "continue") {
		try {
			const st = await host.deps.engine.events.getStream(streamId);
			await host.deps.engine.events.putSnapshot(streamId, YIELD_STATE_SNAPSHOT_KIND, headSeqOf(st), {
				active: false,
			});
		} catch {}
	}
	if (d.action === "continue") return true;
	let shouldContinue = false;
	let continuation: UserMessage["content"] | undefined;
	for (const out of outcomes) {
		if (out.status === "completed" && isPlainObject(out.value)) {
			if (isYieldUserContent(out.value.continue)) {
				continuation = out.value.continue;
				shouldContinue = true;
				break;
			}
			if (out.value.continue === true || out.value.action === "continue") {
				shouldContinue = true;
			}
		}
	}
	if (continuation !== undefined) {
		const content = continuation;
		const contStep = unwrapStep(
			await ctx.step<JsonValue>(
				asStepKey(`step:${stepIndex}:on_yield_continue`),
				"safe",
				async () => {
					if (await hasPendingUserInbox(host)) {
						return { discarded: true } as unknown as JsonValue;
					}
					return { discarded: false, event: createUserEvent(content, host.deps.now()) } as unknown as JsonValue;
				},
				{
					kind: "custom",
					commit: (val) => {
						const data = val as unknown as { readonly event?: EventDraft };
						return data.event ? [{ kind: "append", streamId, events: [data.event] }] : [];
					},
				},
			),
		).value as unknown as { readonly discarded?: boolean };
		return !contStep.discarded;
	}
	return shouldContinue;
}

export async function runAfterRunHook(
	host: TurnHookContext,
	params: {
		readonly runStatus: "completed" | "failed" | "cancelled";
		readonly lastAssistant: AssistantMessage | undefined;
		readonly lastAssistantSeq: number | undefined;
		readonly runError: string | undefined;
		readonly engineControlError: unknown;
	},
): Promise<void> {
	const { ctx, deps, streamId } = host;
	if (!host.getReader().generationHooks.some((h) => h.afterRun !== undefined)) {
		return;
	}
	const invokeAfterRun = async (signal: AbortSignal): Promise<JsonValue> => {
		const hookApi = createTurnHookApi(host, "after_run");
		const tasks: NonNullable<AfterRunDecision["tasks"]>[number][] = [];
		for (const h of host.getReader().generationHooks) {
			if (!h.afterRun) continue;
			signal.throwIfAborted();
			const dec = await h.afterRun(
				{
					status: params.runStatus,
					...(params.lastAssistant ? { lastAssistant: params.lastAssistant } : {}),
					...(params.runError ? { error: params.runError } : {}),
				},
				hookApi,
				signal,
			);
			if (dec?.tasks?.length) tasks.push(...dec.tasks);
		}
		return { tasks } as unknown as JsonValue;
	};
	if (params.runStatus === "completed" && !ctx.signal.aborted && !params.engineControlError) {
		try {
			const afterOut = await ctx.step(asStepKey("after_run"), "safe", invokeAfterRun, {
				kind: "custom",
				commit: (val) => {
					const data = val as unknown as { readonly tasks: readonly unknown[] };
					return data.tasks.length > 0 && params.lastAssistantSeq !== undefined
						? [
								{
									kind: "snapshot",
									streamId,
									snapshotKind: YIELD_STATE_SNAPSHOT_KIND,
									value: { active: true, runId: ctx.runId, answerSeq: params.lastAssistantSeq },
								},
							]
						: [];
				},
			});
			if (afterOut.status === "failed") {
				deps.onReport?.({ type: "hook_error", error: new Error(afterOut.error.message), detail: "afterRun" });
			} else {
				const rawVal = (afterOut as { readonly value?: JsonValue }).value;
				const tasks =
					isPlainObject(rawVal) && Array.isArray(rawVal.tasks)
						? (rawVal.tasks as unknown as NonNullable<AfterRunDecision["tasks"]>)
						: [];
				if (tasks.length > 0) {
					await spawnAndAwaitHookTasks(ctx, streamId, "after_run_task", tasks);
					try {
						const st = await deps.engine.events.getStream(streamId);
						await deps.engine.events.putSnapshot(streamId, YIELD_STATE_SNAPSHOT_KIND, headSeqOf(st), {
							active: false,
						});
					} catch {}
				}
			}
		} catch (error) {
			if (isEngineControlError(error)) throw error;
			deps.onReport?.({ type: "hook_error", error, detail: "afterRun" });
		}
	} else {
		const ctrl = new AbortController();
		const timer = setTimeout(
			() => ctrl.abort(new Error("afterRun timed out")),
			deps.cancelTimeoutMs ?? CANCEL_COMPENSATION_TIMEOUT_MS,
		);
		(timer as { unref?: () => void }).unref?.();
		try {
			await raceWithAbortSignal(invokeAfterRun(ctrl.signal), ctrl.signal);
		} catch (error) {
			deps.onReport?.({ type: "hook_error", error, detail: "afterRun" });
		} finally {
			clearTimeout(timer);
		}
	}
}
