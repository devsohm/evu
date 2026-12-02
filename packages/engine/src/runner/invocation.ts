import type { JsonValue } from "@evu/core/json";
import type { TelemetryContext } from "@evu/telemetry";
import { DuplicateStepKeyError, ReplayDivergenceError, RunSuspendedError } from "../errors.ts";
import {
	ABORTED_ALL_PREFIX,
	REPLAY_CHECKPOINT_PREFIX,
	parseAbortedAllPatch,
	parseReplayCheckpointStepKeys,
} from "../replay-patches.ts";
import type {
	CancelReason,
	ChildJoinPolicy,
	CommitEffect,
	EngineMiddleware,
	JournalBackend,
	JournalRecord,
	RunHandler,
	RunId,
	RunRecord,
	RunSummary,
	StepKey,
	StepKind,
	WaitMeta,
} from "../types.ts";

export const ENGINE_CLOSED = Symbol("engine_closed");

export function scheduleMacrotask(fn: () => void): void {
	if (typeof setImmediate === "function") {
		setImmediate(fn);
	} else {
		setTimeout(fn, 0);
	}
}

const VALID_CANCEL_REASONS = new Set<CancelReason>([
	"run_cancelled",
	"conversation_aborted",
	"predecessor_uncertain",
	"timeout",
	"tool_removed",
	"restart_abandoned",
]);

export function toCancelReason(reason: unknown): CancelReason {
	return typeof reason === "string" && VALID_CANCEL_REASONS.has(reason as CancelReason)
		? (reason as CancelReason)
		: "run_cancelled";
}

export function toRunSummary(run: RunRecord): RunSummary {
	return {
		runId: run.runId,
		streamId: run.streamId,
		...(run.parentRunId === undefined ? {} : { parentRunId: run.parentRunId }),
		isBackground: run.isBackground,
		handlerName: run.handlerName,
		handlerVersion: run.handlerVersion,
		state: run.state,
		...(run.outcome === undefined ? {} : { outcome: run.outcome }),
		...(run.fault === undefined ? {} : { fault: run.fault }),
		...(run.wakeAt === undefined ? {} : { wakeAt: run.wakeAt }),
		restartCount: run.restartCount,
		restartLimit: run.restartLimit,
		createdAt: run.createdAt,
		updatedAt: run.updatedAt,
	};
}

export interface AllFrameToken {
	readonly owner: ActiveInvocation;
	readonly frameId: string;
	readonly childAllCountByScope: Map<string, number>;
	cancelled: boolean;
	settled: boolean;
	readonly parent: AllFrameToken | undefined;
	readonly children: Set<AllFrameToken>;
	readonly stepKeys: Set<StepKey>;
	readonly scope: string;
	readonly outerPaused: boolean;
	remaining: number;
	readonly abortController: AbortController;
}

export interface AllFrameStorage {
	getStore(): AllFrameToken | undefined;
	run<R>(store: AllFrameToken | undefined, fn: () => R): R;
}

let allFrameStoragePromise: Promise<AllFrameStorage | null> | undefined;

export async function resolveAllFrameStorage(
	importer: () => Promise<{ readonly AsyncLocalStorage?: new () => AllFrameStorage }> = () => {
		const spec = "node:async_hooks";
		return import(/* @vite-ignore */ spec) as Promise<{
			readonly AsyncLocalStorage?: new () => AllFrameStorage;
		}>;
	},
): Promise<AllFrameStorage | null> {
	try {
		const mod = await importer();
		return mod.AsyncLocalStorage ? new mod.AsyncLocalStorage() : null;
	} catch {
		return null;
	}
}

export function initAllFrameStorage(): Promise<AllFrameStorage | null> {
	if (allFrameStoragePromise === undefined) {
		allFrameStoragePromise = resolveAllFrameStorage();
	}
	return allFrameStoragePromise;
}

