import { createEngine, JournalEngineImpl } from "./create-engine.ts";
import { MemoryJournalBackend, type MemoryBackendOptions } from "./stores/memory.ts";
import type { EventStore, JournalEngineOptions } from "./types.ts";

export {
	DuplicateStepKeyError,
	ExpectedHeadMismatchError,
	InvalidCommitEffectError,
	LeaseLostError,
	NotAppliedError,
	PreconditionFailedError,
	ReplayDivergenceError,
	RunSuspendedError,
	serializeError,
	serializedErrorToJson,
	WaitCycleError,
	type SerializedError,
} from "./errors.ts";

export { composeMiddleware } from "./middleware.ts";
export { acknowledgeCachedScope, allWithContext } from "./context-capabilities.ts";

export { assertValidEffectsForPolicy } from "./effects.ts";

export {
	defineSignal,
	waitForAnySignal,
	type SignalDefinition,
	type SignalToken,
} from "./signals.ts";

export {
	createEngineTelemetryMetrics,
	ENGINE_TELEMETRY_SCHEMA,
	recordSpanEvent,
	type EngineTelemetryInstruments,
} from "./telemetry.ts";

export {
	createEmptyMemoryState,
	MemoryJournalBackend,
	type MemoryBackendOptions,
	type MemoryBackendState,
} from "./stores/memory.ts";

export { createDirectEngine, createDirectEngine as directEngine, type DirectEngineOptions } from "./direct-engine.ts";
export {
	createEffectsOutbox,
	createMemoryOutboxStore,
	type AppliedEffectsResult,
	type EffectsOutbox,
	type EffectsOutboxOptions,
	type OutboxStepRecord,
	type OutboxStore,
} from "./outbox.ts";
export { createEngine, JournalEngineImpl, type TransactionalJournalBackend } from "./create-engine.ts";
export {
	defineStateMachine,
	getRunGraph,
	watchRunGraph,
	type RunGraph,
	type RunGraphDiff,
	type RunGraphNode,
	type StateMachineAbortArgs,
	type StateMachineDefinition,
	type StateMachinePhaseArgs,
	type StateMachineTransition,
	type WatchRunGraphOptions,
} from "./state-machine.ts";

export {
	createBroadcastStreamSink,
	createCheckpointingStreamSink,
	createMemoryStreamSink,
	createNoopStreamSink,
	type BroadcastStreamSink,
	type BroadcastStreamSinkOptions,
	type CheckpointingStreamSink,
	type CheckpointingStreamSinkOptions,
	type MemoryStreamSink,
} from "./stream-sink.ts";

export type {
	PostgresClient,
	PostgresExecutor,
	PostgresPool,
	PostgresQueryResult,
} from "./stores/postgres/ddl.ts";

export {
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	hasTransactionalAdmit,
	isNonEmptyString,
	type AdmitResult,
	type AnyRunHandler,
	type AppendRange,
	type EvuEngine,
	type CancelReason,
	type ChildHandle,
	type ChildJoinPolicy,
	type CommitEffect,
	type EngineCapabilities,
	type EngineMiddleware,
	type EventDraft,
	type EventStore,
	type StreamForkWrite,
	type StreamSnapshot,
	type StreamSnapshotWrite,
	type ExecutionDriver,
	type GateDecision,
	type ResolvedGateDecision,
	type InboxId,
	type InboxRecord,
	type InspectCapability,
	type JournalBackend,
	type JournalEngineOptions,
	type JournalRecord,
	type JsonObject,
	type MultiSignalWaitOutcome,
	type QueueCapability,
	type ReconcileResult,
	type RecordEntry,
	type RequestId,
	type RunBlockedReason,
	type RunHandler,
	type RunId,
	type RunOutcome,
	type RunRecord,
	type RunState,
	type RunSummary,
	type ScheduleCapability,
	type SetTimer,
	type SignalDeliverResult,
	type SignalWaitOutcome,
	type StartedRecord,
	type StartRunRequest,
	type StepContext,
	type StepKey,
	type StepKind,
	type StepOptions,
	type StepOutcome,
	type StepPolicy,
	type StreamEvent,
	type StreamEventRecord,
	type StreamId,
	type StreamRecord,
	type StreamSink,
	type SubmissionDraft,
	type ToolPark,
	type TransactionalAdmit,
	type WaitChildrenOutcome,
	type WaitMeta,
} from "./types.ts";

export function memoryBackend(options: MemoryBackendOptions = {}): MemoryJournalBackend {
	return new MemoryJournalBackend(options);
}

export async function memoryEngine(
	options: JournalEngineOptions & MemoryBackendOptions = {},
): Promise<JournalEngineImpl> {
	const backend = new MemoryJournalBackend(options);
	return createEngine(backend, options);
}

export function memoryStore(options: MemoryBackendOptions = {}): EventStore {
	return new MemoryJournalBackend(options).events;
}
