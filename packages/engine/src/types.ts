import type { JsonValue } from "@evu/core/json";
import type { TelemetryContext } from "@evu/telemetry";
import type { SerializedError } from "./errors.ts";

export type JsonObject = { [key: string]: JsonValue };

export type StreamId = string & { readonly __brand: "StreamId" };
export type RunId = string & { readonly __brand: "RunId" };
export type StepKey = string & { readonly __brand: "StepKey" };
export type InboxId = string & { readonly __brand: "InboxId" };
export type RequestId = string & { readonly __brand: "RequestId" };

function parseNonEmptyId(value: string, label: string): string {
	if (typeof value !== "string" || value.length === 0) {
		throw new RangeError(`${label} must be a non-empty string`);
	}
	return value;
}

export function isNonEmptyString(value: unknown): value is string {
	return typeof value === "string" && value.length > 0;
}

export function asStreamId(value: string): StreamId {
	return parseNonEmptyId(value, "StreamId") as StreamId;
}

export function asRunId(value: string): RunId {
	return parseNonEmptyId(value, "RunId") as RunId;
}

export function asStepKey(value: string): StepKey {
	return parseNonEmptyId(value, "StepKey") as StepKey;
}

export function asInboxId(value: string): InboxId {
	return parseNonEmptyId(value, "InboxId") as InboxId;
}

export function asRequestId(value: string): RequestId {
	return parseNonEmptyId(value, "RequestId") as RequestId;
}

export type StepKind = "model" | "tool" | "gate" | "inbox" | "sleep" | "child" | "wait" | "custom";

export type CancelReason =
	| "run_cancelled"
	| "conversation_aborted"
	| "predecessor_uncertain"
	| "timeout"
	| "tool_removed"
	| "restart_abandoned";

export interface StartedRecord {
	readonly startedAt: number;
	readonly attemptEpoch: number;
}

export interface AppendRange {
	readonly streamId: StreamId;
	readonly firstSeq: number;
	readonly lastSeq: number;
}

export type StepOutcome<T extends JsonValue = JsonValue> =
	| {
			readonly status: "completed";
			readonly value: T;
			readonly startedAt: number;
			readonly completedAt: number;
			readonly replayed: boolean;
			readonly headSeq?: number;
			readonly appendRanges?: readonly AppendRange[];
	  }
	| {
			readonly status: "failed";
			readonly error: SerializedError;
			readonly attempts: number;
			readonly notApplied: true;
	  }
	| {
			readonly status: "cancelled";
			readonly reason: CancelReason;
			readonly acknowledged: true;
	  }
	| {
			readonly status: "uncertain";
			readonly startedAt: number;
			readonly attemptEpoch: number;
			readonly reason: "crash" | "lease_lost" | "timeout" | "cancel_unacknowledged";
	  };

export type ReconcileResult<T extends JsonValue = JsonValue> =
	| { readonly status: "completed"; readonly value: T }
	| { readonly status: "not_applied" }
	| { readonly status: "still_uncertain" };

export type StepPolicy<T extends JsonValue = JsonValue> =
	| "safe"
	| {
			readonly kind: "once";
			readonly reconcile?: (started: StartedRecord, signal: AbortSignal) => Promise<ReconcileResult<T>>;
	  };

export type ResolvedGateDecision =
	| { readonly decision: "allow"; readonly payload?: JsonValue }
	| { readonly decision: "deny"; readonly reason: string; readonly payload?: JsonValue };

export type GateDecision =
	| ResolvedGateDecision
	| { readonly decision: "park"; readonly signals: readonly string[]; readonly until?: number };

export type ChildJoinPolicy = "failFast" | "allSettled" | "any";

export type ToolPark =
	| {
			readonly kind: "sleep";
			readonly until?: number;
			readonly signals?: readonly string[];
			readonly checkpoint?: JsonValue;
	  }
	| {
			readonly kind: "wait";
			readonly on: readonly RunId[];
			readonly policy: ChildJoinPolicy;
			readonly checkpoint?: JsonValue;
	  };

