import type { EventStore } from "../../types.ts";
import { SqliteJournalBackend, type SqliteJournalBackendOptions } from "./store.ts";
import { realpathSync, statSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "./database.ts";
import { OperationQueue } from "./queue.ts";

export type NodeSqliteMode = "read-write" | "read-only";
export type NodeSqliteDatabaseOptions = {
	readonly mode?: NodeSqliteMode;
	readonly walAutoCheckpointPages?: number;
	readonly busyTimeoutMs?: number;
};
type TransactionScope = { active: boolean };
type FileConnections = {
	readonly identity: string;
	filename: string;
	readonly queue: OperationQueue;
	handles: number;
};

const fileConnections = new Map<string, FileConnections>();

function fileIdentity(path: string): string | undefined {
	const file = statSync(path, { bigint: true, throwIfNoEntry: false });
	return file === undefined ? undefined : `${file.dev}:${file.ino}`;
}

function connectionPath(path: string): string {
	if (path === ":memory:" || path === "") return path;
	const identity = fileIdentity(path);
	if (identity === undefined) return path;
	const connections = fileConnections.get(identity);
	// Hard links must also share a WAL filename, not just a JavaScript queue.
	if (connections !== undefined && fileIdentity(connections.filename) === identity) return connections.filename;
	return realpathSync(path);
}

function registerFile(database: DatabaseSync): FileConnections | undefined {
	const filename = database
		.prepare("PRAGMA database_list")
		.all()
		.find((row) => row.name === "main")?.file;
	if (typeof filename !== "string" || filename === "") return undefined;
	const identity = fileIdentity(filename);
	if (identity === undefined) return undefined;
	let connections = fileConnections.get(identity);
	if (connections === undefined) {
		connections = { identity, filename: realpathSync(filename), queue: new OperationQueue(), handles: 0 };
		fileConnections.set(identity, connections);
	} else if (fileIdentity(connections.filename) !== identity) {
		connections.filename = realpathSync(filename);
	}
	connections.handles++;
	return connections;
}

abstract class Statements implements SqliteExecutor {
	protected readonly database: DatabaseSync;
	protected readonly statements: Map<string, StatementSync>;

	constructor(database: DatabaseSync, statements: Map<string, StatementSync>) {
		this.database = database;
		this.statements = statements;
	}

	#prepared(sql: string): StatementSync {
		const cached = this.statements.get(sql);
		if (cached !== undefined) {
			if (this.statements.size > 128) {
				this.statements.delete(sql);
				this.statements.set(sql, cached);
			}
			return cached;
		}
		const statement = this.database.prepare(sql);
		this.statements.set(sql, statement);
		if (this.statements.size > 256) {
			this.statements.delete(this.statements.keys().next().value!);
		}
		return statement;
	}

	exec(sql: string): Promise<void> {
		return this.runOperation(() => {
			this.database.exec(sql);
		});
	}
	run(sql: string, ...params: SqliteValue[]): Promise<void> {
		return this.runOperation(() => {
			this.#prepared(sql).run(...params);
		});
	}
	runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
		return this.runOperation(() => Number(this.#prepared(sql).run(...params).changes));
	}
	get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
		return this.runOperation(() => this.#prepared(sql).get(...params) as T | undefined);
	}
	all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
		return this.runOperation(() => this.#prepared(sql).all(...params) as T[]);
	}
	protected abstract runOperation<T>(operation: () => T): Promise<T>;
}

class TransactionStatements extends Statements {
	readonly #scope: TransactionScope;
	constructor(database: DatabaseSync, statements: Map<string, StatementSync>, scope: TransactionScope) {
		super(database, statements);
		this.#scope = scope;
	}
	protected async runOperation<T>(operation: () => T): Promise<T> {
		if (!this.#scope.active) throw new Error("SQLite transaction handle is no longer active");
		return operation();
	}
}

export class NodeSqliteDatabase extends Statements implements SqliteDatabase {
	readonly #queue: OperationQueue;
	readonly #file: FileConnections | undefined;
	readonly #mode: NodeSqliteMode;
	#closed = false;

	constructor(database: DatabaseSync, mode: NodeSqliteMode = "read-write") {
		super(database, new Map());
		this.#mode = mode;
		this.#file = registerFile(database);
		// WAL readers can keep independent snapshots; writable handles must not block each other's event loop.
		this.#queue = mode === "read-only" ? new OperationQueue() : (this.#file?.queue ?? new OperationQueue());
	}

	transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
		return this.#queue.runAsync(async () => {
			this.database.exec(this.#mode === "read-only" ? "BEGIN" : "BEGIN IMMEDIATE");
			const scope = { active: true };
			try {
				const result = await callback(new TransactionStatements(this.database, this.statements, scope));
				scope.active = false;
				this.database.exec("COMMIT");
				return result;
			} catch (error) {
				scope.active = false;
				try {
					this.database.exec("ROLLBACK");
				} catch (rollback) {
					throw new AggregateError([error, rollback], "SQLite transaction failed and rollback failed");
				}
				throw error;
			}
		});
	}

	close(): Promise<void> {
		return this.#queue.run(() => {
			if (this.#closed) return;
			this.#closed = true;
			this.statements.clear();
			try {
				// A suspended local reader cannot finish while a synchronous TRUNCATE checkpoint waits for it.
				if (this.#mode === "read-write" && (this.#file === undefined || this.#file.handles === 1))
					this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
			} finally {
				try {
					this.database.close();
				} finally {
					if (this.#file !== undefined && --this.#file.handles === 0) fileConnections.delete(this.#file.identity);
				}
			}
		});
	}
	protected runOperation<T>(operation: () => T): Promise<T> {
		return this.#queue.run(operation);
	}
}

async function enableWalMode(adapter: NodeSqliteDatabase, timeoutMs: number): Promise<void> {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		try {
			await adapter.exec("PRAGMA journal_mode = WAL");
			return;
		} catch (error) {
			if ((Number((error as { readonly errcode?: unknown }).errcode) & 0xff) !== 5 || performance.now() >= deadline) {
				throw error;
			}
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}
}

export async function openNodeSqliteDatabase(
	path: string,
	options: NodeSqliteDatabaseOptions = {},
): Promise<NodeSqliteDatabase> {
	const checkpoint = options.walAutoCheckpointPages ?? 1000;
	const timeout = options.busyTimeoutMs ?? 5000;
	if (!Number.isSafeInteger(checkpoint) || checkpoint < 0)
		throw new RangeError(`walAutoCheckpointPages must be a non-negative safe integer, got ${checkpoint}`);
	if (!Number.isSafeInteger(timeout) || timeout < 0)
		throw new RangeError(`busyTimeoutMs must be a non-negative safe integer, got ${timeout}`);
	const readOnly = options.mode === "read-only";
	if (!readOnly && path !== ":memory:") await mkdir(dirname(path), { recursive: true });
	const database = new DatabaseSync(connectionPath(path), readOnly ? { timeout, readOnly: true } : { timeout: 0 });
	let adapter: NodeSqliteDatabase | undefined;
	try {
		adapter = new NodeSqliteDatabase(database, readOnly ? "read-only" : "read-write");
		if (readOnly) return adapter;
		await enableWalMode(adapter, timeout);
		await adapter.exec(`PRAGMA busy_timeout = ${timeout}`);
		await adapter.exec("PRAGMA synchronous = NORMAL");
		await adapter.exec(`PRAGMA wal_autocheckpoint = ${checkpoint}`);
		return adapter;
	} catch (error) {
		try {
			if (adapter === undefined) database.close();
			else await adapter.close();
		} catch {}
		throw error;
	}
}

export interface NodeSqliteJournalBackendOptions
	extends NodeSqliteDatabaseOptions,
		Omit<SqliteJournalBackendOptions, "durableMarkers" | "readOnly"> {
	/**
	 * SQLite WAL synchronous mode.
	 * "FULL" (default) fsyncs every commit including "once" markers (durableMarkers: "fsync").
	 * "NORMAL" reduces fsync overhead on local dev but discloses durableMarkers: "os-cache".
	 */
	readonly synchronous?: "FULL" | "NORMAL";
}

export async function openNodeSqliteJournalBackend(
	path: string,
	options: NodeSqliteJournalBackendOptions = {},
): Promise<SqliteJournalBackend> {
	const { prefix, now, timers, synchronous = "FULL", ...dbOpts } = options;
	if (synchronous !== "FULL" && synchronous !== "NORMAL") {
		throw new RangeError(`Invalid SQLite synchronous mode: ${String(synchronous)}`);
	}
	const readOnly = dbOpts.mode === "read-only";
	const db = await openNodeSqliteDatabase(path, dbOpts);
	try {
		if (!readOnly) {
			await db.exec(`PRAGMA synchronous = ${synchronous}`);
		}
		return await SqliteJournalBackend.open(db, {
			...(prefix === undefined ? {} : { prefix }),
			...(now === undefined ? {} : { now }),
			...(timers === undefined ? {} : { timers }),
			durableMarkers: synchronous === "FULL" ? "fsync" : "os-cache",
			readOnly,
		});
	} catch (error) {
		try {
			await db.close();
		} catch {}
		throw error;
	}
}

export async function openNodeSqliteStore(
	path: string,
	options: NodeSqliteJournalBackendOptions = {},
): Promise<EventStore & { close(): Promise<void> }> {
	const backend = await openNodeSqliteJournalBackend(path, options);
	return Object.assign(backend.events, { close: () => backend.close() });
}
