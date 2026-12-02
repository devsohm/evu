import type { JsonValue } from "@evu/core/json";
import { canonicalJson, compareCodeUnit } from "../effects.ts";
import { LeaseLostError, PreconditionFailedError, type SerializedError } from "../errors.ts";
import { compareAndSetMemoryRecordSync, createMemoryEventStore, ensureMemoryStreamSync } from "./memory/events.ts";
import { commitMemoryStepOutcome, recordMemoryStepStarted, type MemoryJournalHost } from "./memory/journal.ts";
import {
	cloneJournalRecord,
	cloneJson as clone,
	createEmptyMemoryState,
	type MemoryBackendState,
} from "./memory/state.ts";
import { ABORT_HOOK_PATCH, decideInterruptedRunRecovery, isChildWaitConditionSatisfied } from "./run-policy.ts";
import { decideLegacySignalAdmission, decideSignalAdmission, type SignalCommandVersion } from "./signal-admission.ts";
import {
	asInboxId,
	asRunId,
	type AdmitResult,
	type CancelReason,
	type CommitEffect,
	type EngineCapabilities,
	type EventStore,
	type InboxId,
	type InboxRecord,
	type JournalBackend,
	type JournalRecord,
	type RequestId,
	type RunId,
	type RunOutcome,
	type RunRecord,
	type RunState,
	type SignalDeliverResult,
	type StartRunRequest,
	type StepKey,
	type StreamId,
	type SubmissionDraft,
	type WaitMeta,
} from "../types.ts";

export { createEmptyMemoryState, type MemoryBackendState };

const digestJson = (value: unknown): string => canonicalJson(value);

export interface MemoryBackendOptions {
	readonly now?: () => number;
}

export class MemoryJournalBackend implements JournalBackend {
	readonly capabilities: EngineCapabilities = {
		durable: true,
		atomicEffects: true,
		durableMarkers: "os-cache",
		timers: "in-process",
		multiNodeLeases: true,
		transactionalAdmit: false,
		supportsForks: true,
		supportsReplayDivergence: true,
		supportsConditionalSnapshots: true,
	};
	readonly events: EventStore;
	readonly now: () => number;
	readonly state: MemoryBackendState;
	readonly #journalHost: MemoryJournalHost;