export interface EventDraft {
	readonly type: string;
	readonly payload: JsonValue;
	readonly schemaVersion: number;
	readonly meta?: JsonObject;
}

export interface StartRunRequest {
	readonly streamId: StreamId;
	readonly runId: RunId;
	readonly requestId: RequestId;
	readonly handler: string;
	readonly input: JsonValue;
	readonly pinned: JsonValue;
	readonly startSeq: number;
	readonly parentRunId?: RunId;
	readonly isBackground?: boolean;
	readonly abandonOnRestart?: boolean;
	readonly restartLimit?: number;
}

export type CommitEffect =
	| {
			readonly kind: "append";
			readonly streamId: StreamId;
			readonly events: readonly EventDraft[];
			readonly expectedHeadSeq?: number;
	  }
	| {
			readonly kind: "snapshot";
			readonly streamId: StreamId;
			readonly snapshotKind: string;
			readonly seq?: number;
			readonly value: JsonValue;
			/** Latest effective snapshot before the effect batch, or null when absent. */
			readonly expectedSnapshot?: StreamSnapshot | null;
	  }
	| {
			readonly kind: "record.cas";
			readonly namespace: string;
			readonly key: string;
			readonly expectedVersion: number | null;
			readonly value: JsonValue | null;
	  }
	| { readonly kind: "inbox.deliver"; readonly ids: readonly InboxId[] }
	| { readonly kind: "inbox.withdraw"; readonly ids: readonly InboxId[]; readonly reason: string }
	| {
			readonly kind: "signal";
			readonly runId: RunId;
			readonly name: string;
			readonly payload: JsonValue;
			readonly requestId: RequestId;
	  }
	| { readonly kind: "child.start"; readonly spec: StartRunRequest };

export interface StepOptions<T extends JsonValue = JsonValue> {
	readonly kind: StepKind;
	readonly commit?: (value: T) => readonly CommitEffect[];
	readonly timeoutMs?: number;
	readonly allowWhenCancelled?: boolean;
}

export type RunOutcome<R extends JsonValue = JsonValue> =
	| { readonly status: "completed"; readonly value: R }
	| { readonly status: "failed"; readonly error: SerializedError }
	| { readonly status: "cancelled"; readonly reason: CancelReason };

export type RunState = "pending" | "running" | "waiting" | "sleeping" | "completing" | "faulted" | "terminal";

