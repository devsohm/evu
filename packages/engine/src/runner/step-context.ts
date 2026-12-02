import type { JsonValue } from "@evu/core/json";
import {
	ACKNOWLEDGE_CACHED_SCOPE,
	ALL_WITH_CONTEXT,
	CLEANUP_STEP_CONTEXT,
	HAS_JOURNAL_STEP,
} from "../context-capabilities.ts";
import { LeaseLostError, PreconditionFailedError, ReplayDivergenceError, WaitCycleError } from "../errors.ts";
import { parseAbortedAllStepKeys } from "../replay-patches.ts";
import { isChildWaitConditionSatisfied } from "../stores/run-policy.ts";
import {
	asRequestId,
	asRunId,
	asStepKey,
	type CancelReason,
	type ChildHandle,
	type ChildJoinPolicy,
	type GateDecision,
	type InboxId,
	type MultiSignalWaitOutcome,
	type ResolvedGateDecision,
	type RunId,
	type RunOutcome,
	type SignalWaitOutcome,
	type StepContext,
	type StepKey,
	type StepOptions,
	type StepOutcome,
	type StepPolicy,
	type StreamId,
	type WaitChildrenOutcome,
} from "../types.ts";
import { type ActiveInvocation, type AllFrameToken, type JournalStepHost, toCancelReason } from "./invocation.ts";
import { executeJournalStep } from "./step-exec.ts";

