import type { JsonValue } from "@evu/core/json";
import type { TransactionalJournalBackend } from "../../create-engine.ts";
import { assertSnapshotPrecondition, assertValidEffectsForPolicy, compareCodeUnit } from "../../effects.ts";
import { PreconditionFailedError } from "../../errors.ts";
import type {
	AppendRange,
	CommitEffect,
	JournalRecord,
	RequestId,
	RunId,
	RunRecord,
	SignalDeliverResult,
	StartRunRequest,
	StreamId,
} from "../../types.ts";
import { rowToJournal, type SqlJournalRow as PgJournalRow } from "../sql-rows.ts";
import { pgOne, type PostgresExecutor } from "./ddl.ts";
import {
	appendPostgresEventsTx,
	casPostgresRecordTx,
	ensurePostgresStreamNoLockTx,
	getPostgresSnapshotTx,
	lineageSegmentsTx,
	putPostgresSnapshotTx,
	type PostgresEventsHost,
} from "./events.ts";

export interface PostgresJournalHost extends PostgresEventsHost {
	readonly assertLeaseTx: (tx: PostgresExecutor, runId: RunId, leaseEpoch: number) => Promise<RunRecord>;
	readonly deliverSignalTx: (
		tx: PostgresExecutor,
		runId: RunId,
		name: string,
		requestId: RequestId,
		payload: JsonValue,
		now: number,
	) => Promise<SignalDeliverResult>;
	readonly startRunTx: (
		tx: PostgresExecutor,
		spec: StartRunRequest,
		now: number,
	) => Promise<{ readonly runId: RunId; readonly deduplicated: boolean }>;
}

export async function recordPostgresStepStartedTx(
	host: PostgresJournalHost,
	tx: PostgresExecutor,
	runId: RunId,
	leaseEpoch: number,
	entry: Parameters<TransactionalJournalBackend<PostgresExecutor>["recordStepStarted"]>[2],
): Promise<JournalRecord> {
	const t = host.tables;
	const run = await host.assertLeaseTx(tx, runId, leaseEpoch);
	if (run.handlerVersion === 0) {
		await tx.query(`UPDATE ${t.runs} SET handler_version = $1 WHERE run_id = $2`, [entry.handlerVersion, runId]);
	}
	const prev = await pgOne<PgJournalRow>(tx, `SELECT * FROM ${t.journal} WHERE run_id = $1 AND step_key = $2`, [
		runId,
		entry.stepKey,
	]);
	if (prev) {
		if (prev.status === "completed" || prev.status === "failed" || prev.status === "cancelled") {
			return rowToJournal(prev);
		}
		if (prev.status === "started" && prev.policy === "once" && Number(prev.lease_epoch) !== leaseEpoch) {
			await tx.query(
				`UPDATE ${t.journal} SET status = 'uncertain', uncertain_reason = 'lease_lost' WHERE run_id = $1 AND step_key = $2`,
				[runId, entry.stepKey],
			);
			const updated = (await pgOne<PgJournalRow>(tx, `SELECT * FROM ${t.journal} WHERE run_id = $1 AND step_key = $2`, [
				runId,
				entry.stepKey,
			]))!;
			return rowToJournal(updated);
		}
		if (prev.status === "uncertain") {
			return rowToJournal(prev);
		}
	}
	const policy = prev ? prev.policy : entry.policy;
	const attempt = (prev ? Number(prev.attempt) : 0) + 1;
	await tx.query(
		`INSERT INTO ${t.journal} (run_id, step_key, scope, ordinal_in_scope, step_kind, policy, status, attempt, lease_epoch, handler_version, started_at, root_revisit_version) VALUES ($1, $2, $3, $4, $5, $6, 'started', $7, $8, $9, $10, $11) ON CONFLICT (run_id, step_key) DO UPDATE SET status = 'started', value_json = NULL, error_json = NULL, cancel_reason = NULL, uncertain_reason = NULL, park_json = NULL, effects_json = NULL, append_ranges_json = NULL, head_seq = NULL, completed_at = NULL, attempt = excluded.attempt, lease_epoch = excluded.lease_epoch, handler_version = excluded.handler_version, started_at = excluded.started_at, root_revisit_version = excluded.root_revisit_version`,
		[
			runId,
			entry.stepKey,
			entry.scope,
			entry.ordinalInScope,
			entry.stepKind,
			policy,
			attempt,
			leaseEpoch,
			entry.handlerVersion,
			entry.startedAt,
			entry.rootRevisitVersion ?? prev?.root_revisit_version ?? null,
		],
	);
	const saved = (await pgOne<PgJournalRow>(tx, `SELECT * FROM ${t.journal} WHERE run_id = $1 AND step_key = $2`, [
		runId,
		entry.stepKey,
	]))!;
	return rowToJournal(saved);
}

