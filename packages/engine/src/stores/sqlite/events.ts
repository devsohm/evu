import { copyJson, type JsonValue } from "@evu/core/json";
import { canonicalJson, digestEvents } from "../../effects.ts";
import { ExpectedHeadMismatchError, PreconditionFailedError } from "../../errors.ts";
import {
	asStreamId,
	type EventDraft,
	type EventStore,
	type JsonObject,
	type RecordEntry,
	type RunId,
	type StepKey,
	type StreamEventRecord,
	type StreamForkWrite,
	type StreamId,
	type StreamRecord,
	type StreamSnapshot,
	type StreamSnapshotWrite,
} from "../../types.ts";
import { rowToEvent, rowToStream, type SqlEventRow, type SqlStreamRow } from "../sql-rows.ts";
import { attachStreamWriters } from "../stream-snapshot-write.ts";
import type { SqliteDatabase, SqliteExecutor } from "./database.ts";
import type { SqliteTableNames } from "./ddl.ts";

const parseJson = <T>(raw: string): T => JSON.parse(raw) as T;

function assertValidLimit(limit: number | undefined): void {
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
		throw new RangeError(`Invalid limit: ${limit}`);
	}
}

export async function createSqliteStreamTx(
	t: SqliteTableNames,
	tx: SqliteExecutor,
	id: StreamId,
	now: number,
	options?: {
		readonly fork?: { readonly parentId: StreamId; readonly forkSeq: number };
		readonly ownerRunId?: RunId;
		readonly metadata?: JsonObject;
	},
): Promise<StreamRecord> {
	const existing = await tx.get<SqlStreamRow>(`SELECT * FROM ${t.streams} WHERE stream_id = ?`, id);
	if (existing) {
		if (
			options?.fork &&
			(existing.parent_stream_id !== options.fork.parentId || Number(existing.fork_seq) !== options.fork.forkSeq)
		) {
			throw new PreconditionFailedError(`Stream ${id} already exists with different fork configuration`);
		}
		if (options?.ownerRunId !== undefined && existing.owner_run_id !== options.ownerRunId) {
			throw new PreconditionFailedError(`Stream ${id} already exists with different ownerRunId`);
		}
		return rowToStream(existing);
	}
	let rootStreamId: string = id;
	let parentStreamId: string | null = null;
	let forkSeq: number | null = null;
	let forkParentHeadSeq: number | null = null;
	let nextSeq = 1;
	if (options?.fork) {
		const parent = await tx.get<SqlStreamRow>(`SELECT * FROM ${t.streams} WHERE stream_id = ?`, options.fork.parentId);
		if (!parent) throw new Error(`Parent stream ${options.fork.parentId} does not exist`);
		const parentHead = Number(parent.next_seq) - 1;
		if (!Number.isSafeInteger(options.fork.forkSeq) || options.fork.forkSeq < 0 || options.fork.forkSeq > parentHead) {
			throw new RangeError(`Invalid forkSeq ${options.fork.forkSeq}; parent head is ${parentHead}`);
		}
		rootStreamId = parent.root_stream_id;
		parentStreamId = parent.stream_id;
		forkSeq = options.fork.forkSeq;
		forkParentHeadSeq = parentHead;
		nextSeq = options.fork.forkSeq + 1;
	}
	await tx.run(
		`INSERT INTO ${t.streams} (stream_id, root_stream_id, parent_stream_id, fork_seq, fork_parent_head_seq, next_seq, owner_run_id, format_version, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
		id,
		rootStreamId,
		parentStreamId,
		forkSeq,
		forkParentHeadSeq,
		nextSeq,
		options?.ownerRunId ?? null,
		JSON.stringify(options?.metadata ?? {}),
		now,
	);
	const inserted = (await tx.get<SqlStreamRow>(`SELECT * FROM ${t.streams} WHERE stream_id = ?`, id))!;
	return rowToStream(inserted);
}

export async function ensureSqliteStreamTx(
	t: SqliteTableNames,
	tx: SqliteExecutor,
	id: StreamId,
	now: number,
	ownerRunId?: RunId,
): Promise<StreamRecord> {
	const existing = await tx.get<SqlStreamRow>(`SELECT * FROM ${t.streams} WHERE stream_id = ?`, id);
	if (existing) return rowToStream(existing);
	return createSqliteStreamTx(t, tx, id, now, ownerRunId === undefined ? undefined : { ownerRunId });
}

export async function appendSqliteEventsTx(
	t: SqliteTableNames,
	tx: SqliteExecutor,
	streamId: StreamId,
	events: readonly EventDraft[],
	now: number,
	options?: {
		readonly expectedHeadSeq?: number;
		readonly idempotency?: { readonly runId: RunId; readonly stepKey: StepKey; readonly effectIdx: number };
	},
): Promise<{ readonly firstSeq: number; readonly lastSeq: number; readonly headSeq: number }> {
	const stream = await ensureSqliteStreamTx(t, tx, streamId, now);
	const digest = options?.idempotency ? digestEvents(events) : "";
	if (options?.idempotency) {
		const existing = await tx.get<{ stream_id: string; first_seq: number; last_seq: number; digest: string }>(
			`SELECT stream_id, first_seq, last_seq, digest FROM ${t.eventIdempotency} WHERE run_id = ? AND step_key = ? AND effect_idx = ?`,
			options.idempotency.runId,
			options.idempotency.stepKey,
			options.idempotency.effectIdx,
		);
		if (existing) {
			if (existing.stream_id !== streamId || existing.digest !== digest) {
				throw new PreconditionFailedError(
					`Idempotent append conflict for ${options.idempotency.runId}/${options.idempotency.stepKey}/${options.idempotency.effectIdx}`,
				);
			}
			return {
				firstSeq: Number(existing.first_seq),
				lastSeq: Number(existing.last_seq),
				headSeq: stream.nextSeq - 1,
			};
		}
	}
	const currentHead = stream.nextSeq - 1;
	if (options?.expectedHeadSeq !== undefined && options.expectedHeadSeq !== currentHead) {
		throw new ExpectedHeadMismatchError(streamId, options.expectedHeadSeq, currentHead);
	}
	if (events.length === 0) {
		if (options?.idempotency) {
			await tx.run(
				`INSERT INTO ${t.eventIdempotency} (run_id, step_key, effect_idx, stream_id, first_seq, last_seq, digest) VALUES (?, ?, ?, ?, ?, ?, ?)`,
				options.idempotency.runId,
				options.idempotency.stepKey,
				options.idempotency.effectIdx,
				streamId,
				currentHead + 1,
				currentHead,
				digest,
			);
		}
		return { firstSeq: currentHead + 1, lastSeq: currentHead, headSeq: currentHead };
	}
	const firstSeq = stream.nextSeq;
	for (let i = 0; i < events.length; i++) {
		const ev = events[i]!;
		const seq = firstSeq + i;
		await tx.run(
			`INSERT INTO ${t.events} (stream_id, seq, type, payload_json, schema_v, meta_json, run_id, step_key, effect_idx, committed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			streamId,
			seq,
			ev.type,
			JSON.stringify(ev.payload),
			ev.schemaVersion,
			ev.meta === undefined ? null : JSON.stringify(ev.meta),
			options?.idempotency?.runId ?? null,
			options?.idempotency?.stepKey ?? null,
			options?.idempotency?.effectIdx ?? null,
			now,
		);
	}
	const lastSeq = firstSeq + events.length - 1;
	await tx.run(`UPDATE ${t.streams} SET next_seq = ? WHERE stream_id = ?`, lastSeq + 1, streamId);
	if (options?.idempotency) {
		await tx.run(
			`INSERT INTO ${t.eventIdempotency} (run_id, step_key, effect_idx, stream_id, first_seq, last_seq, digest) VALUES (?, ?, ?, ?, ?, ?, ?)`,
			options.idempotency.runId,
			options.idempotency.stepKey,
			options.idempotency.effectIdx,
			streamId,
			firstSeq,
			lastSeq,
			digest,
		);
	}
	return { firstSeq, lastSeq, headSeq: lastSeq };
}

