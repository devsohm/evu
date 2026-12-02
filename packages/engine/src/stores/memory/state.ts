import { copyJson, type JsonValue } from "@evu/core/json";
import type {
	AdmitResult,
	AppendRange,
	InboxId,
	InboxRecord,
	JournalRecord,
	JsonObject,
	RunId,
	RunRecord,
	StepKey,
	StreamEventRecord,
	StreamId,
	SubmissionDraft,
} from "../../types.ts";

export const cloneJson = <T extends JsonValue>(value: T): T => copyJson(value, { omitUndefinedProperties: true }) as T;

export interface InternalStream {
	streamId: StreamId;
	rootStreamId: StreamId;
	parentStreamId?: StreamId;
	forkSeq?: number;
	forkParentHeadSeq?: number;
	nextSeq: number;
	ownerRunId?: RunId;
	formatVersion: number;
	metadata: JsonObject;
	createdAt: number;
}

export interface InternalSnapshot {
	streamId: StreamId;
	kind: string;
	seq: number;
	value: JsonValue;
}

export interface InternalRecord {
	namespace: string;
	key: string;
	value: JsonValue | null;
	version: number;
	deleted: boolean;
}

export interface EventIdempotencyEntry extends AppendRange {
	readonly digest: string;
}

export interface CachedAdmitEntry {
	readonly result: Extract<AdmitResult, { readonly status: "admitted" }>;
	readonly kind: SubmissionDraft["kind"];
	readonly payloadDigest: string;
}

export interface MemoryBackendState {
	readonly streams: Map<StreamId, InternalStream>;
	readonly eventsByStream: Map<StreamId, StreamEventRecord[]>;
	readonly eventIdempotency: Map<string, EventIdempotencyEntry>;
	readonly snapshots: Map<string, InternalSnapshot[]>;
	readonly records: Map<string, InternalRecord>;
	readonly runs: Map<RunId, RunRecord>;
	readonly runByStreamRequest: Map<string, RunId>;
	readonly streamWriters: Map<StreamId, RunId>;
	readonly journalByRun: Map<RunId, Map<StepKey, JournalRecord>>;
	readonly inbox: Map<InboxId, InboxRecord>;
	readonly inboxByTargetRequest: Map<string, InboxId>;
	readonly expiredSignals: Map<string, StepKey>;
	readonly admitResultsByRequest: Map<string, CachedAdmitEntry>;
	registryVersion: number;
	nextInboxOrdinal: number;
	nextGeneratedId: number;
}

export function createEmptyMemoryState(): MemoryBackendState {
	return {
		streams: new Map(),
		eventsByStream: new Map(),
		eventIdempotency: new Map(),
		snapshots: new Map(),
		records: new Map(),
		runs: new Map(),
		runByStreamRequest: new Map(),
		streamWriters: new Map(),
		journalByRun: new Map(),
		inbox: new Map(),
		inboxByTargetRequest: new Map(),
		expiredSignals: new Map(),
		admitResultsByRequest: new Map(),
		registryVersion: 0,
		nextInboxOrdinal: 1,
		nextGeneratedId: 1,
	};
}

export function cloneJournalRecord(row: JournalRecord): JournalRecord {
	return {
		...row,
		...(row.value === undefined ? {} : { value: cloneJson(row.value) }),
		...(row.error === undefined ? {} : { error: structuredClone(row.error) }),
		...(row.park === undefined ? {} : { park: cloneJson(row.park) }),
		...(row.effects === undefined
			? {}
			: { effects: cloneJson(row.effects as unknown as JsonValue) as unknown as JournalRecord["effects"] }),
		...(row.appendRanges === undefined ? {} : { appendRanges: row.appendRanges.map((r) => ({ ...r })) }),
	};
}
