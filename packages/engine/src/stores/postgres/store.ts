import type { JsonValue } from "@evu/core/json";
import {
	asInboxId,
	asRunId,
	asStepKey,
	LeaseLostError,
	PreconditionFailedError,
	type AdmitResult,
	type CancelReason,
	type CommitEffect,
	type EngineCapabilities,
	type EventStore,
	type InboxId,
	type InboxRecord,
	type JournalRecord,
	type RequestId,
	type RunId,
	type RunOutcome,
	type RunRecord,
	type RunState,
	type SerializedError,
	type SignalDeliverResult,
	type StartRunRequest,
	type StepKey,
	type StreamId,
	type SubmissionDraft,
	type WaitMeta,
} from "../../index.ts";
import { canonicalJson } from "../../effects.ts";
import { ABORT_HOOK_PATCH, decideInterruptedRunRecovery, isChildWaitConditionSatisfied } from "../run-policy.ts";
import { decideSignalAdmission } from "../signal-admission.ts";
import {
	rowToInbox,
	rowToJournal,
	rowToRun,
	type SqlInboxRow,
	type SqlJournalRow,
	type SqlRunRow,
} from "../sql-rows.ts";
import type { TransactionalJournalBackend } from "../../create-engine.ts";
import {
	buildTables,
	initPostgresSchemaTx,
	pgOne,
	type CompositeStreamRead,
	type PgTableNames,
	type PostgresClient,
	type PostgresExecutor,
	type PostgresJournalOptions,
	type PostgresPool,
	type PostgresQueryResult,
} from "./ddl.ts";
import {
	createPostgresEventStore,
	ensurePostgresStreamNoLockTx,
	readPostgresComposite,
	type PostgresEventsHost,
} from "./events.ts";
import { commitPostgresStepOutcomeTx, recordPostgresStepStartedTx, type PostgresJournalHost } from "./journal.ts";

export type {
	CompositeStreamRead,
	PostgresClient,
	PostgresExecutor,
	PostgresJournalOptions,
	PostgresPool,
	PostgresQueryResult,
};

const parseJson = <T>(raw: string): T => JSON.parse(raw) as T;

export class PostgresJournalBackend implements TransactionalJournalBackend<PostgresExecutor> {
	readonly capabilities: EngineCapabilities;
	readonly events: EventStore;
	readonly now: () => number;
	readonly pool: PostgresPool;
	readonly #t: PgTableNames;
	readonly #readOnly: boolean;
	readonly #useDbClock: boolean;
	readonly #eventsHost: PostgresEventsHost;
	readonly #journalHost: PostgresJournalHost;

