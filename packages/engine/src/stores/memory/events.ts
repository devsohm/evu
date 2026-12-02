import type { JsonValue } from "@evu/core/json";
import { compareCodeUnit, digestEvents } from "../../effects.ts";
import { ExpectedHeadMismatchError, PreconditionFailedError } from "../../errors.ts";
import type {
	EventDraft,
	EventStore,
	JsonObject,
	RecordEntry,
	RunId,
	StepKey,
	StreamEventRecord,
	StreamForkWrite,
	StreamId,
	StreamRecord,
	StreamSnapshot,
} from "../../types.ts";
import { attachStreamWriters } from "../stream-snapshot-write.ts";
import { cloneJson, type InternalSnapshot, type InternalStream, type MemoryBackendState } from "./state.ts";

function cloneStream(stream: InternalStream): StreamRecord {
	return {
		...stream,
		metadata: cloneJson(stream.metadata),
	};
}

function lineageSegments(
	state: MemoryBackendState,
	streamId: StreamId,
): { readonly streamId: StreamId; readonly maxSeq?: number }[] {
	const segments: { readonly streamId: StreamId; readonly maxSeq?: number }[] = [];
	let current = state.streams.get(streamId);
	let maxSeq: number | undefined;
	const seen = new Set<StreamId>();
	while (current && !seen.has(current.streamId)) {
		seen.add(current.streamId);
		segments.push({ streamId: current.streamId, ...(maxSeq === undefined ? {} : { maxSeq }) });
		if (current.parentStreamId === undefined) break;
		const forkSeq = current.forkSeq!;
		maxSeq = maxSeq === undefined ? forkSeq : Math.min(maxSeq, forkSeq);
		current = state.streams.get(current.parentStreamId);
	}
	segments.reverse();
	return segments;
}

function assertValidLimit(limit: number | undefined): void {
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
		throw new RangeError(`Invalid limit: ${limit}`);
	}
}

export function createMemoryStreamSync(
	state: MemoryBackendState,
	now: () => number,
	id: StreamId,
	options?: {
		readonly fork?: { readonly parentId: StreamId; readonly forkSeq: number };
		readonly ownerRunId?: RunId;
		readonly metadata?: JsonObject;
	},
): StreamRecord {
	const existing = state.streams.get(id);
	if (existing) {
		if (
			options?.fork &&
			(existing.parentStreamId !== options.fork.parentId || existing.forkSeq !== options.fork.forkSeq)
		) {
			throw new PreconditionFailedError(`Stream ${id} already exists with different fork configuration`);
		}
		if (options?.ownerRunId !== undefined && existing.ownerRunId !== options.ownerRunId) {
			throw new PreconditionFailedError(`Stream ${id} already exists with different ownerRunId`);
		}
		return cloneStream(existing);
	}
	let rootStreamId = id;
	let parentStreamId: StreamId | undefined;
	let forkSeq: number | undefined;
	let forkParentHeadSeq: number | undefined;
	let nextSeq = 1;
	if (options?.fork) {
		const parent = state.streams.get(options.fork.parentId);
		if (!parent) throw new Error(`Parent stream ${options.fork.parentId} does not exist`);
		const parentHead = parent.nextSeq - 1;
		if (!Number.isSafeInteger(options.fork.forkSeq) || options.fork.forkSeq < 0 || options.fork.forkSeq > parentHead) {
			throw new RangeError(`Invalid forkSeq ${options.fork.forkSeq}; parent head is ${parentHead}`);
		}
		rootStreamId = parent.rootStreamId;
		parentStreamId = parent.streamId;
		forkSeq = options.fork.forkSeq;
		forkParentHeadSeq = parentHead;
		nextSeq = options.fork.forkSeq + 1;
	}
	const record: InternalStream = {
		streamId: id,
		rootStreamId,
		...(parentStreamId === undefined ? {} : { parentStreamId }),
		...(forkSeq === undefined ? {} : { forkSeq }),
		...(forkParentHeadSeq === undefined ? {} : { forkParentHeadSeq }),
		nextSeq,
		...(options?.ownerRunId === undefined ? {} : { ownerRunId: options.ownerRunId }),
		formatVersion: 1,
		metadata: options?.metadata ? cloneJson(options.metadata) : {},
		createdAt: now(),
	};
	state.streams.set(id, record);
	state.eventsByStream.set(id, []);
	return cloneStream(record);
}

