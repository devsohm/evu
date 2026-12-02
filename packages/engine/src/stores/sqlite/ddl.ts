import type { SqliteDatabase } from "./database.ts";
import { validateSqliteSchemaPrefix } from "./schema.ts";

export interface SqliteTableNames {
	readonly meta: string;
	readonly streams: string;
	readonly events: string;
	readonly eventIdempotency: string;
	readonly runs: string;
	readonly streamWriters: string;
	readonly journal: string;
	readonly snapshots: string;
	readonly inbox: string;
	readonly records: string;
	readonly expiredSignals: string;
	readonly admitReceipts: string;
}

export function makeSqliteTables(prefix = ""): SqliteTableNames {
	if (prefix !== "") validateSqliteSchemaPrefix(prefix);
	return {
		meta: `${prefix}ark_meta`,
		streams: `${prefix}ark_streams`,
		events: `${prefix}ark_events`,
		eventIdempotency: `${prefix}ark_event_idempotency`,
		runs: `${prefix}ark_runs`,
		streamWriters: `${prefix}ark_stream_writers`,
		journal: `${prefix}ark_journal`,
		snapshots: `${prefix}ark_snapshots`,
		inbox: `${prefix}ark_inbox`,
		records: `${prefix}ark_records`,
		expiredSignals: `${prefix}ark_expired_signals`,
		admitReceipts: `${prefix}ark_admit_receipts`,
	};
}