	private constructor(pool: PostgresPool, tables: PgTableNames, options: PostgresJournalOptions) {
		this.pool = pool;
		this.#t = tables;
		this.#readOnly = options.readOnly === true;
		this.#useDbClock = options.useDbClock ?? options.now === undefined;
		this.now = options.now ?? (() => Date.now());
		this.capabilities = {
			durable: true,
			atomicEffects: true,
			durableMarkers: "fsync",
			timers: "in-process",
			multiNodeLeases: true,
			transactionalAdmit: !this.#readOnly,
			supportsForks: true,
			supportsReplayDivergence: true,
			supportsConditionalSnapshots: true,
		};
		this.#eventsHost = {
			pool: this.pool,
			tables: this.#t,
			now: this.now,
			resolveNowTx: (tx, providedNow) => this.#resolveNowTx(tx, providedNow),
			tx: (fn) => this.#tx(fn),
			readTx: (fn) => this.#readTx(fn),
		};
		this.#journalHost = {
			...this.#eventsHost,
			assertLeaseTx: (tx, runId, leaseEpoch) => this.#assertLeaseTx(tx, runId, leaseEpoch),
			deliverSignalTx: (tx, runId, name, requestId, payload, now) =>
				this.#deliverSignalTx(tx, runId, name, requestId, payload, now),
			startRunTx: (tx, spec, now) => this.#startRunTx(tx, spec, now),
		};
		this.events = createPostgresEventStore(this.#eventsHost);
	}

	static async open(pool: PostgresPool, options: PostgresJournalOptions = {}): Promise<PostgresJournalBackend> {
		const tables = buildTables(options.prefix ?? "ark");
		const backend = new PostgresJournalBackend(pool, tables, options);
		if (options.readOnly) {
			await pool.query(`SELECT stream_id FROM ${tables.streams} LIMIT 1`);
			return backend;
		}
		await backend.#tx((tx) => initPostgresSchemaTx(tx, tables));
		return backend;
	}

	async getRegistryVersion(): Promise<number> {
		return this.#readMetaInt(this.pool, "registry_version");
	}

	readComposite(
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
		return readPostgresComposite(this.#eventsHost, streamId, snapshotKinds, readOptions);
	}

	async #tx<T>(fn: (tx: PostgresClient) => Promise<T>): Promise<T> {
		if (this.#readOnly) {
			throw new PreconditionFailedError("PostgresJournalBackend is open read-only");
		}
		const client = await this.pool.connect();
		let begun = false;
		let rollbackFailed = false;
		try {
			await client.query("BEGIN");
			begun = true;
			const out = await fn(client);
			await client.query("COMMIT");
			return out;
		} catch (error) {
			if (begun) {
				try {
					await client.query("ROLLBACK");
				} catch {
					rollbackFailed = true;
				}
			} else {
				rollbackFailed = true;
			}
			throw error;
		} finally {
			await client.release(rollbackFailed ? true : undefined);
		}
	}

	async #readTx<T>(fn: (tx: PostgresClient) => Promise<T>): Promise<T> {
		const client = await this.pool.connect();
		let begun = false;
		let rollbackFailed = false;
		try {
			await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
			begun = true;
			const out = await fn(client);
			await client.query("COMMIT");
			return out;
		} catch (error) {
			if (begun) {
				try {
					await client.query("ROLLBACK");
				} catch {
					rollbackFailed = true;
				}
			} else {
				rollbackFailed = true;
			}
			throw error;
		} finally {
			await client.release(rollbackFailed ? true : undefined);
		}
	}

	async currentTime(): Promise<number> {
		return this.#resolveNowTx(this.pool, this.now());
	}

	async #resolveNowTx(tx: PostgresExecutor, providedNow: number): Promise<number> {
		if (!this.#useDbClock) return providedNow;
		const row = await pgOne<{ now_ms: number | string }>(
			tx,
			"SELECT CAST(EXTRACT(EPOCH FROM now()) * 1000 AS BIGINT) AS now_ms",
		);
		return Number(row!.now_ms);
	}

	async #readMetaInt(exec: PostgresExecutor, key: string): Promise<number> {
		const row = await pgOne<{ value_int: number | string }>(
			exec,
			`SELECT value_int FROM ${this.#t.meta} WHERE key = $1`,
			[key],
		);
		return Number(row!.value_int);
	}

	async #incrementMetaIntTx(tx: PostgresExecutor, key: string): Promise<number> {
		const row = await pgOne<{ value_int: number | string }>(
			tx,
			`UPDATE ${this.#t.meta} SET value_int = value_int + 1 WHERE key = $1 RETURNING value_int`,
			[key],
		);
		return Number(row!.value_int);
	}

	async #needsStreamWriterTx(exec: PostgresExecutor, run: RunRecord): Promise<boolean> {
		if (run.isBackground) return false;
		if (run.parentRunId === undefined) return true;
		const parent = await pgOne<{ stream_id: string; state: string }>(
			exec,
			`SELECT stream_id, state FROM ${this.#t.runs} WHERE run_id = $1`,
			[run.parentRunId],
		);
		return parent === undefined || parent.stream_id !== run.streamId || parent.state === "terminal";
	}

	async #isStreamBusyTx(tx: PostgresExecutor, streamId: StreamId): Promise<boolean> {
		const writer = await pgOne<{ run_id: string }>(
			tx,
			`SELECT run_id FROM ${this.#t.streamWriters} WHERE stream_id = $1`,
			[streamId],
		);
		if (writer) return true;
		const active = await tx.query<SqlRunRow>(
			`SELECT * FROM ${this.#t.runs} WHERE stream_id = $1 AND is_background = 0 AND state != 'terminal'`,
			[streamId],
		);
		for (const row of active.rows) {
			if (await this.#needsStreamWriterTx(tx, rowToRun(row))) return true;
		}
		return false;
	}

	async #liveForegroundChildrenTx(exec: PostgresExecutor, runId: RunId): Promise<RunRecord[]> {
		const res = await exec.query<SqlRunRow>(
			`SELECT * FROM ${this.#t.runs} WHERE parent_run_id = $1 AND is_background = 0 AND state NOT IN ('terminal', 'faulted')`,
			[runId],
		);
		return res.rows.map(rowToRun);
	}

	async #nonTerminalForegroundChildrenTx(exec: PostgresExecutor, runId: RunId): Promise<RunRecord[]> {
		const res = await exec.query<SqlRunRow>(
			`SELECT * FROM ${this.#t.runs} WHERE parent_run_id = $1 AND is_background = 0 AND state != 'terminal'`,
			[runId],
		);
		return res.rows.map(rowToRun);
	}

	async #transitionInterruptedOnceTx(
		tx: PostgresExecutor,
		runId: RunId,
		reason: "crash" | "lease_lost",
	): Promise<void> {
		await tx.query(
			`UPDATE ${this.#t.journal} SET status = 'uncertain', uncertain_reason = $1 WHERE run_id = $2 AND status = 'started' AND policy = 'once'`,
			[reason, runId],
		);
	}

	async #terminateOrDrainRunTx(
		tx: PostgresExecutor,
		run: RunRecord,
		outcome: RunOutcome,
		now: number,
		extra: {
			readonly restartCount?: number;
			readonly cancelRequested?: boolean;
			readonly cancelReason?: CancelReason;
		} = {},
	): Promise<{ readonly state: "completing" | "terminal"; readonly cancelledChildren: readonly RunId[] }> {
		const nonTerminalChildren = await this.#nonTerminalForegroundChildrenTx(tx, run.runId);
		const cancelledChildren: RunId[] = [];
		if (nonTerminalChildren.length > 0 && outcome.status !== "completed") {
			const reason: CancelReason = outcome.status === "cancelled" ? outcome.reason : "run_cancelled";
			for (const child of nonTerminalChildren) {
				cancelledChildren.push(...(await this.#cancelRunTx(tx, child.runId, reason, now, false)));
			}
		}
		const remaining = await this.#liveForegroundChildrenTx(tx, run.runId);
		const nextState: "completing" | "terminal" = remaining.length > 0 ? "completing" : "terminal";
		const restartCount = extra.restartCount ?? run.restartCount;
		const cancelRequested = extra.cancelRequested || run.cancelRequested ? 1 : 0;
		const cancelReason = extra.cancelReason ?? run.cancelReason ?? null;
		await tx.query(
			`UPDATE ${this.#t.runs} SET state = $1, outcome_json = $2, fault_json = NULL, restart_count = $3, cancel_requested = $4, cancel_reason = $5, owner_id = NULL, lease_until = NULL, wake_at = NULL, wait_meta_json = NULL, updated_at = $6 WHERE run_id = $7`,
			[nextState, JSON.stringify(outcome), restartCount, cancelRequested, cancelReason, now, run.runId],
		);
		if (nextState === "terminal") {
			await tx.query(`DELETE FROM ${this.#t.streamWriters} WHERE stream_id = $1 AND run_id = $2`, [
				run.streamId,
				run.runId,
			]);
		}
		return { state: nextState, cancelledChildren };
	}

	async #recoverInterruptedRunTx(
		tx: PostgresExecutor,
		run: RunRecord,
		reason: "crash" | "lease_lost",
		effectiveNow: number,
	): Promise<number | undefined> {
		await this.#transitionInterruptedOnceTx(tx, run.runId, reason);
		const decision = decideInterruptedRunRecovery(run);
		if (decision.action === "terminate") {
			await this.#terminateOrDrainRunTx(tx, run, decision.outcome, effectiveNow, {
				...(decision.cancelRequested !== undefined ? { cancelRequested: decision.cancelRequested } : {}),
				...(decision.cancelReason !== undefined ? { cancelReason: decision.cancelReason } : {}),
				...(decision.restartCount !== undefined ? { restartCount: decision.restartCount } : {}),
			});
			return undefined;
		}
		return decision.nextRestartCount;
	}

	async reopen(now: number, ownerId?: string): Promise<void> {
		if (this.#readOnly) return;
		await this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			const running = await tx.query<{ readonly run_id: string }>(
				`SELECT run_id FROM ${this.#t.runs} WHERE state = 'running' ORDER BY run_id FOR UPDATE`,
			);
			for (const item of running.rows) {
				const fresh = await tx.query<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = $1 FOR UPDATE`, [
					item.run_id,
				]);
				const row = fresh.rows[0]!;
				const run = rowToRun(row);
				if (
					ownerId !== undefined &&
					run.ownerId !== ownerId &&
					run.leaseUntil !== undefined &&
					run.leaseUntil > effectiveNow
				) {
					continue;
				}
				const nextRestart = await this.#recoverInterruptedRunTx(tx, run, "crash", effectiveNow);
				if (nextRestart === undefined) continue;
				await tx.query(
					`UPDATE ${this.#t.runs} SET state = 'pending', restart_count = $1, owner_id = NULL, lease_until = NULL, updated_at = $2 WHERE run_id = $3`,
					[nextRestart, effectiveNow, run.runId],
				);
			}
			const suspended = await tx.query<SqlRunRow>(
				`SELECT * FROM ${this.#t.runs} WHERE state IN ('sleeping', 'waiting') AND wait_meta_json IS NOT NULL ORDER BY run_id FOR UPDATE`,
			);
			for (const row of suspended.rows) {
				const run = rowToRun(row);
				if (run.waitMeta?.gates && run.waitMeta.gates.length > 0) {
					await tx.query(
						`UPDATE ${this.#t.runs} SET state = 'pending', wake_at = NULL, wait_meta_json = NULL, owner_id = NULL, lease_until = NULL, updated_at = $1 WHERE run_id = $2`,
						[effectiveNow, run.runId],
					);
				}
			}
			let drained = true;
			while (drained) {
				drained = false;
				const completing = await tx.query<SqlRunRow>(
					`SELECT * FROM ${this.#t.runs} WHERE state = 'completing' ORDER BY run_id FOR UPDATE`,
				);
				for (const row of completing.rows) {
					const runId = asRunId(row.run_id);
					if ((await this.#liveForegroundChildrenTx(tx, runId)).length === 0) {
						await tx.query(`UPDATE ${this.#t.runs} SET state = 'terminal', updated_at = $1 WHERE run_id = $2`, [
							effectiveNow,
							runId,
						]);
						await tx.query(`DELETE FROM ${this.#t.streamWriters} WHERE stream_id = $1 AND run_id = $2`, [
							row.stream_id,
							runId,
						]);
						drained = true;
					}
				}
			}
		});
	}

	async releaseRun(runId: RunId, leaseEpoch: number, now: number): Promise<void> {
		await this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			const row = await pgOne<SqlRunRow>(tx, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1 FOR UPDATE`, [runId]);
			if (!row || row.state !== "running" || Number(row.lease_epoch) !== leaseEpoch) return;
			await tx.query(
				`UPDATE ${this.#t.runs} SET state = 'pending', owner_id = NULL, lease_until = NULL, updated_at = $1 WHERE run_id = $2`,
				[effectiveNow, runId],
			);
		});
	}

	async admitInTransaction(tx: PostgresExecutor, draft: SubmissionDraft, now: number): Promise<AdmitResult> {
		if (this.#readOnly) {
			throw new PreconditionFailedError("PostgresJournalBackend is open read-only");
		}
		await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${this.#t.inbox}:${draft.streamId}`]);
		const effectiveNow = await this.#resolveNowTx(tx, now);
		const payloadDigest = canonicalJson(draft.payload);
		const existing = await pgOne<{ kind: string; payload_digest: string; result_json: string }>(
			tx,
			`SELECT kind, payload_digest, result_json FROM ${this.#t.admitReceipts} WHERE stream_id = $1 AND request_id = $2`,
			[draft.streamId, draft.requestId],
		);
		if (existing) {
			if (existing.kind !== draft.kind || existing.payload_digest !== payloadDigest) {
				return { status: "rejected", reason: "request_id_conflict" };
			}
			const parsed = parseJson<Extract<AdmitResult, { readonly status: "admitted" }>>(existing.result_json);
			return { ...parsed, deduplicated: true };
		}
		const busy = await this.#isStreamBusyTx(tx, draft.streamId);
		if (busy && (draft.whenBusy === "reject" || draft.kind === "continue")) {
			return { status: "rejected", reason: "busy" };
		}
		if (!busy && draft.whenIdle === "reject") {
			return { status: "rejected", reason: "idle" };
		}
		await ensurePostgresStreamNoLockTx(this.#t, tx, draft.streamId, effectiveNow);
		let runId: RunId | undefined;
		if (!busy && draft.startHandler) {
			const stream = (await pgOne<{ next_seq: number | string }>(
				tx,
				`SELECT next_seq FROM ${this.#t.streams} WHERE stream_id = $1`,
				[draft.streamId],
			))!;
			const spec: StartRunRequest = {
				streamId: draft.streamId,
				runId: draft.startHandler.runId ?? asRunId(`run_${globalThis.crypto.randomUUID()}`),
				requestId: draft.requestId,
				handler: draft.startHandler.handler,
				input: draft.startHandler.input,
				pinned: draft.startHandler.pinned,
				startSeq: draft.startHandler.startSeq ?? Number(stream.next_seq) - 1,
				...(draft.startHandler.abandonOnRestart === undefined
					? {}
					: { abandonOnRestart: draft.startHandler.abandonOnRestart }),
				...(draft.startHandler.restartLimit === undefined ? {} : { restartLimit: draft.startHandler.restartLimit }),
			};
			const started = await this.#startRunTx(tx, spec, effectiveNow);
			runId = started.runId;
		}
		const inboxId = asInboxId(`inbox_${globalThis.crypto.randomUUID()}`);
		const ordinal = await this.#incrementMetaIntTx(tx, "next_inbox_ordinal");
		const mode = draft.kind !== "continue" ? (draft.whenBusy === "steer" ? "steer" : "followUp") : null;
		const policyJson = JSON.stringify({
			...(draft.onAbort === undefined ? {} : { onAbort: draft.onAbort }),
			...(draft.afterFailedRun === undefined ? {} : { afterFailedRun: draft.afterFailedRun }),
			...(draft.notify === undefined ? {} : { notify: draft.notify }),
		});
		await tx.query(
			`INSERT INTO ${this.#t.inbox} (id, target_kind, target_id, request_id, kind, mode, name, payload_json, policy_json, state, ordinal) VALUES ($1, 'stream', $2, $3, $4, $5, NULL, $6, $7, 'pending', $8)`,
			[inboxId, draft.streamId, draft.requestId, draft.kind, mode, JSON.stringify(draft.payload), policyJson, ordinal],
		);
		if (draft.record !== undefined) {
			await tx.query(
				`INSERT INTO ${this.#t.records} (namespace, key, value_json, version, deleted) VALUES ($1, $2, $3, 1, 0) ON CONFLICT(namespace, key) DO UPDATE SET value_json = EXCLUDED.value_json, version = ${this.#t.records}.version + 1, deleted = 0 WHERE ${this.#t.records}.deleted = 1`,
				[draft.record.namespace, draft.record.key, JSON.stringify(draft.record.value)],
			);
		}
		const result: Extract<AdmitResult, { readonly status: "admitted" }> = {
			status: "admitted",
			inboxId,
			...(runId === undefined ? {} : { runId }),
			deduplicated: false,
		};
		await tx.query(
			`INSERT INTO ${this.#t.admitReceipts} (stream_id, request_id, kind, payload_digest, result_json) VALUES ($1, $2, $3, $4, $5)`,
			[draft.streamId, draft.requestId, draft.kind, payloadDigest, JSON.stringify(result)],
		);
		return result;
	}

	submitInbox(draft: SubmissionDraft, now: number): Promise<AdmitResult> {
		return this.#tx((tx) => this.admitInTransaction(tx, draft, now));
	}

	async withdrawInbox(ids: readonly InboxId[], _reason?: string): Promise<void> {
		if (ids.length === 0) return;
		await this.#tx(async (tx) => {
			for (const id of ids) {
				await tx.query(`UPDATE ${this.#t.inbox} SET state = 'withdrawn' WHERE id = $1 AND state = 'pending'`, [id]);
			}
		});
	}

	async listInbox(
		targetKind: "stream" | "run",
		targetId: string,
		state?: InboxRecord["state"],
	): Promise<readonly InboxRecord[]> {
		const res =
			state === undefined
				? await this.pool.query<SqlInboxRow>(
						`SELECT * FROM ${this.#t.inbox} WHERE target_kind = $1 AND target_id = $2 ORDER BY ordinal ASC`,
						[targetKind, targetId],
					)
				: await this.pool.query<SqlInboxRow>(
						`SELECT * FROM ${this.#t.inbox} WHERE target_kind = $1 AND target_id = $2 AND state = $3 ORDER BY ordinal ASC`,
						[targetKind, targetId, state],
					);
		return res.rows.map(rowToInbox);
	}

	async #deliverSignalTx(
		tx: PostgresExecutor,
		runId: RunId,
		name: string,
		requestId: RequestId,
		payload: JsonValue,
		now: number,
	): Promise<SignalDeliverResult> {
		if (!name || !requestId) return "invalid";
		const runRow = await pgOne<SqlRunRow>(tx, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1 FOR UPDATE`, [runId]);
		if (!runRow) return "not_found";
		const dup = await pgOne<{ name: string | null }>(
			tx,
			`SELECT name FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = $1 AND request_id = $2`,
			[runId, requestId],
		);
		if (dup) return dup.name !== name ? "invalid" : "duplicate";
		const run = rowToRun(runRow);
		if (run.state === "terminal" || run.state === "completing" || run.cancelRequested) return "closed";
		const exp = await pgOne<{ step_key: string }>(
			tx,
			`SELECT step_key FROM ${this.#t.expiredSignals} WHERE run_id = $1 AND name = $2`,
			[runId, name],
		);
		const parkedRows = await tx.query<SqlJournalRow>(
			`SELECT * FROM ${this.#t.journal} WHERE run_id = $1 AND status = 'parked' AND step_kind IN ('wait', 'gate')`,
			[runId],
		);
		const admission = decideSignalAdmission(
			run,
			parkedRows.rows.map(rowToJournal),
			name,
			now,
			exp === undefined ? undefined : asStepKey(exp.step_key),
		);
		if (admission.status === "closed") {
			if (exp?.step_key !== admission.stepKey) {
				await tx.query(
					`INSERT INTO ${this.#t.expiredSignals} (run_id, name, step_key) VALUES ($1, $2, $3) ON CONFLICT (run_id, name) DO UPDATE SET step_key = EXCLUDED.step_key`,
					[runId, name, admission.stepKey],
				);
			}
			return "closed";
		}
		if (exp) {
			await tx.query(`DELETE FROM ${this.#t.expiredSignals} WHERE run_id = $1 AND name = $2`, [runId, name]);
		}
		const ordinal = await this.#incrementMetaIntTx(tx, "next_inbox_ordinal");
		const inserted = await pgOne<{ id: string }>(
			tx,
			`INSERT INTO ${this.#t.inbox} (id, target_kind, target_id, request_id, kind, mode, name, payload_json, policy_json, state, ordinal, signal_received_at) VALUES ($1, 'run', $2, $3, 'signal', NULL, $4, $5, '{}', 'pending', $6, $7) ON CONFLICT (target_kind, target_id, request_id) DO NOTHING RETURNING id`,
			[
				asInboxId(`sig_${globalThis.crypto.randomUUID()}`),
				runId,
				requestId,
				name,
				JSON.stringify(payload),
				ordinal,
				now,
			],
		);
		if (!inserted) {
			const raced = await pgOne<{ name: string | null }>(
				tx,
				`SELECT name FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = $1 AND request_id = $2`,
				[runId, requestId],
			);
			return raced && raced.name !== name ? "invalid" : "duplicate";
		}
		if (run.state === "sleeping" || run.state === "waiting") {
			const matchesSignal = run.waitMeta?.signals?.some((s) => s.name === name) ?? false;
			const matchesGate =
				run.waitMeta?.gates?.some((g) => g.signals.includes(name) && ordinal > (g.signalCursor ?? 0)) ?? false;
			if (matchesSignal || matchesGate) {
				await tx.query(
					`UPDATE ${this.#t.runs} SET state = 'pending', wake_at = NULL, wait_meta_json = NULL, updated_at = $1 WHERE run_id = $2 AND state IN ('sleeping', 'waiting')`,
					[now, runId],
				);
			}
		}
		return "delivered";
	}

	deliverSignal(
		runId: RunId,
		name: string,
		requestId: RequestId,
		payload: JsonValue,
		now: number,
	): Promise<SignalDeliverResult> {
		return this.#tx(async (tx) =>
			this.#deliverSignalTx(tx, runId, name, requestId, payload, await this.#resolveNowTx(tx, now)),
		);
	}

	async #assertLeaseTx(tx: PostgresExecutor, runId: RunId, leaseEpoch: number): Promise<RunRecord> {
		const row = await pgOne<SqlRunRow>(tx, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1 FOR UPDATE`, [runId]);
		if (!row || row.state !== "running" || Number(row.lease_epoch) !== leaseEpoch) {
			throw new LeaseLostError(runId, leaseEpoch);
		}
		return rowToRun(row);
	}

	consumeSignal(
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
		return this.#tx(async (tx) => {
			await this.#assertLeaseTx(tx, runId, leaseEpoch);
			const alreadyDelivered = await pgOne<SqlInboxRow>(
				tx,
				`SELECT * FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = $1 AND kind = 'signal' AND state = 'delivered' AND delivered_run_id = $2 AND delivered_step_key = $3 ORDER BY ordinal ASC LIMIT 1`,
				[runId, runId, stepKey],
			);
			if (alreadyDelivered) {
				return {
					status: "signaled" as const,
					name: alreadyDelivered.name!,
					value: parseJson<JsonValue>(alreadyDelivered.payload_json),
					inboxId: asInboxId(alreadyDelivered.id),
				};
			}
			await tx.query(`DELETE FROM ${this.#t.expiredSignals} WHERE run_id = $1 AND name = $2 AND step_key != $3`, [
				runId,
				name,
				stepKey,
			]);
			const row = await pgOne<SqlInboxRow>(
				tx,
				`SELECT * FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = $1 AND kind = 'signal' AND name = $2 AND state = 'pending'${before === undefined ? "" : " AND (signal_received_at IS NULL OR signal_received_at < $3)"} ORDER BY ordinal ASC LIMIT 1`,
				[runId, name, ...(before === undefined ? [] : [before])],
			);
			if (!row) return { status: "pending" as const };
			await tx.query(
				`UPDATE ${this.#t.inbox} SET state = 'delivered', delivered_run_id = $1, delivered_step_key = $2 WHERE id = $3`,
				[runId, stepKey, row.id],
			);
			return {
				status: "signaled" as const,
				name: row.name!,
				value: parseJson<JsonValue>(row.payload_json),
				inboxId: asInboxId(row.id),
			};
		});
	}

	async expireSignal(runId: RunId, leaseEpoch: number, stepKey: StepKey, name: string, _now: number): Promise<void> {
		await this.#tx(async (tx) => {
			await this.#assertLeaseTx(tx, runId, leaseEpoch);
			await tx.query(
				`INSERT INTO ${this.#t.expiredSignals} (run_id, name, step_key) VALUES ($1, $2, $3) ON CONFLICT (run_id, name) DO UPDATE SET step_key = excluded.step_key`,
				[runId, name, stepKey],
			);
		});
	}

	async #startRunTx(
		tx: PostgresExecutor,
		spec: StartRunRequest,
		now: number,
	): Promise<{ readonly runId: RunId; readonly deduplicated: boolean }> {
		if (!spec.parentRunId && !spec.isBackground) {
			await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`${this.#t.inbox}:${spec.streamId}`]);
		}
		const byReq = await pgOne<{ run_id: string }>(
			tx,
			`SELECT run_id FROM ${this.#t.runs} WHERE stream_id = $1 AND request_id = $2`,
			[spec.streamId, spec.requestId],
		);
		if (byReq) return { runId: asRunId(byReq.run_id), deduplicated: true };
		const byId = await pgOne<{ run_id: string }>(tx, `SELECT run_id FROM ${this.#t.runs} WHERE run_id = $1`, [
			spec.runId,
		]);
		if (byId) {
			throw new PreconditionFailedError(`RunId "${spec.runId}" already exists for another stream or request`);
		}
		let ownerRunId: RunId | undefined;
		if (spec.parentRunId !== undefined) {
			const parent = await pgOne<{ stream_id: string }>(tx, `SELECT stream_id FROM ${this.#t.runs} WHERE run_id = $1`, [
				spec.parentRunId,
			]);
			if (parent && parent.stream_id !== spec.streamId) {
				ownerRunId = spec.parentRunId;
			}
		}
		await ensurePostgresStreamNoLockTx(this.#t, tx, spec.streamId, now, ownerRunId);
		const inserted = await pgOne<{ run_id: string }>(
			tx,
			`INSERT INTO ${this.#t.runs} (run_id, stream_id, parent_run_id, is_background, request_id, handler_name, handler_version, input_json, pinned_json, start_seq, state, lease_epoch, restart_count, restart_limit, abandon_on_restart, cancel_requested, patches_json, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, 0, $7, $8, $9, 'pending', 0, 0, $10, $11, 0, '[]', $12, $13) ON CONFLICT DO NOTHING RETURNING run_id`,
			[
				spec.runId,
				spec.streamId,
				spec.parentRunId ?? null,
				spec.isBackground ? 1 : 0,
				spec.requestId,
				spec.handler,
				JSON.stringify(spec.input),
				JSON.stringify(spec.pinned),
				spec.startSeq,
				spec.restartLimit ?? 5,
				spec.abandonOnRestart ? 1 : 0,
				now,
				now,
			],
		);
		if (inserted) return { runId: spec.runId, deduplicated: false };
		const racedReq = await pgOne<{ run_id: string }>(
			tx,
			`SELECT run_id FROM ${this.#t.runs} WHERE stream_id = $1 AND request_id = $2`,
			[spec.streamId, spec.requestId],
		);
		if (racedReq) return { runId: asRunId(racedReq.run_id), deduplicated: true };
		throw new PreconditionFailedError(`RunId "${spec.runId}" already exists for another stream or request`);
	}

	startRun(spec: StartRunRequest, now: number): Promise<{ readonly runId: RunId; readonly deduplicated: boolean }> {
		return this.#tx(async (tx) => this.#startRunTx(tx, spec, await this.#resolveNowTx(tx, now)));
	}

	async getRun(runId: RunId): Promise<RunRecord | undefined> {
		const row = await pgOne<SqlRunRow>(this.pool, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1`, [runId]);
		return row ? rowToRun(row) : undefined;
	}

	async listRuns(filter?: {
		readonly streamId?: StreamId;
		readonly parentRunId?: RunId;
		readonly states?: readonly RunState[];
	}): Promise<readonly RunRecord[]> {
		const conditions: string[] = [];
		const params: unknown[] = [];
		if (filter?.streamId !== undefined) {
			params.push(filter.streamId);
			conditions.push(`stream_id = $${params.length}`);
		}
		if (filter?.parentRunId !== undefined) {
			params.push(filter.parentRunId);
			conditions.push(`parent_run_id = $${params.length}`);
		}
		if (filter?.states !== undefined) {
			if (filter.states.length === 0) return [];
			const ph = filter.states.map((s) => {
				params.push(s);
				return `$${params.length}`;
			});
			conditions.push(`state IN (${ph.join(", ")})`);
		}
		const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
		const res = await this.pool.query<SqlRunRow>(
			`SELECT * FROM ${this.#t.runs}${where} ORDER BY created_at ASC, run_id ASC`,
			params,
		);
		return res.rows.map(rowToRun);
	}

	async #hasPendingSignal(exec: PostgresExecutor, runId: RunId, name: string, afterOrdinal?: number): Promise<boolean> {
		const row =
			afterOrdinal === undefined
				? await pgOne<{ id: string }>(
						exec,
						`SELECT id FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = $1 AND kind = 'signal' AND name = $2 AND state = 'pending' LIMIT 1`,
						[runId, name],
					)
				: await pgOne<{ id: string }>(
						exec,
						`SELECT id FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = $1 AND kind = 'signal' AND name = $2 AND state = 'pending' AND ordinal > $3 LIMIT 1`,
						[runId, name, afterOrdinal],
					);
		return row !== undefined;
	}

	async #isChildrenWaitSatisfiedTx(exec: PostgresExecutor, run: RunRecord): Promise<boolean> {
		const waits = run.waitMeta?.children;
		if (!waits || waits.length === 0) return false;
		for (const wait of waits) {
			if (wait.runIds.length === 0) return true;
			let terminalCount = 0;
			let hasFailure = false;
			for (const id of wait.runIds) {
				const r = await pgOne<SqlRunRow>(exec, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1`, [id]);
				if (!r) {
					terminalCount++;
					hasFailure = true;
				} else if (r.state === "terminal") {
					terminalCount++;
					if (rowToRun(r).outcome?.status !== "completed") hasFailure = true;
				}
			}
			if (isChildWaitConditionSatisfied(wait.policy, wait.runIds.length, terminalCount, hasFailure)) return true;
		}
		return false;
	}

	async #isSuspendedRunReadyTx(exec: PostgresExecutor, run: RunRecord, now: number): Promise<boolean> {
		if (run.cancelRequested) return true;
		if (run.wakeAt !== undefined && run.wakeAt <= now) return true;
		for (const s of run.waitMeta?.signals ?? []) {
			if (await this.#hasPendingSignal(exec, run.runId, s.name)) return true;
		}
		if (run.waitMeta?.gates && run.waitMeta.gates.length > 0) {
			const regVersion = await this.#readMetaInt(exec, "registry_version");
			for (const g of run.waitMeta.gates) {
				if (g.registryVersion !== undefined && g.registryVersion < regVersion) return true;
				for (const s of g.signals) {
					if (await this.#hasPendingSignal(exec, run.runId, s, g.signalCursor)) return true;
				}
			}
		}
		return this.#isChildrenWaitSatisfiedTx(exec, run);
	}

	async findRunnableRuns(now: number): Promise<readonly RunRecord[]> {
		const effectiveNow = await this.#resolveNowTx(this.pool, now);
		const res = await this.pool.query<SqlRunRow>(
			`SELECT * FROM ${this.#t.runs} WHERE state IN ('pending', 'running', 'sleeping', 'waiting', 'completing') ORDER BY created_at ASC, run_id ASC`,
		);
		const runnable: RunRecord[] = [];
		for (const row of res.rows) {
			const run = rowToRun(row);
			if (run.state === "pending") {
				if (await this.#needsStreamWriterTx(this.pool, run)) {
					const w = await pgOne<{ run_id: string }>(
						this.pool,
						`SELECT run_id FROM ${this.#t.streamWriters} WHERE stream_id = $1`,
						[run.streamId],
					);
					if (w && w.run_id !== run.runId) continue;
				}
				runnable.push(run);
			} else if (run.state === "running" && (run.leaseUntil === undefined || run.leaseUntil <= effectiveNow)) {
				runnable.push(run);
			} else if (run.state === "sleeping" || run.state === "waiting") {
				if (await this.#isSuspendedRunReadyTx(this.pool, run, effectiveNow)) runnable.push(run);
			} else if (run.state === "completing") {
				if ((await this.#liveForegroundChildrenTx(this.pool, run.runId)).length === 0) runnable.push(run);
			}
		}
		return runnable;
	}

	async getNextWakeAt(now: number): Promise<number | undefined> {
		const effectiveNow = await this.#resolveNowTx(this.pool, now);
		const s = await pgOne<{ min_wake: number | string | null }>(
			this.pool,
			`SELECT MIN(wake_at) AS min_wake FROM ${this.#t.runs} WHERE state IN ('sleeping', 'waiting') AND wake_at IS NOT NULL`,
		);
		const l = await pgOne<{ min_lease: number | string | null }>(
			this.pool,
			`SELECT MIN(lease_until) AS min_lease FROM ${this.#t.runs} WHERE state = 'running' AND lease_until IS NOT NULL AND lease_until > $1`,
			[effectiveNow],
		);
		const vals = [s?.min_wake, l?.min_lease]
			.filter((v): v is number | string => v !== null && v !== undefined)
			.map(Number);
		return vals.length === 0 ? undefined : Math.min(...vals);
	}

	async countActiveRuns(): Promise<number> {
		const row = (await pgOne<{ count: number | string }>(
			this.pool,
			`SELECT COUNT(*) AS count FROM ${this.#t.runs} WHERE state NOT IN ('terminal', 'faulted')`,
		))!;
		return Number(row.count);
	}

	claimRun(runId: RunId, ownerId: string, leaseMs: number, now: number): Promise<RunRecord | undefined> {
		return this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			const row = await pgOne<SqlRunRow>(tx, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1 FOR UPDATE SKIP LOCKED`, [
				runId,
			]);
			if (!row) return undefined;
			const run = rowToRun(row);
			if (run.state === "terminal" || run.state === "faulted" || run.state === "completing") return undefined;

			let leaseTakeover = false;
			if (run.state === "running") {
				if (run.leaseUntil !== undefined && run.leaseUntil > effectiveNow) return undefined;
				leaseTakeover = true;
			} else if (run.state === "sleeping" || run.state === "waiting") {
				if (!(await this.#isSuspendedRunReadyTx(tx, run, effectiveNow))) return undefined;
			}

			if (await this.#needsStreamWriterTx(tx, run)) {
				await tx.query(
					`INSERT INTO ${this.#t.streamWriters} (stream_id, run_id) VALUES ($1, $2) ON CONFLICT (stream_id) DO NOTHING`,
					[run.streamId, run.runId],
				);
				const writer = await pgOne<{ run_id: string }>(
					tx,
					`SELECT run_id FROM ${this.#t.streamWriters} WHERE stream_id = $1 FOR UPDATE`,
					[run.streamId],
				);
				if (!writer || writer.run_id !== run.runId) return undefined;
			}

			let nextRestartCount = run.restartCount;
			if (leaseTakeover) {
				const recovered = await this.#recoverInterruptedRunTx(tx, run, "lease_lost", effectiveNow);
				if (recovered === undefined) return undefined;
				nextRestartCount = recovered;
			}

			const nextEpoch = run.leaseEpoch + 1;
			await tx.query(
				`UPDATE ${this.#t.runs} SET state = 'running', owner_id = $1, lease_epoch = $2, lease_until = $3, restart_count = $4, wake_at = NULL, wait_meta_json = NULL, updated_at = $5 WHERE run_id = $6`,
				[ownerId, nextEpoch, effectiveNow + leaseMs, nextRestartCount, effectiveNow, runId],
			);
			const updated = (await pgOne<SqlRunRow>(tx, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1`, [runId]))!;
			return rowToRun(updated);
		});
	}

	renewLease(runId: RunId, ownerId: string, leaseEpoch: number, leaseMs: number, now: number): Promise<boolean> {
		return this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			const row = await pgOne<SqlRunRow>(tx, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1 FOR UPDATE`, [runId]);
			if (!row || row.state !== "running" || row.owner_id !== ownerId || Number(row.lease_epoch) !== leaseEpoch) {
				return false;
			}
			await tx.query(`UPDATE ${this.#t.runs} SET lease_until = $1, updated_at = $2 WHERE run_id = $3`, [
				effectiveNow + leaseMs,
				effectiveNow,
				runId,
			]);
			return true;
		});
	}

	async addRunPatch(runId: RunId, leaseEpoch: number, patchId: string): Promise<void> {
		await this.#tx(async (tx) => {
			const run = await this.#assertLeaseTx(tx, runId, leaseEpoch);
			if (run.patches.includes(patchId)) return;
			await tx.query(`UPDATE ${this.#t.runs} SET patches_json = $1 WHERE run_id = $2`, [
				JSON.stringify([...run.patches, patchId]),
				runId,
			]);
		});
	}

	async getJournal(runId: RunId): Promise<readonly JournalRecord[]> {
		const res = await this.pool.query<SqlJournalRow>(
			`SELECT * FROM ${this.#t.journal} WHERE run_id = $1 ORDER BY scope ASC, ordinal_in_scope ASC`,
			[runId],
		);
		return res.rows.map(rowToJournal);
	}

	recordStepStarted(
		runId: RunId,
		leaseEpoch: number,
		entry: Parameters<TransactionalJournalBackend<PostgresExecutor>["recordStepStarted"]>[2],
	): Promise<JournalRecord> {
		return this.#tx((tx) => recordPostgresStepStartedTx(this.#journalHost, tx, runId, leaseEpoch, entry));
	}

	commitStepOutcome(
		runId: RunId,
		leaseEpoch: number,
		entry: Parameters<TransactionalJournalBackend<PostgresExecutor>["commitStepOutcome"]>[2],
		effects: readonly CommitEffect[],
		now: number,
	): Promise<JournalRecord> {
		return this.#tx((tx) => commitPostgresStepOutcomeTx(this.#journalHost, tx, runId, leaseEpoch, entry, effects, now));
	}

	async suspendRun(
		runId: RunId,
		leaseEpoch: number,
		nextState: "sleeping" | "waiting",
		wakeAt: number | undefined,
		waitMeta: WaitMeta,
		now: number,
	): Promise<void> {
		await this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			const run = await this.#assertLeaseTx(tx, runId, leaseEpoch);
			if (waitMeta.gates && waitMeta.gates.length > 0) {
				await tx.query(`SELECT value_int FROM ${this.#t.meta} WHERE key = 'registry_version' FOR SHARE`);
			}
			const candidate: RunRecord = {
				...run,
				state: nextState,
				ownerId: undefined,
				leaseUntil: undefined,
				wakeAt,
				waitMeta,
				updatedAt: effectiveNow,
			};
			if (await this.#isSuspendedRunReadyTx(tx, candidate, effectiveNow)) {
				await tx.query(
					`UPDATE ${this.#t.runs} SET state = 'pending', owner_id = NULL, lease_until = NULL, wake_at = NULL, wait_meta_json = NULL, updated_at = $1 WHERE run_id = $2`,
					[effectiveNow, runId],
				);
				return;
			}
			await tx.query(
				`UPDATE ${this.#t.runs} SET state = $1, owner_id = NULL, lease_until = NULL, wake_at = $2, wait_meta_json = $3, updated_at = $4 WHERE run_id = $5`,
				[nextState, wakeAt ?? null, JSON.stringify(waitMeta), effectiveNow, runId],
			);
		});
	}

	completeRun(
		runId: RunId,
		leaseEpoch: number,
		outcome: RunOutcome,
		now: number,
	): Promise<{ readonly state: "completing" | "terminal"; readonly cancelledChildren?: readonly RunId[] }> {
		return this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			const run = await this.#assertLeaseTx(tx, runId, leaseEpoch);
			const result = await this.#terminateOrDrainRunTx(tx, run, outcome, effectiveNow);
			return {
				state: result.state,
				...(result.cancelledChildren.length === 0 ? {} : { cancelledChildren: result.cancelledChildren }),
			};
		});
	}

	drainCompletingRun(runId: RunId, now: number): Promise<boolean> {
		return this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			const row = await pgOne<SqlRunRow>(tx, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1 FOR UPDATE`, [runId]);
			if (!row || row.state !== "completing") return false;
			if ((await this.#liveForegroundChildrenTx(tx, runId)).length > 0) return false;
			await tx.query(`UPDATE ${this.#t.runs} SET state = 'terminal', updated_at = $1 WHERE run_id = $2`, [
				effectiveNow,
				runId,
			]);
			await tx.query(`DELETE FROM ${this.#t.streamWriters} WHERE stream_id = $1 AND run_id = $2`, [
				row.stream_id,
				runId,
			]);
			return true;
		});
	}

	async faultRun(runId: RunId, leaseEpoch: number, error: SerializedError, now: number): Promise<void> {
		await this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			await this.#assertLeaseTx(tx, runId, leaseEpoch);
			await this.#transitionInterruptedOnceTx(tx, runId, "crash");
			await tx.query(
				`UPDATE ${this.#t.runs} SET state = 'faulted', fault_json = $1, owner_id = NULL, lease_until = NULL, updated_at = $2 WHERE run_id = $3`,
				[JSON.stringify(error), effectiveNow, runId],
			);
		});
	}

	resolveFault(runId: RunId, action: "retry" | "abandon", now: number): Promise<readonly RunId[]> {
		return this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			const row = await pgOne<SqlRunRow>(tx, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1 FOR UPDATE`, [runId]);
			if (!row || row.state !== "faulted") return [];
			if (action === "retry") {
				await tx.query(
					`UPDATE ${this.#t.runs} SET state = 'pending', fault_json = NULL, updated_at = $1 WHERE run_id = $2`,
					[effectiveNow, runId],
				);
				return [];
			}
			const result = await this.#terminateOrDrainRunTx(
				tx,
				rowToRun(row),
				{ status: "cancelled", reason: "run_cancelled" },
				effectiveNow,
				{ cancelRequested: true, cancelReason: "run_cancelled" },
			);
			return result.cancelledChildren;
		});
	}

	async #cancelRunTx(
		tx: PostgresExecutor,
		rootRunId: RunId,
		reason: CancelReason,
		now: number,
		cascadeBackground: boolean,
	): Promise<readonly RunId[]> {
		const affected: RunId[] = [];
		const queue: RunId[] = [rootRunId];
		let head = 0;
		const visited = new Set<string>();
		while (head < queue.length) {
			const currentId = queue[head++]!;
			if (visited.has(currentId)) continue;
			visited.add(currentId);
			const row = await pgOne<SqlRunRow>(tx, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1 FOR UPDATE`, [currentId]);
			if (!row || row.state === "terminal") continue;
			const run = rowToRun(row);
			affected.push(currentId);
			if (
				(run.state === "pending" || run.state === "sleeping" || run.state === "waiting") &&
				run.patches.includes(ABORT_HOOK_PATCH)
			) {
				await tx.query(
					`UPDATE ${this.#t.runs} SET state = 'pending', cancel_requested = 1, cancel_reason = $1, wake_at = NULL, wait_meta_json = NULL, owner_id = NULL, lease_until = NULL, updated_at = $2 WHERE run_id = $3`,
					[reason, now, currentId],
				);
			} else if (
				run.state === "pending" ||
				run.state === "sleeping" ||
				run.state === "waiting" ||
				run.state === "faulted"
			) {
				const liveChildren = await this.#liveForegroundChildrenTx(tx, currentId);
				const outcome: RunOutcome = { status: "cancelled", reason };
				if (liveChildren.length === 0) {
					await tx.query(
						`UPDATE ${this.#t.runs} SET state = 'terminal', outcome_json = $1, fault_json = NULL, cancel_requested = 1, cancel_reason = $2, wake_at = NULL, wait_meta_json = NULL, owner_id = NULL, lease_until = NULL, updated_at = $3 WHERE run_id = $4`,
						[JSON.stringify(outcome), reason, now, currentId],
					);
					await tx.query(`DELETE FROM ${this.#t.streamWriters} WHERE stream_id = $1 AND run_id = $2`, [
						run.streamId,
						currentId,
					]);
				} else {
					await tx.query(
						`UPDATE ${this.#t.runs} SET state = 'completing', outcome_json = $1, fault_json = NULL, cancel_requested = 1, cancel_reason = $2, wake_at = NULL, wait_meta_json = NULL, owner_id = NULL, lease_until = NULL, updated_at = $3 WHERE run_id = $4`,
						[JSON.stringify(outcome), reason, now, currentId],
					);
				}
			} else {
				await tx.query(
					`UPDATE ${this.#t.runs} SET cancel_requested = 1, cancel_reason = $1, updated_at = $2 WHERE run_id = $3`,
					[reason, now, currentId],
				);
			}
			const children = await tx.query<{ run_id: string; is_background: number | string }>(
				`SELECT run_id, is_background FROM ${this.#t.runs} WHERE parent_run_id = $1 AND state != 'terminal'`,
				[currentId],
			);
			for (const c of children.rows) {
				if (Number(c.is_background) !== 0 && !cascadeBackground) continue;
				queue.push(asRunId(c.run_id));
			}
			const ownedStreams = await tx.query<{ stream_id: string }>(
				`SELECT stream_id FROM ${this.#t.streams} WHERE owner_run_id = $1`,
				[currentId],
			);
			for (const os of ownedStreams.rows) {
				const ownedRuns = await tx.query<{ run_id: string; is_background: number | string }>(
					`SELECT run_id, is_background FROM ${this.#t.runs} WHERE stream_id = $1 AND state != 'terminal'`,
					[os.stream_id],
				);
				for (const r of ownedRuns.rows) {
					if (Number(r.is_background) !== 0 && !cascadeBackground) continue;
					queue.push(asRunId(r.run_id));
				}
			}
		}
		for (let i = affected.length - 1; i >= 0; i--) {
			const id = affected[i]!;
			const row = await pgOne<SqlRunRow>(tx, `SELECT * FROM ${this.#t.runs} WHERE run_id = $1 FOR UPDATE`, [id]);
			if (!row || row.state !== "completing") continue;
			if ((await this.#liveForegroundChildrenTx(tx, id)).length > 0) continue;
			await tx.query(`UPDATE ${this.#t.runs} SET state = 'terminal', updated_at = $1 WHERE run_id = $2`, [now, id]);
			await tx.query(`DELETE FROM ${this.#t.streamWriters} WHERE stream_id = $1 AND run_id = $2`, [row.stream_id, id]);
		}
		return affected;
	}

	cancelRun(
		runId: RunId,
		reason: CancelReason,
		now: number,
		options?: { readonly cascadeBackground?: boolean },
	): Promise<readonly RunId[]> {
		return this.#tx(async (tx) =>
			this.#cancelRunTx(tx, runId, reason, await this.#resolveNowTx(tx, now), options?.cascadeBackground === true),
		);
	}

	cancelRunFrom(
		caller: Pick<RunRecord, "runId" | "leaseEpoch">,
		runId: RunId,
		reason: CancelReason,
		now: number,
	): Promise<readonly RunId[]> {
		return this.#tx(async (tx) => {
			await this.#assertLeaseTx(tx, caller.runId, caller.leaseEpoch);
			return this.#cancelRunTx(tx, runId, reason, await this.#resolveNowTx(tx, now), false);
		});
	}

	cancelStream(
		streamId: StreamId,
		reason: CancelReason,
		now: number,
		options?: { readonly background?: boolean },
	): Promise<readonly RunId[]> {
		return this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			const includeBackground = options?.background === true;
			// Read both halves of admission at the same snapshot, then lock runs before inbox rows as delivery does.
			const targets = await tx.query<
				| { readonly target: "run"; readonly id: string; readonly is_background: number | string }
				| { readonly target: "inbox"; readonly id: string; readonly policy_json: string }
			>(
				`SELECT 'run' AS target, run_id AS id, is_background, NULL AS policy_json
				 FROM ${this.#t.runs} WHERE stream_id = $1 AND state != 'terminal'
				 UNION ALL
				 SELECT 'inbox' AS target, id, NULL AS is_background, policy_json
				 FROM ${this.#t.inbox}
				 WHERE target_kind = 'stream' AND target_id = $1 AND state = 'pending' AND kind != 'write'`,
				[streamId],
			);
			const affected = new Set<RunId>();
			const runs = targets.rows
				.filter((row) => row.target === "run" && (includeBackground || Number(row.is_background) === 0))
				.map((row) => row.id)
				.sort();
			for (const id of runs) {
				const cancelled = await this.#cancelRunTx(tx, asRunId(id), reason, effectiveNow, includeBackground);
				for (const runId of cancelled) affected.add(runId);
			}
			for (const row of targets.rows) {
				if (row.target !== "inbox") continue;
				const policy = parseJson<InboxRecord["policy"]>(row.policy_json);
				if (policy.onAbort !== "keep") {
					await tx.query(`UPDATE ${this.#t.inbox} SET state = 'withdrawn' WHERE id = $1 AND state = 'pending'`, [
						row.id,
					]);
				}
			}
			return [...affected];
		});
	}

	wakeParkedGates(now: number): Promise<readonly RunId[]> {
		return this.#tx(async (tx) => {
			const effectiveNow = await this.#resolveNowTx(tx, now);
			await this.#incrementMetaIntTx(tx, "registry_version");
			const rows = await tx.query<SqlRunRow>(
				`SELECT * FROM ${this.#t.runs} WHERE state IN ('sleeping', 'waiting') AND wait_meta_json IS NOT NULL ORDER BY run_id FOR UPDATE`,
			);
			const woken: RunId[] = [];
			for (const row of rows.rows) {
				const run = rowToRun(row);
				if (run.waitMeta?.gates && run.waitMeta.gates.length > 0) {
					await tx.query(
						`UPDATE ${this.#t.runs} SET state = 'pending', wake_at = NULL, wait_meta_json = NULL, updated_at = $1 WHERE run_id = $2`,
						[effectiveNow, run.runId],
					);
					woken.push(run.runId);
				}
			}
			return woken;
		});
	}

	async close(): Promise<void> {
		await this.pool.end?.();
	}
}

export async function postgresBackend(
	pool: PostgresPool,
	options: PostgresJournalOptions = {},
): Promise<PostgresJournalBackend> {
	return PostgresJournalBackend.open(pool, options);
}

export async function postgresStore(
	pool: PostgresPool,
	options: PostgresJournalOptions = {},
): Promise<EventStore & { close(): Promise<void> }> {
	const backend = await PostgresJournalBackend.open(pool, options);
	return Object.assign(backend.events, { close: () => backend.close() });
}