export function ensureMemoryStreamSync(
	state: MemoryBackendState,
	now: () => number,
	id: StreamId,
	ownerRunId?: RunId,
): InternalStream {
	let stream = state.streams.get(id);
	if (!stream) {
		createMemoryStreamSync(state, now, id, ownerRunId === undefined ? undefined : { ownerRunId });
		stream = state.streams.get(id)!;
	}
	return stream;
}

export function appendMemoryEventsSync(
	state: MemoryBackendState,
	now: () => number,
	streamId: StreamId,
	events: readonly EventDraft[],
	options?: {
		readonly expectedHeadSeq?: number;
		readonly idempotency?: { readonly runId: RunId; readonly stepKey: StepKey; readonly effectIdx: number };
	},
): { readonly firstSeq: number; readonly lastSeq: number; readonly headSeq: number } {
	const existingStream = state.streams.get(streamId);
	const idempotency = options?.idempotency;
	const origin = idempotency
		? { runId: idempotency.runId, stepKey: idempotency.stepKey, effectIdx: idempotency.effectIdx }
		: undefined;
	const idempKey = origin ? `${origin.runId}\0${origin.stepKey}\0${origin.effectIdx}` : undefined;
	const digest = idempKey !== undefined ? digestEvents(events) : "";
	if (idempKey !== undefined) {
		const existing = state.eventIdempotency.get(idempKey);
		if (existing) {
			if (existing.streamId !== streamId || existing.digest !== digest) {
				throw new PreconditionFailedError(`Idempotent append conflict for ${idempKey}`);
			}
			const head = existingStream!.nextSeq - 1;
			return { firstSeq: existing.firstSeq, lastSeq: existing.lastSeq, headSeq: head };
		}
	}
	const currentHead = (existingStream?.nextSeq ?? 1) - 1;
	if (options?.expectedHeadSeq !== undefined && options.expectedHeadSeq !== currentHead) {
		throw new ExpectedHeadMismatchError(streamId, options.expectedHeadSeq, currentHead);
	}
	const drafts = Array.from(events, ({ type, payload, schemaVersion, meta }) => ({
		type,
		payload: cloneJson(payload),
		schemaVersion,
		...(meta === undefined ? {} : { meta: cloneJson(meta) }),
	}));
	const stream = existingStream ?? ensureMemoryStreamSync(state, now, streamId);
	const firstSeq = stream.nextSeq;
	const lastSeq = firstSeq + drafts.length - 1;
	if (drafts.length > 0) {
		const list = state.eventsByStream.get(streamId)!;
		const committedAt = now();
		for (const [index, draft] of drafts.entries()) {
			list.push({
				streamId,
				seq: firstSeq + index,
				...draft,
				...origin,
				committedAt,
			});
		}
	}
	stream.nextSeq = lastSeq + 1;
	if (idempKey !== undefined) {
		state.eventIdempotency.set(idempKey, { streamId, firstSeq, lastSeq, digest });
	}
	return { firstSeq, lastSeq, headSeq: lastSeq };
}

export function putMemorySnapshotSync(
	state: MemoryBackendState,
	now: () => number,
	streamId: StreamId,
	kind: string,
	seq: number,
	value: JsonValue,
): void {
	if (!Number.isSafeInteger(seq) || seq < 0) {
		throw new RangeError(`Snapshot seq must be a non-negative safe integer; got ${seq}`);
	}
	const entry: InternalSnapshot = { streamId, kind, seq, value: cloneJson(value) };
	ensureMemoryStreamSync(state, now, streamId);
	const key = `${streamId}\0${kind}`;
	let list = state.snapshots.get(key);
	if (!list) {
		list = [];
		state.snapshots.set(key, list);
	}
	const idx = list.findIndex((item) => item.seq === seq);
	if (idx >= 0) list[idx] = entry;
	else {
		list.push(entry);
		list.sort((a, b) => a.seq - b.seq);
	}
}