	constructor(options: MemoryBackendOptions = {}, existingState?: MemoryBackendState) {
		this.now = options.now ?? (() => Date.now());
		this.state = existingState ?? createEmptyMemoryState();
		this.events = createMemoryEventStore(this.state, this.now);
		this.#journalHost = {
			state: this.state,
			now: this.now,
			assertLease: (runId, leaseEpoch) => this.assertLease(runId, leaseEpoch),
			deliverSignalSync: (runId, name, requestId, payload, now, commandVersion) =>
				this.deliverSignalSync(runId, name, requestId, payload, now, commandVersion),
			startRunSync: (spec, now) => this.startRunSync(spec, now),
		};
	}

	getRegistryVersion(): number {
		return this.state.registryVersion;
	}

	private terminateOrDrainRunSync(
		runId: RunId,
		run: RunRecord,
		outcome: RunOutcome,
		now: number,
		extra: Partial<RunRecord> = {},
	): readonly RunId[] {
		const nonTerminalChildren = this.nonTerminalForegroundChildren(runId);
		const cancelledChildren: RunId[] = [];
		if (nonTerminalChildren.length > 0 && outcome.status !== "completed") {
			const reason: CancelReason = outcome.status === "cancelled" ? outcome.reason : "run_cancelled";
			for (const child of nonTerminalChildren) {
				cancelledChildren.push(...this.cancelRunSync(child.runId, reason, now, { cascadeBackground: false }));
			}
		}
		const remaining = this.liveForegroundChildren(runId);
		if (remaining.length > 0) {
			this.state.runs.set(runId, {
				...run,
				...extra,
				state: "completing",
				outcome,
				ownerId: undefined,
				leaseUntil: undefined,
				wakeAt: undefined,
				waitMeta: undefined,
				updatedAt: now,
			});
			return cancelledChildren;
		}
		this.state.runs.set(runId, {
			...run,
			...extra,
			state: "terminal",
			outcome,
			ownerId: undefined,
			leaseUntil: undefined,
			wakeAt: undefined,
			waitMeta: undefined,
			updatedAt: now,
		});
		this.releaseStreamWriterIfOwned(run.streamId, runId);
		return cancelledChildren;
	}

	private recoverInterruptedRunSync(
		runId: RunId,
		current: RunRecord,
		reason: "crash" | "lease_lost",
		now: number,
	): { readonly terminated: boolean; readonly nextRestartCount: number } {
		this.transitionInterruptedOnceSteps(runId, reason);
		const decision = decideInterruptedRunRecovery(current);
		if (decision.action === "terminate") {
			this.terminateOrDrainRunSync(runId, current, decision.outcome, now, {
				...(decision.cancelRequested !== undefined ? { cancelRequested: decision.cancelRequested } : {}),
				...(decision.cancelReason !== undefined ? { cancelReason: decision.cancelReason } : {}),
				...(decision.restartCount !== undefined ? { restartCount: decision.restartCount } : {}),
			});
			return { terminated: true, nextRestartCount: decision.restartCount ?? current.restartCount };
		}
		return { terminated: false, nextRestartCount: decision.nextRestartCount };
	}

	async reopen(now: number, ownerId?: string): Promise<void> {
		for (const runId of [...this.state.runs.keys()]) {
			const current = this.state.runs.get(runId);
			if (!current || current.state === "terminal") continue;
			if (current.state === "running") {
				if (
					ownerId !== undefined &&
					current.ownerId !== ownerId &&
					current.leaseUntil !== undefined &&
					current.leaseUntil > now
				) {
					continue;
				}
				const recovered = this.recoverInterruptedRunSync(runId, current, "crash", now);
				if (recovered.terminated) continue;
				this.state.runs.set(runId, {
					...current,
					state: "pending",
					restartCount: recovered.nextRestartCount,
					ownerId: undefined,
					leaseUntil: undefined,
					updatedAt: now,
				});
			} else if (
				(current.state === "sleeping" || current.state === "waiting") &&
				current.waitMeta?.gates &&
				current.waitMeta.gates.length > 0
			) {
				this.state.runs.set(runId, {
					...current,
					state: "pending",
					wakeAt: undefined,
					waitMeta: undefined,
					ownerId: undefined,
					leaseUntil: undefined,
					updatedAt: now,
				});
			}
		}
		let drained = true;
		while (drained) {
			drained = false;
			for (const run of this.state.runs.values()) {
				if (run.state === "completing" && this.liveForegroundChildren(run.runId).length === 0) {
					this.state.runs.set(run.runId, { ...run, state: "terminal", updatedAt: now });
					this.releaseStreamWriterIfOwned(run.streamId, run.runId);
					drained = true;
				}
			}
		}
	}

	async releaseRun(runId: RunId, leaseEpoch: number, now: number): Promise<void> {
		const run = this.state.runs.get(runId);
		if (!run || run.state !== "running" || run.leaseEpoch !== leaseEpoch) return;
		this.state.runs.set(runId, {
			...run,
			state: "pending",
			ownerId: undefined,
			leaseUntil: undefined,
			updatedAt: now,
		});
	}

	private transitionInterruptedOnceSteps(runId: RunId, reason: "crash" | "lease_lost"): void {
		const map = this.state.journalByRun.get(runId)!;
		for (const [stepKey, entry] of map) {
			if (entry.status === "started" && entry.policy === "once") {
				map.set(stepKey, {
					...entry,
					status: "uncertain",
					uncertainReason: reason,
				});
			}
		}
	}

	private needsStreamWriter(run: RunRecord): boolean {
		if (run.isBackground) return false;
		if (run.parentRunId === undefined) return true;
		const parent = this.state.runs.get(run.parentRunId);
		return parent === undefined || parent.streamId !== run.streamId || parent.state === "terminal";
	}

	private isStreamBusy(streamId: StreamId): boolean {
		if (this.state.streamWriters.has(streamId)) return true;
		for (const run of this.state.runs.values()) {
			if (run.streamId === streamId && run.state !== "terminal" && this.needsStreamWriter(run)) {
				return true;
			}
		}
		return false;
	}

	private releaseStreamWriterIfOwned(streamId: StreamId, runId: RunId): void {
		if (this.state.streamWriters.get(streamId) === runId) {
			this.state.streamWriters.delete(streamId);
		}
	}

	private nextGeneratedInboxId(prefix: string): InboxId {
		let candidate = asInboxId(`__ark_${prefix}_${this.state.nextGeneratedId++}`);
		while (this.state.inbox.has(candidate)) {
			candidate = asInboxId(`__ark_${prefix}_${this.state.nextGeneratedId++}`);
		}
		return candidate;
	}

	private nextGeneratedRunId(): RunId {
		let candidate = asRunId(`__ark_run_${this.state.nextGeneratedId++}`);
		while (this.state.runs.has(candidate)) {
			candidate = asRunId(`__ark_run_${this.state.nextGeneratedId++}`);
		}
		return candidate;
	}

	async submitInbox(draft: SubmissionDraft, now: number): Promise<AdmitResult> {
		const dedupeKey = `stream\0${draft.streamId}\0${draft.requestId}`;
		const payloadDigest = digestJson(draft.payload);
		const existing = this.state.admitResultsByRequest.get(dedupeKey);
		if (existing) {
			if (existing.kind !== draft.kind || existing.payloadDigest !== payloadDigest) {
				return { status: "rejected", reason: "request_id_conflict" };
			}
			return { ...existing.result, deduplicated: true };
		}
		const busy = this.isStreamBusy(draft.streamId);
		if (busy && (draft.whenBusy === "reject" || draft.kind === "continue")) {
			return { status: "rejected", reason: "busy" };
		}
		if (!busy && draft.whenIdle === "reject") {
			return { status: "rejected", reason: "idle" };
		}

		const willStartRun = !busy && draft.startHandler !== undefined;
		if (willStartRun && draft.startHandler!.runId !== undefined) {
			const existingById = this.state.runs.get(draft.startHandler!.runId);
			if (existingById && (existingById.streamId !== draft.streamId || existingById.requestId !== draft.requestId)) {
				throw new PreconditionFailedError(
					`RunId "${draft.startHandler!.runId}" already exists for another stream or request`,
				);
			}
		}

		const stream = ensureMemoryStreamSync(this.state, this.now, draft.streamId);
		const inboxId = this.nextGeneratedInboxId("inbox");
		const ordinal = this.state.nextInboxOrdinal++;
		const record: InboxRecord = {
			id: inboxId,
			targetKind: "stream",
			targetId: draft.streamId,
			requestId: draft.requestId,
			kind: draft.kind,
			...(draft.kind !== "continue" ? { mode: draft.whenBusy === "steer" ? "steer" : "followUp" } : {}),
			payload: clone(draft.payload),
			policy: {
				...(draft.onAbort === undefined ? {} : { onAbort: draft.onAbort }),
				...(draft.afterFailedRun === undefined ? {} : { afterFailedRun: draft.afterFailedRun }),
				...(draft.notify === undefined ? {} : { notify: { ...draft.notify } }),
			},
			state: "pending",
			ordinal,
		};

		let runId: RunId | undefined;
		if (willStartRun) {
			const spec: StartRunRequest = {
				streamId: draft.streamId,
				runId: draft.startHandler!.runId ?? this.nextGeneratedRunId(),
				requestId: draft.requestId,
				handler: draft.startHandler!.handler,
				input: draft.startHandler!.input,
				pinned: draft.startHandler!.pinned,
				startSeq: draft.startHandler!.startSeq ?? stream.nextSeq - 1,
				...(draft.startHandler!.abandonOnRestart === undefined
					? {}
					: { abandonOnRestart: draft.startHandler!.abandonOnRestart }),
				...(draft.startHandler!.restartLimit === undefined ? {} : { restartLimit: draft.startHandler!.restartLimit }),
			};
			const started = this.startRunSync(spec, now);
			runId = started.runId;
		}

		this.state.inbox.set(inboxId, record);
		if (draft.record !== undefined) {
			compareAndSetMemoryRecordSync(this.state, draft.record.namespace, draft.record.key, null, draft.record.value);
		}

		const result: Extract<AdmitResult, { readonly status: "admitted" }> = {
			status: "admitted",
			inboxId,
			...(runId === undefined ? {} : { runId }),
			deduplicated: false,
		};
		this.state.admitResultsByRequest.set(dedupeKey, { result, kind: draft.kind, payloadDigest });
		return { ...result };
	}

	async withdrawInbox(ids: readonly InboxId[], _reason?: string): Promise<void> {
		for (const id of ids) {
			const item = this.state.inbox.get(id);
			if (item && item.state === "pending") {
				this.state.inbox.set(id, { ...item, state: "withdrawn" });
			}
		}
	}

	async listInbox(
		targetKind: "stream" | "run",
		targetId: string,
		state?: InboxRecord["state"],
	): Promise<readonly InboxRecord[]> {
		const items: InboxRecord[] = [];
		for (const item of this.state.inbox.values()) {
			if (item.targetKind !== targetKind || item.targetId !== targetId) continue;
			if (state !== undefined && item.state !== state) continue;
			items.push({
				...item,
				payload: clone(item.payload),
				policy: {
					...item.policy,
					...(item.policy.notify === undefined ? {} : { notify: { ...item.policy.notify } }),
				},
			});
		}
		items.sort((a, b) => a.ordinal - b.ordinal);
		return items;
	}

	private deliverSignalSync(
		runId: RunId,
		name: string,
		requestId: RequestId,
		payload: JsonValue,
		now: number,
		commandVersion: SignalCommandVersion,
	): SignalDeliverResult {
		if (!name || !requestId) return "invalid";
		const run = this.state.runs.get(runId);
		if (!run) return "not_found";
		const dedupeKey = `run\0${runId}\0${requestId}`;
		const existingId = this.state.inboxByTargetRequest.get(dedupeKey);
		if (existingId !== undefined) {
			const existing = this.state.inbox.get(existingId);
			if (existing && existing.name !== name) return "invalid";
			return "duplicate";
		}
		if (run.state === "terminal" || run.state === "completing" || run.cancelRequested) {
			return "closed";
		}
		const expiredKey = `${runId}\0${name}`;
		const expiredStep = this.state.expiredSignals.get(expiredKey);
		const admission =
			commandVersion === 1
				? decideLegacySignalAdmission(run, name, now, expiredStep)
				: decideSignalAdmission(run, this.state.journalByRun.get(runId)!.values(), name, now, expiredStep);
		if (admission.status === "closed") {
			this.state.expiredSignals.set(expiredKey, admission.stepKey);
			return "closed";
		}
		this.state.expiredSignals.delete(expiredKey);
		const inboxId = this.nextGeneratedInboxId("sig");
		const ordinal = this.state.nextInboxOrdinal++;
		this.state.inbox.set(inboxId, {
			id: inboxId,
			targetKind: "run",
			targetId: runId,
			requestId,
			kind: "signal",
			name,
			...(commandVersion === 2 ? { signalReceivedAt: now } : {}),
			payload: clone(payload),
			policy: {},
			state: "pending",
			ordinal,
		});
		this.state.inboxByTargetRequest.set(dedupeKey, inboxId);

		if (run.state === "sleeping" || run.state === "waiting") {
			const matchesSignal = run.waitMeta?.signals?.some((s) => s.name === name) ?? false;
			const matchesGate =
				run.waitMeta?.gates?.some((g) => g.signals.includes(name) && ordinal > (g.signalCursor ?? 0)) ?? false;
			if (matchesSignal || matchesGate) {
				this.state.runs.set(runId, {
					...run,
					state: "pending",
					wakeAt: undefined,
					waitMeta: undefined,
					updatedAt: now,
				});
			}
		}
		return "delivered";
	}

	async deliverSignal(
		runId: RunId,
		name: string,
		requestId: RequestId,
		payload: JsonValue,
		now: number,
		commandVersion: SignalCommandVersion = 2,
	): Promise<SignalDeliverResult> {
		return this.deliverSignalSync(runId, name, requestId, payload, now, commandVersion);
	}

	async consumeSignal(
		runId: RunId,
		leaseEpoch: number,
		stepKey: StepKey,
		name: string,
		_now: number,
		before?: number,
	): Promise<
		| { readonly status: "signaled"; readonly name: string; readonly value: JsonValue; readonly inboxId: InboxId }
		| { readonly status: "pending" }
	> {
		this.assertLease(runId, leaseEpoch);
		for (const item of this.state.inbox.values()) {
			if (
				item.targetKind === "run" &&
				item.targetId === runId &&
				item.kind === "signal" &&
				item.state === "delivered" &&
				item.deliveredRunId === runId &&
				item.deliveredStepKey === stepKey
			) {
				return { status: "signaled", name: item.name!, value: clone(item.payload), inboxId: item.id };
			}
		}
		const expiredKey = `${runId}\0${name}`;
		const expiredStep = this.state.expiredSignals.get(expiredKey);
		if (expiredStep !== undefined && expiredStep !== stepKey) {
			this.state.expiredSignals.delete(expiredKey);
		}
		let match: InboxRecord | undefined;
		for (const item of this.state.inbox.values()) {
			if (
				item.targetKind === "run" &&
				item.targetId === runId &&
				item.kind === "signal" &&
				item.name === name &&
				item.state === "pending" &&
				(before === undefined || item.signalReceivedAt === undefined || item.signalReceivedAt < before)
			) {
				if (!match || item.ordinal < match.ordinal) match = item;
			}
		}
		if (!match) return { status: "pending" };
		this.state.inbox.set(match.id, {
			...match,
			state: "delivered",
			deliveredRunId: runId,
			deliveredStepKey: stepKey,
		});
		return { status: "signaled", name: match.name!, value: clone(match.payload), inboxId: match.id };
	}

	async expireSignal(runId: RunId, leaseEpoch: number, stepKey: StepKey, name: string, _now: number): Promise<void> {
		this.assertLease(runId, leaseEpoch);
		this.state.expiredSignals.set(`${runId}\0${name}`, stepKey);
	}

	private startRunSync(spec: StartRunRequest, now: number): { readonly runId: RunId; readonly deduplicated: boolean } {
		const reqKey = `${spec.streamId}\0${spec.requestId}`;
		const existingByReq = this.state.runByStreamRequest.get(reqKey);
		if (existingByReq) {
			return { runId: existingByReq, deduplicated: true };
		}
		const existingById = this.state.runs.get(spec.runId);
		if (existingById) {
			throw new PreconditionFailedError(`RunId "${spec.runId}" already exists for another stream or request`);
		}
		const parent = spec.parentRunId === undefined ? undefined : this.state.runs.get(spec.parentRunId);
		const ownerRunId =
			spec.parentRunId !== undefined && parent !== undefined && parent.streamId !== spec.streamId
				? spec.parentRunId
				: undefined;
		ensureMemoryStreamSync(this.state, this.now, spec.streamId, ownerRunId);
		const record: RunRecord = {
			runId: spec.runId,
			streamId: spec.streamId,
			...(spec.parentRunId === undefined ? {} : { parentRunId: spec.parentRunId }),
			isBackground: spec.isBackground === true,
			requestId: spec.requestId,
			handlerName: spec.handler,
			handlerVersion: 0,
			input: clone(spec.input),
			pinned: clone(spec.pinned),
			startSeq: spec.startSeq,
			state: "pending",
			leaseEpoch: 0,
			restartCount: 0,
			restartLimit: spec.restartLimit ?? 5,
			abandonOnRestart: spec.abandonOnRestart === true,
			cancelRequested: false,
			patches: [],
			createdAt: now,
			updatedAt: now,
		};
		this.state.runs.set(spec.runId, record);
		this.state.runByStreamRequest.set(reqKey, spec.runId);
		this.state.journalByRun.set(spec.runId, new Map());
		return { runId: spec.runId, deduplicated: false };
	}

	async startRun(
		spec: StartRunRequest,
		now: number,
	): Promise<{ readonly runId: RunId; readonly deduplicated: boolean }> {
		return this.startRunSync(spec, now);
	}

	async getRun(runId: RunId): Promise<RunRecord | undefined> {
		const run = this.state.runs.get(runId);
		return run ? this.cloneRun(run) : undefined;
	}

	private cloneRun(run: RunRecord): RunRecord {
		return {
			...run,
			input: clone(run.input),
			pinned: clone(run.pinned),
			...(run.outcome === undefined
				? {}
				: { outcome: clone(run.outcome as unknown as JsonValue) as unknown as RunOutcome }),
			...(run.fault === undefined
				? {}
				: { fault: clone(run.fault as unknown as JsonValue) as unknown as SerializedError }),
			...(run.waitMeta === undefined
				? {}
				: { waitMeta: clone(run.waitMeta as unknown as JsonValue) as unknown as WaitMeta }),
			patches: [...run.patches],
		};
	}

	async listRuns(filter?: {
		readonly streamId?: StreamId;
		readonly parentRunId?: RunId;
		readonly states?: readonly RunState[];
	}): Promise<readonly RunRecord[]> {
		const stateSet = filter?.states ? new Set(filter.states) : undefined;
		const result: RunRecord[] = [];
		for (const run of this.state.runs.values()) {
			if (filter?.streamId !== undefined && run.streamId !== filter.streamId) continue;
			if (filter?.parentRunId !== undefined && run.parentRunId !== filter.parentRunId) continue;
			if (stateSet && !stateSet.has(run.state)) continue;
			result.push(this.cloneRun(run));
		}
		result.sort((a, b) => a.createdAt - b.createdAt || compareCodeUnit(a.runId, b.runId));
		return result;
	}

	private isChildrenWaitSatisfied(run: RunRecord): boolean {
		const childrenWaits = run.waitMeta?.children;
		if (!childrenWaits || childrenWaits.length === 0) return false;
		for (const wait of childrenWaits) {
			if (wait.runIds.length === 0) return true;
			let terminalCount = 0;
			let hasFailure = false;
			for (const id of wait.runIds) {
				const child = this.state.runs.get(id);
				if (!child) {
					terminalCount++;
					hasFailure = true;
				} else if (child.state === "terminal") {
					terminalCount++;
					if (child.outcome?.status !== "completed") hasFailure = true;
				}
			}
			if (isChildWaitConditionSatisfied(wait.policy, wait.runIds.length, terminalCount, hasFailure)) return true;
		}
		return false;
	}

	private isSuspendedRunReady(run: RunRecord, now: number): boolean {
		if (run.cancelRequested) return true;
		if (run.wakeAt !== undefined && run.wakeAt <= now) return true;
		if (run.waitMeta?.signals?.some((s) => this.hasPendingSignal(run.runId, s.name))) return true;
		if (
			run.waitMeta?.gates?.some(
				(g) =>
					(g.registryVersion !== undefined && g.registryVersion < this.state.registryVersion) ||
					g.signals.some((s) => this.hasPendingSignal(run.runId, s, g.signalCursor)),
			)
		) {
			return true;
		}
		if (this.isChildrenWaitSatisfied(run)) return true;
		return false;
	}

	async findRunnableRuns(now: number): Promise<readonly RunRecord[]> {
		const runnable: RunRecord[] = [];
		for (const run of this.state.runs.values()) {
			if (run.state === "pending") {
				if (this.canClaimStreamWriter(run)) runnable.push(this.cloneRun(run));
			} else if (run.state === "running" && run.leaseUntil !== undefined && run.leaseUntil <= now) {
				runnable.push(this.cloneRun(run));
			} else if (run.state === "sleeping" || run.state === "waiting") {
				if (this.isSuspendedRunReady(run, now)) {
					runnable.push(this.cloneRun(run));
				}
			} else if (run.state === "completing") {
				if (this.liveForegroundChildren(run.runId).length === 0) {
					runnable.push(this.cloneRun(run));
				}
			}
		}
		runnable.sort((a, b) => a.createdAt - b.createdAt || compareCodeUnit(a.runId, b.runId));
		return runnable;
	}

	private hasPendingSignal(runId: RunId, name: string, afterOrdinal?: number): boolean {
		for (const item of this.state.inbox.values()) {
			if (
				item.targetKind === "run" &&
				item.targetId === runId &&
				item.kind === "signal" &&
				item.name === name &&
				item.state === "pending" &&
				(afterOrdinal === undefined || item.ordinal > afterOrdinal)
			) {
				return true;
			}
		}
		return false;
	}

	private canClaimStreamWriter(run: RunRecord): boolean {
		if (!this.needsStreamWriter(run)) return true;
		const writer = this.state.streamWriters.get(run.streamId);
		return writer === undefined || writer === run.runId;
	}

	async getNextWakeAt(now: number): Promise<number | undefined> {
		let earliest: number | undefined;
		for (const run of this.state.runs.values()) {
			if ((run.state === "sleeping" || run.state === "waiting") && run.wakeAt !== undefined) {
				if (earliest === undefined || run.wakeAt < earliest) earliest = run.wakeAt;
			} else if (run.state === "running" && run.leaseUntil !== undefined && run.leaseUntil > now) {
				if (earliest === undefined || run.leaseUntil < earliest) earliest = run.leaseUntil;
			}
		}
		return earliest;
	}

	async countActiveRuns(): Promise<number> {
		let count = 0;
		for (const run of this.state.runs.values()) {
			if (run.state !== "terminal" && run.state !== "faulted") count++;
		}
		return count;
	}

	async claimRun(runId: RunId, ownerId: string, leaseMs: number, now: number): Promise<RunRecord | undefined> {
		const run = this.state.runs.get(runId);
		if (!run) return undefined;
		if (run.state === "terminal" || run.state === "faulted" || run.state === "completing") return undefined;

		let leaseTakeover = false;
		if (run.state === "running") {
			if (run.leaseUntil === undefined || run.leaseUntil > now) return undefined;
			leaseTakeover = true;
		} else if (run.state === "sleeping" || run.state === "waiting") {
			if (!this.isSuspendedRunReady(run, now)) return undefined;
		}

		if (this.needsStreamWriter(run)) {
			const writer = this.state.streamWriters.get(run.streamId);
			if (writer !== undefined && writer !== runId) return undefined;
			this.state.streamWriters.set(run.streamId, runId);
		}

		let nextRestartCount = run.restartCount;
		if (leaseTakeover) {
			const recovered = this.recoverInterruptedRunSync(runId, run, "lease_lost", now);
			if (recovered.terminated) return undefined;
			nextRestartCount = recovered.nextRestartCount;
		}

		const nextEpoch = run.leaseEpoch + 1;
		const updated: RunRecord = {
			...run,
			state: "running",
			ownerId,
			leaseEpoch: nextEpoch,
			leaseUntil: now + leaseMs,
			restartCount: nextRestartCount,
			wakeAt: undefined,
			waitMeta: undefined,
			updatedAt: now,
		};
		this.state.runs.set(runId, updated);
		return this.cloneRun(updated);
	}

	async renewLease(runId: RunId, ownerId: string, leaseEpoch: number, leaseMs: number, now: number): Promise<boolean> {
		const run = this.state.runs.get(runId);
		if (!run || run.state !== "running" || run.ownerId !== ownerId || run.leaseEpoch !== leaseEpoch) {
			return false;
		}
		this.state.runs.set(runId, { ...run, leaseUntil: now + leaseMs, updatedAt: now });
		return true;
	}

	async addRunPatch(runId: RunId, leaseEpoch: number, patchId: string): Promise<void> {
		const run = this.assertLease(runId, leaseEpoch);
		if (run.patches.includes(patchId)) return;
		this.state.runs.set(runId, { ...run, patches: [...run.patches, patchId] });
	}

	private assertLease(runId: RunId, leaseEpoch: number): RunRecord {
		const run = this.state.runs.get(runId);
		if (!run || run.state !== "running" || run.leaseEpoch !== leaseEpoch) {
			throw new LeaseLostError(runId, leaseEpoch);
		}
		return run;
	}

	async getJournal(runId: RunId): Promise<readonly JournalRecord[]> {
		const map = this.state.journalByRun.get(runId);
		if (!map) return [];
		return [...map.values()].map((row) => cloneJournalRecord(row));
	}

	async recordStepStarted(
		runId: RunId,
		leaseEpoch: number,
		entry: Parameters<JournalBackend["recordStepStarted"]>[2],
	): Promise<JournalRecord> {
		return recordMemoryStepStarted(this.#journalHost, runId, leaseEpoch, entry);
	}

	async commitStepOutcome(
		runId: RunId,
		leaseEpoch: number,
		entry: Parameters<JournalBackend["commitStepOutcome"]>[2],
		effects: readonly CommitEffect[],
		now: number,
		commandVersion: SignalCommandVersion = 2,
	): Promise<JournalRecord> {
		return commitMemoryStepOutcome(this.#journalHost, runId, leaseEpoch, entry, effects, now, commandVersion);
	}

	async suspendRun(
		runId: RunId,
		leaseEpoch: number,
		nextState: "sleeping" | "waiting",
		wakeAt: number | undefined,
		waitMeta: WaitMeta,
		now: number,
	): Promise<void> {
		const run = this.assertLease(runId, leaseEpoch);
		const clonedMeta = clone(waitMeta as unknown as JsonValue) as unknown as WaitMeta;
		const candidate: RunRecord = {
			...run,
			state: nextState,
			ownerId: undefined,
			leaseUntil: undefined,
			...(wakeAt === undefined ? { wakeAt: undefined } : { wakeAt }),
			waitMeta: clonedMeta,
			updatedAt: now,
		};
		if (this.isSuspendedRunReady(candidate, now)) {
			this.state.runs.set(runId, {
				...candidate,
				state: "pending",
				wakeAt: undefined,
				waitMeta: undefined,
			});
			return;
		}
		this.state.runs.set(runId, candidate);
	}

	private liveForegroundChildren(runId: RunId): RunRecord[] {
		const live: RunRecord[] = [];
		for (const child of this.state.runs.values()) {
			if (
				child.parentRunId === runId &&
				!child.isBackground &&
				child.state !== "terminal" &&
				child.state !== "faulted"
			) {
				live.push(child);
			}
		}
		return live;
	}

	private nonTerminalForegroundChildren(runId: RunId): RunRecord[] {
		const live: RunRecord[] = [];
		for (const child of this.state.runs.values()) {
			if (child.parentRunId === runId && !child.isBackground && child.state !== "terminal") {
				live.push(child);
			}
		}
		return live;
	}

	async completeRun(
		runId: RunId,
		leaseEpoch: number,
		outcome: RunOutcome,
		now: number,
	): Promise<{ readonly state: "completing" | "terminal"; readonly cancelledChildren?: readonly RunId[] }> {
		const run = this.assertLease(runId, leaseEpoch);
		const clonedOutcome = clone(outcome as unknown as JsonValue) as unknown as RunOutcome;
		const cancelledChildren = this.terminateOrDrainRunSync(runId, run, clonedOutcome, now);
		const updated = this.state.runs.get(runId)!;
		return {
			state: updated.state === "completing" ? "completing" : "terminal",
			...(cancelledChildren.length === 0 ? {} : { cancelledChildren }),
		};
	}

	async drainCompletingRun(runId: RunId, now: number): Promise<boolean> {
		const run = this.state.runs.get(runId);
		if (!run || run.state !== "completing") return false;
		if (this.liveForegroundChildren(runId).length > 0) return false;
		this.state.runs.set(runId, {
			...run,
			state: "terminal",
			updatedAt: now,
		});
		this.releaseStreamWriterIfOwned(run.streamId, runId);
		return true;
	}

	async faultRun(runId: RunId, leaseEpoch: number, error: SerializedError, now: number): Promise<void> {
		const run = this.assertLease(runId, leaseEpoch);
		this.transitionInterruptedOnceSteps(runId, "crash");
		this.state.runs.set(runId, {
			...run,
			state: "faulted",
			fault: clone(error as unknown as JsonValue) as unknown as SerializedError,
			ownerId: undefined,
			leaseUntil: undefined,
			updatedAt: now,
		});
	}

	async resolveFault(runId: RunId, action: "retry" | "abandon", now: number): Promise<readonly RunId[]> {
		const run = this.state.runs.get(runId);
		if (!run || run.state !== "faulted") return [];
		if (action === "retry") {
			this.state.runs.set(runId, {
				...run,
				state: "pending",
				fault: undefined,
				updatedAt: now,
			});
			return [];
		}
		return this.terminateOrDrainRunSync(runId, run, { status: "cancelled", reason: "run_cancelled" }, now, {
			fault: undefined,
			cancelRequested: true,
			cancelReason: "run_cancelled",
		});
	}

	private cancelRunSync(
		runId: RunId,
		reason: CancelReason,
		now: number,
		options?: { readonly cascadeBackground?: boolean },
	): readonly RunId[] {
		const cascadeBackground = options?.cascadeBackground === true;
		const affected: RunId[] = [];
		const queue: RunId[] = [runId];
		let head = 0;
		const visited = new Set<RunId>();
		while (head < queue.length) {
			const currentId = queue[head++]!;
			if (visited.has(currentId)) continue;
			visited.add(currentId);
			const run = this.state.runs.get(currentId);
			if (!run || run.state === "terminal") continue;
			affected.push(currentId);
			if (
				(run.state === "pending" || run.state === "sleeping" || run.state === "waiting") &&
				run.patches.includes(ABORT_HOOK_PATCH)
			) {
				this.state.runs.set(currentId, {
					...run,
					state: "pending",
					cancelRequested: true,
					cancelReason: reason,
					wakeAt: undefined,
					waitMeta: undefined,
					ownerId: undefined,
					leaseUntil: undefined,
					updatedAt: now,
				});
			} else if (
				run.state === "pending" ||
				run.state === "sleeping" ||
				run.state === "waiting" ||
				run.state === "faulted"
			) {
				const liveChildren = this.liveForegroundChildren(currentId);
				if (liveChildren.length === 0) {
					this.state.runs.set(currentId, {
						...run,
						state: "terminal",
						outcome: { status: "cancelled", reason },
						fault: undefined,
						cancelRequested: true,
						cancelReason: reason,
						wakeAt: undefined,
						waitMeta: undefined,
						ownerId: undefined,
						leaseUntil: undefined,
						updatedAt: now,
					});
					this.releaseStreamWriterIfOwned(run.streamId, currentId);
				} else {
					this.state.runs.set(currentId, {
						...run,
						state: "completing",
						outcome: { status: "cancelled", reason },
						fault: undefined,
						cancelRequested: true,
						cancelReason: reason,
						wakeAt: undefined,
						waitMeta: undefined,
						ownerId: undefined,
						leaseUntil: undefined,
						updatedAt: now,
					});
				}
			} else {
				this.state.runs.set(currentId, {
					...run,
					cancelRequested: true,
					cancelReason: reason,
					updatedAt: now,
				});
			}
			for (const child of this.state.runs.values()) {
				if (child.parentRunId !== currentId || child.state === "terminal") continue;
				if (child.isBackground && !cascadeBackground) continue;
				queue.push(child.runId);
			}
			for (const stream of this.state.streams.values()) {
				if (stream.ownerRunId !== currentId) continue;
				for (const ownedRun of this.state.runs.values()) {
					if (ownedRun.streamId !== stream.streamId || ownedRun.state === "terminal") continue;
					if (ownedRun.isBackground && !cascadeBackground) continue;
					queue.push(ownedRun.runId);
				}
			}
		}
		for (let i = affected.length - 1; i >= 0; i--) {
			const id = affected[i]!;
			const run = this.state.runs.get(id);
			if (run && run.state === "completing" && this.liveForegroundChildren(id).length === 0) {
				this.state.runs.set(id, { ...run, state: "terminal", updatedAt: now });
				this.releaseStreamWriterIfOwned(run.streamId, id);
			}
		}
		return affected;
	}

	async cancelRun(
		runId: RunId,
		reason: CancelReason,
		now: number,
		options?: { readonly cascadeBackground?: boolean },
	): Promise<readonly RunId[]> {
		return this.cancelRunSync(runId, reason, now, options);
	}

	async cancelRunFrom(
		caller: Pick<RunRecord, "runId" | "leaseEpoch">,
		runId: RunId,
		reason: CancelReason,
		now: number,
	): Promise<readonly RunId[]> {
		this.assertLease(caller.runId, caller.leaseEpoch);
		return this.cancelRunSync(runId, reason, now);
	}

	async cancelStream(
		streamId: StreamId,
		reason: CancelReason,
		now: number,
		options?: { readonly background?: boolean },
	): Promise<readonly RunId[]> {
		const includeBackground = options?.background === true;
		for (const [id, item] of this.state.inbox) {
			if (
				item.targetKind === "stream" &&
				item.targetId === streamId &&
				item.state === "pending" &&
				item.kind !== "write" &&
				item.policy.onAbort !== "keep"
			) {
				this.state.inbox.set(id, { ...item, state: "withdrawn" });
			}
		}
		const affected = new Set<RunId>();
		for (const run of [...this.state.runs.values()]) {
			if (run.streamId !== streamId || run.state === "terminal") continue;
			if (run.isBackground && !includeBackground) continue;
			for (const id of this.cancelRunSync(run.runId, reason, now, { cascadeBackground: includeBackground })) {
				affected.add(id);
			}
		}
		return [...affected];
	}

	async wakeParkedGates(now: number): Promise<readonly RunId[]> {
		this.state.registryVersion++;
		const woken: RunId[] = [];
		for (const [runId, run] of this.state.runs) {
			if (
				(run.state === "sleeping" || run.state === "waiting") &&
				run.waitMeta?.gates &&
				run.waitMeta.gates.length > 0
			) {
				this.state.runs.set(runId, {
					...run,
					state: "pending",
					wakeAt: undefined,
					waitMeta: undefined,
					updatedAt: now,
				});
				woken.push(runId);
			}
		}
		return woken;
	}
}
