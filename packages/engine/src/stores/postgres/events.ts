import { copyJson, type JsonValue } from "@evu/core/json";
import { canonicalJson, compareCodeUnit, digestEvents } from "../../effects.ts";
import { ExpectedHeadMismatchError, PreconditionFailedError } from "../../errors.ts";
import {
	asStreamId,
	type EventDraft,
	type EventStore,
	type RecordEntry,
	type RunId,
	type StepKey,
	type StreamEventRecord,
	type StreamForkWrite,
	type StreamId,
	type StreamRecord,
	type StreamSnapshotWrite,
} from "../../types.ts";
import {
	rowToEvent,
	rowToStream,
	type SqlEventRow as PgEventRow,
	type SqlStreamRow as PgStreamRow,
} from "../sql-rows.ts";
import { attachStreamWriters } from "../stream-snapshot-write.ts";
import {
	pgOne,
	type CompositeStreamRead,
	type PgTableNames,
	type PostgresClient,
	type PostgresExecutor,
	type PostgresPool,
} from "./ddl.ts";

export interface PostgresEventsHost {
	readonly pool: PostgresPool;
	readonly tables: PgTableNames;
	readonly now: () => number;
	readonly resolveNowTx: (tx: PostgresExecutor, providedNow: number) => Promise<number>;
	readonly tx: <T>(fn: (tx: PostgresClient) => Promise<T>) => Promise<T>;
	readonly readTx: <T>(fn: (tx: PostgresClient) => Promise<T>) => Promise<T>;
}

const parseJson = <T>(raw: string): T => JSON.parse(raw) as T;

function assertValidLimit(limit: number | undefined): void {
	if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
		throw new RangeError(`Invalid limit: ${limit}`);
	}
}

export async function ensurePostgresStreamNoLockTx(
	t: PgTableNames,
	tx: PostgresExecutor,
	id: StreamId,
	now: number,
	ownerRunId?: RunId,
): Promise<void> {
	await tx.query(
		`INSERT INTO ${t.streams} (stream_id, root_stream_id, parent_stream_id, fork_seq, next_seq, owner_run_id, format_version, metadata_json, created_at) VALUES ($1, $2, NULL, NULL, 1, $3, 1, '{}', $4) ON CONFLICT (stream_id) DO NOTHING`,
		[id, id, ownerRunId ?? null, now],
	);
}