export function compareAndSetMemoryRecordSync<T extends JsonValue>(
	state: MemoryBackendState,
	namespace: string,
	key: string,
	expectedVersion: number | null,
	value: T | null,
): { readonly ok: true; readonly version: number } | { readonly ok: false; readonly currentVersion: number | null } {
	const fullKey = `${namespace}\0${key}`;
	const existing = state.records.get(fullKey);
	const currentVersion = existing && !existing.deleted ? existing.version : null;
	if (expectedVersion !== currentVersion) {
		return { ok: false, currentVersion };
	}
	if (value === null) {
		if (currentVersion === null) {
			return { ok: false, currentVersion: null };
		}
		const nextVersion = existing!.version + 1;
		state.records.set(fullKey, { namespace, key, value: null, version: nextVersion, deleted: true });
		return { ok: true, version: nextVersion };
	}
	const nextVersion = (existing?.version ?? 0) + 1;
	state.records.set(fullKey, { namespace, key, value: cloneJson(value), version: nextVersion, deleted: false });
	return { ok: true, version: nextVersion };
}

export function getMemorySnapshotSync<T extends JsonValue>(
	state: MemoryBackendState,
	streamId: StreamId,
	kind: string,
	upToSeq?: number,
): StreamSnapshot<T> | undefined {
	const segments = lineageSegments(state, streamId);
	let best: { seq: number; value: JsonValue } | undefined;
	for (const seg of segments) {
		const list = state.snapshots.get(`${seg.streamId}\0${kind}`);
		if (!list) continue;
		const cap =
			seg.maxSeq !== undefined && upToSeq !== undefined ? Math.min(seg.maxSeq, upToSeq) : (seg.maxSeq ?? upToSeq);
		for (const snap of list) {
			if (cap !== undefined && snap.seq > cap) continue;
			if (best === undefined || snap.seq >= best.seq) {
				best = { seq: snap.seq, value: snap.value };
			}
		}
	}
	return best ? { seq: best.seq, value: cloneJson(best.value) as T } : undefined;
}