export function createJournalStepContext(
	host: JournalStepHost,
	inv: ActiveInvocation,
	scope: string,
	defaultAllowWhenCancelled = false,
	boundFrame?: AllFrameToken,
): StepContext {
	const run = inv.run;
	const currentFrame = () =>
		inv.allFrameStorage ? (inv.currentAllFrame() ?? boundFrame) : (boundFrame ?? inv.currentAllFrame());
	const fullKey = (key: StepKey): StepKey => asStepKey(scope === "" ? key : `${scope}/${key}`);

	const executeStep = <T extends JsonValue>(
		key: StepKey,
		policy: StepPolicy<T>,
		fn: (signal: AbortSignal) => Promise<T>,
		options: StepOptions<T>,
	): Promise<StepOutcome<T>> =>
		executeJournalStep(
			host,
			inv,
			scope,
			key,
			policy,
			fn,
			defaultAllowWhenCancelled ? { ...options, allowWhenCancelled: true } : options,
			currentFrame(),
		);

	const waitForSignalsImpl = async <T extends JsonValue>(
		key: StepKey,
		names: readonly string[],
		singleName: boolean,
		timeoutMs?: number,
	): Promise<MultiSignalWaitOutcome<T> | SignalWaitOutcome<T>> => {
		const frame = currentFrame();
		inv.assertActive(frame);
		if (timeoutMs !== undefined && !Number.isFinite(timeoutMs)) {
			throw new RangeError(`waitForSignal timeoutMs must be a finite number; got ${timeoutMs}`);
		}
		const uniqueNames = singleName ? names : [...new Set(names)];
		const stepKey = fullKey(key);
		const { existing, ordinal } = inv.checkDivergenceAndAssignOrdinal(scope, stepKey, "wait", frame);
		if (existing?.status === "completed") {
			const outcome = existing.value as unknown as MultiSignalWaitOutcome<T> | SignalWaitOutcome<T>;
			const hasSignalName = "name" in outcome;
			if (outcome.status === "signaled" && hasSignalName === singleName) {
				throw new ReplayDivergenceError(
					run.runId,
					`Step "${stepKey}" recorded a signal wait result incompatible with ${singleName ? "waitForSignal" : "waitForSignals"}`,
					stepKey,
				);
			}
			return outcome;
		}
		const startedAt = existing?.startedAt ?? (await host.currentTime());
		inv.assertActive(frame);
		const persistedUntil =
			existing?.status === "parked" &&
			existing.park !== null &&
			typeof existing.park === "object" &&
			"until" in existing.park &&
			typeof existing.park.until === "number"
				? existing.park.until
				: timeoutMs !== undefined
					? startedAt + Math.max(0, timeoutMs)
					: undefined;

		inv.beginAsync();
		try {
			await host.flushPendingPatches(inv);
			inv.assertActive(frame);
			const pollAtStart = existing?.status !== "parked" && persistedUntil === startedAt;
			let now = persistedUntil === undefined ? startedAt : await host.currentTime();
			let conflict: { id: InboxId; error: PreconditionFailedError } | undefined;
			for (;;) {
				inv.assertActive(frame);
				const readBeforeDeadline = persistedUntil !== undefined && now < persistedUntil;
				const inbox = await host.backend.listInbox("run", run.runId);
				inv.assertActive(frame);
				now = await host.currentTime();
				inv.assertActive(frame);
				if (conflict) {
					const { id, error } = conflict;
					if (inbox.some((item) => item.id === id && item.state === "pending")) throw error;
				}
				const signals = inbox
					.filter((item) => item.kind === "signal" && item.name !== undefined)
					.sort((a, b) => a.ordinal - b.ordinal);
				// An older journal can already have assigned a signal before persisting the wait outcome.
				let signal = signals.find(
					(item) =>
						item.state === "delivered" && item.deliveredRunId === run.runId && item.deliveredStepKey === stepKey,
				);
				for (const name of uniqueNames) {
					if (signal) break;
					signal = signals.find(
						(item) =>
							item.state === "pending" &&
							item.name === name &&
							(persistedUntil === undefined ||
								item.signalReceivedAt === undefined ||
								item.signalReceivedAt < persistedUntil ||
								(pollAtStart && item.signalReceivedAt === persistedUntil)),
					);
				}
				if (signal?.name === undefined) {
					// An inbox snapshot taken before the cutoff can miss a timely receipt.
					if (readBeforeDeadline && now >= persistedUntil && !inv.abortController.signal.aborted) continue;
					break;
				}
				const outcome = singleName
					? ({ status: "signaled", value: signal.payload as T } satisfies SignalWaitOutcome<T>)
					: ({ status: "signaled", name: signal.name, value: signal.payload as T } satisfies MultiSignalWaitOutcome<T>);
				try {
					const committed = await host.backend.commitStepOutcome(
						run.runId,
						run.leaseEpoch,
						{
							stepKey,
							scope,
							...inv.rootRevisitMetadata(stepKey, frame),
							ordinalInScope: ordinal,
							stepKind: "wait",
							policy: "safe",
							status: "completed",
							value: outcome as unknown as JsonValue,
							handlerVersion: inv.handler.version,
							startedAt,
							completedAt: now,
						},
						signal.state === "pending" ? [{ kind: "inbox.deliver", ids: [signal.id] }] : [],
						now,
					);
					inv.journal.set(stepKey, committed);
				} catch (error) {
					if (!(error instanceof PreconditionFailedError) || signal.state !== "pending") throw error;
					conflict = { id: signal.id, error };
					continue;
				}
				inv.assertActive(frame);
				return outcome;
			}
			if (inv.abortController.signal.aborted) {
				if (inv.abortController.signal.reason instanceof LeaseLostError) {
					throw inv.abortController.signal.reason;
				}
				const reason = toCancelReason(inv.abortController.signal.reason);
				const outcome: SignalWaitOutcome<T> = { status: "cancelled", reason };
				const committed = await host.backend.commitStepOutcome(
					run.runId,
					run.leaseEpoch,
					{
						stepKey,
						scope,
						...inv.rootRevisitMetadata(stepKey, frame),
						ordinalInScope: ordinal,
						stepKind: "wait",
						policy: "safe",
						status: "completed",
						value: outcome as unknown as JsonValue,
						handlerVersion: inv.handler.version,
						startedAt,
						completedAt: now,
					},
					[],
					now,
				);
				inv.journal.set(stepKey, committed);
				inv.assertActive(frame);
				return outcome;
			}
			if (persistedUntil !== undefined && now >= persistedUntil) {
				for (const name of uniqueNames) {
					if (!inv.hasOtherOpenSignalWaiter(stepKey, name, now)) {
						await host.backend.expireSignal(run.runId, run.leaseEpoch, stepKey, name, now);
						inv.assertActive(frame);
					}
				}
				const outcome: SignalWaitOutcome<T> = { status: "timed_out" };
				const committed = await host.backend.commitStepOutcome(
					run.runId,
					run.leaseEpoch,
					{
						stepKey,
						scope,
						...inv.rootRevisitMetadata(stepKey, frame),
						ordinalInScope: ordinal,
						stepKind: "wait",
						policy: "safe",
						status: "completed",
						value: outcome as unknown as JsonValue,
						handlerVersion: inv.handler.version,
						startedAt,
						completedAt: now,
					},
					[],
					now,
				);
				inv.journal.set(stepKey, committed);
				inv.assertActive(frame);
				return outcome;
			}
			if (existing?.status !== "parked") {
				const parkPayload = singleName
					? { name: uniqueNames[0]!, ...(persistedUntil === undefined ? {} : { until: persistedUntil }) }
					: { signals: [...uniqueNames], ...(persistedUntil === undefined ? {} : { until: persistedUntil }) };
				const committed = await host.backend.commitStepOutcome(
					run.runId,
					run.leaseEpoch,
					{
						stepKey,
						scope,
						...inv.rootRevisitMetadata(stepKey, frame),
						ordinalInScope: ordinal,
						stepKind: "wait",
						policy: "safe",
						status: "parked",
						park: parkPayload,
						handlerVersion: inv.handler.version,
						startedAt,
					},
					[],
					now,
				);
				inv.journal.set(stepKey, committed);
			}
		} finally {
			inv.endAsync();
		}
		inv.registerBlockedWait({
			kind: "signal",
			stepKey,
			signalNames: uniqueNames,
			...(persistedUntil === undefined ? {} : { until: persistedUntil }),
			...(frame ? { frame } : {}),
		});
		return new Promise<never>(() => {});
	};

	const runAll = async <T>(branches: readonly ((branch: StepContext) => Promise<T>)[]): Promise<readonly T[]> => {
		inv.assertActive(currentFrame());
		const frame = inv.beginAllFrame(scope, branches.length, currentFrame());
		const branchContext = createJournalStepContext(host, inv, scope, defaultAllowWhenCancelled, frame);
		try {
			const promises: Promise<T>[] = [];
			for (const branch of branches) {
				if (frame.cancelled) break;
				promises.push(
					inv.runInAllFrame(frame, () => {
						let branchPromise: Promise<T>;
						try {
							branchPromise = Promise.resolve(branch(branchContext));
						} catch (error) {
							inv.finishAllBranch(frame);
							inv.settleAllFrame(frame, true);
							return Promise.reject(error);
						}
						return branchPromise.then(
							(value) => {
								inv.finishAllBranch(frame);
								return value;
							},
							(error) => {
								inv.finishAllBranch(frame);
								inv.settleAllFrame(frame, true);
								throw error;
							},
						);
					}),
				);
			}
			const out = await Promise.all(promises);
			inv.settleAllFrame(frame, false);
			inv.assertActive(frame.parent);
			return out;
		} catch (error) {
			inv.settleAllFrame(frame, true);
			if (inv.isActive(frame.parent)) {
				inv.beginAsync();
				try {
					await host.flushPendingPatches(inv, false);
				} finally {
					inv.endAsync();
				}
				inv.assertActive(frame.parent);
			}
			throw error;
		}
	};

	const ctx: StepContext = {
		runId: run.runId,
		streamId: run.streamId,
		startSeq: run.startSeq,
		pinned: run.pinned,
		signal: boundFrame ? inv.activeSignal(boundFrame) : inv.abortController.signal,
		suspendSignal: inv.suspendController.signal,
		get telemetry() {
			return inv.telemetry ?? host.telemetry;
		},

		step: executeStep as StepContext["step"],

		gate: async (key: StepKey, fn: (signal: AbortSignal) => Promise<GateDecision>): Promise<ResolvedGateDecision> => {
			const frame = currentFrame();
			inv.assertActive(frame);
			const stepKey = fullKey(key);
			const { existing, ordinal } = inv.checkDivergenceAndAssignOrdinal(scope, stepKey, "gate", frame);
			if (existing?.status === "completed") {
				return existing.value as unknown as ResolvedGateDecision;
			}
			inv.beginAsync();
			let decision: GateDecision;
			let signalCursor = 0;
			let registryVersion = host.getLocalRegistryVersion();
			const startedAt = existing?.startedAt ?? host.now();
			try {
				registryVersion = (await host.backend.getRegistryVersion?.()) ?? host.getLocalRegistryVersion();
				const inboxBefore = await host.backend.listInbox("run", run.runId);
				inv.assertActive(frame);
				if (inboxBefore.length > 0) signalCursor = inboxBefore[inboxBefore.length - 1]!.ordinal;
				decision = await fn(inv.activeSignal(frame));
				inv.assertActive(frame);
				if (inv.abortController.signal.reason instanceof LeaseLostError) {
					throw inv.abortController.signal.reason;
				}
				if (inv.abortController.signal.aborted) {
					decision = { decision: "deny", reason: toCancelReason(inv.abortController.signal.reason) };
				}
				if (decision.decision === "park" && decision.until !== undefined && !Number.isFinite(decision.until)) {
					throw new RangeError(`gate park until must be a finite number; got ${decision.until}`);
				}
				await host.flushPendingPatches(inv);
				const now = await host.currentTime();
				inv.assertActive(frame);
				if (decision.decision === "park" && decision.until !== undefined && decision.until <= now) {
					decision = { decision: "deny", reason: "timeout" };
				}
				if (decision.decision === "park") {
					const nextPark = {
						signals: [...decision.signals],
						...(decision.until === undefined ? {} : { until: decision.until }),
					};
					if (existing?.status !== "parked" || JSON.stringify(existing.park) !== JSON.stringify(nextPark)) {
						const committed = await host.backend.commitStepOutcome(
							run.runId,
							run.leaseEpoch,
							{
								stepKey,
								scope,
								...inv.rootRevisitMetadata(stepKey, frame),
								ordinalInScope: ordinal,
								stepKind: "gate",
								policy: "safe",
								status: "parked",
								park: nextPark,
								handlerVersion: inv.handler.version,
								startedAt,
							},
							[],
							now,
						);
						inv.journal.set(stepKey, committed);
					}
				} else {
					const committed = await host.backend.commitStepOutcome(
						run.runId,
						run.leaseEpoch,
						{
							stepKey,
							scope,
							...inv.rootRevisitMetadata(stepKey, frame),
							ordinalInScope: ordinal,
							stepKind: "gate",
							policy: "safe",
							status: "completed",
							value: decision as unknown as JsonValue,
							handlerVersion: inv.handler.version,
							startedAt,
							completedAt: now,
						},
						[],
						now,
					);
					inv.journal.set(stepKey, committed);
					inv.assertActive(frame);
					return decision;
				}
			} finally {
				inv.endAsync();
			}
			inv.registerBlockedWait({
				kind: "gate",
				stepKey,
				gateSignals: decision.signals,
				gateSignalCursor: signalCursor,
				gateRegistryVersion: registryVersion,
				...(decision.until === undefined ? {} : { until: decision.until }),
				...(frame ? { frame } : {}),
			});
			return new Promise<ResolvedGateDecision>(() => {});
		},

		sleep: async (key: StepKey, ms: number): Promise<void> => {
			const frame = currentFrame();
			inv.assertActive(frame);
			if (!Number.isFinite(ms)) {
				throw new RangeError(`sleep duration must be a finite number; got ${ms}`);
			}
			const stepKey = fullKey(key);
			const existing = inv.journal.get(stepKey);
			if (existing?.status === "completed") {
				return inv.runInAllFrame(frame, () => ctx.sleepUntil(key, 0));
			}
			const until =
				existing?.status === "parked" &&
				existing.park !== null &&
				typeof existing.park === "object" &&
				"until" in existing.park &&
				typeof existing.park.until === "number"
					? existing.park.until
					: (await host.currentTime()) + Math.max(0, ms);
			inv.assertActive(frame);
			return inv.runInAllFrame(frame, () => ctx.sleepUntil(key, until));
		},

		sleepUntil: async (key: StepKey, untilMs: number): Promise<void> => {
			const frame = currentFrame();
			inv.assertActive(frame);
			if (!Number.isFinite(untilMs)) {
				throw new RangeError(`sleepUntil timestamp must be a finite number; got ${untilMs}`);
			}
			const stepKey = fullKey(key);
			const { existing, ordinal } = inv.checkDivergenceAndAssignOrdinal(scope, stepKey, "sleep", frame);
			if (existing?.status === "completed") return;
			const persistedUntil =
				existing?.status === "parked" &&
				existing.park !== null &&
				typeof existing.park === "object" &&
				"until" in existing.park &&
				typeof existing.park.until === "number"
					? existing.park.until
					: untilMs;
			const now = await host.currentTime();
			inv.assertActive(frame);
			if (inv.abortController.signal.reason instanceof LeaseLostError) {
				throw inv.abortController.signal.reason;
			}
			const startedAt = existing?.startedAt ?? now;
			if (now >= persistedUntil || inv.abortController.signal.aborted) {
				inv.beginAsync();
				try {
					await host.flushPendingPatches(inv);
					inv.assertActive(frame);
					const committed = await host.backend.commitStepOutcome(
						run.runId,
						run.leaseEpoch,
						{
							stepKey,
							scope,
							...inv.rootRevisitMetadata(stepKey, frame),
							ordinalInScope: ordinal,
							stepKind: "sleep",
							policy: "safe",
							status: "completed",
							value: { until: persistedUntil },
							handlerVersion: inv.handler.version,
							startedAt,
							completedAt: now,
						},
						[],
						now,
					);
					inv.journal.set(stepKey, committed);
					inv.assertActive(frame);
					return;
				} finally {
					inv.endAsync();
				}
			}
			if (existing?.status !== "parked") {
				inv.beginAsync();
				try {
					await host.flushPendingPatches(inv);
					inv.assertActive(frame);
					const committed = await host.backend.commitStepOutcome(
						run.runId,
						run.leaseEpoch,
						{
							stepKey,
							scope,
							...inv.rootRevisitMetadata(stepKey, frame),
							ordinalInScope: ordinal,
							stepKind: "sleep",
							policy: "safe",
							status: "parked",
							park: { until: persistedUntil },
							handlerVersion: inv.handler.version,
							startedAt,
						},
						[],
						now,
					);
					inv.journal.set(stepKey, committed);
				} finally {
					inv.endAsync();
				}
			}
			inv.registerBlockedWait({ kind: "sleep", stepKey, until: persistedUntil, ...(frame ? { frame } : {}) });
			return new Promise<void>(() => {});
		},

		waitForSignal: <T extends JsonValue = JsonValue>(
			key: StepKey,
			name: string,
			timeoutMs?: number,
		): Promise<SignalWaitOutcome<T>> =>
			waitForSignalsImpl<T>(key, [name], true, timeoutMs) as Promise<SignalWaitOutcome<T>>,

		waitForSignals: <T extends JsonValue = JsonValue>(
			key: StepKey,
			names: readonly string[],
			timeoutMs?: number,
		): Promise<MultiSignalWaitOutcome<T>> => {
			if (names.length === 0) {
				return Promise.reject(new RangeError("waitForSignals requires at least one signal name"));
			}
			return waitForSignalsImpl<T>(key, names, false, timeoutMs) as Promise<MultiSignalWaitOutcome<T>>;
		},

		all: runAll,

		scope: async <T>(scopeName: string, fn: (scoped: StepContext) => Promise<T>): Promise<T> => {
			inv.assertActive(currentFrame());
			const childScope = scope === "" ? scopeName : `${scope}/${scopeName}`;
			inv.enterScope(childScope);
			return fn(createJournalStepContext(host, inv, childScope, defaultAllowWhenCancelled, currentFrame()));
		},

		patched: (patchId: string): boolean => {
			inv.assertActive(currentFrame());
			if (inv.patches.has(patchId)) return true;
			for (const key of inv.initialJournalKeys) {
				if (!inv.visited.has(key) && !inv.isAbortedAllStep(key)) return false;
			}
			inv.patches.add(patchId);
			inv.pendingPatches.add(patchId);
			return true;
		},

		now: async (key: StepKey): Promise<number> => {
			const outcome = await executeStep<number>(key, "safe", () => host.currentTime(), { kind: "custom" });
			if (outcome.status !== "completed") throw new Error(`ctx.now("${key}") did not complete: ${outcome.status}`);
			return outcome.value;
		},

		randomSeed: async (key: StepKey): Promise<number> => {
			const outcome = await executeStep<number>(key, "safe", async () => Math.floor(Math.random() * 0x100000000), {
				kind: "custom",
			});
			if (outcome.status !== "completed") {
				throw new Error(`ctx.randomSeed("${key}") did not complete: ${outcome.status}`);
			}
			return outcome.value;
		},

		uuid: async (key: StepKey): Promise<string> => {
			const outcome = await executeStep<string>(key, "safe", async () => globalThis.crypto.randomUUID(), {
				kind: "custom",
			});
			if (outcome.status !== "completed") throw new Error(`ctx.uuid("${key}") did not complete: ${outcome.status}`);
			return outcome.value;
		},

		spawnChild: async <I extends JsonValue, R extends JsonValue = JsonValue>(
			key: StepKey,
			childHandler: string,
			childInput: I,
			opts?: {
				readonly streamId?: StreamId;
				readonly pinned?: JsonValue;
				readonly startSeq?: number;
				readonly isBackground?: boolean;
				readonly abandonOnRestart?: boolean;
				readonly restartLimit?: number;
			},
		): Promise<ChildHandle<R>> => {
			inv.assertActive(currentFrame());
			const childKey = fullKey(key);
			const childRunId = asRunId(`${run.runId}::child::${childKey}`);
			const childReqId = asRequestId(`child:${run.runId}:${childKey}`);
			const outcome = await executeStep<{ readonly runId: string }>(key, "safe", async () => ({ runId: childRunId }), {
				kind: "child",
				commit: () => [
					{
						kind: "child.start",
						spec: {
							streamId: opts?.streamId ?? run.streamId,
							runId: childRunId,
							requestId: childReqId,
							handler: childHandler,
							input: childInput,
							pinned: opts?.pinned === undefined ? run.pinned : opts.pinned,
							startSeq: opts?.startSeq ?? run.startSeq,
							parentRunId: run.runId,
							...(opts?.isBackground === undefined ? {} : { isBackground: opts.isBackground }),
							...(opts?.abandonOnRestart === undefined ? {} : { abandonOnRestart: opts.abandonOnRestart }),
							...(opts?.restartLimit === undefined ? {} : { restartLimit: opts.restartLimit }),
						},
					},
				],
			});
			if (outcome.status !== "completed") {
				throw new Error(`spawnChild("${key}") did not complete: ${outcome.status}`);
			}
			const spawnedId = asRunId(outcome.value.runId);
			return {
				runId: spawnedId,
				join: async (): Promise<RunOutcome<R>> => {
					const joined = await ctx.waitChildren(asStepKey(`${key}:join`), [spawnedId], "allSettled");
					if (joined.status === "cancelled") {
						return { status: "cancelled", reason: joined.reason };
					}
					return joined.ended[0]!.outcome as RunOutcome<R>;
				},
				cancel: async (reason?: CancelReason) => {
					const frame = currentFrame();
					inv.assertActive(frame);
					await host.cancelRunFrom(
						{ runId: run.runId, leaseEpoch: run.leaseEpoch },
						spawnedId,
						reason ?? "run_cancelled",
					);
					inv.assertActive(frame);
				},
			};
		},

		waitChildren: async (
			key: StepKey,
			runIds: readonly RunId[],
			policy: ChildJoinPolicy,
		): Promise<WaitChildrenOutcome> => {
			const frame = currentFrame();
			inv.assertActive(frame);
			const stepKey = fullKey(key);
			const { existing, ordinal } = inv.checkDivergenceAndAssignOrdinal(scope, stepKey, "wait", frame);
			if (existing?.status === "completed") {
				return existing.value as unknown as WaitChildrenOutcome;
			}
			const now = host.now();
			const startedAt = existing?.startedAt ?? now;
			let registeredBlocked = false;
			inv.beginAsync();
			try {
				await host.flushPendingPatches(inv);
				inv.assertActive(frame);
				if (inv.abortController.signal.aborted) {
					if (inv.abortController.signal.reason instanceof LeaseLostError) {
						throw inv.abortController.signal.reason;
					}
					if (!defaultAllowWhenCancelled) {
						const reason = toCancelReason(inv.abortController.signal.reason);
						const outcome: WaitChildrenOutcome = { status: "cancelled", reason };
						const committed = await host.backend.commitStepOutcome(
							run.runId,
							run.leaseEpoch,
							{
								stepKey,
								scope,
								...inv.rootRevisitMetadata(stepKey, frame),
								ordinalInScope: ordinal,
								stepKind: "wait",
								policy: "safe",
								status: "completed",
								value: outcome as unknown as JsonValue,
								handlerVersion: inv.handler.version,
								startedAt,
								completedAt: now,
							},
							[],
							now,
						);
						inv.journal.set(stepKey, committed);
						inv.assertActive(frame);
						return outcome;
					}
				}

				const children = await Promise.all(runIds.map((id) => host.backend.getRun(id)));
				inv.assertActive(frame);
				const ended: { readonly runId: RunId; readonly outcome: RunOutcome }[] = [];
				for (let i = 0; i < runIds.length; i++) {
					const childId = runIds[i]!;
					const child = children[i];
					if (!child) {
						ended.push({
							runId: childId,
							outcome: {
								status: "failed",
								error: {
									name: "RunNotFoundError",
									message: `Child run ${childId} not found`,
									code: "not_found",
								},
							},
						});
					} else if (child.state === "terminal" && child.outcome) {
						ended.push({ runId: child.runId, outcome: child.outcome });
					}
				}
				const hasFailure = ended.some((item) => item.outcome.status !== "completed");
				const satisfied =
					runIds.length === 0 || isChildWaitConditionSatisfied(policy, runIds.length, ended.length, hasFailure);

				if (satisfied) {
					if (policy === "failFast" && hasFailure) {
						for (let i = 0; i < runIds.length; i++) {
							const child = children[i];
							if (child && child.state !== "terminal") {
								inv.assertActive(frame);
								await host.cancelRunFrom(
									{ runId: run.runId, leaseEpoch: run.leaseEpoch },
									child.runId,
									"run_cancelled",
								);
							}
						}
						inv.assertActive(frame);
					}
					const outcome: WaitChildrenOutcome = { status: "settled", ended };
					const committed = await host.backend.commitStepOutcome(
						run.runId,
						run.leaseEpoch,
						{
							stepKey,
							scope,
							...inv.rootRevisitMetadata(stepKey, frame),
							ordinalInScope: ordinal,
							stepKind: "wait",
							policy: "safe",
							status: "completed",
							value: outcome as unknown as JsonValue,
							handlerVersion: inv.handler.version,
							startedAt,
							completedAt: now,
						},
						[],
						now,
					);
					inv.journal.set(stepKey, committed);
					inv.assertActive(frame);
					return outcome;
				}

				inv.pendingWaitTargets.add(runIds);
				const checkWaitGraph = async (includeForegroundChildren = false): Promise<void> => {
					const visited = new Set<RunId>();
					const followWait = (policy: ChildJoinPolicy | undefined, targets: readonly RunId[]): boolean =>
						!includeForegroundChildren || policy === "allSettled" || targets.length === 1;
					const detectCycle = async (target: RunId, path: RunId[]): Promise<RunId[] | undefined> => {
						if (target === run.runId) return [...path, target];
						if (visited.has(target)) return undefined;
						visited.add(target);
						const rec = await host.backend.getRun(target);
						const nextIds = new Set<RunId>(includeForegroundChildren ? [] : host.getActiveWaitTargets(target));
						for (const cw of rec?.waitMeta?.children ?? []) {
							if (followWait(cw.policy, cw.runIds)) {
								for (const cid of cw.runIds) nextIds.add(cid);
							}
						}
						if (rec && rec.state !== "terminal") {
							const abortedSteps = parseAbortedAllStepKeys(rec.patches);
							const targetJournal = await host.backend.getJournal(target);
							for (const entry of targetJournal) {
								if (
									entry.status === "parked" &&
									entry.stepKind === "wait" &&
									entry.leaseEpoch === rec.leaseEpoch &&
									!abortedSteps.has(entry.stepKey) &&
									entry.park &&
									typeof entry.park === "object"
								) {
									const parked = entry.park as {
										readonly runIds?: readonly RunId[];
										readonly policy?: ChildJoinPolicy;
									};
									if (Array.isArray(parked.runIds) && followWait(parked.policy, parked.runIds)) {
										for (const cid of parked.runIds) nextIds.add(cid);
									}
								}
							}
							if (includeForegroundChildren && rec.state !== "faulted") {
								const children = await host.backend.listRuns({ parentRunId: target });
								for (const child of children) {
									if (!child.isBackground && child.state !== "terminal" && child.state !== "faulted") {
										nextIds.add(child.runId);
									}
								}
							}
						}
						for (const nid of nextIds) {
							const found = await detectCycle(nid, [...path, target]);
							if (found) return found;
						}
						return undefined;
					};
					const allTargetsMustCycle = includeForegroundChildren && policy !== "allSettled";
					let foundCycle: RunId[] | undefined;
					for (const target of runIds) {
						if (allTargetsMustCycle) visited.clear();
						const cycle = await detectCycle(target, [run.runId]);
						if (!cycle) {
							if (allTargetsMustCycle) return;
							continue;
						}
						foundCycle ??= cycle;
						if (!allTargetsMustCycle) break;
					}
					if (foundCycle) throw new WaitCycleError(run.runId, foundCycle);
				};
				await checkWaitGraph();
				inv.assertActive(frame);
				const committed = await host.backend.commitStepOutcome(
					run.runId,
					run.leaseEpoch,
					{
						stepKey,
						scope,
						...inv.rootRevisitMetadata(stepKey, frame),
						ordinalInScope: ordinal,
						stepKind: "wait",
						policy: "safe",
						status: "parked",
						park: { runIds: [...runIds], policy },
						handlerVersion: inv.handler.version,
						startedAt,
					},
					[],
					now,
				);
				inv.journal.set(stepKey, committed);
				await checkWaitGraph();
				await checkWaitGraph(true);
				registeredBlocked = true;
			} finally {
				if (registeredBlocked) {
					inv.registerBlockedWait({
						kind: "children",
						stepKey,
						childRunIds: runIds,
						childPolicy: policy,
						...(frame ? { frame } : {}),
					});
				}
				inv.pendingWaitTargets.delete(runIds);
				inv.endAsync();
			}
			return new Promise<WaitChildrenOutcome>(() => {});
		},
	};
	Object.defineProperty(ctx, CLEANUP_STEP_CONTEXT, {
		value: () => createJournalStepContext(host, inv, scope, true, boundFrame),
		enumerable: false,
	});
	Object.defineProperty(ctx, HAS_JOURNAL_STEP, {
		value: (key: StepKey) => inv.journal.has(fullKey(key)),
		enumerable: false,
	});
	Object.defineProperty(ctx, ALL_WITH_CONTEXT, { value: runAll, enumerable: false });
	Object.defineProperty(ctx, ACKNOWLEDGE_CACHED_SCOPE, {
		value: (scopeName: string) => {
			inv.assertActive(currentFrame());
			inv.acknowledgeCachedScope(scope === "" ? scopeName : `${scope}/${scopeName}`);
		},
		enumerable: false,
	});
	return ctx;
}