export async function ensureSqliteSchema(db: SqliteDatabase, t: SqliteTableNames): Promise<void> {
	await db.transaction(async (tx) => {
		await tx.exec(`
			CREATE TABLE IF NOT EXISTS ${t.meta} (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS ${t.streams} (
				stream_id TEXT PRIMARY KEY,
				root_stream_id TEXT NOT NULL,
				parent_stream_id TEXT,
				fork_seq INTEGER,
				fork_parent_head_seq INTEGER,
				next_seq INTEGER NOT NULL DEFAULT 1,
				owner_run_id TEXT,
				format_version INTEGER NOT NULL DEFAULT 1,
				metadata_json TEXT NOT NULL DEFAULT '{}',
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS ${t.streams}_owner ON ${t.streams} (owner_run_id);
			CREATE TABLE IF NOT EXISTS ${t.events} (
				stream_id TEXT NOT NULL,
				seq INTEGER NOT NULL,
				type TEXT NOT NULL,
				payload_json TEXT NOT NULL,
				schema_v INTEGER NOT NULL,
				meta_json TEXT,
				run_id TEXT,
				step_key TEXT,
				effect_idx INTEGER,
				committed_at INTEGER NOT NULL,
				PRIMARY KEY (stream_id, seq)
			);
			CREATE TABLE IF NOT EXISTS ${t.eventIdempotency} (
				run_id TEXT NOT NULL,
				step_key TEXT NOT NULL,
				effect_idx INTEGER NOT NULL,
				stream_id TEXT NOT NULL,
				first_seq INTEGER NOT NULL,
				last_seq INTEGER NOT NULL,
				digest TEXT NOT NULL,
				PRIMARY KEY (run_id, step_key, effect_idx)
			);
			CREATE TABLE IF NOT EXISTS ${t.runs} (
				run_id TEXT PRIMARY KEY,
				stream_id TEXT NOT NULL,
				parent_run_id TEXT,
				is_background INTEGER NOT NULL DEFAULT 0,
				request_id TEXT NOT NULL,
				handler_name TEXT NOT NULL,
				handler_version INTEGER NOT NULL DEFAULT 0,
				input_json TEXT NOT NULL,
				pinned_json TEXT NOT NULL,
				start_seq INTEGER NOT NULL,
				state TEXT NOT NULL,
				outcome_json TEXT,
				fault_json TEXT,
				owner_id TEXT,
				lease_epoch INTEGER NOT NULL DEFAULT 0,
				lease_until INTEGER,
				wake_at INTEGER,
				wait_meta_json TEXT,
				restart_count INTEGER NOT NULL DEFAULT 0,
				restart_limit INTEGER NOT NULL DEFAULT 5,
				abandon_on_restart INTEGER NOT NULL DEFAULT 0,
				cancel_requested INTEGER NOT NULL DEFAULT 0,
				cancel_reason TEXT,
				patches_json TEXT NOT NULL DEFAULT '[]',
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				UNIQUE (stream_id, request_id)
			);
			CREATE INDEX IF NOT EXISTS ${t.runs}_state ON ${t.runs} (state);
			CREATE INDEX IF NOT EXISTS ${t.runs}_parent ON ${t.runs} (parent_run_id);
			CREATE TABLE IF NOT EXISTS ${t.streamWriters} (
				stream_id TEXT PRIMARY KEY,
				run_id TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS ${t.journal} (
				run_id TEXT NOT NULL,
				step_key TEXT NOT NULL,
				scope TEXT NOT NULL,
				ordinal_in_scope INTEGER NOT NULL,
				step_kind TEXT NOT NULL,
				policy TEXT NOT NULL,
				status TEXT NOT NULL,
				value_json TEXT,
				error_json TEXT,
				cancel_reason TEXT,
				uncertain_reason TEXT,
				park_json TEXT,
				effects_json TEXT,
				append_ranges_json TEXT,
				head_seq INTEGER,
				attempt INTEGER NOT NULL DEFAULT 1,
				lease_epoch INTEGER NOT NULL,
				handler_version INTEGER NOT NULL,
				root_revisit_version INTEGER,
				started_at INTEGER NOT NULL,
				completed_at INTEGER,
				PRIMARY KEY (run_id, step_key)
			);
			CREATE TABLE IF NOT EXISTS ${t.snapshots} (
				stream_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				seq INTEGER NOT NULL,
				payload_json TEXT NOT NULL,
				PRIMARY KEY (stream_id, kind, seq)
			);
			CREATE TABLE IF NOT EXISTS ${t.inbox} (
				id TEXT PRIMARY KEY,
				target_kind TEXT NOT NULL,
				target_id TEXT NOT NULL,
				request_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				mode TEXT,
				name TEXT,
				payload_json TEXT NOT NULL,
				policy_json TEXT NOT NULL,
				state TEXT NOT NULL,
				ordinal INTEGER NOT NULL,
				delivered_run_id TEXT,
				delivered_step_key TEXT,
				signal_received_at INTEGER,
				UNIQUE (target_kind, target_id, request_id)
			);
			CREATE INDEX IF NOT EXISTS ${t.inbox}_target ON ${t.inbox} (target_kind, target_id, state, ordinal);
			CREATE TABLE IF NOT EXISTS ${t.records} (
				namespace TEXT NOT NULL,
				key TEXT NOT NULL,
				value_json TEXT,
				version INTEGER NOT NULL,
				deleted INTEGER NOT NULL DEFAULT 0,
				PRIMARY KEY (namespace, key)
			);
			CREATE TABLE IF NOT EXISTS ${t.expiredSignals} (
				run_id TEXT NOT NULL,
				name TEXT NOT NULL,
				step_key TEXT NOT NULL,
				PRIMARY KEY (run_id, name)
			);
			CREATE TABLE IF NOT EXISTS ${t.admitReceipts} (
				stream_id TEXT NOT NULL,
				request_id TEXT NOT NULL,
				kind TEXT NOT NULL,
				payload_digest TEXT NOT NULL,
				result_json TEXT NOT NULL,
				PRIMARY KEY (stream_id, request_id)
			);
		`);
		const streamCols = await tx.all<{ readonly name: string }>(`PRAGMA table_info(${t.streams})`);
		if (!streamCols.some((c) => c.name === "fork_parent_head_seq")) {
			await tx.exec(`ALTER TABLE ${t.streams} ADD COLUMN fork_parent_head_seq INTEGER`);
		}
		const inboxCols = await tx.all<{ readonly name: string }>(`PRAGMA table_info(${t.inbox})`);
		if (!inboxCols.some((c) => c.name === "signal_received_at")) {
			await tx.exec(`ALTER TABLE ${t.inbox} ADD COLUMN signal_received_at INTEGER`);
		}
		const journalCols = await tx.all<{ readonly name: string }>(`PRAGMA table_info(${t.journal})`);
		if (!journalCols.some((c) => c.name === "root_revisit_version")) {
			await tx.exec(`ALTER TABLE ${t.journal} ADD COLUMN root_revisit_version INTEGER`);
		}
	});
}