export function hasCancelledFrame(frame: AllFrameToken | undefined): boolean {
	for (let cur = frame; cur !== undefined; cur = cur.parent) {
		if (cur.cancelled) return true;
	}
	return false;
}

export function hasFrame(frame: AllFrameToken | undefined, target: AllFrameToken): boolean {
	for (let cur = frame; cur !== undefined; cur = cur.parent) {
		if (cur === target) return true;
	}
	return false;
}

export type BlockedWait =
	| { readonly kind: "sleep"; readonly stepKey: StepKey; readonly until: number; readonly frame?: AllFrameToken }
	| {
			readonly kind: "signal";
			readonly stepKey: StepKey;
			readonly signalNames: readonly string[];
			readonly until?: number;
			readonly frame?: AllFrameToken;
	  }
	| {
			readonly kind: "gate";
			readonly stepKey: StepKey;
			readonly gateSignals: readonly string[];
			readonly gateSignalCursor: number;
			readonly gateRegistryVersion: number;
			readonly until?: number;
			readonly frame?: AllFrameToken;
	  }
	| {
			readonly kind: "children";
			readonly stepKey: StepKey;
			readonly childRunIds: readonly RunId[];
			readonly childPolicy: ChildJoinPolicy;
			readonly frame?: AllFrameToken;
	  };

export interface JournalStepHost {
	readonly backend: JournalBackend;
	readonly middleware: EngineMiddleware;
	readonly telemetry?: TelemetryContext;
	readonly telemetryMetrics?: import("../telemetry.ts").EngineTelemetryInstruments;
	readonly now: () => number;
	readonly currentTime: () => Promise<number>;
	readonly isCrashed: () => boolean;
	readonly getLocalRegistryVersion: () => number;
	readonly flushPendingPatches: (inv: ActiveInvocation, lockUncertain?: boolean) => Promise<void>;
	readonly afterStepCommitted: (committed: JournalRecord, effects: readonly CommitEffect[]) => void;
	readonly cancelRunFrom: (
		caller: Pick<RunRecord, "runId" | "leaseEpoch">,
		runId: RunId,
		reason: CancelReason,
	) => Promise<void>;
	readonly trackStepTimer: (timer: ReturnType<typeof setTimeout>) => () => void;
	readonly getActiveWaitTargets: (runId: RunId) => readonly RunId[];
}

export class ActiveInvocation {
	readonly run: RunRecord;
	readonly handler: RunHandler<JsonValue, JsonValue>;
	readonly abortController = new AbortController();
	readonly suspendController = new AbortController();
	readonly journal = new Map<StepKey, JournalRecord>();
	readonly visited = new Set<StepKey>();
	readonly scopeNextOrdinal = new Map<string, number>();
	readonly blockedWaits: BlockedWait[] = [];
	readonly pendingWaitTargets = new Set<readonly RunId[]>();
	readonly observedUncertain = new Set<StepKey>();
	readonly initialJournalKeys: ReadonlySet<StepKey>;
	readonly patches: Set<string>;
	readonly pendingPatches = new Set<string>();
	readonly abortedAllStepEntries = new Map<StepKey, { readonly bucket: string; readonly ord: number }[]>();
	readonly settledAbortedByBucket = new Map<string, number>();
	readonly rootAllCountByScope = new Map<string, number>();
	readonly allFrameStorage: AllFrameStorage | null;
	telemetry?: TelemetryContext;
	inFlightSteps = 0;
	activeParallelBranches = 0;
	totalParallelDepth = 0;
	suspended = false;
	finished = false;
	notifiedEnd = false;
	stopRenew?: () => void;
	#quiesceScheduled = false;
	#syncAllFrame: AllFrameToken | undefined;
	readonly #activeFallbackFrames: AllFrameToken[] = [];
	readonly #newTopLevelSteps = new Set<StepKey>();
	readonly #checkpointedTopLevelSteps: ReadonlySet<StepKey>;
	readonly #cachedScopes = new Set<string>();
	readonly #enteredScopes = new Set<string>();
	readonly #isClosed: () => boolean;
	readonly #onSuspendReady: () => void;