export interface RunSummary {
	readonly runId: RunId;
	readonly streamId: StreamId;
	readonly parentRunId?: RunId;
	readonly isBackground: boolean;
	readonly handlerName: string;
	readonly handlerVersion: number;
	readonly state: RunState;
	readonly outcome?: RunOutcome;
	readonly fault?: SerializedError;
	readonly wakeAt?: number;
	readonly restartCount: number;
	readonly restartLimit: number;
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface RunRecord extends RunSummary {
	readonly requestId: RequestId;
	readonly input: JsonValue;
	readonly pinned: JsonValue;
	readonly startSeq: number;
	readonly ownerId?: string;
	readonly leaseEpoch: number;
	readonly leaseUntil?: number;
	readonly abandonOnRestart: boolean;
	readonly cancelRequested: boolean;
	readonly cancelReason?: CancelReason;
	readonly patches: readonly string[];
	readonly waitMeta?: WaitMeta;
}

export interface WaitMeta {
	readonly signals?: readonly { readonly stepKey: StepKey; readonly name: string; readonly until?: number }[];
	readonly gates?: readonly {
		readonly stepKey: StepKey;
		readonly signals: readonly string[];
		readonly until?: number;
		readonly signalCursor?: number;
		readonly registryVersion?: number;
	}[];
	readonly children?: readonly {
		readonly stepKey: StepKey;
		readonly runIds: readonly RunId[];
		readonly policy: ChildJoinPolicy;
	}[];
	readonly sleeps?: readonly { readonly stepKey: StepKey; readonly until: number }[];
}

export interface JournalRecord {
	readonly runId: RunId;
	readonly stepKey: StepKey;
	readonly scope: string;
	readonly ordinalInScope: number;
	readonly stepKind: StepKind;
	readonly policy: "safe" | "once";
	readonly status: "started" | "parked" | "completed" | "failed" | "cancelled" | "uncertain";
	readonly value?: JsonValue;
	readonly error?: SerializedError;
	readonly cancelReason?: CancelReason;
	readonly uncertainReason?: "crash" | "lease_lost" | "timeout" | "cancel_unacknowledged";
	readonly park?: JsonValue;
	readonly effects?: readonly CommitEffect[];
	readonly appendRanges?: readonly AppendRange[];
	readonly headSeq?: number;
	readonly attempt: number;
	readonly leaseEpoch: number;
	readonly handlerVersion: number;
	readonly rootRevisitVersion?: number;
	readonly startedAt: number;
	readonly completedAt?: number;
}

export interface ChildHandle<R extends JsonValue = JsonValue> {
	readonly runId: RunId;
	join(): Promise<RunOutcome<R>>;
	cancel(reason?: CancelReason): Promise<void>;
}

export type WaitChildrenOutcome =
	| {
			readonly status: "settled";
			readonly ended: readonly { readonly runId: RunId; readonly outcome: RunOutcome }[];
	  }
	| { readonly status: "cancelled"; readonly reason: CancelReason };

export type SignalWaitOutcome<T extends JsonValue = JsonValue> =
	| { readonly status: "signaled"; readonly value: T }
	| { readonly status: "timed_out" }
	| { readonly status: "cancelled"; readonly reason: CancelReason };

export type MultiSignalWaitOutcome<T extends JsonValue = JsonValue> =
	| { readonly status: "signaled"; readonly name: string; readonly value: T }
	| { readonly status: "timed_out" }
	| { readonly status: "cancelled"; readonly reason: CancelReason };

export interface StepContext {
	readonly runId: RunId;
	readonly streamId: StreamId;
	readonly startSeq: number;
	readonly pinned: JsonValue;
	readonly signal: AbortSignal;
	readonly suspendSignal?: AbortSignal;
	readonly telemetry?: TelemetryContext;

	step<T extends JsonValue>(
		key: StepKey,
		policy: "safe",
		fn: (signal: AbortSignal) => Promise<T>,
		options: StepOptions<T>,
	): Promise<Exclude<StepOutcome<T>, { readonly status: "uncertain" }>>;
	step<T extends JsonValue>(
		key: StepKey,
		policy: Extract<StepPolicy<T>, { readonly kind: "once" }>,
		fn: (signal: AbortSignal) => Promise<T>,
		options: StepOptions<T>,
	): Promise<StepOutcome<T>>;
	step<T extends JsonValue>(
		key: StepKey,
		policy: StepPolicy<T>,
		fn: (signal: AbortSignal) => Promise<T>,
		options: StepOptions<T>,
	): Promise<StepOutcome<T>>;

	gate(key: StepKey, fn: (signal: AbortSignal) => Promise<GateDecision>): Promise<ResolvedGateDecision>;

	sleep(key: StepKey, ms: number): Promise<void>;
	sleepUntil(key: StepKey, untilMs: number): Promise<void>;

	waitForSignal<T extends JsonValue = JsonValue>(
		key: StepKey,
		name: string,
		timeoutMs?: number,
	): Promise<SignalWaitOutcome<T>>;

	waitForSignals?<T extends JsonValue = JsonValue>(
		key: StepKey,
		names: readonly string[],
		timeoutMs?: number,
	): Promise<MultiSignalWaitOutcome<T>>;

	all<T>(branches: readonly (() => Promise<T>)[]): Promise<readonly T[]>;
	scope<T>(scopeName: string, fn: (scoped: StepContext) => Promise<T>): Promise<T>;

	patched(patchId: string): boolean;

	now(key: StepKey): Promise<number>;
	randomSeed(key: StepKey): Promise<number>;
	uuid(key: StepKey): Promise<string>;

