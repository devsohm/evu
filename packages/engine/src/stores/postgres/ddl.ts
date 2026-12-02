import type { JsonValue } from "@evu/core/json";
import type { StreamEventRecord, StreamRecord } from "../../types.ts";

export interface PostgresQueryResult<Row = Record<string, unknown>> {
	readonly rows: readonly Row[];
	readonly rowCount?: number | null;
}

export interface PostgresExecutor {
	query<Row = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<PostgresQueryResult<Row>>;
}

export interface PostgresClient extends PostgresExecutor {
	release(err?: boolean | Error): void | Promise<void>;
}

export interface PostgresPool extends PostgresExecutor {
	connect(): Promise<PostgresClient>;
	end?(): Promise<void>;
}

export interface PostgresJournalOptions {
	readonly prefix?: string;
	readonly now?: () => number;
	readonly readOnly?: boolean;
	readonly useDbClock?: boolean;
}

export interface CompositeStreamRead {
	readonly stream?: StreamRecord;
	readonly events: readonly StreamEventRecord[];
	readonly snapshots: Readonly<Record<string, { readonly seq: number; readonly value: JsonValue } | undefined>>;
}

export interface PgTableNames {
	readonly meta: string;
	readonly streams: string;
	readonly events: string;
	readonly eventIdemp: string;
	readonly snapshots: string;
	readonly records: string;
	readonly runs: string;
	readonly streamWriters: string;
	readonly journal: string;
	readonly inbox: string;
	readonly expiredSignals: string;
	readonly admitReceipts: string;
}

export function validatePrefix(prefix: string): void {
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(prefix)) {
		throw new RangeError(`Invalid PostgreSQL schema prefix: ${prefix}`);
	}
	if (prefix.length > 45) {
		throw new RangeError("PostgreSQL schema prefixes must be at most 45 ASCII characters");
	}
}

export function buildTables(prefix: string): PgTableNames {
	validatePrefix(prefix);
	const name = prefix.toLowerCase();
	return {
		meta: `${name}_meta`,
		streams: `${name}_streams`,
		events: `${name}_events`,
		eventIdemp: `${name}_event_idempotency`,
		snapshots: `${name}_snapshots`,
		records: `${name}_records`,
		runs: `${name}_runs`,
		streamWriters: `${name}_stream_writers`,
		journal: `${name}_journal`,
		inbox: `${name}_inbox`,
		expiredSignals: `${name}_expired_signals`,
		admitReceipts: `${name}_admit_receipts`,
	};
}

export async function pgOne<Row>(
	exec: PostgresExecutor,
	sql: string,
	params: readonly unknown[] = [],
): Promise<Row | undefined> {
	const res = await exec.query<Row>(sql, params);
	return res.rows[0];
}