export async function commitPostgresStepOutcomeTx(
	host: PostgresJournalHost,
	tx: PostgresExecutor,
	runId: RunId,
	leaseEpoch: number,
	entry: Parameters<TransactionalJournalBackend<PostgresExecutor>["commitStepOutcome"]>[2],
	effects: readonly CommitEffect[],
	now: number,
): Promise<JournalRecord> {
	const t = host.tables;
	const effectiveNow = await host.resolveNowTx(tx, now);
	const touchedRuns = new Set<RunId>([runId]);
	for (const effect of effects) {
		if (effect.kind === "signal") touchedRuns.add(effect.runId);
	}
	if (touchedRuns.size > 1) {
		for (const rid of [...touchedRuns].sort(compareCodeUnit)) {
			await tx.query(`SELECT run_id FROM ${t.runs} WHERE run_id = $1 FOR UPDATE`, [rid]);
		}
	}
	const run = await host.assertLeaseTx(tx, runId, leaseEpoch);
	const prev = await pgOne<PgJournalRow>(tx, `SELECT * FROM ${t.journal} WHERE run_id = $1 AND step_key = $2`, [
		runId,
		entry.stepKey,
	]);
	const effectivePolicy = prev ? prev.policy : entry.policy;
	assertValidEffectsForPolicy(effectivePolicy, effects);
	if (prev && prev.status !== "started" && prev.status !== "parked") {
		if (prev.status === entry.status) {
			return rowToJournal(prev);
		}
		throw new PreconditionFailedError(`Step "${entry.stepKey}" is already settled as "${prev.status}"`);
	}
	if (run.handlerVersion === 0) {
		await tx.query(`UPDATE ${t.runs} SET handler_version = $1 WHERE run_id = $2`, [entry.handlerVersion, runId]);
	}

	const touchedStreams = new Set<StreamId>();
	const snapshotAncestors = new Set<StreamId>();
	for (const effect of effects) {
		if (effect.kind === "append" || effect.kind === "snapshot") {
			touchedStreams.add(effect.streamId);
		}
		if (effect.kind === "snapshot" && effect.expectedSnapshot !== undefined) {
			for (const segment of await lineageSegmentsTx(t, tx, effect.streamId)) {
				snapshotAncestors.add(segment.streamId);
			}
		}
	}
	for (const sid of [...new Set([...touchedStreams, ...snapshotAncestors])].sort(compareCodeUnit)) {
		if (touchedStreams.has(sid)) {
			await ensurePostgresStreamNoLockTx(t, tx, sid, effectiveNow);
			await tx.query(`SELECT stream_id FROM ${t.streams} WHERE stream_id = $1 FOR UPDATE`, [sid]);
		} else {
			await tx.query(`SELECT stream_id FROM ${t.streams} WHERE stream_id = $1 FOR SHARE`, [sid]);
		}
	}
	for (const effect of effects) {
		if (effect.kind === "snapshot" && effect.expectedSnapshot !== undefined) {
			assertSnapshotPrecondition(effect, await getPostgresSnapshotTx(t, tx, effect.streamId, effect.snapshotKind));
		}
	}

	const appendRanges: AppendRange[] = [];
	let lastOwnHeadSeq: number | undefined;
	let lastOtherHeadSeq: number | undefined;
	for (let idx = 0; idx < effects.length; idx++) {
		const effect = effects[idx]!;
		switch (effect.kind) {
			case "append": {
				const range = await appendPostgresEventsTx(host, tx, effect.streamId, effect.events, {
					...(effect.expectedHeadSeq === undefined ? {} : { expectedHeadSeq: effect.expectedHeadSeq }),
					idempotency: { runId, stepKey: entry.stepKey, effectIdx: idx },
				});
				if (range.firstSeq <= range.lastSeq) {
					appendRanges.push({ streamId: effect.streamId, firstSeq: range.firstSeq, lastSeq: range.lastSeq });
				}
				if (effect.streamId === run.streamId) lastOwnHeadSeq = range.headSeq;
				else lastOtherHeadSeq = range.headSeq;
				break;
			}
			case "snapshot": {
				const streamRow = (await pgOne<{ next_seq: number | string }>(
					tx,
					`SELECT next_seq FROM ${t.streams} WHERE stream_id = $1`,
					[effect.streamId],
				))!;
				await putPostgresSnapshotTx(
					t,
					tx,
					effect.streamId,
					effect.snapshotKind,
					effect.seq ?? Number(streamRow.next_seq) - 1,
					effect.value,
				);
				break;
			}
			case "record.cas": {
				const cas = await casPostgresRecordTx(
					t,
					tx,
					effect.namespace,
					effect.key,
					effect.expectedVersion,
					effect.value,
				);
				if (!cas.ok) throw new PreconditionFailedError(`Record CAS failed for ${effect.namespace}/${effect.key}`);
				break;
			}
			case "inbox.deliver": {
				for (const id of effect.ids) {
					const item = await pgOne<{ state: string }>(tx, `SELECT state FROM ${t.inbox} WHERE id = $1 FOR UPDATE`, [
						id,
					]);
					if (!item || item.state !== "pending") {
						throw new PreconditionFailedError(`Inbox item ${id} is not pending`);
					}
					await tx.query(
						`UPDATE ${t.inbox} SET state = 'delivered', delivered_run_id = $1, delivered_step_key = $2 WHERE id = $3`,
						[runId, entry.stepKey, id],
					);
					if (entry.stepKind === "wait" && entry.status === "completed") {
						await tx.query(
							`DELETE FROM ${t.expiredSignals} WHERE run_id = $1 AND step_key != $2 AND name = (SELECT name FROM ${t.inbox} WHERE id = $3 AND target_kind = 'run' AND target_id = $1 AND kind = 'signal')`,
							[runId, entry.stepKey, id],
						);
					}
				}
				break;
			}
			case "inbox.withdraw": {
				for (const id of effect.ids) {
					await tx.query(`UPDATE ${t.inbox} SET state = 'withdrawn' WHERE id = $1 AND state = 'pending'`, [id]);
				}
				break;
			}
			case "signal": {
				const sigRes = await host.deliverSignalTx(
					tx,
					effect.runId,
					effect.name,
					effect.requestId,
					effect.payload,
					effectiveNow,
				);
				if (sigRes === "invalid") {
					throw new PreconditionFailedError(`Invalid signal effect for run ${effect.runId}`);
				}
				break;
			}
			case "child.start":
				await host.startRunTx(tx, effect.spec, effectiveNow);
				break;
		}
	}

	const lastHeadSeq = lastOwnHeadSeq ?? lastOtherHeadSeq;
	const attempt = prev ? Number(prev.attempt) : 1;
	const startedAt = prev ? Number(prev.started_at) : entry.startedAt;
	await tx.query(
		`INSERT INTO ${t.journal} (run_id, step_key, scope, ordinal_in_scope, step_kind, policy, status, value_json, error_json, cancel_reason, uncertain_reason, park_json, effects_json, append_ranges_json, head_seq, attempt, lease_epoch, handler_version, started_at, completed_at, root_revisit_version) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21) ON CONFLICT (run_id, step_key) DO UPDATE SET status = excluded.status, value_json = excluded.value_json, error_json = excluded.error_json, cancel_reason = excluded.cancel_reason, uncertain_reason = excluded.uncertain_reason, park_json = excluded.park_json, effects_json = excluded.effects_json, append_ranges_json = excluded.append_ranges_json, head_seq = excluded.head_seq, lease_epoch = excluded.lease_epoch, handler_version = excluded.handler_version, completed_at = excluded.completed_at, root_revisit_version = excluded.root_revisit_version`,
		[
			runId,
			entry.stepKey,
			entry.scope,
			entry.ordinalInScope,
			entry.stepKind,
			effectivePolicy,
			entry.status,
			entry.value === undefined ? null : JSON.stringify(entry.value),
			entry.error === undefined ? null : JSON.stringify(entry.error),
			entry.cancelReason ?? null,
			entry.uncertainReason ?? null,
			entry.park === undefined ? null : JSON.stringify(entry.park),
			effects.length === 0 ? null : JSON.stringify(effects),
			appendRanges.length === 0 ? null : JSON.stringify(appendRanges),
			lastHeadSeq ?? null,
			attempt,
			prev?.status === "started" && entry.status === "uncertain" ? Number(prev.lease_epoch) : leaseEpoch,
			entry.handlerVersion,
			startedAt,
			entry.completedAt ?? null,
			entry.rootRevisitVersion ?? prev?.root_revisit_version ?? null,
		],
	);
	const saved = (await pgOne<PgJournalRow>(tx, `SELECT * FROM ${t.journal} WHERE run_id = $1 AND step_key = $2`, [
		runId,
		entry.stepKey,
	]))!;
	return rowToJournal(saved);
}