export function createMemoryEventStore(state: MemoryBackendState, now: () => number): EventStore {
	const readEventsSync = (
		streamId: StreamId,
		options?: {
			readonly afterSeq?: number;
			readonly upToSeq?: number;
			readonly direction?: "asc" | "desc";
			readonly limit?: number;
			readonly types?: readonly string[];
		},
	): readonly StreamEventRecord[] => {
		assertValidLimit(options?.limit);
		const segments = lineageSegments(state, streamId);
		if (segments.length === 0) return [];
		const typeSet = options?.types ? new Set(options.types) : undefined;
		const combined: StreamEventRecord[] = [];
		for (const seg of segments) {
			const rows = state.eventsByStream.get(seg.streamId)!;
			for (const row of rows) {
				if (seg.maxSeq !== undefined && row.seq > seg.maxSeq) break;
				if (options?.afterSeq !== undefined && row.seq <= options.afterSeq) continue;
				if (options?.upToSeq !== undefined && row.seq > options.upToSeq) continue;
				if (typeSet && !typeSet.has(row.type)) continue;
				combined.push({
					...row,
					payload: cloneJson(row.payload),
					...(row.meta === undefined ? {} : { meta: cloneJson(row.meta) }),
				});
			}
		}
		if (options?.direction === "desc") combined.reverse();
		if (options?.limit !== undefined && combined.length > options.limit) {
			return combined.slice(0, options.limit);
		}
		return combined;
	};

	const events: EventStore = {
		createStream: async (id, opts) => createMemoryStreamSync(state, now, id, opts),
		getStream: async (id) => {
			const stream = state.streams.get(id);
			return stream ? cloneStream(stream) : undefined;
		},
		append: async (streamId, events, opts) => appendMemoryEventsSync(state, now, streamId, events, opts),
		read: async (streamId, opts) => readEventsSync(streamId, opts),
		findLast: async (streamId, opts) => {
			const rows = readEventsSync(streamId, {
				...(opts?.types === undefined ? {} : { types: opts.types }),
				...(opts?.upToSeq === undefined ? {} : { upToSeq: opts.upToSeq }),
				direction: "desc",
				limit: 1,
			});
			return rows[0];
		},
		getSnapshot: async (streamId, kind, upToSeq) => getMemorySnapshotSync(state, streamId, kind, upToSeq),
		putSnapshot: async (streamId, kind, seq, value) => {
			putMemorySnapshotSync(state, now, streamId, kind, seq, value);
		},
		getRecord: async <T extends JsonValue>(namespace: string, key: string) => {
			const entry = state.records.get(`${namespace}\0${key}`);
			if (!entry || entry.deleted) return undefined;
			return {
				namespace: entry.namespace,
				key: entry.key,
				value: cloneJson(entry.value as JsonValue) as T,
				version: entry.version,
			};
		},
		compareAndSetRecord: async <T extends JsonValue>(
			namespace: string,
			key: string,
			expectedVersion: number | null,
			value: T | null,
		) => compareAndSetMemoryRecordSync(state, namespace, key, expectedVersion, value),
		listRecords: async <T extends JsonValue>(
			namespace: string,
			opts?: { readonly prefix?: string; readonly limit?: number },
		) => {
			assertValidLimit(opts?.limit);
			const result: RecordEntry<T>[] = [];
			for (const entry of state.records.values()) {
				if (entry.deleted || entry.namespace !== namespace) continue;
				if (opts?.prefix !== undefined && !entry.key.startsWith(opts.prefix)) continue;
				result.push({
					namespace: entry.namespace,
					key: entry.key,
					value: cloneJson(entry.value as JsonValue) as T,
					version: entry.version,
				});
			}
			result.sort((a, b) => compareCodeUnit(a.key, b.key));
			if (opts?.limit !== undefined && result.length > opts.limit) {
				return result.slice(0, opts.limit);
			}
			return result;
		},
		listStreams: async (opts?: { readonly prefix?: string; readonly limit?: number }) => {
			assertValidLimit(opts?.limit);
			const result: StreamRecord[] = [];
			for (const stream of state.streams.values()) {
				if (opts?.prefix !== undefined && !stream.streamId.startsWith(opts.prefix)) continue;
				result.push(cloneStream(stream));
			}
			result.sort((a, b) => compareCodeUnit(a.streamId, b.streamId));
			if (opts?.limit !== undefined && result.length > opts.limit) {
				return result.slice(0, opts.limit);
			}
			return result;
		},
	};
	const tryWriteStreamFork: NonNullable<EventStore["tryWriteStreamFork"]> = async (id, proposal) => {
		const write = cloneJson(proposal as unknown as JsonValue) as unknown as StreamForkWrite;
		const createdAt = now();
		const admission = write.admission;
		if ((admission === undefined || admission.expectedVersion === null) && state.streams.has(id)) return false;
		if (admission) {
			const record = state.records.get(`${admission.namespace}\0${id}`);
			const version = record && !record.deleted ? record.version : null;
			if (admission.expectedVersion !== version || (admission.value === null && version === null)) return false;
		}
		// The proposal is already copied and everything below publishes synchronously.
		const creationTime = () => createdAt;
		createMemoryStreamSync(state, creationTime, id, write);
		for (const [kind, value] of Object.entries(write.snapshots)) {
			putMemorySnapshotSync(state, creationTime, id, kind, write.fork.forkSeq, value);
		}
		if (admission)
			compareAndSetMemoryRecordSync(state, admission.namespace, id, admission.expectedVersion, admission.value);
		return true;
	};
	return attachStreamWriters(events, { tryWriteStreamFork });
}