	constructor(
		run: RunRecord,
		handler: RunHandler<JsonValue, JsonValue>,
		initialJournal: readonly JournalRecord[],
		isClosed: () => boolean,
		onSuspendReady: () => void,
		allFrameStorage: AllFrameStorage | null,
	) {
		this.run = run;
		this.handler = handler;
		this.initialJournalKeys = new Set(initialJournal.map((row) => row.stepKey));
		this.#checkpointedTopLevelSteps = parseReplayCheckpointStepKeys(run.patches, handler.version);
		this.patches = new Set(run.patches);
		for (const patchId of run.patches) {
			if (!patchId.startsWith(ABORTED_ALL_PREFIX)) continue;
			const parsed = parseAbortedAllPatch(patchId);
			if (parsed) {
				this.#recordAbortedAllStep(parsed[2], parsed[0], parsed[1]);
			}
		}
		this.allFrameStorage = allFrameStorage;
		this.#isClosed = isClosed;
		this.#onSuspendReady = onSuspendReady;
		for (const row of initialJournal) {
			this.journal.set(row.stepKey, row);
			const nextOrd = this.scopeNextOrdinal.get(row.scope) ?? 0;
			if (row.ordinalInScope + 1 > nextOrd) {
				this.scopeNextOrdinal.set(row.scope, row.ordinalInScope + 1);
			}
		}
	}

