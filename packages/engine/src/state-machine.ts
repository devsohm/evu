import type { JsonValue } from "@evu/core/json";
import { CLEANUP_STEP_CONTEXT, HAS_JOURNAL_STEP, type StepContextWithCapabilities } from "./context-capabilities.ts";
import {
	type EvuEngine,
	asStepKey,
	type JsonObject,
	type RunBlockedReason,
	type RunHandler,
	type RunId,
	type RunSummary,
	type SignalWaitOutcome,
	type StepContext,
	type StepKey,
	type StreamId,
} from "./types.ts";

export type StateMachineTransition<Phase extends string, State extends JsonObject, Output extends JsonValue> =
	| { readonly kind: "next"; readonly phase: Phase; readonly state: State }
	| { readonly kind: "sleep"; readonly ms: number; readonly phase: Phase; readonly state: State }
	| {
			readonly kind: "signal";
			readonly name: string;
			readonly timeoutMs?: number;
			readonly onSignal: (outcome: SignalWaitOutcome) => { readonly phase: Phase; readonly state: State };
	  }
	| { readonly kind: "done"; readonly output: Output };

export interface StateMachinePhaseArgs<Input extends JsonValue, State extends JsonObject> {
	readonly input: Input;
	readonly state: State;
	readonly ctx: StepContext;
	readonly transitionCount: number;
}

export interface StateMachineAbortArgs<Input extends JsonValue, Phase extends string, State extends JsonObject> {
	readonly input: Input;
	readonly phase: Phase;
	readonly state: State;
	readonly ctx: StepContext;
	readonly transitionCount: number;
	readonly reason: unknown;
}

export interface StateMachineDefinition<
	Input extends JsonValue,
	Phase extends string,
	State extends JsonObject,
	Output extends JsonValue,
	Name extends string = string,
> {
	readonly name: Name;
	readonly version: number;
	readonly replayCompatibleWith?: readonly number[];
	readonly migrate?: (fromVersion: number, input: JsonValue) => Input;
	readonly initial: (input: Input) => { readonly phase: Phase; readonly state: State };
	readonly phases: {
		readonly [P in Phase]: (
			args: StateMachinePhaseArgs<Input, State>,
		) => Promise<StateMachineTransition<Phase, State, Output>>;
	};
	readonly abort?: (args: StateMachineAbortArgs<Input, Phase, State>) => Promise<Output | undefined>;
	readonly maxTransitions?: number;
}

export interface RunGraphNode {
	readonly run: RunSummary;
	readonly children: readonly RunGraphNode[];
	readonly blockedReason?: RunBlockedReason;
}

export interface RunGraph {
	readonly roots: readonly RunGraphNode[];
	readonly byId: ReadonlyMap<RunId, RunSummary>;
}

export interface RunGraphDiff {
	readonly graph: RunGraph;
	readonly added: readonly RunSummary[];
	readonly updated: readonly RunSummary[];
	readonly removed: readonly RunId[];
}

export interface WatchRunGraphOptions {
	readonly streamId?: StreamId;
	readonly pollIntervalMs?: number;
	readonly signal?: AbortSignal;
	readonly onError?: (error: unknown) => void;
}

const DEFAULT_MAX_TRANSITIONS = 10_000;

function withCleanupSteps(base: StepContextWithCapabilities): StepContext {
	const nativeCleanup = base[CLEANUP_STEP_CONTEXT];
	if (nativeCleanup) return nativeCleanup();
	return {
		...base,
		step: ((key, policy, fn, options) =>
			base.step(key, policy as never, fn, { ...options, allowWhenCancelled: true })) as StepContext["step"],
		scope(name, fn) {
			return base.scope(name, (scoped) => fn(withCleanupSteps(scoped)));
		},
	};
}

export function defineStateMachine<
	Input extends JsonValue,
	Phase extends string,
	State extends JsonObject,
	Output extends JsonValue,
	const Name extends string = string,
