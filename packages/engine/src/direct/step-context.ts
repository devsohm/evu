import { copyJson, type JsonValue } from "@evu/core/json";
import type { TelemetryContext } from "@evu/telemetry";
import { CLEANUP_STEP_CONTEXT } from "../context-capabilities.ts";
import { assertValidEffectsForPolicy } from "../effects.ts";
import {
	DuplicateStepKeyError,
	NotAppliedError,
	RunSuspendedError,
	serializeError,
	WaitCycleError,
} from "../errors.ts";
import { ENGINE_STEP_SPAN } from "../telemetry.ts";
import type {
	AppendRange,
	CancelReason,
	ChildHandle,
	ChildJoinPolicy,
	CommitEffect,
	EngineMiddleware,
	EventStore,
	ExecutionDriver,
	GateDecision,
	InboxId,
	InboxRecord,
	MultiSignalWaitOutcome,
	RequestId,
	ResolvedGateDecision,
	RunId,
	RunOutcome,
	RunSummary,
	SignalWaitOutcome,
	StartRunRequest,
	StepContext,
	StepKey,
	StepOptions,
	StepOutcome,
	StepPolicy,
	WaitChildrenOutcome,
} from "../types.ts";

export interface QueuedSignal {
	readonly seq: number;
	readonly inboxId: InboxId;
	readonly payload: JsonValue;
}

interface SignalWaiter {
	(): void;
	readonly expireIfDue?: (receivedAt: number) => void;
}

export interface LiveRun {
	summary: RunSummary;
	readonly spec: StartRunRequest;
	readonly controller: AbortController;
	readonly promise: Promise<RunOutcome>;
	readonly signals: Map<string, QueuedSignal[]>;
	readonly signalWaiters: Map<string, Set<SignalWaiter>>;
	readonly expiredSignals: Set<string>;
	readonly gateWaiters: Set<() => void>;
	readonly children: Set<RunId>;
	readonly activeWaitSets: Set<readonly RunId[]>;
	readonly seenSteps: Set<StepKey>;
	telemetry?: TelemetryContext;
	signalSeq: number;
	cancelReason?: CancelReason;
}

export interface DirectStepContextHost {
	readonly events: EventStore;
	readonly execution: ExecutionDriver;
	readonly runs: ReadonlyMap<RunId, LiveRun>;
	readonly inboxById: ReadonlyMap<InboxId, InboxRecord>;
	readonly middleware?: EngineMiddleware;
	readonly telemetry?: TelemetryContext;
	readonly clock: () => number;
	readonly getRegistryVersion: () => number;
	readonly assertOpen: () => void;
	readonly replaceInbox: (updated: InboxRecord) => void;
	readonly scheduleTimer: (cb: () => void, ms: number) => () => void;
	readonly awaitRun: <R extends JsonValue = JsonValue>(live: LiveRun, signal?: AbortSignal) => Promise<RunOutcome<R>>;
	readonly applyEffects: (
		effects: readonly CommitEffect[],
		live: LiveRun,
		stepKey: StepKey,
	) => Promise<{ readonly appendRanges: AppendRange[]; readonly headSeq?: number }>;
}

const clone = <T extends JsonValue>(value: T): T => copyJson(value, { omitUndefinedProperties: true }) as T;

function assertFiniteDelay(value: number, label: string): void {
	if (typeof value !== "number" || !Number.isFinite(value)) {
		throw new RangeError(`${label} must be a finite number`);
	}
}