	#recordAbortedAllStep(key: StepKey, bucket: string, ord: number): void {
		let entries = this.abortedAllStepEntries.get(key);
		if (!entries) {
			entries = [];
			this.abortedAllStepEntries.set(key, entries);
		}
		entries.push({ bucket, ord });
	}

	assertReplayComplete(): void {
		if (this.run.handlerVersion !== this.handler.version || this.abortController.signal.aborted) return;
		const cachedScopes = [...this.#cachedScopes];
		for (const stepKey of this.initialJournalKeys) {
			const row = this.journal.get(stepKey)!;
			const settled = row.status === "completed" || row.status === "failed" || row.status === "cancelled";
			if (
				this.visited.has(stepKey) ||
				this.abortedAllStepEntries.has(stepKey) ||
				cachedScopes.some((scope) => row.scope === scope || row.scope.startsWith(`${scope}/`)) ||
				(settled &&
					(this.#enteredScopes.has(row.scope) ||
						(row.rootRevisitVersion !== this.handler.version && !this.#checkpointedTopLevelSteps.has(stepKey))))
			) {
				continue;
			}
			throw new ReplayDivergenceError(
				this.run.runId,
				`Step "${stepKey}" in scope "${row.scope}" was not revisited before the handler completed`,
				stepKey,
			);
		}
	}

	acknowledgeCachedScope(scope: string): void {
		this.#cachedScopes.add(scope);
	}

	enterScope(scope: string): void {
		if (scope !== "") this.#enteredScopes.add(scope);
	}

	rootRevisitMetadata(
		stepKey: StepKey,
		frame: AllFrameToken | undefined,
	): Pick<JournalRecord, "rootRevisitVersion"> | undefined {
		return frame === undefined && this.#newTopLevelSteps.has(stepKey)
			? { rootRevisitVersion: this.handler.version }
			: undefined;
	}

	checkpointReplaySteps(): void {
		const keys = [...this.#newTopLevelSteps].filter((key) => this.journal.has(key));
		if (keys.length === 0) return;
		const patch = `${REPLAY_CHECKPOINT_PREFIX}${JSON.stringify([this.handler.version, keys])}`;
		this.patches.add(patch);
		this.pendingPatches.add(patch);
	}

	currentAllFrame(): AllFrameToken | undefined {
		if (this.allFrameStorage) {
			const frame = this.allFrameStorage.getStore();
			return frame?.owner === this ? frame : undefined;
		}
		if (this.#syncAllFrame) return this.#syncAllFrame;
		if (this.#activeFallbackFrames.length > 1) {
			throw new Error(
				"Nested parallel work without async-local storage must use allWithContext(ctx, branches) and the supplied branch context",
			);
		}
		return this.#activeFallbackFrames[0];
	}

	isAbortedAllStep(stepKey: StepKey): boolean {
		const entries = this.abortedAllStepEntries.get(stepKey);
		return (
			entries !== undefined && entries.some((entry) => entry.ord < (this.settledAbortedByBucket.get(entry.bucket) ?? 0))
		);
	}

	hasOtherOpenSignalWaiter(stepKey: StepKey, name: string, now: number): boolean {
		for (const row of this.journal.values()) {
			if (row.stepKey === stepKey || row.status !== "parked" || this.isAbortedAllStep(row.stepKey)) continue;
			if (row.stepKind !== "wait" && row.stepKind !== "gate") continue;
			const park = row.park as {
				readonly name?: string;
				readonly signals?: readonly string[];
				readonly until?: number;
			};
			if (park.until !== undefined && park.until <= now) continue;
			if (park.signals ? park.signals.includes(name) : park.name === name) return true;
		}
		return false;
	}

	activeSignal(frame?: AllFrameToken): AbortSignal {
		const active = frame ?? this.currentAllFrame();
		return active
			? AbortSignal.any([this.abortController.signal, active.abortController.signal])
			: this.abortController.signal;
	}

	beginAllFrame(scope: string, branchCount: number, parent = this.currentAllFrame()): AllFrameToken {
		const counterMap = parent ? parent.childAllCountByScope : this.rootAllCountByScope;
		const childIdx = counterMap.get(scope) ?? 0;
		counterMap.set(scope, childIdx + 1);
		const frameId = `${parent ? parent.frameId : ""}/${JSON.stringify([scope, childIdx])}`;
		const outerPaused = this.totalParallelDepth > 0;
		this.totalParallelDepth++;
		if (outerPaused) this.activeParallelBranches--;
		this.activeParallelBranches += branchCount;
		const frame: AllFrameToken = {
			owner: this,
			frameId,
			childAllCountByScope: new Map(),
			cancelled: false,
			settled: false,
			parent,
			children: new Set(),
			stepKeys: new Set(),
			scope,
			outerPaused,
			remaining: branchCount,
			abortController: new AbortController(),
		};
		parent?.children.add(frame);
		if (!this.allFrameStorage) {
			this.#activeFallbackFrames.push(frame);
		}
		return frame;
	}

	finishAllBranch(frame: AllFrameToken): void {
		frame.remaining--;
		if (!frame.settled) {
			this.activeParallelBranches--;
			this.maybeScheduleQuiesce();
		}
	}

	settleAllFrame(frame: AllFrameToken, cancel: boolean, isRootCancel = true): void {
		if (frame.settled) return;
		for (const child of [...frame.children]) {
			this.settleAllFrame(child, true, false);
		}
		frame.parent?.children.delete(frame);
		frame.settled = true;
		if (!this.allFrameStorage) {
			this.#activeFallbackFrames.splice(this.#activeFallbackFrames.lastIndexOf(frame), 1);
		}
		if (cancel) {
			frame.cancelled = true;
			frame.abortController.abort(new RunSuspendedError(this.run.runId));
			if (frame.remaining > 0) {
				this.activeParallelBranches -= frame.remaining;
			}
			if (isRootCancel) {
				const bucket = `${frame.parent ? frame.parent.frameId : ""}::${frame.scope}`;
				const abortedOrd = this.settledAbortedByBucket.get(bucket) ?? 0;
				this.settledAbortedByBucket.set(bucket, abortedOrd + 1);
				for (const key of frame.stepKeys) {
					const patchId = `${ABORTED_ALL_PREFIX}${JSON.stringify([bucket, abortedOrd, key])}`;
					if (!this.patches.has(patchId)) {
						this.patches.add(patchId);
						this.pendingPatches.add(patchId);
						this.#recordAbortedAllStep(key, bucket, abortedOrd);
					}
				}
			}
		}
		this.totalParallelDepth--;
		if (frame.outerPaused) this.activeParallelBranches++;
		if (cancel && !this.suspended) {
			for (let i = this.blockedWaits.length - 1; i >= 0; i--) {
				if (hasFrame(this.blockedWaits[i]!.frame, frame)) {
					this.blockedWaits.splice(i, 1);
				}
			}
		}
		this.maybeScheduleQuiesce();
	}

	runInAllFrame<R>(frame: AllFrameToken | undefined, fn: () => R): R {
		if (this.allFrameStorage) return this.allFrameStorage.run(frame, fn);
		const prev = this.#syncAllFrame;
		this.#syncAllFrame = frame;
		try {
			return fn();
		} finally {
			this.#syncAllFrame = prev;
		}
	}

	isActive(frame?: AllFrameToken): boolean {
		return (
			!this.finished && !this.suspended && !this.#isClosed() && !hasCancelledFrame(frame ?? this.currentAllFrame())
		);
	}

	assertActive(frame?: AllFrameToken): void {
		if (!this.isActive(frame)) {
			throw new RunSuspendedError(this.run.runId);
		}
	}

	beginAsync(): void {
		this.inFlightSteps++;
	}

	endAsync(): void {
		this.inFlightSteps--;
		this.maybeScheduleQuiesce();
	}

	lockObservedUncertainSteps(): void {
		if (this.observedUncertain.size === 0) return;
		for (const stepKey of this.observedUncertain) {
			const lockId = `ark:uncertain_locked:${stepKey}`;
			if (!this.patches.has(lockId)) {
				this.patches.add(lockId);
				this.pendingPatches.add(lockId);
			}
		}
		this.observedUncertain.clear();
	}

	registerBlockedWait(wait: BlockedWait): void {
		const frame = wait.frame ?? this.currentAllFrame();
		if (hasCancelledFrame(frame)) return;
		this.blockedWaits.push(frame === undefined ? wait : { ...wait, frame });
		this.maybeScheduleQuiesce();
	}

	maybeScheduleQuiesce(): void {
		if (this.finished || this.suspended || this.#quiesceScheduled) return;
		if (
			this.inFlightSteps === 0 &&
			this.blockedWaits.length > 0 &&
			this.blockedWaits.length >= this.activeParallelBranches
		) {
			this.#quiesceScheduled = true;
			scheduleMacrotask(() => {
				this.#quiesceScheduled = false;
				if (
					!this.finished &&
					!this.suspended &&
					this.inFlightSteps === 0 &&
					this.blockedWaits.length > 0 &&
					this.blockedWaits.length >= this.activeParallelBranches
				) {
					this.#onSuspendReady();
				}
			});
		}
	}

	checkDivergenceAndAssignOrdinal(
		scope: string,
		stepKey: StepKey,
		expectedKind: StepKind,
		frame?: AllFrameToken,
	): {
		readonly existing: JournalRecord | undefined;
		readonly ordinal: number;
	} {
		if (this.visited.has(stepKey)) {
			throw new DuplicateStepKeyError(this.run.runId, stepKey);
		}
		const activeFrame = frame ?? this.currentAllFrame();
		for (let cur = activeFrame; cur !== undefined; cur = cur.parent) {
			cur.stepKeys.add(stepKey);
		}
		const inParallel = activeFrame !== undefined;
		const existing = this.journal.get(stepKey);
		if (existing !== undefined) {
			if (existing.scope !== scope) {
				throw new ReplayDivergenceError(
					this.run.runId,
					`Step "${stepKey}" recorded in scope "${existing.scope}" but invoked in scope "${scope}"`,
					stepKey,
				);
			}
			if (existing.stepKind !== expectedKind) {
				throw new ReplayDivergenceError(
					this.run.runId,
					`Step "${stepKey}" recorded kind "${existing.stepKind}" but code invoked "${expectedKind}"`,
					stepKey,
				);
			}
			if (!inParallel) {
				for (const row of this.journal.values()) {
					if (
						row.scope === scope &&
						row.ordinalInScope < existing.ordinalInScope &&
						row.status !== "started" &&
						!this.visited.has(row.stepKey) &&
						!this.isAbortedAllStep(row.stepKey)
					) {
						throw new ReplayDivergenceError(
							this.run.runId,
							`Step "${row.stepKey}" (ordinal ${row.ordinalInScope}) in scope "${scope}" was skipped before "${stepKey}"`,
							stepKey,
						);
					}
				}
			}
			this.visited.add(stepKey);
			return { existing, ordinal: existing.ordinalInScope };
		}

		if (!inParallel) {
			for (const row of this.journal.values()) {
				if (
					row.scope === scope &&
					row.status !== "started" &&
					!this.visited.has(row.stepKey) &&
					!this.isAbortedAllStep(row.stepKey)
				) {
					throw new ReplayDivergenceError(
						this.run.runId,
						`Unexpected new step "${stepKey}" in scope "${scope}" before unvisited step "${row.stepKey}"`,
						stepKey,
					);
				}
			}
		}
		const ordinal = this.scopeNextOrdinal.get(scope) ?? 0;
		this.scopeNextOrdinal.set(scope, ordinal + 1);
		this.visited.add(stepKey);
		if (this.inFlightSteps === 0 && (scope === "" || !inParallel)) this.#newTopLevelSteps.add(stepKey);
		return { existing: undefined, ordinal };
	}

	buildWaitMeta(): { readonly nextState: "sleeping" | "waiting"; readonly wakeAt?: number; readonly meta: WaitMeta } {
		const sleeps: { readonly stepKey: StepKey; readonly until: number }[] = [];
		const signals: { readonly stepKey: StepKey; readonly name: string; readonly until?: number }[] = [];
		const gates: {
			readonly stepKey: StepKey;
			readonly signals: readonly string[];
			readonly until?: number;
			readonly signalCursor?: number;
			readonly registryVersion?: number;
		}[] = [];
		const children: {
			readonly stepKey: StepKey;
			readonly runIds: readonly RunId[];
			readonly policy: ChildJoinPolicy;
		}[] = [];
		let earliestWake: number | undefined;
		for (const wait of this.blockedWaits) {
			if (
				wait.kind !== "children" &&
				wait.until !== undefined &&
				(earliestWake === undefined || wait.until < earliestWake)
			) {
				earliestWake = wait.until;
			}
			if (wait.kind === "sleep") {
				sleeps.push({ stepKey: wait.stepKey, until: wait.until });
			} else if (wait.kind === "signal") {
				for (const signalName of wait.signalNames) {
					signals.push({
						stepKey: wait.stepKey,
						name: signalName,
						...(wait.until === undefined ? {} : { until: wait.until }),
					});
				}
			} else if (wait.kind === "gate") {
				gates.push({
					stepKey: wait.stepKey,
					signals: wait.gateSignals,
					...(wait.until === undefined ? {} : { until: wait.until }),
					signalCursor: wait.gateSignalCursor,
					registryVersion: wait.gateRegistryVersion,
				});
			} else {
				children.push({
					stepKey: wait.stepKey,
					runIds: wait.childRunIds,
					policy: wait.childPolicy,
				});
			}
		}
		const nextState: "sleeping" | "waiting" = children.length > 0 ? "waiting" : "sleeping";
		return {
			nextState,
			...(earliestWake === undefined ? {} : { wakeAt: earliestWake }),
			meta: {
				...(sleeps.length === 0 ? {} : { sleeps }),
				...(signals.length === 0 ? {} : { signals }),
				...(gates.length === 0 ? {} : { gates }),
				...(children.length === 0 ? {} : { children }),
			},
		};
	}
}