async function lineageSegments(
	t: SqliteTableNames,
	exec: SqliteExecutor,
	streamId: StreamId,
): Promise<{ readonly streamId: StreamId; readonly maxSeq?: number }[]> {
	const segments: { readonly streamId: StreamId; readonly maxSeq?: number }[] = [];
	let currentId: StreamId | undefined = streamId;
	let maxSeq: number | undefined;
	const seen = new Set<string>();
	while (currentId && !seen.has(currentId)) {
		seen.add(currentId);
		const row = await exec.get<SqlStreamRow>(`SELECT * FROM ${t.streams} WHERE stream_id = ?`, currentId);
		if (!row) break;
		segments.push({ streamId: asStreamId(row.stream_id), ...(maxSeq === undefined ? {} : { maxSeq }) });
		if (row.parent_stream_id === null) break;
		const forkSeq = Number(row.fork_seq!);
		maxSeq = maxSeq === undefined ? forkSeq : Math.min(maxSeq, forkSeq);
		currentId = asStreamId(row.parent_stream_id);
	}
	segments.reverse();
	return segments;
}

export async function putSqliteSnapshotTx(
	t: SqliteTableNames,
	tx: SqliteExecutor,
	streamId: StreamId,
	kind: string,
	seq: number,
	value: JsonValue,
	now: number,
): Promise<void> {
	if (!Number.isSafeInteger(seq) || seq < 0) {
		throw new RangeError(`Snapshot seq must be a non-negative safe integer; got ${seq}`);
	}
	const payload = JSON.stringify(copyJson(value, { omitUndefinedProperties: true }));
	await ensureSqliteStreamTx(t, tx, streamId, now);
	await tx.run(
		`INSERT INTO ${t.snapshots} (stream_id, kind, seq, payload_json) VALUES (?, ?, ?, ?) ON CONFLICT(stream_id, kind, seq) DO UPDATE SET payload_json = excluded.payload_json`,
		streamId,
		kind,
		seq,
		payload,
	);
}