	spawnChild<I extends JsonValue, R extends JsonValue = JsonValue>(
		key: StepKey,
		handler: string,
		input: I,
		options?: {
			readonly streamId?: StreamId;
			readonly pinned?: JsonValue;
			readonly startSeq?: number;
			readonly isBackground?: boolean;
			readonly abandonOnRestart?: boolean;
			readonly restartLimit?: number;
		},
	): Promise<ChildHandle<R>>;

	waitChildren(key: StepKey, runIds: readonly RunId[], policy: ChildJoinPolicy): Promise<WaitChildrenOutcome>;
}

export interface RunHandler<
	I extends JsonValue = JsonValue,
	R extends JsonValue = JsonValue,
	Name extends string = string,
> {
	readonly name: Name;
	readonly version: number;
	readonly replayCompatibleWith?: readonly number[];
	readonly supportsAbortHook?: boolean;
	migrate?(fromVersion: number, input: JsonValue): I;
	run(ctx: StepContext, input: I): Promise<R>;
}

export interface AnyRunHandler {
	readonly name: string;
	readonly version: number;
	readonly replayCompatibleWith?: readonly number[];
	readonly supportsAbortHook?: boolean;
	migrate?(fromVersion: number, input: JsonValue): JsonValue;
	run(ctx: StepContext, input: never): Promise<JsonValue>;
}

export interface SubmissionDraft {
	readonly streamId: StreamId;
	readonly requestId: RequestId;
	readonly kind: "input" | "write" | "continue";
	readonly whenBusy?: "steer" | "followUp" | "reject";
	readonly whenIdle?: "start" | "reject";
	readonly onAbort?: "withdraw" | "keep";
	readonly afterFailedRun?: "keep" | "continue" | "withdraw";
	readonly notify?: { readonly runId: RunId; readonly name: string };
	readonly payload: JsonValue;
	readonly startHandler?: {
		readonly handler: string;
		readonly input: JsonValue;
		readonly pinned: JsonValue;
		readonly startSeq?: number;
		readonly runId?: RunId;
		readonly abandonOnRestart?: boolean;
		readonly restartLimit?: number;
	};
	readonly record?: {
		readonly namespace: string;
		readonly key: string;
		readonly value: JsonValue;
	};
}

export type AdmitResult =
	| { readonly status: "admitted"; readonly inboxId: InboxId; readonly runId?: RunId; readonly deduplicated: boolean }
	| { readonly status: "rejected"; readonly reason: "busy" | "idle" | "request_id_conflict" };

export type SignalDeliverResult = "delivered" | "duplicate" | "invalid" | "closed" | "not_found";

export interface InboxRecord {
	readonly id: InboxId;
	readonly targetKind: "stream" | "run";
	readonly targetId: string;
	readonly requestId: RequestId;
	readonly kind: "input" | "write" | "continue" | "signal";
	readonly mode?: "steer" | "followUp";
	readonly name?: string;
	readonly signalReceivedAt?: number;
	readonly payload: JsonValue;
	readonly policy: {
		readonly onAbort?: "withdraw" | "keep";
		readonly afterFailedRun?: "keep" | "continue" | "withdraw";
		readonly notify?: { readonly runId: RunId; readonly name: string };
	};
	readonly state: "pending" | "delivered" | "withdrawn" | "rejected";
	readonly ordinal: number;
	readonly deliveredRunId?: RunId;
	readonly deliveredStepKey?: StepKey;
}

export interface ExecutionDriver {
	registerHandler<I extends JsonValue = JsonValue, R extends JsonValue = JsonValue>(handler: RunHandler<I, R>): void;
	unregisterHandler?(name: string): void;
	/** Checks whether the driver still holds this handler object under its name. */
	isHandlerCurrent?(handler: RunHandler): boolean;
	getHandlerInfo?(name: string):
		| {
				readonly version: number;
				readonly replayCompatibleWith?: readonly number[];
				readonly hasMigrate: boolean;
		  }
		| undefined;
	submit(draft: SubmissionDraft): Promise<AdmitResult>;
	startRun(spec: StartRunRequest): Promise<{ readonly runId: RunId; readonly deduplicated: boolean }>;
	signal(runId: RunId, name: string, requestId: RequestId, payload: JsonValue): Promise<SignalDeliverResult>;
	cancel(runId: RunId, reason?: CancelReason, options?: { readonly cascadeBackground?: boolean }): Promise<void>;
	cancelStream?(streamId: StreamId, reason?: CancelReason, options?: { readonly background?: boolean }): Promise<void>;
	resume(): Promise<void>;
	inspect(): Promise<readonly RunSummary[]>;
	getRun(runId: RunId): Promise<RunSummary | undefined>;
	waitForRun<R extends JsonValue = JsonValue>(runId: RunId, signal?: AbortSignal): Promise<RunOutcome<R>>;
	listInbox(
		targetKind: "stream" | "run",
		targetId: string,
		state?: InboxRecord["state"],
	): Promise<readonly InboxRecord[]>;
	withdrawInbox?(ids: readonly InboxId[], reason?: string): Promise<void>;
	wake(): Promise<{ readonly active: number; readonly nextWakeAt?: number }>;
	onWake?(listener: (nextWakeAt: number | undefined) => void): () => void;
	notifyRegistryChanged?(): Promise<void>;
	resolveFault?(runId: RunId, action: "retry" | "abandon"): Promise<void>;
}

export interface TransactionalAdmit<Tx> {
	admitInTransaction(tx: Tx, draft: SubmissionDraft): Promise<AdmitResult>;
	notifyCommitted(streamId: StreamId): void;
}

export function hasTransactionalAdmit<Tx>(engine: EvuEngine): engine is EvuEngine & TransactionalAdmit<Tx> {
	return (
		"admitInTransaction" in engine &&
		typeof (engine as { admitInTransaction?: unknown }).admitInTransaction === "function" &&
		"notifyCommitted" in engine &&
		typeof (engine as { notifyCommitted?: unknown }).notifyCommitted === "function"
	);
}

export interface StreamRecord {
	readonly streamId: StreamId;
	readonly rootStreamId: StreamId;
	readonly parentStreamId?: StreamId;
	readonly forkSeq?: number;
	readonly forkParentHeadSeq?: number;
	readonly nextSeq: number;
	readonly ownerRunId?: RunId;
	readonly formatVersion: number;
	readonly metadata: JsonObject;
	readonly createdAt: number;
}

export interface StreamEventRecord {
	readonly streamId: StreamId;
	readonly seq: number;
	readonly type: string;
	readonly payload: JsonValue;
	readonly schemaVersion: number;
	readonly meta?: JsonObject;
	readonly runId?: RunId;
	readonly stepKey?: StepKey;
	readonly effectIdx?: number;
	readonly committedAt: number;
}

export interface RecordEntry<T extends JsonValue = JsonValue> {
	readonly namespace: string;
	readonly key: string;
	readonly value: T;
	readonly version: number;
}

export interface StreamSnapshot<T extends JsonValue = JsonValue> {
	readonly seq: number;
	readonly value: T;
}

export interface StreamSnapshotWrite {
	readonly kind: string;
	readonly expectedStream: boolean;
	readonly expectedSnapshot?: StreamSnapshot;
	readonly create?: { readonly ownerRunId?: RunId; readonly metadata?: JsonObject };
	readonly value?: JsonValue;
}

export interface StreamForkWrite {
	readonly fork: { readonly parentId: StreamId; readonly forkSeq: number };
	readonly metadata?: JsonObject;
	readonly snapshots: JsonObject;
	readonly admission?: {
		readonly namespace: string;
		readonly expectedVersion: number | null;
		readonly value: JsonValue;
	};
}

export interface EventStore {
	createStream(
		id: StreamId,
		options?: {
			readonly fork?: { readonly parentId: StreamId; readonly forkSeq: number };
			readonly ownerRunId?: RunId;
			readonly metadata?: JsonObject;
		},
	): Promise<StreamRecord>;
	getStream(id: StreamId): Promise<StreamRecord | undefined>;
	append(
		streamId: StreamId,
		events: readonly EventDraft[],
		options?: {
			readonly expectedHeadSeq?: number;
			readonly idempotency?: { readonly runId: RunId; readonly stepKey: StepKey; readonly effectIdx: number };
		},
	): Promise<{ readonly firstSeq: number; readonly lastSeq: number; readonly headSeq: number }>;
	read(
		streamId: StreamId,
		options?: {
			readonly afterSeq?: number;
			readonly upToSeq?: number;
			readonly direction?: "asc" | "desc";
			readonly limit?: number;
			readonly types?: readonly string[];
		},
	): Promise<readonly StreamEventRecord[]>;
	findLast(
		streamId: StreamId,
		options?: { readonly types?: readonly string[]; readonly upToSeq?: number },
	): Promise<StreamEventRecord | undefined>;
	getSnapshot<T extends JsonValue = JsonValue>(
		streamId: StreamId,
		kind: string,
		upToSeq?: number,
	): Promise<StreamSnapshot<T> | undefined>;
	/** Stores a non-negative safe-integer snapshot marker, including beyond the event head, without advancing it. */
	putSnapshot<T extends JsonValue = JsonValue>(streamId: StreamId, kind: string, seq: number, value: T): Promise<void>;
	/**
	 * Returns false if the observed stream or its latest snapshot changed.
	 * Otherwise validates creation options and commits any supplied snapshot at the current event head.
	 */
	tryWriteStreamSnapshot?(streamId: StreamId, write: StreamSnapshotWrite): Promise<boolean>;
	/**
	 * Commits the fork and its snapshots at forkSeq, plus any CAS of the record keyed by streamId.
	 * A non-null admission version permits resuming an existing fork with matching lineage.
	 * Returns false without changes on admission conflict or when a new fork already exists.
	 */
	tryWriteStreamFork?(streamId: StreamId, write: StreamForkWrite): Promise<boolean>;
	getRecord<T extends JsonValue = JsonValue>(namespace: string, key: string): Promise<RecordEntry<T> | undefined>;
	compareAndSetRecord<T extends JsonValue = JsonValue>(
		namespace: string,
		key: string,
		expectedVersion: number | null,
		value: T | null,
	): Promise<
		{ readonly ok: true; readonly version: number } | { readonly ok: false; readonly currentVersion: number | null }
	>;
	listRecords<T extends JsonValue = JsonValue>(
		namespace: string,
		options?: { readonly prefix?: string; readonly limit?: number },
	): Promise<readonly RecordEntry<T>[]>;
	listStreams?(options?: { readonly prefix?: string; readonly limit?: number }): Promise<readonly StreamRecord[]>;
}

export type StreamEvent =
	| { readonly type: "text_delta"; readonly text: string }
	| { readonly type: "thinking_delta"; readonly text: string }
	| {
			readonly type: "toolcall_delta";
			readonly callId: string;
			readonly name?: string;
			readonly delta: string;
			readonly path?: readonly (string | number)[];
			readonly value?: JsonValue;
	  }
	| { readonly type: "tool_start"; readonly callId: string; readonly name: string }
	| {
			readonly type: "tool_output";
			readonly callId: string;
			readonly stream: "stdout" | "stderr";
			readonly text: string;
	  }
	| { readonly type: "tool_details"; readonly callId: string; readonly details: JsonValue }
	| { readonly type: "tool_end"; readonly callId: string; readonly status: StepOutcome<JsonValue>["status"] | "denied" }
	| { readonly type: "live_update"; readonly payload: JsonValue }
	| { readonly type: "turn_done" };

export interface StreamSink {
	emit(streamId: StreamId, event: StreamEvent): void;
}

export interface EngineCapabilities {
	readonly durable: boolean;
	readonly atomicEffects: boolean;
	readonly durableMarkers: "fsync" | "os-cache";
	readonly timers: "in-process" | "external";
	readonly multiNodeLeases: boolean;
	readonly transactionalAdmit?: boolean;
	readonly supportsForks?: boolean;
	readonly supportsReplayDivergence?: boolean;
	/** Non-atomic engines can only apply this precondition to standalone snapshot effects at the current head. */
	readonly supportsConditionalSnapshots?: boolean;
}

export interface EngineMiddleware {
	wrapStep?<T extends JsonValue>(
		next: (signal: AbortSignal) => Promise<T>,
		meta: { readonly runId: RunId; readonly key: StepKey; readonly kind: StepKind; readonly policy: StepPolicy<T> },
		signal: AbortSignal,
	): Promise<T>;
	onRunStart?(run: RunSummary): void;
	onRunEnd?(run: RunSummary, outcome: RunOutcome): void;
}

export interface ScheduleCapability {
	schedule(spec: {
		readonly id: string;
		readonly cronOrIntervalMs: string | number;
		readonly run: Omit<StartRunRequest, "runId" | "requestId">;
	}): Promise<void>;
	unschedule(id: string): Promise<void>;
}

export interface QueueCapability {
	enqueue(queue: string, requestId: RequestId, payload: JsonValue): Promise<{ readonly deduplicated: boolean }>;
}

export interface InspectCapability {
	getJournal(runId: RunId): Promise<readonly JournalRecord[]>;
	getRunRecord(runId: RunId): Promise<RunRecord | undefined>;
}

export interface EvuEngine {
	readonly capabilities: EngineCapabilities;
	readonly execution: ExecutionDriver;
	readonly events: EventStore;
	readonly schedules?: ScheduleCapability;
	readonly queues?: QueueCapability;
	readonly inspect?: InspectCapability;
	close?(): Promise<void>;
}

export interface JournalBackend {
	readonly capabilities: EngineCapabilities;
	readonly events: EventStore;
	readonly now?: () => number;
	currentTime?(): Promise<number>;