export function createDirectStepContext(
	host: DirectStepContextHost,
	live: LiveRun,
	scopePrefix: string,
	defaultAllowWhenCancelled = false,
): StepContext {
	const assertActive = (): void => {
		if (live.summary.state !== "running") throw new RunSuspendedError(live.spec.runId);
	};
	const resolveKey = (key: StepKey): StepKey => (scopePrefix ? (`${scopePrefix}/${key}` as StepKey) : key);
	const claimStepKey = (rawKey: StepKey): StepKey => {
		assertActive();
		const key = resolveKey(rawKey);
		if (live.seenSteps.has(key)) {
			throw new DuplicateStepKeyError(live.spec.runId, key);
		}
		live.seenSteps.add(key);
		return key;
	};
	const sleepDuration = async (ms: number): Promise<void> => {
		if (ms <= 0 || live.controller.signal.aborted) return;
		await new Promise<void>((resolve) => {
			let settled = false;
			let clearTimer: (() => void) | undefined;
			const done = () => {
				settled = true;
				clearTimer?.();
				live.controller.signal.removeEventListener("abort", done);
				resolve();
			};
			clearTimer = host.scheduleTimer(done, ms);
			if (!settled) {
				live.controller.signal.addEventListener("abort", done, { once: true });
			}
		});
	};

	const waitForSignalsImpl = async <T extends JsonValue>(
		rawKey: StepKey,
		names: readonly string[],
		singleName: boolean,
		timeoutMs?: number,
	): Promise<MultiSignalWaitOutcome<T> | SignalWaitOutcome<T>> => {
		if (timeoutMs !== undefined) assertFiniteDelay(timeoutMs, "waitForSignal timeoutMs");
		const stepKey = claimStepKey(rawKey);
		const uniqueNames = singleName ? names : [...new Set(names)];
		for (const name of uniqueNames) live.expiredSignals.delete(name);
		const deliverNext = (name: string, q: QueuedSignal[]): MultiSignalWaitOutcome<T> | SignalWaitOutcome<T> => {
			const entry = q.shift()!;
			const inboxItem = host.inboxById.get(entry.inboxId)!;
			host.replaceInbox({
				...inboxItem,
				state: "delivered",
				deliveredRunId: live.spec.runId,
				deliveredStepKey: stepKey,
			});
			const value = clone(entry.payload) as T;
			return singleName ? { status: "signaled", value } : { status: "signaled", name, value };
		};
		for (const name of uniqueNames) {
			const queue = live.signals.get(name);
			if (queue && queue.length > 0) {
				return deliverNext(name, queue);
			}
		}
		if (live.controller.signal.aborted) {
			return { status: "cancelled", reason: live.cancelReason! };
		}
		const deadline = timeoutMs === undefined ? undefined : host.clock() + timeoutMs;
		return new Promise<MultiSignalWaitOutcome<T> | SignalWaitOutcome<T>>((resolve) => {
			let clearTimer: (() => void) | undefined;
			const cleanup = () => {
				for (const name of uniqueNames) {
					const set = live.signalWaiters.get(name)!;
					set.delete(waiter);
					if (set.size === 0) live.signalWaiters.delete(name);
				}
				live.controller.signal.removeEventListener("abort", onAbort);
				clearTimer?.();
			};
			const onSignal = () => {
				for (const name of uniqueNames) {
					const q = live.signals.get(name);
					if (q && q.length > 0) {
						cleanup();
						resolve(deliverNext(name, q));
						return;
					}
				}
			};
			const onAbort = () => {
				cleanup();
				resolve({ status: "cancelled", reason: live.cancelReason! });
			};
			const onTimeout = () => {
				cleanup();
				for (const name of uniqueNames) {
					if (!live.signalWaiters.has(name)) live.expiredSignals.add(name);
				}
				resolve({ status: "timed_out" });
			};
			const waiter: SignalWaiter =
				deadline === undefined
					? onSignal
					: Object.assign(onSignal, {
							expireIfDue(receivedAt: number) {
								if (receivedAt >= deadline) onTimeout();
							},
						});
			for (const name of uniqueNames) {
				let waiters = live.signalWaiters.get(name);
				if (!waiters) {
					waiters = new Set();
					live.signalWaiters.set(name, waiters);
				}
				waiters.add(waiter);
			}
			live.controller.signal.addEventListener("abort", onAbort, { once: true });
			if (timeoutMs !== undefined) {
				clearTimer = host.scheduleTimer(onTimeout, timeoutMs);
			}
		});
	};

	const assertNoWaitCycle = (runIds: readonly RunId[]): void => {
		const visited = new Set<RunId>();
		const detectCycle = (target: RunId, path: RunId[]): RunId[] | undefined => {
			if (target === live.spec.runId) return [...path, target];
			if (visited.has(target)) return undefined;
			visited.add(target);
			const rec = host.runs.get(target);
			if (rec) {
				for (const waitSet of rec.activeWaitSets) {
					for (const nid of waitSet) {
						const found = detectCycle(nid, [...path, target]);
						if (found) return found;
					}
				}
			}
			return undefined;
		};
		for (const target of runIds) {
			const cycle = detectCycle(target, [live.spec.runId]);
			if (cycle) throw new WaitCycleError(live.spec.runId, cycle);
		}
	};

	const ctx: StepContext = {
		runId: live.spec.runId,
		streamId: live.spec.streamId,
		startSeq: live.spec.startSeq,
		pinned: live.spec.pinned,
		signal: live.controller.signal,
		get telemetry(): TelemetryContext | undefined {
			return live.telemetry;
		},

		step: (async <T extends JsonValue>(
			rawKey: StepKey,
			policy: StepPolicy<T>,
			fn: (signal: AbortSignal) => Promise<T>,
			stepOptions: StepOptions<T>,
		): Promise<StepOutcome<T>> => {
			if (stepOptions.timeoutMs !== undefined) {
				if (!Number.isFinite(stepOptions.timeoutMs) || stepOptions.timeoutMs < 0) {
					throw new RangeError(`step timeoutMs must be a non-negative finite number; got ${stepOptions.timeoutMs}`);
				}
			}
			const key = claimStepKey(rawKey);
			const allowWhenCancelled = stepOptions.allowWhenCancelled || defaultAllowWhenCancelled;
			if (live.controller.signal.aborted && !allowWhenCancelled) {
				return { status: "cancelled", reason: live.cancelReason!, acknowledged: true };
			}
			const startedAt = host.clock();
			const stepController = new AbortController();
			const onAbort = () => stepController.abort(live.controller.signal.reason);
			if (!allowWhenCancelled) {
				live.controller.signal.addEventListener("abort", onAbort, { once: true });
			}
			let clearTimer: (() => void) | undefined;
			let timedOut = false;
			if (stepOptions.timeoutMs !== undefined) {
				clearTimer = host.scheduleTimer(() => {
					timedOut = true;
					stepController.abort(new Error("Step timeout"));
				}, stepOptions.timeoutMs);
			}
			const policyKind = policy === "safe" ? "safe" : "once";
			const baseRun = host.middleware?.wrapStep
				? () =>
						host.middleware!.wrapStep!(
							fn,
							{ runId: live.spec.runId, key, kind: stepOptions.kind, policy },
							stepController.signal,
						)
				: () => fn(stepController.signal);
			const activeTelemetry = live.telemetry ?? host.telemetry;
			const runFn = activeTelemetry
				? () =>
						activeTelemetry.startSpan(
							{
								name: ENGINE_STEP_SPAN,
								attributes: { "evu.run_id": live.spec.runId, "evu.step_key": key, "evu.step_kind": stepOptions.kind },
							},
							async () => await baseRun(),
						)
				: baseRun;
			let value: T;
			try {
				value = await runFn();
			} catch (error) {
				assertActive();
				if (policyKind === "once" && error instanceof NotAppliedError) {
					return {
						status: "failed",
						error: serializeError(error),
						attempts: 1,
						notApplied: true,
					};
				}
				if (policyKind === "once") {
					const reason =
						!allowWhenCancelled && live.controller.signal.aborted
							? "cancel_unacknowledged"
							: timedOut
								? "timeout"
								: "crash";
					if (typeof policy === "object" && policy.reconcile) {
						let reconciled:
							| { readonly status: "completed"; readonly value: T }
							| { readonly status: "not_applied" }
							| { readonly status: "still_uncertain" }
							| undefined;
						try {
							reconciled = await policy.reconcile({ startedAt, attemptEpoch: 1 }, live.controller.signal);
						} catch {}
						assertActive();
						if (reconciled?.status === "completed") {
							const effects = stepOptions.commit ? stepOptions.commit(reconciled.value) : [];
							assertValidEffectsForPolicy(policyKind, effects);
							const applied = await host.applyEffects(effects, live, key);
							return {
								status: "completed",
								value: reconciled.value,
								startedAt,
								completedAt: host.clock(),
								replayed: false,
								...(applied.headSeq !== undefined ? { headSeq: applied.headSeq } : {}),
								...(applied.appendRanges.length ? { appendRanges: applied.appendRanges } : {}),
							};
						}
						if (reconciled?.status === "not_applied") {
							return {
								status: "failed",
								error: { name: "NotAppliedError", message: `Reconcile confirmed step "${key}" was not applied` },
								attempts: 1,
								notApplied: true,
							};
						}
					}
					return { status: "uncertain", startedAt, attemptEpoch: 1, reason };
				}
				if (!allowWhenCancelled && live.controller.signal.aborted) {
					return { status: "cancelled", reason: live.cancelReason!, acknowledged: true };
				}
				if (timedOut) {
					return { status: "cancelled", reason: "timeout", acknowledged: true };
				}
				return {
					status: "failed",
					error: serializeError(error),
					attempts: 1,
					notApplied: true,
				};
			} finally {
				clearTimer?.();
				live.controller.signal.removeEventListener("abort", onAbort);
			}
			assertActive();
			const effects = stepOptions.commit ? stepOptions.commit(value) : [];
			assertValidEffectsForPolicy(policyKind, effects);
			const applied = await host.applyEffects(effects, live, key);
			return {
				status: "completed",
				value,
				startedAt,
				completedAt: host.clock(),
				replayed: false,
				...(applied.headSeq !== undefined ? { headSeq: applied.headSeq } : {}),
				...(applied.appendRanges.length ? { appendRanges: applied.appendRanges } : {}),
			};
		}) as StepContext["step"],

		async gate(rawKey: StepKey, fn: (signal: AbortSignal) => Promise<GateDecision>): Promise<ResolvedGateDecision> {
			claimStepKey(rawKey);
			let cursor = live.signalSeq;
			let seenRegistryVersion = host.getRegistryVersion();
			for (;;) {
				if (live.controller.signal.aborted) {
					return { decision: "deny", reason: live.cancelReason! };
				}
				const decision = await fn(live.controller.signal);
				if (live.controller.signal.aborted) {
					return { decision: "deny", reason: live.cancelReason! };
				}
				if (decision.decision !== "park") return decision;
				if (decision.until !== undefined) {
					assertFiniteDelay(decision.until, "gate park until");
					if (decision.until <= host.clock()) {
						return { decision: "deny", reason: "timeout" };
					}
				}
				await new Promise<void>((resolve) => {
					let clearTimer: (() => void) | undefined;
					const finish = () => {
						live.gateWaiters.delete(finish);
						for (const sig of decision.signals) {
							const set = live.signalWaiters.get(sig);
							if (set) {
								set.delete(finish);
								if (set.size === 0) live.signalWaiters.delete(sig);
							}
						}
						live.controller.signal.removeEventListener("abort", finish);
						clearTimer?.();
						resolve();
					};
					live.gateWaiters.add(finish);
					if (host.getRegistryVersion() > seenRegistryVersion) {
						finish();
						return;
					}
					for (const sig of decision.signals) {
						let waiters = live.signalWaiters.get(sig);
						if (!waiters) {
							waiters = new Set();
							live.signalWaiters.set(sig, waiters);
						}
						waiters.add(finish);
						const q = live.signals.get(sig);
						if (q && q.some((entry) => entry.seq > cursor)) {
							finish();
							return;
						}
					}
					live.controller.signal.addEventListener("abort", finish, { once: true });
					if (decision.until !== undefined) {
						clearTimer = host.scheduleTimer(finish, decision.until - host.clock());
					}
				});
				cursor = live.signalSeq;
				seenRegistryVersion = host.getRegistryVersion();
			}
		},

		async sleep(rawKey: StepKey, ms: number): Promise<void> {
			assertFiniteDelay(ms, "sleep duration");
			claimStepKey(rawKey);
			await sleepDuration(ms);
		},

		async sleepUntil(rawKey: StepKey, untilMs: number): Promise<void> {
			assertFiniteDelay(untilMs, "sleepUntil timestamp");
			claimStepKey(rawKey);
			await sleepDuration(Math.max(0, untilMs - host.clock()));
		},

		waitForSignal<T extends JsonValue = JsonValue>(
			rawKey: StepKey,
			name: string,
			timeoutMs?: number,
		): Promise<SignalWaitOutcome<T>> {
			return waitForSignalsImpl<T>(rawKey, [name], true, timeoutMs) as Promise<SignalWaitOutcome<T>>;
		},

		waitForSignals<T extends JsonValue = JsonValue>(
			rawKey: StepKey,
			names: readonly string[],
			timeoutMs?: number,
		): Promise<MultiSignalWaitOutcome<T>> {
			if (names.length === 0) {
				return Promise.reject(new RangeError("waitForSignals requires at least one signal name"));
			}
			return waitForSignalsImpl<T>(rawKey, names, false, timeoutMs) as Promise<MultiSignalWaitOutcome<T>>;
		},

		async all<T>(branches: readonly (() => Promise<T>)[]): Promise<readonly T[]> {
			return Promise.all(branches.map((branch) => branch()));
		},

		async scope<T>(scopeName: string, fn: (scoped: StepContext) => Promise<T>): Promise<T> {
			const nextPrefix = scopePrefix ? `${scopePrefix}/${scopeName}` : scopeName;
			return fn(createDirectStepContext(host, live, nextPrefix, defaultAllowWhenCancelled));
		},

		patched(_patchId: string): boolean {
			return true;
		},

		async now(rawKey: StepKey): Promise<number> {
			claimStepKey(rawKey);
			return host.clock();
		},

		async randomSeed(rawKey: StepKey): Promise<number> {
			claimStepKey(rawKey);
			return Math.floor(Math.random() * 0x100000000);
		},

		async uuid(rawKey: StepKey): Promise<string> {
			claimStepKey(rawKey);
			return globalThis.crypto.randomUUID();
		},

		async spawnChild<I extends JsonValue, R extends JsonValue = JsonValue>(
			key: StepKey,
			handlerName: string,
			input: I,
			childOptions: Parameters<StepContext["spawnChild"]>[3] = {},
		): Promise<ChildHandle<R>> {
			host.assertOpen();
			const stepKey = claimStepKey(key);
			if (!defaultAllowWhenCancelled && live.controller.signal.aborted) {
				throw new Error(`spawnChild("${key}") cancelled: ${live.cancelReason!}`);
			}
			const childRunId = `child:${live.spec.runId}:${stepKey}:${globalThis.crypto.randomUUID().slice(0, 8)}` as RunId;
			const childStreamId = childOptions.streamId ?? live.spec.streamId;
			const stream = await host.events.getStream(childStreamId);
			host.assertOpen();
			if (!defaultAllowWhenCancelled && live.controller.signal.aborted) {
				throw new Error(`spawnChild("${key}") cancelled: ${live.cancelReason!}`);
			}
			const startSeq = childOptions.startSeq ?? (stream ? Math.max(0, stream.nextSeq - 1) : 0);
			await host.execution.startRun({
				streamId: childStreamId,
				runId: childRunId,
				requestId: `req:${childRunId}` as RequestId,
				handler: handlerName,
				input,
				pinned: childOptions.pinned === undefined ? live.spec.pinned : childOptions.pinned,
				startSeq,
				parentRunId: live.spec.runId,
				isBackground: childOptions.isBackground ?? false,
				abandonOnRestart: childOptions.abandonOnRestart,
				restartLimit: childOptions.restartLimit,
			});
			live.children.add(childRunId);
			return {
				runId: childRunId,
				join: async (): Promise<RunOutcome<R>> => {
					const waitSet: readonly RunId[] = [childRunId];
					assertNoWaitCycle(waitSet);
					live.activeWaitSets.add(waitSet);
					try {
						return await host.awaitRun<R>(
							host.runs.get(childRunId)!,
							defaultAllowWhenCancelled ? undefined : live.controller.signal,
						);
					} catch {
						return { status: "cancelled", reason: live.cancelReason! };
					} finally {
						live.activeWaitSets.delete(waitSet);
					}
				},
				cancel: (reason?: CancelReason) => host.execution.cancel(childRunId, reason),
			};
		},

		async waitChildren(
			rawKey: StepKey,
			runIds: readonly RunId[],
			policy: ChildJoinPolicy,
		): Promise<WaitChildrenOutcome> {
			claimStepKey(rawKey);
			if (!defaultAllowWhenCancelled && live.controller.signal.aborted) {
				return { status: "cancelled", reason: live.cancelReason! };
			}
			if (runIds.length === 0) return { status: "settled", ended: [] };
			assertNoWaitCycle(runIds);
			live.activeWaitSets.add(runIds);
			const waitController = new AbortController();
			const onParentAbort = () => waitController.abort(live.controller.signal.reason);
			if (!defaultAllowWhenCancelled) {
				live.controller.signal.addEventListener("abort", onParentAbort, { once: true });
			}
			const awaitChild = async (runId: RunId): Promise<{ readonly runId: RunId; readonly outcome: RunOutcome }> => {
				const child = host.runs.get(runId);
				if (!child) {
					return {
						runId,
						outcome: {
							status: "failed",
							error: { name: "MissingChildError", message: `Unknown child runId "${runId}"` },
						},
					};
				}
				const outcome = await host.awaitRun(child, waitController.signal);
				return { runId, outcome };
			};
			try {
				if (policy === "any") {
					const first = await Promise.race(runIds.map(awaitChild));
					return { status: "settled", ended: [first] };
				}
				if (policy === "failFast") {
					const ended = await new Promise<readonly { readonly runId: RunId; readonly outcome: RunOutcome }[]>(
						(resolve, reject) => {
							const results = new Array<{ readonly runId: RunId; readonly outcome: RunOutcome }>(runIds.length);
							let remaining = runIds.length;
							let settled = false;
							for (let i = 0; i < runIds.length; i++) {
								const runId = runIds[i]!;
								void awaitChild(runId).then(
									(res) => {
										if (settled) return;
										if (res.outcome.status !== "completed") {
											settled = true;
											void Promise.allSettled(
												runIds
													.filter((other) => other !== runId)
													.map((other) => host.execution.cancel(other, "run_cancelled")),
											).then(() => resolve([res]));
											return;
										}
										results[i] = res;
										remaining--;
										if (remaining === 0) {
											settled = true;
											resolve(results);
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
					return { status: "settled", ended };
				}
				const allResults = await Promise.all(runIds.map(awaitChild));
				return { status: "settled", ended: allResults };
			} catch {
				return { status: "cancelled", reason: live.cancelReason! };
			} finally {
				live.activeWaitSets.delete(runIds);
				live.controller.signal.removeEventListener("abort", onParentAbort);
				waitController.abort();
			}
		},
	};
	Object.defineProperty(ctx, CLEANUP_STEP_CONTEXT, {
		value: () => createDirectStepContext(host, live, scopePrefix, true),
		enumerable: false,
	});
	return ctx;
}