export async function casSqliteRecordTx<T extends JsonValue>(
	t: SqliteTableNames,
	tx: SqliteExecutor,
	namespace: string,
	key: string,
	expectedVersion: number | null,
	value: T | null,
): Promise<
	{ readonly ok: true; readonly version: number } | { readonly ok: false; readonly currentVersion: number | null }
> {
	const existing = await tx.get<{ version: number; deleted: number }>(
		`SELECT version, deleted FROM ${t.records} WHERE namespace = ? AND key = ?`,
		namespace,
		key,
	);
	const currentVersion = existing && Number(existing.deleted) === 0 ? Number(existing.version) : null;
	if (expectedVersion !== currentVersion) {
		return { ok: false, currentVersion };
	}
	if (value === null) {
		if (currentVersion === null) {
			return { ok: false, currentVersion: null };
		}
		const nextVersion = Number(existing!.version) + 1;
		await tx.run(
			`UPDATE ${t.records} SET value_json = NULL, version = ?, deleted = 1 WHERE namespace = ? AND key = ?`,
			nextVersion,
			namespace,
			key,
		);
		return { ok: true, version: nextVersion };
	}
	const nextVersion = (existing ? Number(existing.version) : 0) + 1;
	await tx.run(
		`INSERT INTO ${t.records} (namespace, key, value_json, version, deleted) VALUES (?, ?, ?, ?, 0) ON CONFLICT(namespace, key) DO UPDATE SET value_json = excluded.value_json, version = excluded.version, deleted = 0`,
		namespace,
		key,
		JSON.stringify(value),
		nextVersion,
	);
	return { ok: true, version: nextVersion };
}

export async function getSqliteSnapshotTx<T extends JsonValue>(
	t: SqliteTableNames,
	db: SqliteExecutor,
	streamId: StreamId,
	kind: string,
	upToSeq?: number,
): Promise<StreamSnapshot<T> | undefined> {
	const segments = await lineageSegments(t, db, streamId);
	let best: { seq: number; value: T } | undefined;
	for (const seg of segments) {
		const cap =
			seg.maxSeq !== undefined && upToSeq !== undefined ? Math.min(seg.maxSeq, upToSeq) : (seg.maxSeq ?? upToSeq);
		const row =
			cap === undefined
				? await db.get<{ seq: number; payload_json: string }>(
						`SELECT seq, payload_json FROM ${t.snapshots} WHERE stream_id = ? AND kind = ? ORDER BY seq DESC LIMIT 1`,
						seg.streamId,
						kind,
					)
				: await db.get<{ seq: number; payload_json: string }>(
						`SELECT seq, payload_json FROM ${t.snapshots} WHERE stream_id = ? AND kind = ? AND seq <= ? ORDER BY seq DESC LIMIT 1`,
						seg.streamId,
						kind,
						cap,
					);
		if (row && (best === undefined || Number(row.seq) >= best.seq)) {
			best = { seq: Number(row.seq), value: parseJson<T>(row.payload_json) };
		}
	}
	return best;
}

