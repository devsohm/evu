import type { JsonValue } from "@evu/core/json";
import type { SqliteDatabase, SqliteExecutor } from "./database.ts";
import { ensureSqliteSchema, makeSqliteTables, type SqliteTableNames } from "./ddl.ts";
import { createSqliteEventStore, ensureSqliteStreamTx } from "./events.ts";
import { commitSqliteStepOutcomeTx, recordSqliteStepStartedTx, type SqliteJournalHost } from "./journal.ts";
import {
	asInboxId,
	asRunId,
	asStepKey,
	asStreamId,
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

export interface SqliteJournalBackendOptions {
	readonly prefix?: string;
	readonly now?: () => number;
	readonly durableMarkers?: "fsync" | "os-cache";
	readonly timers?: "in-process" | "external";
	readonly readOnly?: boolean;
}

const parseJson = <T>(raw: string): T => JSON.parse(raw) as T;

export class SqliteJournalBackend implements TransactionalJournalBackend<SqliteExecutor> {
	readonly capabilities: EngineCapabilities;
	readonly events: EventStore;
	readonly now: () => number;
	readonly db: SqliteDatabase;
	readonly #t: SqliteTableNames;
	readonly #readOnly: boolean;
	readonly #journalHost: SqliteJournalHost;

	private constructor(db: SqliteDatabase, options: SqliteJournalBackendOptions) {
		this.db = db;
		this.#t = makeSqliteTables(options.prefix);
		this.#readOnly = options.readOnly === true;
		this.now = options.now ?? (() => Date.now());
		this.capabilities = {
			durable: true,
			atomicEffects: true,
			durableMarkers: options.durableMarkers ?? "fsync",
			timers: options.timers ?? "in-process",
			multiNodeLeases: true,
			transactionalAdmit: !this.#readOnly,
			supportsForks: true,
			supportsReplayDivergence: true,
			supportsConditionalSnapshots: true,
		};
		this.events = createSqliteEventStore(this.db, this.#t, this.now, (fn) => this.#writeTx(fn));
		this.#journalHost = {
			tables: this.#t,
			assertLeaseTx: (tx, runId, leaseEpoch) => this.#assertLeaseTx(tx, runId, leaseEpoch),
			deliverSignalTx: (tx, runId, name, requestId, payload, now) =>
				this.#deliverSignalTx(tx, runId, name, requestId, payload, now),
			startRunTx: (tx, spec, now) => this.#startRunTx(tx, spec, now),
		};
	}

	static async open(db: SqliteDatabase, options: SqliteJournalBackendOptions = {}): Promise<SqliteJournalBackend> {
		const backend = new SqliteJournalBackend(db, options);
		if (backend.#readOnly) {
			const table = await db.get<{ name: string }>(
				`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
				backend.#t.streams,
			);
			if (!table) {
				throw new Error(`SQLite journal schema not initialized (missing table ${backend.#t.streams})`);
			}
		} else {
			await ensureSqliteSchema(db, backend.#t);
		}
		return backend;
	}

	async getRegistryVersion(): Promise<number> {
		return this.#readMetaInt(this.db, "registry_version");
	}

	#assertWritable(): void {
		if (this.#readOnly) {
			throw new PreconditionFailedError("SqliteJournalBackend is open read-only");
		}
	}

	async #writeTx<T>(fn: (tx: SqliteExecutor) => Promise<T>): Promise<T> {
		this.#assertWritable();
		return this.db.transaction(fn);
	}

	async #readMetaInt(exec: SqliteExecutor, key: string): Promise<number> {
		const row = await exec.get<{ value: string }>(`SELECT value FROM ${this.#t.meta} WHERE key = ?`, key);
		return row ? Number(row.value) : 0;
	}

	async #incrementMetaIntTx(tx: SqliteExecutor, key: string): Promise<number> {
		const current = await this.#readMetaInt(tx, key);
		const next = current + 1;
		await tx.run(
			`INSERT INTO ${this.#t.meta} (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
			key,
			String(next),
		);
		return next;
	}

	async #needsStreamWriterTx(exec: SqliteExecutor, run: RunRecord): Promise<boolean> {
		if (run.isBackground) return false;
		if (run.parentRunId === undefined) return true;
		const parent = await exec.get<{ stream_id: string; state: string }>(
			`SELECT stream_id, state FROM ${this.#t.runs} WHERE run_id = ?`,
			run.parentRunId,
		);
		return parent === undefined || parent.stream_id !== run.streamId || parent.state === "terminal";
	}

	async #isStreamBusyTx(tx: SqliteExecutor, streamId: StreamId): Promise<boolean> {
		const writer = await tx.get<{ run_id: string }>(
			`SELECT run_id FROM ${this.#t.streamWriters} WHERE stream_id = ?`,
			streamId,
		);
		if (writer) return true;
		const activeRows = await tx.all<SqlRunRow>(
			`SELECT * FROM ${this.#t.runs} WHERE stream_id = ? AND is_background = 0 AND state != 'terminal'`,
			streamId,
		);
		for (const row of activeRows) {
			if (await this.#needsStreamWriterTx(tx, rowToRun(row))) return true;
		}
		return false;
	}

	async #releaseStreamWriterIfOwnedTx(tx: SqliteExecutor, streamId: StreamId, runId: RunId): Promise<void> {
		await tx.run(`DELETE FROM ${this.#t.streamWriters} WHERE stream_id = ? AND run_id = ?`, streamId, runId);
	}

	async #transitionInterruptedOnceTx(tx: SqliteExecutor, runId: RunId, reason: "crash" | "lease_lost"): Promise<void> {
		await tx.run(
			`UPDATE ${this.#t.journal} SET status = 'uncertain', uncertain_reason = ? WHERE run_id = ? AND status = 'started' AND policy = 'once'`,
			reason,
			runId,
		);
	}

	async #terminateOrDrainRunTx(
		tx: SqliteExecutor,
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
		const cancelRequested = extra.cancelRequested ? 1 : run.cancelRequested ? 1 : 0;
		const cancelReason = extra.cancelReason ?? run.cancelReason ?? null;
		await tx.run(
			`UPDATE ${this.#t.runs} SET state = ?, outcome_json = ?, fault_json = NULL, restart_count = ?, cancel_requested = ?, cancel_reason = ?, owner_id = NULL, lease_until = NULL, wake_at = NULL, wait_meta_json = NULL, updated_at = ? WHERE run_id = ?`,
			nextState,
			JSON.stringify(outcome),
			restartCount,
			cancelRequested,
			cancelReason,
			now,
			run.runId,
		);
		if (nextState === "terminal") {
			await this.#releaseStreamWriterIfOwnedTx(tx, run.streamId, run.runId);
		}
		return { state: nextState, cancelledChildren };
	}

	async #recoverInterruptedRunTx(
		tx: SqliteExecutor,
		run: RunRecord,
		reason: "crash" | "lease_lost",
		now: number,
	): Promise<{ readonly terminated: boolean; readonly nextRestartCount: number }> {
		await this.#transitionInterruptedOnceTx(tx, run.runId, reason);
		const decision = decideInterruptedRunRecovery(run);
		if (decision.action === "terminate") {
			await this.#terminateOrDrainRunTx(tx, run, decision.outcome, now, {
				...(decision.cancelRequested !== undefined ? { cancelRequested: decision.cancelRequested } : {}),
				...(decision.cancelReason !== undefined ? { cancelReason: decision.cancelReason } : {}),
				...(decision.restartCount !== undefined ? { restartCount: decision.restartCount } : {}),
			});
			return { terminated: true, nextRestartCount: decision.restartCount ?? run.restartCount };
		}
		return { terminated: false, nextRestartCount: decision.nextRestartCount };
	}

	async reopen(now: number, ownerId?: string): Promise<void> {
		if (this.#readOnly) return;
		await this.db.transaction(async (tx) => {
			const running = await tx.all<{ readonly run_id: string }>(
				`SELECT run_id FROM ${this.#t.runs} WHERE state = 'running'`,
			);
			for (const item of running) {
				const row = (await tx.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, item.run_id))!;
				const run = rowToRun(row);
				if (ownerId !== undefined && run.ownerId !== ownerId && run.leaseUntil !== undefined && run.leaseUntil > now) {
					continue;
				}
				const recovered = await this.#recoverInterruptedRunTx(tx, run, "crash", now);
				if (recovered.terminated) continue;
				await tx.run(
					`UPDATE ${this.#t.runs} SET state = 'pending', restart_count = ?, owner_id = NULL, lease_until = NULL, updated_at = ? WHERE run_id = ?`,
					recovered.nextRestartCount,
					now,
					run.runId,
				);
			}
			const suspended = await tx.all<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE state IN ('sleeping', 'waiting')`);
			for (const row of suspended) {
				const run = rowToRun(row);
				if (run.waitMeta?.gates && run.waitMeta.gates.length > 0) {
					await tx.run(
						`UPDATE ${this.#t.runs} SET state = 'pending', wake_at = NULL, wait_meta_json = NULL, owner_id = NULL, lease_until = NULL, updated_at = ? WHERE run_id = ?`,
						now,
						run.runId,
					);
				}
			}
			let drained = true;
			while (drained) {
				drained = false;
				const completing = await tx.all<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE state = 'completing'`);
				for (const row of completing) {
					const runId = asRunId(row.run_id);
					if ((await this.#liveForegroundChildrenTx(tx, runId)).length === 0) {
						await tx.run(`UPDATE ${this.#t.runs} SET state = 'terminal', updated_at = ? WHERE run_id = ?`, now, runId);
						await this.#releaseStreamWriterIfOwnedTx(tx, asStreamId(row.stream_id), runId);
						drained = true;
					}
				}
			}
		});
	}

	async releaseRun(runId: RunId, leaseEpoch: number, now: number): Promise<void> {
		await this.#writeTx(async (tx) => {
			const row = await tx.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, runId);
			if (!row || row.state !== "running" || Number(row.lease_epoch) !== leaseEpoch) return;
			await tx.run(
				`UPDATE ${this.#t.runs} SET state = 'pending', owner_id = NULL, lease_until = NULL, updated_at = ? WHERE run_id = ? AND lease_epoch = ?`,
				now,
				runId,
				leaseEpoch,
			);
		});
	}

	async admitInTransaction(tx: SqliteExecutor, draft: SubmissionDraft, now: number): Promise<AdmitResult> {
		this.#assertWritable();
		const payloadDigest = canonicalJson(draft.payload);
		const existingReceipt = await tx.get<{ kind: string; payload_digest: string; result_json: string }>(
			`SELECT kind, payload_digest, result_json FROM ${this.#t.admitReceipts} WHERE stream_id = ? AND request_id = ?`,
			draft.streamId,
			draft.requestId,
		);
		if (existingReceipt) {
			if (existingReceipt.kind !== draft.kind || existingReceipt.payload_digest !== payloadDigest) {
				return { status: "rejected", reason: "request_id_conflict" };
			}
			const parsed = parseJson<Extract<AdmitResult, { readonly status: "admitted" }>>(existingReceipt.result_json);
			return { ...parsed, deduplicated: true };
		}
		const busy = await this.#isStreamBusyTx(tx, draft.streamId);
		if (busy && (draft.whenBusy === "reject" || draft.kind === "continue")) {
			return { status: "rejected", reason: "busy" };
		}
		if (!busy && draft.whenIdle === "reject") {
			return { status: "rejected", reason: "idle" };
		}

		const stream = await ensureSqliteStreamTx(this.#t, tx, draft.streamId, now);
		const ordinal = await this.#incrementMetaIntTx(tx, "next_inbox_ordinal");
		const inboxId = asInboxId(`inbox_${globalThis.crypto.randomUUID()}`);
		const policy = {
			...(draft.onAbort === undefined ? {} : { onAbort: draft.onAbort }),
			...(draft.afterFailedRun === undefined ? {} : { afterFailedRun: draft.afterFailedRun }),
			...(draft.notify === undefined ? {} : { notify: draft.notify }),
		};

		let runId: RunId | undefined;
		if (!busy && draft.startHandler) {
			const spec: StartRunRequest = {
				streamId: draft.streamId,
				runId: draft.startHandler.runId ?? asRunId(`run_${globalThis.crypto.randomUUID()}`),
				requestId: draft.requestId,
				handler: draft.startHandler.handler,
				input: draft.startHandler.input,
				pinned: draft.startHandler.pinned,
				startSeq: draft.startHandler.startSeq ?? stream.nextSeq - 1,
				...(draft.startHandler.abandonOnRestart === undefined
					? {}
					: { abandonOnRestart: draft.startHandler.abandonOnRestart }),
				...(draft.startHandler.restartLimit === undefined ? {} : { restartLimit: draft.startHandler.restartLimit }),
			};
			const started = await this.#startRunTx(tx, spec, now);
			runId = started.runId;
		}

		await tx.run(
			`INSERT INTO ${this.#t.inbox} (id, target_kind, target_id, request_id, kind, mode, name, payload_json, policy_json, state, ordinal) VALUES (?, 'stream', ?, ?, ?, ?, NULL, ?, ?, 'pending', ?)`,
			inboxId,
			draft.streamId,
			draft.requestId,
			draft.kind,
			draft.kind !== "continue" ? (draft.whenBusy === "steer" ? "steer" : "followUp") : null,
			JSON.stringify(draft.payload),
			JSON.stringify(policy),
			ordinal,
		);
		if (draft.record !== undefined) {
			await tx.run(
				`INSERT INTO ${this.#t.records} (namespace, key, value_json, version, deleted) VALUES (?, ?, ?, 1, 0) ON CONFLICT(namespace, key) DO UPDATE SET value_json = excluded.value_json, version = version + 1, deleted = 0 WHERE deleted = 1`,
				draft.record.namespace,
				draft.record.key,
				JSON.stringify(draft.record.value),
			);
		}

		const result: Extract<AdmitResult, { readonly status: "admitted" }> = {
			status: "admitted",
			inboxId,
			...(runId === undefined ? {} : { runId }),
			deduplicated: false,
		};
		await tx.run(
			`INSERT INTO ${this.#t.admitReceipts} (stream_id, request_id, kind, payload_digest, result_json) VALUES (?, ?, ?, ?, ?)`,
			draft.streamId,
			draft.requestId,
			draft.kind,
			payloadDigest,
			JSON.stringify(result),
		);
		return result;
	}

	async submitInbox(draft: SubmissionDraft, now: number): Promise<AdmitResult> {
		return this.#writeTx((tx) => this.admitInTransaction(tx, draft, now));
	}

	async withdrawInbox(ids: readonly InboxId[], _reason?: string): Promise<void> {
		this.#assertWritable();
		if (ids.length === 0) return;
		await this.#writeTx(async (tx) => {
			for (const id of ids) {
				await tx.run(`UPDATE ${this.#t.inbox} SET state = 'withdrawn' WHERE id = ? AND state = 'pending'`, id);
			}
		});
	}

	async listInbox(
		targetKind: "stream" | "run",
		targetId: string,
		state?: InboxRecord["state"],
	): Promise<readonly InboxRecord[]> {
		const rows =
			state === undefined
				? await this.db.all<SqlInboxRow>(
						`SELECT * FROM ${this.#t.inbox} WHERE target_kind = ? AND target_id = ? ORDER BY ordinal ASC`,
						targetKind,
						targetId,
					)
				: await this.db.all<SqlInboxRow>(
						`SELECT * FROM ${this.#t.inbox} WHERE target_kind = ? AND target_id = ? AND state = ? ORDER BY ordinal ASC`,
						targetKind,
						targetId,
						state,
					);
		return rows.map(rowToInbox);
	}

	async #deliverSignalTx(
		tx: SqliteExecutor,
		runId: RunId,
		name: string,
		requestId: RequestId,
		payload: JsonValue,
		now: number,
	): Promise<SignalDeliverResult> {
		if (!name || !requestId) return "invalid";
		const runRow = await tx.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, runId);
		if (!runRow) return "not_found";
		const dup = await tx.get<{ name: string | null }>(
			`SELECT name FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = ? AND request_id = ?`,
			runId,
			requestId,
		);
		if (dup) {
			return dup.name !== name ? "invalid" : "duplicate";
		}
		const run = rowToRun(runRow);
		if (run.state === "terminal" || run.state === "completing" || run.cancelRequested) return "closed";
		const exp = await tx.get<{ step_key: string }>(
			`SELECT step_key FROM ${this.#t.expiredSignals} WHERE run_id = ? AND name = ?`,
			runId,
			name,
		);
		const parkedRows = await tx.all<SqlJournalRow>(
			`SELECT * FROM ${this.#t.journal} WHERE run_id = ? AND status = 'parked' AND step_kind IN ('wait', 'gate')`,
			runId,
		);
		const admission = decideSignalAdmission(
			run,
			parkedRows.map(rowToJournal),
			name,
			now,
			exp === undefined ? undefined : asStepKey(exp.step_key),
		);
		if (admission.status === "closed") {
			if (exp?.step_key !== admission.stepKey) {
				await tx.run(
					`INSERT INTO ${this.#t.expiredSignals} (run_id, name, step_key) VALUES (?, ?, ?) ON CONFLICT(run_id, name) DO UPDATE SET step_key = excluded.step_key`,
					runId,
					name,
					admission.stepKey,
				);
			}
			return "closed";
		}
		if (exp) {
			await tx.run(`DELETE FROM ${this.#t.expiredSignals} WHERE run_id = ? AND name = ?`, runId, name);
		}
		const ordinal = await this.#incrementMetaIntTx(tx, "next_inbox_ordinal");
		await tx.run(
			`INSERT INTO ${this.#t.inbox} (id, target_kind, target_id, request_id, kind, mode, name, payload_json, policy_json, state, ordinal, signal_received_at) VALUES (?, 'run', ?, ?, 'signal', NULL, ?, ?, '{}', 'pending', ?, ?)`,
			asInboxId(`sig_${globalThis.crypto.randomUUID()}`),
			runId,
			requestId,
			name,
			JSON.stringify(payload),
			ordinal,
			now,
		);
		if (run.state === "sleeping" || run.state === "waiting") {
			const matchesSignal = run.waitMeta?.signals?.some((s) => s.name === name) ?? false;
			const matchesGate =
				run.waitMeta?.gates?.some((g) => g.signals.includes(name) && ordinal > (g.signalCursor ?? 0)) ?? false;
			if (matchesSignal || matchesGate) {
				await tx.run(
					`UPDATE ${this.#t.runs} SET state = 'pending', wake_at = NULL, wait_meta_json = NULL, updated_at = ? WHERE run_id = ?`,
					now,
					runId,
				);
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
	): Promise<SignalDeliverResult> {
		return this.#writeTx((tx) => this.#deliverSignalTx(tx, runId, name, requestId, payload, now));
	}

	async #assertLeaseTx(tx: SqliteExecutor, runId: RunId, leaseEpoch: number): Promise<RunRecord> {
		const row = await tx.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, runId);
		if (!row || row.state !== "running" || Number(row.lease_epoch) !== leaseEpoch) {
			throw new LeaseLostError(runId, leaseEpoch);
		}
		return rowToRun(row);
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
		return this.#writeTx(async (tx) => {
			await this.#assertLeaseTx(tx, runId, leaseEpoch);
			const alreadyDelivered = await tx.get<SqlInboxRow>(
				`SELECT * FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = ? AND kind = 'signal' AND state = 'delivered' AND delivered_run_id = ? AND delivered_step_key = ? ORDER BY ordinal ASC LIMIT 1`,
				runId,
				runId,
				stepKey,
			);
			if (alreadyDelivered) {
				return {
					status: "signaled",
					name: alreadyDelivered.name!,
					value: parseJson<JsonValue>(alreadyDelivered.payload_json),
					inboxId: asInboxId(alreadyDelivered.id),
				};
			}
			await tx.run(
				`DELETE FROM ${this.#t.expiredSignals} WHERE run_id = ? AND name = ? AND step_key != ?`,
				runId,
				name,
				stepKey,
			);
			const row = await tx.get<SqlInboxRow>(
				`SELECT * FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = ? AND kind = 'signal' AND name = ? AND state = 'pending'${before === undefined ? "" : " AND (signal_received_at IS NULL OR signal_received_at < ?)"} ORDER BY ordinal ASC LIMIT 1`,
				runId,
				name,
				...(before === undefined ? [] : [before]),
			);
			if (!row) return { status: "pending" };
			await tx.run(
				`UPDATE ${this.#t.inbox} SET state = 'delivered', delivered_run_id = ?, delivered_step_key = ? WHERE id = ?`,
				runId,
				stepKey,
				row.id,
			);
			return {
				status: "signaled",
				name: row.name!,
				value: parseJson<JsonValue>(row.payload_json),
				inboxId: asInboxId(row.id),
			};
		});
	}

	async expireSignal(runId: RunId, leaseEpoch: number, stepKey: StepKey, name: string, _now: number): Promise<void> {
		await this.#writeTx(async (tx) => {
			await this.#assertLeaseTx(tx, runId, leaseEpoch);
			await tx.run(
				`INSERT INTO ${this.#t.expiredSignals} (run_id, name, step_key) VALUES (?, ?, ?) ON CONFLICT(run_id, name) DO UPDATE SET step_key = excluded.step_key`,
				runId,
				name,
				stepKey,
			);
		});
	}

	async #startRunTx(
		tx: SqliteExecutor,
		spec: StartRunRequest,
		now: number,
	): Promise<{ readonly runId: RunId; readonly deduplicated: boolean }> {
		const byReq = await tx.get<{ run_id: string }>(
			`SELECT run_id FROM ${this.#t.runs} WHERE stream_id = ? AND request_id = ?`,
			spec.streamId,
			spec.requestId,
		);
		if (byReq) return { runId: asRunId(byReq.run_id), deduplicated: true };
		const byId = await tx.get<{ run_id: string }>(`SELECT run_id FROM ${this.#t.runs} WHERE run_id = ?`, spec.runId);
		if (byId) {
			throw new PreconditionFailedError(`RunId "${spec.runId}" already exists for another stream or request`);
		}
		let ownerRunId: RunId | undefined;
		if (spec.parentRunId !== undefined) {
			const parent = await tx.get<{ stream_id: string }>(
				`SELECT stream_id FROM ${this.#t.runs} WHERE run_id = ?`,
				spec.parentRunId,
			);
			if (parent && parent.stream_id !== spec.streamId) {
				ownerRunId = spec.parentRunId;
			}
		}
		await ensureSqliteStreamTx(this.#t, tx, spec.streamId, now, ownerRunId);
		await tx.run(
			`INSERT INTO ${this.#t.runs} (run_id, stream_id, parent_run_id, is_background, request_id, handler_name, handler_version, input_json, pinned_json, start_seq, state, lease_epoch, restart_count, restart_limit, abandon_on_restart, cancel_requested, patches_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 'pending', 0, 0, ?, ?, 0, '[]', ?, ?)`,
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
		);
		return { runId: spec.runId, deduplicated: false };
	}

	async startRun(
		spec: StartRunRequest,
		now: number,
	): Promise<{ readonly runId: RunId; readonly deduplicated: boolean }> {
		return this.#writeTx((tx) => this.#startRunTx(tx, spec, now));
	}

	async getRun(runId: RunId): Promise<RunRecord | undefined> {
		const row = await this.db.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, runId);
		return row ? rowToRun(row) : undefined;
	}

	async listRuns(filter?: {
		readonly streamId?: StreamId;
		readonly parentRunId?: RunId;
		readonly states?: readonly RunState[];
	}): Promise<readonly RunRecord[]> {
		const conditions: string[] = [];
		const params: (string | number)[] = [];
		if (filter?.streamId !== undefined) {
			conditions.push("stream_id = ?");
			params.push(filter.streamId);
		}
		if (filter?.parentRunId !== undefined) {
			conditions.push("parent_run_id = ?");
			params.push(filter.parentRunId);
		}
		if (filter?.states !== undefined) {
			if (filter.states.length === 0) return [];
			conditions.push(`state IN (${filter.states.map(() => "?").join(", ")})`);
			params.push(...filter.states);
		}
		const where = conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
		const rows = await this.db.all<SqlRunRow>(
			`SELECT * FROM ${this.#t.runs}${where} ORDER BY created_at ASC, run_id ASC`,
			...params,
		);
		return rows.map(rowToRun);
	}

	async #hasPendingSignal(exec: SqliteExecutor, runId: RunId, name: string, afterOrdinal?: number): Promise<boolean> {
		const row =
			afterOrdinal === undefined
				? await exec.get<{ id: string }>(
						`SELECT id FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = ? AND kind = 'signal' AND name = ? AND state = 'pending' LIMIT 1`,
						runId,
						name,
					)
				: await exec.get<{ id: string }>(
						`SELECT id FROM ${this.#t.inbox} WHERE target_kind = 'run' AND target_id = ? AND kind = 'signal' AND name = ? AND state = 'pending' AND ordinal > ? LIMIT 1`,
						runId,
						name,
						afterOrdinal,
					);
		return row !== undefined;
	}

	async #isChildrenWaitSatisfiedTx(exec: SqliteExecutor, run: RunRecord): Promise<boolean> {
		const waits = run.waitMeta?.children;
		if (!waits || waits.length === 0) return false;
		for (const wait of waits) {
			if (wait.runIds.length === 0) return true;
			let terminalCount = 0;
			let hasFailure = false;
			for (const id of wait.runIds) {
				const r = await exec.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, id);
				if (!r) {
					terminalCount++;
					hasFailure = true;
				} else if (r.state === "terminal") {
					terminalCount++;
					const child = rowToRun(r);
					if (child.outcome?.status !== "completed") hasFailure = true;
				}
			}
			if (isChildWaitConditionSatisfied(wait.policy, wait.runIds.length, terminalCount, hasFailure)) return true;
		}
		return false;
	}

	async #isSuspendedRunReadyTx(exec: SqliteExecutor, run: RunRecord, now: number): Promise<boolean> {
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
		const rows = await this.db.all<SqlRunRow>(
			`SELECT * FROM ${this.#t.runs} WHERE state IN ('pending', 'running', 'sleeping', 'waiting', 'completing') ORDER BY created_at ASC, run_id ASC`,
		);
		const runnable: RunRecord[] = [];
		for (const row of rows) {
			const run = rowToRun(row);
			if (run.state === "pending") {
				if (await this.#needsStreamWriterTx(this.db, run)) {
					const writer = await this.db.get<{ run_id: string }>(
						`SELECT run_id FROM ${this.#t.streamWriters} WHERE stream_id = ?`,
						run.streamId,
					);
					if (writer && writer.run_id !== run.runId) continue;
				}
				runnable.push(run);
			} else if (run.state === "running" && (run.leaseUntil === undefined || run.leaseUntil <= now)) {
				runnable.push(run);
			} else if (run.state === "sleeping" || run.state === "waiting") {
				if (await this.#isSuspendedRunReadyTx(this.db, run, now)) runnable.push(run);
			} else if (run.state === "completing") {
				if ((await this.#liveForegroundChildrenTx(this.db, run.runId)).length === 0) {
					runnable.push(run);
				}
			}
		}
		return runnable;
	}

	async getNextWakeAt(now: number): Promise<number | undefined> {
		const s = await this.db.get<{ min_wake: number | null }>(
			`SELECT MIN(wake_at) AS min_wake FROM ${this.#t.runs} WHERE state IN ('sleeping', 'waiting') AND wake_at IS NOT NULL`,
		);
		const l = await this.db.get<{ min_lease: number | null }>(
			`SELECT MIN(lease_until) AS min_lease FROM ${this.#t.runs} WHERE state = 'running' AND lease_until IS NOT NULL AND lease_until > ?`,
			now,
		);
		const vals = [s?.min_wake, l?.min_lease].filter((v): v is number => v !== null && v !== undefined).map(Number);
		return vals.length === 0 ? undefined : Math.min(...vals);
	}

	async countActiveRuns(): Promise<number> {
		const row = (await this.db.get<{ count: number }>(
			`SELECT COUNT(*) AS count FROM ${this.#t.runs} WHERE state NOT IN ('terminal', 'faulted')`,
		))!;
		return Number(row.count);
	}

	async claimRun(runId: RunId, ownerId: string, leaseMs: number, now: number): Promise<RunRecord | undefined> {
		return this.#writeTx(async (tx) => {
			const row = await tx.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, runId);
			if (!row) return undefined;
			const run = rowToRun(row);
			if (run.state === "terminal" || run.state === "faulted" || run.state === "completing") return undefined;

			let leaseTakeover = false;
			if (run.state === "running") {
				if (run.leaseUntil !== undefined && run.leaseUntil > now) return undefined;
				leaseTakeover = true;
			} else if (run.state === "sleeping" || run.state === "waiting") {
				if (!(await this.#isSuspendedRunReadyTx(tx, run, now))) return undefined;
			}

			if (await this.#needsStreamWriterTx(tx, run)) {
				const writer = await tx.get<{ run_id: string }>(
					`SELECT run_id FROM ${this.#t.streamWriters} WHERE stream_id = ?`,
					run.streamId,
				);
				if (writer && writer.run_id !== run.runId) return undefined;
				await tx.run(
					`INSERT INTO ${this.#t.streamWriters} (stream_id, run_id) VALUES (?, ?) ON CONFLICT(stream_id) DO UPDATE SET run_id = excluded.run_id`,
					run.streamId,
					run.runId,
				);
			}

			let nextRestartCount = run.restartCount;
			if (leaseTakeover) {
				const recovered = await this.#recoverInterruptedRunTx(tx, run, "lease_lost", now);
				if (recovered.terminated) return undefined;
				nextRestartCount = recovered.nextRestartCount;
			}

			const nextEpoch = run.leaseEpoch + 1;
			await tx.run(
				`UPDATE ${this.#t.runs} SET state = 'running', owner_id = ?, lease_epoch = ?, lease_until = ?, restart_count = ?, wake_at = NULL, wait_meta_json = NULL, updated_at = ? WHERE run_id = ?`,
				ownerId,
				nextEpoch,
				now + leaseMs,
				nextRestartCount,
				now,
				runId,
			);
			const updated = (await tx.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, runId))!;
			return rowToRun(updated);
		});
	}

	async renewLease(runId: RunId, ownerId: string, leaseEpoch: number, leaseMs: number, now: number): Promise<boolean> {
		this.#assertWritable();
		const changes = await this.db.runCounted(
			`UPDATE ${this.#t.runs} SET lease_until = ?, updated_at = ? WHERE run_id = ? AND state = 'running' AND owner_id = ? AND lease_epoch = ?`,
			now + leaseMs,
			now,
			runId,
			ownerId,
			leaseEpoch,
		);
		return changes > 0;
	}

	async addRunPatch(runId: RunId, leaseEpoch: number, patchId: string): Promise<void> {
		await this.#writeTx(async (tx) => {
			const run = await this.#assertLeaseTx(tx, runId, leaseEpoch);
			if (run.patches.includes(patchId)) return;
			const nextPatches = [...run.patches, patchId];
			await tx.run(
				`UPDATE ${this.#t.runs} SET patches_json = ? WHERE run_id = ? AND lease_epoch = ?`,
				JSON.stringify(nextPatches),
				runId,
				leaseEpoch,
			);
		});
	}

	async getJournal(runId: RunId): Promise<readonly JournalRecord[]> {
		const rows = await this.db.all<SqlJournalRow>(
			`SELECT * FROM ${this.#t.journal} WHERE run_id = ? ORDER BY scope ASC, ordinal_in_scope ASC`,
			runId,
		);
		return rows.map(rowToJournal);
	}

	async recordStepStarted(
		runId: RunId,
		leaseEpoch: number,
		entry: Parameters<TransactionalJournalBackend<SqliteExecutor>["recordStepStarted"]>[2],
	): Promise<JournalRecord> {
		return this.#writeTx((tx) => recordSqliteStepStartedTx(this.#journalHost, tx, runId, leaseEpoch, entry));
	}

	async commitStepOutcome(
		runId: RunId,
		leaseEpoch: number,
		entry: Parameters<TransactionalJournalBackend<SqliteExecutor>["commitStepOutcome"]>[2],
		effects: readonly CommitEffect[],
		now: number,
	): Promise<JournalRecord> {
		return this.#writeTx((tx) =>
			commitSqliteStepOutcomeTx(this.#journalHost, tx, runId, leaseEpoch, entry, effects, now),
		);
	}

	async suspendRun(
		runId: RunId,
		leaseEpoch: number,
		nextState: "sleeping" | "waiting",
		wakeAt: number | undefined,
		waitMeta: WaitMeta,
		now: number,
	): Promise<void> {
		await this.#writeTx(async (tx) => {
			const run = await this.#assertLeaseTx(tx, runId, leaseEpoch);
			const candidate: RunRecord = {
				...run,
				state: nextState,
				ownerId: undefined,
				leaseUntil: undefined,
				...(wakeAt === undefined ? { wakeAt: undefined } : { wakeAt }),
				waitMeta,
				updatedAt: now,
			};
			if (await this.#isSuspendedRunReadyTx(tx, candidate, now)) {
				await tx.run(
					`UPDATE ${this.#t.runs} SET state = 'pending', owner_id = NULL, lease_until = NULL, wake_at = NULL, wait_meta_json = NULL, updated_at = ? WHERE run_id = ? AND lease_epoch = ?`,
					now,
					runId,
					leaseEpoch,
				);
				return;
			}
			await tx.run(
				`UPDATE ${this.#t.runs} SET state = ?, owner_id = NULL, lease_until = NULL, wake_at = ?, wait_meta_json = ?, updated_at = ? WHERE run_id = ? AND lease_epoch = ?`,
				nextState,
				wakeAt ?? null,
				JSON.stringify(waitMeta),
				now,
				runId,
				leaseEpoch,
			);
		});
	}

	async #liveForegroundChildrenTx(tx: SqliteExecutor, runId: RunId): Promise<RunRecord[]> {
		const rows = await tx.all<SqlRunRow>(
			`SELECT * FROM ${this.#t.runs} WHERE parent_run_id = ? AND is_background = 0 AND state NOT IN ('terminal', 'faulted')`,
			runId,
		);
		return rows.map(rowToRun);
	}

	async #nonTerminalForegroundChildrenTx(tx: SqliteExecutor, runId: RunId): Promise<RunRecord[]> {
		const rows = await tx.all<SqlRunRow>(
			`SELECT * FROM ${this.#t.runs} WHERE parent_run_id = ? AND is_background = 0 AND state != 'terminal'`,
			runId,
		);
		return rows.map(rowToRun);
	}

	async completeRun(
		runId: RunId,
		leaseEpoch: number,
		outcome: RunOutcome,
		now: number,
	): Promise<{ readonly state: "completing" | "terminal"; readonly cancelledChildren?: readonly RunId[] }> {
		return this.#writeTx(async (tx) => {
			const run = await this.#assertLeaseTx(tx, runId, leaseEpoch);
			const { state, cancelledChildren } = await this.#terminateOrDrainRunTx(tx, run, outcome, now);
			return {
				state,
				...(cancelledChildren.length === 0 ? {} : { cancelledChildren }),
			};
		});
	}

	async drainCompletingRun(runId: RunId, now: number): Promise<boolean> {
		return this.#writeTx(async (tx) => {
			const row = await tx.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, runId);
			if (!row || row.state !== "completing") return false;
			if ((await this.#liveForegroundChildrenTx(tx, runId)).length > 0) return false;
			await tx.run(`UPDATE ${this.#t.runs} SET state = 'terminal', updated_at = ? WHERE run_id = ?`, now, runId);
			await this.#releaseStreamWriterIfOwnedTx(tx, asStreamId(row.stream_id), runId);
			return true;
		});
	}

	async faultRun(runId: RunId, leaseEpoch: number, error: SerializedError, now: number): Promise<void> {
		await this.#writeTx(async (tx) => {
			await this.#assertLeaseTx(tx, runId, leaseEpoch);
			await this.#transitionInterruptedOnceTx(tx, runId, "crash");
			await tx.run(
				`UPDATE ${this.#t.runs} SET state = 'faulted', fault_json = ?, owner_id = NULL, lease_until = NULL, updated_at = ? WHERE run_id = ?`,
				JSON.stringify(error),
				now,
				runId,
			);
		});
	}

	async resolveFault(runId: RunId, action: "retry" | "abandon", now: number): Promise<readonly RunId[]> {
		return this.#writeTx(async (tx) => {
			const row = await tx.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, runId);
			if (!row || row.state !== "faulted") return [];
			if (action === "retry") {
				await tx.run(
					`UPDATE ${this.#t.runs} SET state = 'pending', fault_json = NULL, updated_at = ? WHERE run_id = ?`,
					now,
					runId,
				);
				return [];
			}
			const { cancelledChildren } = await this.#terminateOrDrainRunTx(
				tx,
				rowToRun(row),
				{ status: "cancelled", reason: "run_cancelled" },
				now,
				{ cancelRequested: true, cancelReason: "run_cancelled" },
			);
			return cancelledChildren;
		});
	}

	async #cancelRunTx(
		tx: SqliteExecutor,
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
			const row = await tx.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, currentId);
			if (!row || row.state === "terminal") continue;
			const run = rowToRun(row);
			affected.push(currentId);
			if (
				(run.state === "pending" || run.state === "sleeping" || run.state === "waiting") &&
				run.patches.includes(ABORT_HOOK_PATCH)
			) {
				await tx.run(
					`UPDATE ${this.#t.runs} SET state = 'pending', cancel_requested = 1, cancel_reason = ?, wake_at = NULL, wait_meta_json = NULL, owner_id = NULL, lease_until = NULL, updated_at = ? WHERE run_id = ?`,
					reason,
					now,
					currentId,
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
					await tx.run(
						`UPDATE ${this.#t.runs} SET state = 'terminal', outcome_json = ?, fault_json = NULL, cancel_requested = 1, cancel_reason = ?, wake_at = NULL, wait_meta_json = NULL, owner_id = NULL, lease_until = NULL, updated_at = ? WHERE run_id = ?`,
						JSON.stringify(outcome),
						reason,
						now,
						currentId,
					);
					await this.#releaseStreamWriterIfOwnedTx(tx, run.streamId, currentId);
				} else {
					await tx.run(
						`UPDATE ${this.#t.runs} SET state = 'completing', outcome_json = ?, fault_json = NULL, cancel_requested = 1, cancel_reason = ?, wake_at = NULL, wait_meta_json = NULL, owner_id = NULL, lease_until = NULL, updated_at = ? WHERE run_id = ?`,
						JSON.stringify(outcome),
						reason,
						now,
						currentId,
					);
				}
			} else {
				await tx.run(
					`UPDATE ${this.#t.runs} SET cancel_requested = 1, cancel_reason = ?, updated_at = ? WHERE run_id = ?`,
					reason,
					now,
					currentId,
				);
			}
			const children = await tx.all<SqlRunRow>(
				`SELECT * FROM ${this.#t.runs} WHERE parent_run_id = ? AND state != 'terminal'`,
				currentId,
			);
			for (const child of children) {
				if (Number(child.is_background) !== 0 && !cascadeBackground) continue;
				queue.push(asRunId(child.run_id));
			}
			const ownedStreams = await tx.all<{ stream_id: string }>(
				`SELECT stream_id FROM ${this.#t.streams} WHERE owner_run_id = ?`,
				currentId,
			);
			for (const s of ownedStreams) {
				const sRuns = await tx.all<SqlRunRow>(
					`SELECT * FROM ${this.#t.runs} WHERE stream_id = ? AND state != 'terminal'`,
					s.stream_id,
				);
				for (const r of sRuns) {
					if (Number(r.is_background) !== 0 && !cascadeBackground) continue;
					queue.push(asRunId(r.run_id));
				}
			}
		}
		for (let i = affected.length - 1; i >= 0; i--) {
			const id = affected[i]!;
			const fresh = await tx.get<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE run_id = ?`, id);
			if (fresh && fresh.state === "completing" && (await this.#liveForegroundChildrenTx(tx, id)).length === 0) {
				await tx.run(`UPDATE ${this.#t.runs} SET state = 'terminal', updated_at = ? WHERE run_id = ?`, now, id);
				await this.#releaseStreamWriterIfOwnedTx(tx, asStreamId(fresh.stream_id), id);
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
		return this.#writeTx((tx) => this.#cancelRunTx(tx, runId, reason, now, options?.cascadeBackground === true));
	}

	cancelRunFrom(
		caller: Pick<RunRecord, "runId" | "leaseEpoch">,
		runId: RunId,
		reason: CancelReason,
		now: number,
	): Promise<readonly RunId[]> {
		return this.#writeTx(async (tx) => {
			await this.#assertLeaseTx(tx, caller.runId, caller.leaseEpoch);
			return this.#cancelRunTx(tx, runId, reason, now, false);
		});
	}

	async cancelStream(
		streamId: StreamId,
		reason: CancelReason,
		now: number,
		options?: { readonly background?: boolean },
	): Promise<readonly RunId[]> {
		return this.#writeTx(async (tx) => {
			const includeBackground = options?.background === true;
			const pending = await tx.all<SqlInboxRow>(
				`SELECT * FROM ${this.#t.inbox} WHERE target_kind = 'stream' AND target_id = ? AND state = 'pending' AND kind != 'write'`,
				streamId,
			);
			for (const row of pending) {
				const item = rowToInbox(row);
				if (item.policy.onAbort !== "keep") {
					await tx.run(`UPDATE ${this.#t.inbox} SET state = 'withdrawn' WHERE id = ?`, row.id);
				}
			}
			const runs = await tx.all<SqlRunRow>(
				`SELECT * FROM ${this.#t.runs} WHERE stream_id = ? AND state != 'terminal'`,
				streamId,
			);
			const affected = new Set<RunId>();
			for (const row of runs) {
				if (Number(row.is_background) !== 0 && !includeBackground) continue;
				const cancelled = await this.#cancelRunTx(tx, asRunId(row.run_id), reason, now, includeBackground);
				for (const id of cancelled) affected.add(id);
			}
			return [...affected];
		});
	}

	async wakeParkedGates(now: number): Promise<readonly RunId[]> {
		return this.#writeTx(async (tx) => {
			await this.#incrementMetaIntTx(tx, "registry_version");
			const suspended = await tx.all<SqlRunRow>(`SELECT * FROM ${this.#t.runs} WHERE state IN ('sleeping', 'waiting')`);
			const woken: RunId[] = [];
			for (const row of suspended) {
				const run = rowToRun(row);
				if (run.waitMeta?.gates && run.waitMeta.gates.length > 0) {
					await tx.run(
						`UPDATE ${this.#t.runs} SET state = 'pending', wake_at = NULL, wait_meta_json = NULL, updated_at = ? WHERE run_id = ?`,
						now,
						run.runId,
					);
					woken.push(run.runId);
				}
			}
			return woken;
		});
	}

	async close(): Promise<void> {
		await this.db.close();
	}
}

export async function sqliteBackend(
	db: SqliteDatabase,
	options: SqliteJournalBackendOptions = {},
): Promise<SqliteJournalBackend> {
	return SqliteJournalBackend.open(db, options);
}

export async function sqliteStore(
	db: SqliteDatabase,
	options: SqliteJournalBackendOptions = {},
): Promise<EventStore & { close(): Promise<void> }> {
	const backend = await SqliteJournalBackend.open(db, options);
	return Object.assign(backend.events, { close: () => backend.close() });
}