function validateExistingStream(
	existing: PgStreamRow,
	id: StreamId,
	options?: {
		readonly fork?: { readonly parentId: StreamId; readonly forkSeq: number };
		readonly ownerRunId?: RunId;
	},
): StreamRecord {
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

async function insertPostgresStreamTx(
	host: PostgresEventsHost,
	tx: PostgresExecutor,
	id: StreamId,
	options?: Parameters<EventStore["createStream"]>[1],
): Promise<PgStreamRow | undefined> {
	const fork = options?.fork;
	const parent = fork
		? await pgOne<PgStreamRow>(tx, `SELECT * FROM ${host.tables.streams} WHERE stream_id = $1 FOR SHARE`, [
				fork.parentId,
			])
		: undefined;
	let parentHead: number | null = null;
	if (fork) {
		if (!parent) throw new Error(`Parent stream ${fork.parentId} does not exist`);
		parentHead = Number(parent.next_seq) - 1;
		if (!Number.isSafeInteger(fork.forkSeq) || fork.forkSeq < 0 || fork.forkSeq > parentHead) {
			throw new RangeError(`Invalid forkSeq ${fork.forkSeq}; parent head is ${parentHead}`);
		}
	}
	const createdAt = await host.resolveNowTx(tx, host.now());
	return pgOne<PgStreamRow>(
		tx,
		`INSERT INTO ${host.tables.streams} (stream_id, root_stream_id, parent_stream_id, fork_seq, fork_parent_head_seq, next_seq, owner_run_id, format_version, metadata_json, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, $9) ON CONFLICT (stream_id) DO NOTHING RETURNING *`,
		[
			id,
			parent?.root_stream_id ?? id,
			parent?.stream_id ?? null,
			fork?.forkSeq ?? null,
			parentHead,
			(fork?.forkSeq ?? 0) + 1,
			options?.ownerRunId ?? null,
			JSON.stringify(options?.metadata ?? {}),
			createdAt,
		],
	);
}

async function createPostgresStreamTx(
	host: PostgresEventsHost,
	tx: PostgresExecutor,
	id: StreamId,
	options?: Parameters<EventStore["createStream"]>[1],
): Promise<StreamRecord> {
	const t = host.tables;
	const existing = await pgOne<PgStreamRow>(tx, `SELECT * FROM ${t.streams} WHERE stream_id = $1`, [id]);
	if (existing) {
		return validateExistingStream(existing, id, options);
	}
	const inserted = await insertPostgresStreamTx(host, tx, id, options);
	if (inserted) return rowToStream(inserted);
	const raced = (await pgOne<PgStreamRow>(tx, `SELECT * FROM ${t.streams} WHERE stream_id = $1`, [id]))!;
	return validateExistingStream(raced, id, options);
}

export async function appendPostgresEventsTx(
	host: PostgresEventsHost,
	tx: PostgresExecutor,
	streamId: StreamId,
	events: readonly EventDraft[],
	options?: {
		readonly expectedHeadSeq?: number;
		readonly idempotency?: { readonly runId: RunId; readonly stepKey: StepKey; readonly effectIdx: number };
	},
): Promise<{ readonly firstSeq: number; readonly lastSeq: number; readonly headSeq: number }> {
	const t = host.tables;
	const committedAt = await host.resolveNowTx(tx, host.now());
	await ensurePostgresStreamNoLockTx(t, tx, streamId, committedAt);
	const locked = (await pgOne<{ next_seq: number | string }>(
		tx,
		`SELECT next_seq FROM ${t.streams} WHERE stream_id = $1 FOR UPDATE`,
		[streamId],
	))!;
	const currentHead = Number(locked.next_seq) - 1;
	const digest = options?.idempotency ? digestEvents(events) : "";
	if (options?.idempotency) {
		const existing = await pgOne<{
			stream_id: string;
			first_seq: number | string;
			last_seq: number | string;
			digest: string;
		}>(
			tx,
			`SELECT stream_id, first_seq, last_seq, digest FROM ${t.eventIdemp} WHERE run_id = $1 AND step_key = $2 AND effect_idx = $3`,
			[options.idempotency.runId, options.idempotency.stepKey, options.idempotency.effectIdx],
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
				headSeq: currentHead,
			};
		}
	}
	if (options?.expectedHeadSeq !== undefined && options.expectedHeadSeq !== currentHead) {
		throw new ExpectedHeadMismatchError(streamId, options.expectedHeadSeq, currentHead);
	}
	if (events.length === 0) {
		const firstSeq = currentHead + 1;
		const lastSeq = currentHead;
		if (options?.idempotency) {
			await tx.query(
				`INSERT INTO ${t.eventIdemp} (run_id, step_key, effect_idx, stream_id, first_seq, last_seq, digest) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
				[
					options.idempotency.runId,
					options.idempotency.stepKey,
					options.idempotency.effectIdx,
					streamId,
					firstSeq,
					lastSeq,
					digest,
				],
			);
		}
		return { firstSeq, lastSeq, headSeq: currentHead };
	}
	const alloc = (await pgOne<{ first_seq: number | string; last_seq: number | string }>(
		tx,
		`UPDATE ${t.streams} SET next_seq = next_seq + $1 WHERE stream_id = $2 RETURNING next_seq - $1 AS first_seq, next_seq - 1 AS last_seq`,
		[events.length, streamId],
	))!;
	const firstSeq = Number(alloc.first_seq);
	const lastSeq = Number(alloc.last_seq);
	for (let i = 0; i < events.length; i++) {
		const ev = events[i]!;
		await tx.query(
			`INSERT INTO ${t.events} (stream_id, seq, type, payload_json, schema_v, meta_json, run_id, step_key, effect_idx, committed_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
			[
				streamId,
				firstSeq + i,
				ev.type,
				JSON.stringify(ev.payload),
				ev.schemaVersion,
				ev.meta === undefined ? null : JSON.stringify(ev.meta),
				options?.idempotency?.runId ?? null,
				options?.idempotency?.stepKey ?? null,
				options?.idempotency?.effectIdx ?? null,
				committedAt,
			],
		);
	}
	if (options?.idempotency) {
		await tx.query(
			`INSERT INTO ${t.eventIdemp} (run_id, step_key, effect_idx, stream_id, first_seq, last_seq, digest) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[
				options.idempotency.runId,
				options.idempotency.stepKey,
				options.idempotency.effectIdx,
				streamId,
				firstSeq,
				lastSeq,
				digest,
			],
		);
	}
	return { firstSeq, lastSeq, headSeq: lastSeq };
}

export async function lineageSegmentsTx(
	t: PgTableNames,
	exec: PostgresExecutor,
	streamId: StreamId,
): Promise<{ readonly streamId: StreamId; readonly maxSeq?: number }[]> {
	const segments: { readonly streamId: StreamId; readonly maxSeq?: number }[] = [];
	const seen = new Set<string>();
	let currentId: string | null = streamId;
	let maxSeq: number | undefined;
	while (currentId !== null && !seen.has(currentId)) {
		seen.add(currentId);
		const row: PgStreamRow | undefined = await pgOne<PgStreamRow>(
			exec,
			`SELECT * FROM ${t.streams} WHERE stream_id = $1`,
			[currentId],
		);
		if (!row) break;
		segments.push({ streamId: asStreamId(row.stream_id), ...(maxSeq === undefined ? {} : { maxSeq }) });
		if (row.parent_stream_id === null) break;
		const forkSeq = Number(row.fork_seq);
		maxSeq = maxSeq === undefined ? forkSeq : Math.min(maxSeq, forkSeq);
		currentId = row.parent_stream_id;
	}
	segments.reverse();
	return segments;
}

export async function readPostgresEventsTx(
	t: PgTableNames,
	exec: PostgresExecutor,
	streamId: StreamId,
	options?: {
		readonly afterSeq?: number;
		readonly upToSeq?: number;
		readonly direction?: "asc" | "desc";
		readonly limit?: number;
		readonly types?: readonly string[];
	},
): Promise<readonly StreamEventRecord[]> {
	assertValidLimit(options?.limit);
	if (options?.limit === 0) return [];
	const segments = await lineageSegmentsTx(t, exec, streamId);
	if (segments.length === 0) return [];
	const desc = options?.direction === "desc";
	const ordered = desc ? [...segments].reverse() : segments;
	const limit = options?.limit;
	const out: StreamEventRecord[] = [];
	for (const seg of ordered) {
		const conditions: string[] = ["stream_id = $1"];
		const params: unknown[] = [seg.streamId];
		const effectiveUpTo =
			seg.maxSeq !== undefined && options?.upToSeq !== undefined
				? Math.min(seg.maxSeq, options.upToSeq)
				: (seg.maxSeq ?? options?.upToSeq);
		if (options?.afterSeq !== undefined) {
			params.push(options.afterSeq);
			conditions.push(`seq > $${params.length}`);
		}
		if (effectiveUpTo !== undefined) {
			params.push(effectiveUpTo);
			conditions.push(`seq <= $${params.length}`);
		}
		if (options?.types !== undefined) {
			if (options.types.length === 0) return [];
			const placeholders = options.types.map((type) => {
				params.push(type);
				return `$${params.length}`;
			});
			conditions.push(`type IN (${placeholders.join(", ")})`);
		}
		let sql = `SELECT * FROM ${t.events} WHERE ${conditions.join(" AND ")} ORDER BY seq ${desc ? "DESC" : "ASC"}`;
		if (limit !== undefined) {
			params.push(limit - out.length);
			sql += ` LIMIT $${params.length}`;
		}
		const res = await exec.query<PgEventRow>(sql, params);
		for (const row of res.rows) {
			out.push(rowToEvent(row));
		}
		if (limit !== undefined && out.length >= limit) break;
	}
	return out;
}

export async function getPostgresSnapshotTx<T extends JsonValue>(
	t: PgTableNames,
	exec: PostgresExecutor,
	streamId: StreamId,
	kind: string,
	upToSeq?: number,
): Promise<{ readonly seq: number; readonly value: T } | undefined> {
	const segments = await lineageSegmentsTx(t, exec, streamId);
	let best: { seq: number; value: T } | undefined;
	for (const seg of segments) {
		const cap =
			seg.maxSeq !== undefined && upToSeq !== undefined ? Math.min(seg.maxSeq, upToSeq) : (seg.maxSeq ?? upToSeq);
		const row =
			cap === undefined
				? await pgOne<{ seq: number | string; payload_json: string }>(
						exec,
						`SELECT seq, payload_json FROM ${t.snapshots} WHERE stream_id = $1 AND kind = $2 ORDER BY seq DESC LIMIT 1`,
						[seg.streamId, kind],
					)
				: await pgOne<{ seq: number | string; payload_json: string }>(
						exec,
						`SELECT seq, payload_json FROM ${t.snapshots} WHERE stream_id = $1 AND kind = $2 AND seq <= $3 ORDER BY seq DESC LIMIT 1`,
						[seg.streamId, kind, cap],
					);
		if (row) {
			const seq = Number(row.seq);
			if (best === undefined || seq >= best.seq) {
				best = { seq, value: parseJson<T>(row.payload_json) };
			}
		}
	}
	return best;
}

export async function putPostgresSnapshotTx(
	t: PgTableNames,
	tx: PostgresExecutor,
	streamId: StreamId,
	kind: string,
	seq: number,
	value: JsonValue,
): Promise<void> {
	if (!Number.isSafeInteger(seq) || seq < 0) {
		throw new RangeError(`Snapshot seq must be a non-negative safe integer; got ${seq}`);
	}
	await tx.query(
		`INSERT INTO ${t.snapshots} (stream_id, kind, seq, payload_json) VALUES ($1, $2, $3, $4) ON CONFLICT (stream_id, kind, seq) DO UPDATE SET payload_json = excluded.payload_json`,
		[streamId, kind, seq, JSON.stringify(copyJson(value, { omitUndefinedProperties: true }))],
	);
}

export async function casPostgresRecordTx<T extends JsonValue>(
	t: PgTableNames,
	tx: PostgresExecutor,
	namespace: string,
	key: string,
	expectedVersion: number | null,
	value: T | null,
): Promise<
	{ readonly ok: true; readonly version: number } | { readonly ok: false; readonly currentVersion: number | null }
> {
	const row = await pgOne<{ version: number | string; deleted: number | string }>(
		tx,
		`SELECT version, deleted FROM ${t.records} WHERE namespace = $1 AND key = $2 FOR UPDATE`,
		[namespace, key],
	);
	const currentVersion = row && Number(row.deleted) === 0 ? Number(row.version) : null;
	if (expectedVersion !== currentVersion) return { ok: false, currentVersion };
	if (value === null) {
		if (currentVersion === null) return { ok: false, currentVersion: null };
		const nextVersion = Number(row!.version) + 1;
		await tx.query(
			`UPDATE ${t.records} SET value_json = NULL, version = $1, deleted = 1 WHERE namespace = $2 AND key = $3`,
			[nextVersion, namespace, key],
		);
		return { ok: true, version: nextVersion };
	}
	if (!row) {
		const inserted = await pgOne<{ version: number | string }>(
			tx,
			`INSERT INTO ${t.records} (namespace, key, value_json, version, deleted) VALUES ($1, $2, $3, 1, 0) ON CONFLICT (namespace, key) DO NOTHING RETURNING version`,
			[namespace, key, JSON.stringify(value)],
		);
		if (inserted) return { ok: true, version: Number(inserted.version) };
		const raced = await pgOne<{ version: number | string; deleted: number | string }>(
			tx,
			`SELECT version, deleted FROM ${t.records} WHERE namespace = $1 AND key = $2 FOR UPDATE`,
			[namespace, key],
		);
		return {
			ok: false,
			currentVersion: raced && Number(raced.deleted) === 0 ? Number(raced.version) : null,
		};
	}
	const nextVersion = Number(row.version) + 1;
	await tx.query(
		`UPDATE ${t.records} SET value_json = $1, version = $2, deleted = 0 WHERE namespace = $3 AND key = $4`,
		[JSON.stringify(value), nextVersion, namespace, key],
	);
	return { ok: true, version: nextVersion };
}

async function listPostgresRecords<T extends JsonValue>(
	t: PgTableNames,
	exec: PostgresExecutor,
	namespace: string,
	options?: { readonly prefix?: string; readonly limit?: number },
): Promise<readonly RecordEntry<T>[]> {
	assertValidLimit(options?.limit);
	if (options?.limit === 0) return [];
	const conditions: string[] = ["namespace = $1", "deleted = 0"];
	const params: unknown[] = [namespace];
	if (options?.prefix !== undefined && options.prefix.length > 0) {
		params.push(options.prefix);
		conditions.push(`substr(key, 1, length($${params.length})) = $${params.length}`);
	}
	let sql = `SELECT key, value_json, version FROM ${t.records} WHERE ${conditions.join(" AND ")} ORDER BY key COLLATE "C" ASC`;
	if (options?.limit !== undefined) {
		params.push(options.limit);
		sql += ` LIMIT $${params.length}`;
	}
	const res = await exec.query<{ key: string; value_json: string; version: number | string }>(sql, params);
	return res.rows.map((row) => ({
		namespace,
		key: row.key,
		value: parseJson<T>(row.value_json),
		version: Number(row.version),
	}));
}

async function listPostgresStreams(
	t: PgTableNames,
	exec: PostgresExecutor,
	options?: { readonly prefix?: string; readonly limit?: number },
): Promise<readonly StreamRecord[]> {
	assertValidLimit(options?.limit);
	if (options?.limit === 0) return [];
	const conditions: string[] = [];
	const params: unknown[] = [];
	if (options?.prefix !== undefined && options.prefix.length > 0) {
		params.push(options.prefix);
		conditions.push(`substr(stream_id, 1, length($${params.length})) = $${params.length}`);
	}
	let sql = `SELECT * FROM ${t.streams}`;
	if (conditions.length > 0) sql += ` WHERE ${conditions.join(" AND ")}`;
	sql += ` ORDER BY stream_id COLLATE "C" ASC`;
	if (options?.limit !== undefined) {
		params.push(options.limit);
		sql += ` LIMIT $${params.length}`;
	}
	const res = await exec.query<PgStreamRow>(sql, params);
	return res.rows.map(rowToStream);
}

export function readPostgresComposite(
	host: PostgresEventsHost,
	streamId: StreamId,
	snapshotKinds: readonly string[],
	readOptions?: {
		readonly afterSeq?: number;
		readonly upToSeq?: number;
		readonly direction?: "asc" | "desc";
		readonly limit?: number;
		readonly types?: readonly string[];
	},
): Promise<CompositeStreamRead> {
	const t = host.tables;
	return host.readTx(async (tx) => {
		const streamRow = await pgOne<PgStreamRow>(tx, `SELECT * FROM ${t.streams} WHERE stream_id = $1`, [streamId]);
		const events = await readPostgresEventsTx(t, tx, streamId, readOptions);
		const snapshots: Record<string, { readonly seq: number; readonly value: JsonValue } | undefined> = {};
		for (const kind of snapshotKinds) {
			Object.defineProperty(snapshots, kind, {
				value: await getPostgresSnapshotTx(t, tx, streamId, kind, readOptions?.upToSeq),
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		return {
			...(streamRow ? { stream: rowToStream(streamRow) } : {}),
			events,
			snapshots,
		};
	});
}

export function createPostgresEventStore(host: PostgresEventsHost): EventStore {
	const t = host.tables;
	const events: EventStore = {
		createStream: (id, opts) => host.tx((tx) => createPostgresStreamTx(host, tx, id, opts)),
		getStream: async (id) => {
			const row = await pgOne<PgStreamRow>(host.pool, `SELECT * FROM ${t.streams} WHERE stream_id = $1`, [id]);
			return row ? rowToStream(row) : undefined;
		},
		append: (streamId, events, opts) => host.tx((tx) => appendPostgresEventsTx(host, tx, streamId, events, opts)),
		read: (streamId, opts) => host.readTx((tx) => readPostgresEventsTx(t, tx, streamId, opts)),
		findLast: (streamId, opts) =>
			host.readTx(async (tx) => {
				const rows = await readPostgresEventsTx(t, tx, streamId, {
					...(opts?.types === undefined ? {} : { types: opts.types }),
					...(opts?.upToSeq === undefined ? {} : { upToSeq: opts.upToSeq }),
					direction: "desc",
					limit: 1,
				});
				return rows[0];
			}),
		getSnapshot: <T extends JsonValue>(streamId: StreamId, kind: string, upToSeq?: number) =>
			host.readTx((tx) => getPostgresSnapshotTx<T>(t, tx, streamId, kind, upToSeq)),
		putSnapshot: (streamId, kind, seq, value) =>
			host.tx(async (tx) => {
				await ensurePostgresStreamNoLockTx(t, tx, streamId, await host.resolveNowTx(tx, host.now()));
				await tx.query(`SELECT stream_id FROM ${t.streams} WHERE stream_id = $1 FOR UPDATE`, [streamId]);
				await putPostgresSnapshotTx(t, tx, streamId, kind, seq, value);
			}),
		getRecord: async <T extends JsonValue>(namespace: string, key: string) => {
			const row = await pgOne<{ value_json: string; version: number | string }>(
				host.pool,
				`SELECT value_json, version FROM ${t.records} WHERE namespace = $1 AND key = $2 AND deleted = 0`,
				[namespace, key],
			);
			return row ? { namespace, key, value: parseJson<T>(row.value_json), version: Number(row.version) } : undefined;
		},
		compareAndSetRecord: <T extends JsonValue>(
			namespace: string,
			key: string,
			expectedVersion: number | null,
			value: T | null,
		) => host.tx((tx) => casPostgresRecordTx(t, tx, namespace, key, expectedVersion, value)),
		listRecords: <T extends JsonValue>(
			namespace: string,
			opts?: { readonly prefix?: string; readonly limit?: number },
		) => listPostgresRecords<T>(t, host.pool, namespace, opts),
		listStreams: (opts?: { readonly prefix?: string; readonly limit?: number }) =>
			listPostgresStreams(t, host.pool, opts),
	};
	const tryWriteStreamSnapshot: NonNullable<EventStore["tryWriteStreamSnapshot"]> = async (id, proposal) => {
		const write = copyJson(proposal, { omitUndefinedProperties: true }) as unknown as StreamSnapshotWrite;
		return host.tx(async (tx) => {
			const ancestors = write.expectedStream ? (await lineageSegmentsTx(t, tx, id)).slice(0, -1) : [];
			const locks = [...ancestors.map((segment) => segment.streamId), id].sort(compareCodeUnit);
			let existing: PgStreamRow | undefined;
			for (const sid of locks) {
				if (sid === id) {
					existing = await pgOne<PgStreamRow>(tx, `SELECT * FROM ${t.streams} WHERE stream_id = $1 FOR UPDATE`, [id]);
				} else {
					await tx.query(`SELECT stream_id FROM ${t.streams} WHERE stream_id = $1 FOR SHARE`, [sid]);
				}
			}
			if (Boolean(existing) !== write.expectedStream) return false;
			const snapshot = existing ? await getPostgresSnapshotTx(t, tx, id, write.kind) : undefined;
			if (canonicalJson(snapshot) !== canonicalJson(write.expectedSnapshot)) return false;
			if (!existing && write.create === undefined) throw new PreconditionFailedError(`Stream ${id} does not exist`);
			const row = existing ?? (await insertPostgresStreamTx(host, tx, id, write.create));
			if (!row) return false;
			const stream = validateExistingStream(row, id, write.create);
			if (write.value !== undefined) {
				await putPostgresSnapshotTx(t, tx, id, write.kind, Math.max(0, stream.nextSeq - 1), write.value);
			}
			return true;
		});
	};
	const tryWriteStreamFork: NonNullable<EventStore["tryWriteStreamFork"]> = async (id, proposal) => {
		const write = copyJson(proposal, { omitUndefinedProperties: true }) as unknown as StreamForkWrite;
		const admissionConflict = Symbol();
		try {
			return await host.tx(async (tx) => {
				const admission = write.admission;
				if (admission && admission.expectedVersion !== null) {
					const existing = await pgOne<PgStreamRow>(tx, `SELECT * FROM ${t.streams} WHERE stream_id = $1 FOR UPDATE`, [
						id,
					]);
					if (existing) validateExistingStream(existing, id, write);
					else await createPostgresStreamTx(host, tx, id, write);
				} else if (!(await insertPostgresStreamTx(host, tx, id, write))) {
					return false;
				}
				if (admission) {
					const completed = await casPostgresRecordTx(
						t,
						tx,
						admission.namespace,
						id,
						admission.expectedVersion,
						admission.value,
					);
					if (!completed.ok) throw admissionConflict;
				}
				for (const [kind, value] of Object.entries(write.snapshots)) {
					await putPostgresSnapshotTx(t, tx, id, kind, write.fork.forkSeq, value);
				}
				return true;
			});
		} catch (error) {
			if (error === admissionConflict) return false;
			throw error;
		}
	};
	return attachStreamWriters(events, { tryWriteStreamSnapshot, tryWriteStreamFork });
}