>(definition: StateMachineDefinition<Input, Phase, State, Output, Name>): RunHandler<Input, Output, Name> {
	const maxTransitions = definition.maxTransitions ?? DEFAULT_MAX_TRANSITIONS;
	if (!Number.isSafeInteger(maxTransitions) || maxTransitions < 1) {
		throw new RangeError("State machine maxTransitions must be a positive integer");
	}
	return {
		name: definition.name,
		version: definition.version,
		...(definition.replayCompatibleWith ? { replayCompatibleWith: definition.replayCompatibleWith } : {}),
		...(definition.abort ? { supportsAbortHook: true } : {}),
		...(definition.migrate ? { migrate: definition.migrate } : {}),
		async run(ctx: StepContextWithCapabilities, input: Input): Promise<Output> {
			let current = definition.initial(input);
			const invokeAbort = async (transitionCount: number, reason: unknown): Promise<Output> => {
				const result = await ctx.scope(`abort:${transitionCount}:${current.phase}`, (scoped) =>
					definition.abort!({
						input,
						phase: current.phase,
						state: current.state,
						ctx: withCleanupSteps(scoped),
						transitionCount,
						reason,
					}),
				);
				if (result !== undefined) return result;
				throw new Error(`State machine "${definition.name}" aborted`);
			};
			const checkAbortPoint = async (key: StepKey): Promise<{ readonly reason: unknown } | undefined> => {
				const check = await ctx.step(key, "safe", async () => true, { kind: "custom" });
				if (check.status === "cancelled" || (ctx.signal.aborted && check.status === "completed" && !check.replayed)) {
					return { reason: check.status === "cancelled" ? check.reason : ctx.signal.reason };
				}
				return undefined;
			};
			for (let transitionCount = 0; transitionCount < maxTransitions; transitionCount++) {
				if (definition.abort) {
					const aborted = await checkAbortPoint(asStepKey(`sm:${transitionCount}:enter`));
					if (aborted !== undefined) {
						return invokeAbort(transitionCount, aborted.reason);
					}
				}
				if (!Object.hasOwn(definition.phases, current.phase)) {
					throw new Error(
						`State machine "${definition.name}" transitioned to unknown phase "${String(current.phase)}"`,
					);
				}
				const phaseHandler = definition.phases[current.phase];
				const transition = await ctx.scope(`phase:${transitionCount}:${current.phase}`, (scoped) =>
					phaseHandler({ input, state: current.state, ctx: scoped, transitionCount }),
				);
				switch (transition.kind) {
					case "done":
						return transition.output;
					case "next":
						current = { phase: transition.phase, state: transition.state };
						continue;
					case "sleep": {
						await ctx.sleep(asStepKey(`sm:${transitionCount}:sleep`), transition.ms);
						if (definition.abort) {
							const sleepDoneKey = asStepKey(`sm:${transitionCount}:sleep_done`);
							const hasRecorded = ctx[HAS_JOURNAL_STEP]?.(sleepDoneKey) === true;
							if (hasRecorded || ctx.patched(`ark:sm:${transitionCount}:sleep_abort_point`)) {
								const aborted = await checkAbortPoint(sleepDoneKey);
								if (aborted !== undefined) {
									return invokeAbort(transitionCount, aborted.reason);
								}
							}
						}
						current = { phase: transition.phase, state: transition.state };
						continue;
					}
					case "signal": {
						const signalOutcome = await ctx.waitForSignal(
							asStepKey(`sm:${transitionCount}:signal:${transition.name}`),
							transition.name,
							transition.timeoutMs,
						);
						if (signalOutcome.status === "cancelled" && definition.abort) {
							return invokeAbort(transitionCount, signalOutcome.reason);
						}
						current = transition.onSignal(signalOutcome);
						continue;
					}
					default:
						throw new Error(
							`State machine "${definition.name}" returned unknown transition kind "${String((transition as { kind?: unknown }).kind)}"`,
						);
				}
			}
			throw new Error(`State machine "${definition.name}" exceeded maxTransitions (${maxTransitions})`);
		},
	};
}

function computeBlockedReason(engine: Pick<EvuEngine, "execution">, run: RunSummary): RunBlockedReason | undefined {
	if (run.state === "terminal") return undefined;
	if (run.state === "faulted") {
		if (run.fault?.code === "migration_failed") return "migration_failed";
		if (run.fault?.code === "replay_divergence" && run.fault.message.includes("version mismatch")) {
			return "version_mismatch";
		}
		return undefined;
	}
	if (!engine.execution.getHandlerInfo) return undefined;
	const info = engine.execution.getHandlerInfo(run.handlerName);
	if (!info) return "missing_handler";
	if (
		run.handlerVersion > 0 &&
		run.handlerVersion !== info.version &&
		!info.replayCompatibleWith?.includes(run.handlerVersion) &&
		!(run.handlerVersion < info.version && info.hasMigrate)
	) {
		return "version_mismatch";
	}
	return undefined;
}