export async function initPostgresSchemaTx(tx: PostgresExecutor, t: PgTableNames): Promise<void> {
	await tx.query("SELECT pg_advisory_xact_lock(hashtext($1))", [t.meta]);
	await tx.query(`CREATE TABLE IF NOT EXISTS ${t.meta} (key TEXT PRIMARY KEY, value_int BIGINT NOT NULL)`);
	await tx.query(`INSERT INTO ${t.meta} (key, value_int) VALUES ('registry_version', 0) ON CONFLICT (key) DO NOTHING`);
	await tx.query(
		`INSERT INTO ${t.meta} (key, value_int) VALUES ('next_inbox_ordinal', 0) ON CONFLICT (key) DO NOTHING`,
	);
	await tx.query(`
		CREATE TABLE IF NOT EXISTS ${t.streams} (
			stream_id TEXT PRIMARY KEY,
			root_stream_id TEXT NOT NULL,
			parent_stream_id TEXT,
			fork_seq BIGINT,
			fork_parent_head_seq BIGINT,
			next_seq BIGINT NOT NULL DEFAULT 1,
			owner_run_id TEXT,
			format_version INTEGER NOT NULL DEFAULT 1,
			metadata_json TEXT NOT NULL DEFAULT '{}',
			created_at BIGINT NOT NULL
		)`);
	await tx.query(`
		CREATE TABLE IF NOT EXISTS ${t.events} (
			stream_id TEXT NOT NULL,
			seq BIGINT NOT NULL,
			type TEXT NOT NULL,
			payload_json TEXT NOT NULL,
			schema_v INTEGER NOT NULL,
			meta_json TEXT,
			run_id TEXT,
			step_key TEXT,
			effect_idx INTEGER,
			committed_at BIGINT NOT NULL,
			PRIMARY KEY (stream_id, seq)
		)`);
	await tx.query(`
		CREATE TABLE IF NOT EXISTS ${t.eventIdemp} (
			run_id TEXT NOT NULL,
			step_key TEXT NOT NULL,
			effect_idx INTEGER NOT NULL,
			stream_id TEXT NOT NULL,
			first_seq BIGINT NOT NULL,
			last_seq BIGINT NOT NULL,
			digest TEXT NOT NULL,
			PRIMARY KEY (run_id, step_key, effect_idx)
		)`);
	await tx.query(`
		CREATE TABLE IF NOT EXISTS ${t.snapshots} (
			stream_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			seq BIGINT NOT NULL,
			payload_json TEXT NOT NULL,
			PRIMARY KEY (stream_id, kind, seq)
		)`);
	await tx.query(`
		CREATE TABLE IF NOT EXISTS ${t.records} (
			namespace TEXT NOT NULL,
			key TEXT NOT NULL,
			value_json TEXT,
			version BIGINT NOT NULL,
			deleted INTEGER NOT NULL DEFAULT 0,
			PRIMARY KEY (namespace, key)
		)`);
	await tx.query(`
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
			start_seq BIGINT NOT NULL,
			state TEXT NOT NULL,
			outcome_json TEXT,
			fault_json TEXT,
			owner_id TEXT,
			lease_epoch BIGINT NOT NULL DEFAULT 0,
			lease_until BIGINT,
			wake_at BIGINT,
			wait_meta_json TEXT,
			restart_count INTEGER NOT NULL DEFAULT 0,
			restart_limit INTEGER NOT NULL DEFAULT 5,
			abandon_on_restart INTEGER NOT NULL DEFAULT 0,
			cancel_requested INTEGER NOT NULL DEFAULT 0,
			cancel_reason TEXT,
			patches_json TEXT NOT NULL DEFAULT '[]',
			created_at BIGINT NOT NULL,
			updated_at BIGINT NOT NULL,
			UNIQUE (stream_id, request_id)
		)`);
	await tx.query(`
		CREATE TABLE IF NOT EXISTS ${t.streamWriters} (
			stream_id TEXT PRIMARY KEY,
			run_id TEXT NOT NULL
		)`);
	await tx.query(`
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
			head_seq BIGINT,
			attempt INTEGER NOT NULL DEFAULT 1,
			lease_epoch BIGINT NOT NULL,
			handler_version INTEGER NOT NULL,
			root_revisit_version BIGINT,
			started_at BIGINT NOT NULL,
			completed_at BIGINT,
			PRIMARY KEY (run_id, step_key)
		)`);
	await tx.query(`
		CREATE TABLE IF NOT EXISTS ${t.inbox} (
			id TEXT PRIMARY KEY,
			target_kind TEXT NOT NULL,
			target_id TEXT NOT NULL,
			request_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			mode TEXT,
			name TEXT,
			payload_json TEXT NOT NULL,
			policy_json TEXT NOT NULL DEFAULT '{}',
			state TEXT NOT NULL,
			ordinal BIGINT NOT NULL,
			delivered_run_id TEXT,
			delivered_step_key TEXT,
			signal_received_at BIGINT,
			UNIQUE (target_kind, target_id, request_id)
		)`);
	await tx.query(`
		CREATE TABLE IF NOT EXISTS ${t.expiredSignals} (
			run_id TEXT NOT NULL,
			name TEXT NOT NULL,
			step_key TEXT NOT NULL,
			PRIMARY KEY (run_id, name)
		)`);
	await tx.query(`
		CREATE TABLE IF NOT EXISTS ${t.admitReceipts} (
			stream_id TEXT NOT NULL,
			request_id TEXT NOT NULL,
			kind TEXT NOT NULL,
			payload_digest TEXT NOT NULL,
			result_json TEXT NOT NULL,
			PRIMARY KEY (stream_id, request_id)
		)`);
	await tx.query(`ALTER TABLE ${t.streams} ADD COLUMN IF NOT EXISTS fork_parent_head_seq BIGINT`);
	await tx.query(`ALTER TABLE ${t.inbox} ADD COLUMN IF NOT EXISTS signal_received_at BIGINT`);
	await tx.query(`ALTER TABLE ${t.journal} ADD COLUMN IF NOT EXISTS root_revisit_version BIGINT`);
	await tx.query(`CREATE INDEX IF NOT EXISTS idx_${t.runs}_state ON ${t.runs} (state)`);
	await tx.query(`CREATE INDEX IF NOT EXISTS idx_${t.runs}_parent ON ${t.runs} (parent_run_id)`);
	await tx.query(`CREATE INDEX IF NOT EXISTS idx_${t.streams}_owner ON ${t.streams} (owner_run_id)`);
	await tx.query(
		`CREATE INDEX IF NOT EXISTS idx_${t.inbox}_target ON ${t.inbox} (target_kind, target_id, state, ordinal)`,
	);
}