function createSqliteStreamSnapshotStore(
	db: SqliteExecutor,
	t: SqliteTableNames,
	now: () => number,
	writeTx: <T>(fn: (tx: SqliteExecutor) => Promise<T>) => Promise<T>,
): Pick<EventStore, "createStream" | "getStream" | "getSnapshot" | "putSnapshot"> {
	return {
		createStream: (id, opts) => writeTx((tx) => createSqliteStreamTx(t, tx, id, now(), opts)),
		getStream: async (id) => {
			const row = await db.get<SqlStreamRow>(`SELECT * FROM ${t.streams} WHERE stream_id = ?`, id);
			return row ? rowToStream(row) : undefined;
		},
		getSnapshot: (streamId, kind, upToSeq) => getSqliteSnapshotTx(t, db, streamId, kind, upToSeq),
		putSnapshot: (streamId, kind, seq, value) =>
			writeTx((tx) => putSqliteSnapshotTx(t, tx, streamId, kind, seq, value, now())),
	};
}

export function createSqliteEventStore(
	db: SqliteDatabase,
	t: SqliteTableNames,
	now: () => number,
	writeTx: <T>(fn: (tx: SqliteExecutor) => Promise<T>) => Promise<T>,
): EventStore {
	const events: EventStore = {
		...createSqliteStreamSnapshotStore(db, t, now, writeTx),
		append: (streamId, events, opts) => writeTx((tx) => appendSqliteEventsTx(t, tx, streamId, events, now(), opts)),
		read: async (streamId, options): Promise<readonly StreamEventRecord[]> => {
			assertValidLimit(options?.limit);
			if (options?.types && options.types.length === 0) return [];
			const segments = await lineageSegments(t, db, streamId);
			if (segments.length === 0) return [];
			const desc = options?.direction === "desc";
			const limit = options?.limit;
			if (limit === 0) return [];
			const orderedSegments = desc ? [...segments].reverse() : segments;
			const combined: StreamEventRecord[] = [];
			for (const seg of orderedSegments) {
				const cap =
					seg.maxSeq !== undefined && options?.upToSeq !== undefined
						? Math.min(seg.maxSeq, options.upToSeq)
						: (seg.maxSeq ?? options?.upToSeq);
				const conditions: string[] = ["stream_id = ?"];
				const params: (string | number)[] = [seg.streamId];
				if (options?.afterSeq !== undefined) {
					conditions.push("seq > ?");
					params.push(options.afterSeq);
				}
				if (cap !== undefined) {
					conditions.push("seq <= ?");
					params.push(cap);
				}
				if (options?.types && options.types.length > 0) {
					conditions.push(`type IN (${options.types.map(() => "?").join(", ")})`);
					params.push(...options.types);
				}
				let sql = `SELECT * FROM ${t.events} WHERE ${conditions.join(" AND ")} ORDER BY seq ${desc ? "DESC" : "ASC"}`;
				if (limit !== undefined) {
					const remaining = limit - combined.length;
					sql += " LIMIT ?";
					params.push(remaining);
				}
				const rows = await db.all<SqlEventRow>(sql, ...params);
				for (const row of rows) {
					combined.push(rowToEvent(row));
				}
				if (limit !== undefined && combined.length >= limit) break;
			}
			return combined;
		},
		findLast: async (streamId, options): Promise<StreamEventRecord | undefined> => {
			if (options?.types && options.types.length === 0) return undefined;
			const segments = await lineageSegments(t, db, streamId);
			for (let i = segments.length - 1; i >= 0; i--) {
				const seg = segments[i]!;
				const cap =
					seg.maxSeq !== undefined && options?.upToSeq !== undefined
						? Math.min(seg.maxSeq, options.upToSeq)
						: (seg.maxSeq ?? options?.upToSeq);
				const conditions: string[] = ["stream_id = ?"];
				const params: (string | number)[] = [seg.streamId];
				if (cap !== undefined) {
					conditions.push("seq <= ?");
					params.push(cap);
				}
				if (options?.types && options.types.length > 0) {
					conditions.push(`type IN (${options.types.map(() => "?").join(", ")})`);
					params.push(...options.types);
				}
				const row = await db.get<SqlEventRow>(
					`SELECT * FROM ${t.events} WHERE ${conditions.join(" AND ")} ORDER BY seq DESC LIMIT 1`,
					...params,
				);
				if (row) return rowToEvent(row);
			}
			return undefined;
		},
		getRecord: async <T extends JsonValue>(namespace: string, key: string): Promise<RecordEntry<T> | undefined> => {
			const row = await db.get<{ value_json: string; version: number }>(
				`SELECT value_json, version FROM ${t.records} WHERE namespace = ? AND key = ? AND deleted = 0`,
				namespace,
				key,
			);
			if (!row) return undefined;
			return { namespace, key, value: parseJson<T>(row.value_json), version: Number(row.version) };
		},
		compareAndSetRecord: <T extends JsonValue>(
			namespace: string,
			key: string,
			expectedVersion: number | null,
			value: T | null,
		) => writeTx((tx) => casSqliteRecordTx(t, tx, namespace, key, expectedVersion, value)),
		listRecords: async <T extends JsonValue>(
			namespace: string,
			options?: { readonly prefix?: string; readonly limit?: number },
		): Promise<readonly RecordEntry<T>[]> => {
			assertValidLimit(options?.limit);
			const conditions: string[] = ["namespace = ?", "deleted = 0"];
			const params: (string | number)[] = [namespace];
			if (options?.prefix !== undefined && options.prefix.length > 0) {
				conditions.push("substr(key, 1, length(?)) = ?");
				params.push(options.prefix, options.prefix);
			}
			let sql = `SELECT key, value_json, version FROM ${t.records} WHERE ${conditions.join(" AND ")} ORDER BY key ASC`;
			if (options?.limit !== undefined) {
				sql += " LIMIT ?";
				params.push(options.limit);
			}
			const rows = await db.all<{ key: string; value_json: string; version: number }>(sql, ...params);
			return rows.map((row) => ({
				namespace,
				key: row.key,
				value: parseJson<T>(row.value_json),
				version: Number(row.version),
			}));
		},
		listStreams: async (options?: {
			readonly prefix?: string;
			readonly limit?: number;
		}): Promise<readonly StreamRecord[]> => {
			assertValidLimit(options?.limit);
			const conditions: string[] = [];
			const params: (string | number)[] = [];
			if (options?.prefix !== undefined && options.prefix.length > 0) {
				conditions.push("substr(stream_id, 1, length(?)) = ?");
				params.push(options.prefix, options.prefix);
			}
			let sql = `SELECT * FROM ${t.streams}`;
			if (conditions.length > 0) sql += ` WHERE ${conditions.join(" AND ")}`;
			sql += " ORDER BY stream_id ASC";
			if (options?.limit !== undefined) {
				sql += " LIMIT ?";
				params.push(options.limit);
			}
			const rows = await db.all<SqlStreamRow>(sql, ...params);
			return rows.map(rowToStream);
		},
	};
	const tryWriteStreamSnapshot: NonNullable<EventStore["tryWriteStreamSnapshot"]> = async (streamId, proposal) => {
		const write = copyJson(proposal, { omitUndefinedProperties: true }) as unknown as StreamSnapshotWrite;
		return writeTx(async (tx) => {
			const scoped = createSqliteStreamSnapshotStore(tx, t, now, (operation) => operation(tx));
			const existing = await scoped.getStream(streamId);
			if (Boolean(existing) !== write.expectedStream) return false;
			const snapshot = existing ? await scoped.getSnapshot(streamId, write.kind) : undefined;
			if (canonicalJson(snapshot) !== canonicalJson(write.expectedSnapshot)) return false;
			const stream = write.create === undefined ? existing : await scoped.createStream(streamId, write.create);
			if (stream === undefined) throw new PreconditionFailedError(`Stream ${streamId} does not exist`);
			if (write.value !== undefined) {
				await scoped.putSnapshot(streamId, write.kind, Math.max(0, stream.nextSeq - 1), write.value);
			}
			return true;
		});
	};
	const tryWriteStreamFork: NonNullable<EventStore["tryWriteStreamFork"]> = async (streamId, proposal) => {
		const write = copyJson(proposal, { omitUndefinedProperties: true }) as unknown as StreamForkWrite;
		const createdAt = now();
		return writeTx(async (tx) => {
			const admission = write.admission;
			if (
				(admission === undefined || admission.expectedVersion === null) &&
				(await tx.get(`SELECT stream_id FROM ${t.streams} WHERE stream_id = ?`, streamId))
			) {
				return false;
			}
			if (admission) {
				const completed = await casSqliteRecordTx(
					t,
					tx,
					admission.namespace,
					streamId,
					admission.expectedVersion,
					admission.value,
				);
				if (!completed.ok) return false;
			}
			await createSqliteStreamTx(t, tx, streamId, createdAt, write);
			for (const [kind, value] of Object.entries(write.snapshots)) {
				await putSqliteSnapshotTx(t, tx, streamId, kind, write.fork.forkSeq, value, createdAt);
			}
			return true;
		});
	};
	return attachStreamWriters(events, { tryWriteStreamSnapshot, tryWriteStreamFork });
}