export async function getRunGraph(
	engine: Pick<EvuEngine, "execution">,
	options: { readonly streamId?: StreamId } = {},
): Promise<RunGraph> {
	const allRuns = await engine.execution.inspect();
	const filtered = options.streamId ? allRuns.filter((r) => r.streamId === options.streamId) : allRuns;
	const byId = new Map<RunId, RunSummary>();
	const childrenByParent = new Map<RunId, RunSummary[]>();

	for (const run of filtered) {
		byId.set(run.runId, run);
	}
	for (const run of filtered) {
		if (run.parentRunId && byId.has(run.parentRunId)) {
			let list = childrenByParent.get(run.parentRunId);
			if (!list) {
				list = [];
				childrenByParent.set(run.parentRunId, list);
			}
			list.push(run);
		}
	}

	const placed = new Set<RunId>();
	function buildNode(run: RunSummary, ancestors: Set<RunId>): RunGraphNode {
		placed.add(run.runId);
		ancestors.add(run.runId);
		const kids = childrenByParent.get(run.runId) ?? [];
		const children: RunGraphNode[] = [];
		for (const kid of kids) {
			if (ancestors.has(kid.runId)) continue;
			children.push(buildNode(kid, ancestors));
		}
		ancestors.delete(run.runId);
		const blockedReason = computeBlockedReason(engine, run);
		return { run, children, ...(blockedReason === undefined ? {} : { blockedReason }) };
	}

	const roots = filtered
		.filter((run) => !run.parentRunId || !byId.has(run.parentRunId))
		.map((run) => buildNode(run, new Set()));
	for (const run of filtered) {
		if (!placed.has(run.runId)) {
			roots.push(buildNode(run, new Set()));
		}
	}
	return { roots, byId };
}

function collectNodeFingerprints(nodes: readonly RunGraphNode[], out: Map<RunId, string>): void {
	for (const node of nodes) {
		out.set(node.run.runId, JSON.stringify({ run: node.run, blockedReason: node.blockedReason ?? null }));
		collectNodeFingerprints(node.children, out);
	}
}

export function watchRunGraph(
	engine: Pick<EvuEngine, "execution">,
	listener: (diff: RunGraphDiff) => void,
	options: WatchRunGraphOptions = {},
): () => void {
	const pollIntervalMs = options.pollIntervalMs ?? 100;
	if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
		throw new RangeError(`watchRunGraph pollIntervalMs must be a positive finite number; got ${pollIntervalMs}`);
	}
	if (options.signal?.aborted) return () => {};

	let stopped = false;
	let inFlight = false;
	let initialized = false;
	let prev = new Map<RunId, string>();
	let timer: ReturnType<typeof setInterval> | undefined;

	const poll = async (): Promise<void> => {
		if (stopped || inFlight) return;
		inFlight = true;
		try {
			const graph = await getRunGraph(engine, options.streamId ? { streamId: options.streamId } : {});
			if (stopped) return;
			const next = new Map<RunId, string>();
			collectNodeFingerprints(graph.roots, next);
			const added: RunSummary[] = [];
			const updated: RunSummary[] = [];
			const removed: RunId[] = [];
			for (const [id, fp] of next) {
				const prevFp = prev.get(id);
				if (prevFp === undefined) added.push(graph.byId.get(id)!);
				else if (prevFp !== fp) updated.push(graph.byId.get(id)!);
			}
			for (const id of prev.keys()) {
				if (!next.has(id)) removed.push(id);
			}
			const changed = !initialized || added.length > 0 || updated.length > 0 || removed.length > 0;
			initialized = true;
			prev = next;
			if (changed) {
				listener({ graph, added, updated, removed });
			}
		} catch (error) {
			try {
				options.onError?.(error);
			} catch {}
		} finally {
			inFlight = false;
		}
	};

	const stop = (): void => {
		if (stopped) return;
		stopped = true;
		clearInterval(timer);
		options.signal?.removeEventListener("abort", stop);
	};

	options.signal?.addEventListener("abort", stop, { once: true });
	timer = setInterval(() => {
		void poll();
	}, pollIntervalMs);
	timer.unref?.();
	void poll();
	return stop;
}