	reopen(now: number, ownerId?: string): Promise<void>;
	releaseRun?(runId: RunId, leaseEpoch: number, now: number): Promise<void>;
	getRegistryVersion?(): number | Promise<number>;
	submitInbox(draft: SubmissionDraft, now: number): Promise<AdmitResult>;
	listInbox(
		targetKind: "stream" | "run",
		targetId: string,
		state?: InboxRecord["state"],
	): Promise<readonly InboxRecord[]>;
	withdrawInbox?(ids: readonly InboxId[], reason?: string): Promise<void>;
	deliverSignal(
		runId: RunId,
		name: string,
		requestId: RequestId,
		payload: JsonValue,
		now: number,
	): Promise<SignalDeliverResult>;
	consumeSignal(
		runId: RunId,
		leaseEpoch: number,
		stepKey: StepKey,
		name: string,
		now: number,
		before?: number,
	): Promise<
		| { readonly status: "signaled"; readonly name: string; readonly value: JsonValue; readonly inboxId: InboxId }
		| { readonly status: "pending" }
	>;
	expireSignal(runId: RunId, leaseEpoch: number, stepKey: StepKey, name: string, now: number): Promise<void>;

	startRun(spec: StartRunRequest, now: number): Promise<{ readonly runId: RunId; readonly deduplicated: boolean }>;
	getRun(runId: RunId): Promise<RunRecord | undefined>;
	listRuns(filter?: {
		readonly streamId?: StreamId;
		readonly parentRunId?: RunId;
		readonly states?: readonly RunState[];
	}): Promise<readonly RunRecord[]>;
	findRunnableRuns(now: number): Promise<readonly RunRecord[]>;
	getNextWakeAt(now: number): Promise<number | undefined>;
	countActiveRuns(): Promise<number>;

	claimRun(runId: RunId, ownerId: string, leaseMs: number, now: number): Promise<RunRecord | undefined>;
	renewLease(runId: RunId, ownerId: string, leaseEpoch: number, leaseMs: number, now: number): Promise<boolean>;
	addRunPatch(runId: RunId, leaseEpoch: number, patchId: string): Promise<void>;

	getJournal(runId: RunId): Promise<readonly JournalRecord[]>;
	recordStepStarted(
		runId: RunId,
		leaseEpoch: number,
		entry: {
			readonly stepKey: StepKey;
			readonly scope: string;
			readonly ordinalInScope: number;
			readonly stepKind: StepKind;
			readonly policy: "safe" | "once";
			readonly handlerVersion: number;
			readonly rootRevisitVersion?: number;
			readonly startedAt: number;
		},
	): Promise<JournalRecord>;

	commitStepOutcome(
		runId: RunId,
		leaseEpoch: number,
		entry: {
			readonly stepKey: StepKey;
			readonly scope: string;
			readonly ordinalInScope: number;
			readonly stepKind: StepKind;
			readonly policy: "safe" | "once";
			readonly status: "parked" | "completed" | "failed" | "cancelled" | "uncertain";
			readonly value?: JsonValue;
			readonly error?: SerializedError;
			readonly cancelReason?: CancelReason;
			readonly uncertainReason?: "crash" | "lease_lost" | "timeout" | "cancel_unacknowledged";
			readonly park?: JsonValue;
			readonly handlerVersion: number;
			readonly rootRevisitVersion?: number;
			readonly startedAt: number;
			readonly completedAt?: number;
		},
		effects: readonly CommitEffect[],
		now: number,
	): Promise<JournalRecord>;

	suspendRun(
		runId: RunId,
		leaseEpoch: number,
		nextState: "sleeping" | "waiting",
		wakeAt: number | undefined,
		waitMeta: WaitMeta,
		now: number,
	): Promise<void>;

	completeRun(
		runId: RunId,
		leaseEpoch: number,
		outcome: RunOutcome,
		now: number,
	): Promise<{ readonly state: "completing" | "terminal"; readonly cancelledChildren?: readonly RunId[] }>;

	drainCompletingRun(runId: RunId, now: number): Promise<boolean>;

	faultRun(runId: RunId, leaseEpoch: number, error: SerializedError, now: number): Promise<void>;
	resolveFault(runId: RunId, action: "retry" | "abandon", now: number): Promise<readonly RunId[] | void>;

	cancelRun(
		runId: RunId,
		reason: CancelReason,
		now: number,
		options?: { readonly cascadeBackground?: boolean },
	): Promise<readonly RunId[]>;

	/** Cancels a target only while the calling invocation still owns its lease, in the same storage mutation. */
	cancelRunFrom?(
		caller: Pick<RunRecord, "runId" | "leaseEpoch">,
		runId: RunId,
		reason: CancelReason,
		now: number,
	): Promise<readonly RunId[]>;

	cancelStream(
		streamId: StreamId,
		reason: CancelReason,
		now: number,
		options?: { readonly background?: boolean },
	): Promise<readonly RunId[]>;

	wakeParkedGates(now: number): Promise<readonly RunId[]>;

	close?(): Promise<void>;
}

export type SetTimer = (
	callback: () => void,
	delayMs: number,
	options: { readonly background: boolean },
) => (() => void) | undefined;

export type RunBlockedReason = "missing_handler" | "version_mismatch" | "migration_failed";

export interface JournalEngineOptions {
	readonly ownerId?: string;
	readonly leaseMs?: number;
	readonly leaseRenewMs?: number;
	readonly pollIntervalMs?: number;
	readonly now?: () => number;
	readonly setTimer?: SetTimer;
	readonly middleware?: readonly EngineMiddleware[];
	readonly telemetry?: TelemetryContext;
	/** Skip single-node crash reopen when joining a live multi-worker backend as a peer. */
	readonly skipReopen?: boolean;
	/** When true, reopen recovers only expired leases or runs owned by this worker's ownerId. */
	readonly multiNode?: boolean;
	/** Invoked after any step commits appended event ranges. */
	readonly onEventsAppended?: (streamId: StreamId, range: AppendRange) => void;
	/** Whether closing the engine also closes the underlying backend (default: true). */
	readonly closeBackendOnClose?: boolean;
}
