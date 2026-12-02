import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach } from "vitest";
import type { PostgresClient, PostgresPool, PostgresQueryResult } from "../../src/stores/postgres/store.ts";
import type { DurableObjectSqliteStorage } from "../../src/stores/sqlite/cloudflare.ts";

export function useTempDir(): {
	readonly makeTempDir: (prefix: string) => Promise<string>;
	readonly tempDirs: string[];
} {
	const tempDirs: string[] = [];
	afterEach(async () => {
		while (tempDirs.length > 0) {
			await rm(tempDirs.pop()!, { recursive: true, force: true });
		}
	});
	const makeTempDir = async (prefix: string): Promise<string> => {
		const dir = await mkdtemp(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	};
	return { makeTempDir, tempDirs };
}

export function createFakeIndexedDb(options: { failCompact?: "error" | "abort" } = {}) {
	const dbs = new Map<string, Map<string, { id: number; value: unknown }[]>>();
	let nextAuto = 1;
	const makeReq = <T>(exec: () => T) => {
		const req: Record<string, unknown> = { result: undefined, error: null, onsuccess: null, onerror: null };
		queueMicrotask(() => {
			try {
				req.result = exec();
				(req.onsuccess as (() => void) | null)?.();
			} catch (err) {
				req.error = err;
				(req.onerror as (() => void) | null)?.();
			}
		});
		return req;
	};
	return {
		open(name: string) {
			const req: Record<string, unknown> = {
				result: undefined,
				error: null,
				onupgradeneeded: null,
				onsuccess: null,
				onerror: null,
			};
			queueMicrotask(() => {
				let stores = dbs.get(name);
				const isNew = !stores;
				if (!stores) {
					stores = new Map();
					dbs.set(name, stores);
				}
				const db = {
					objectStoreNames: {
						contains: (s: string) => stores!.has(s),
					},
					createObjectStore: (s: string) => {
						stores!.set(s, []);
					},
					transaction: (s: string, mode: string) => {
						let cleared = false;
						const tx: Record<string, unknown> = {
							error: null,
							oncomplete: null,
							onerror: null,
							onabort: null,
							objectStore: () => ({
								getAll: () => makeReq(() => (stores!.get(s) ?? []).map((r) => r.value)),
								add: (value: unknown) =>
									makeReq(() => {
										const arr = stores!.get(s)!;
										arr.push({ id: nextAuto++, value });
										return nextAuto - 1;
									}),
								clear: () => {
									cleared = true;
									return makeReq(() => {
										stores!.set(s, []);
									});
								},
							}),
						};
						if (mode === "readwrite") {
							queueMicrotask(() => {
								queueMicrotask(() => {
									if (cleared && options.failCompact === "error") {
										tx.error = new Error("idb_compact_err");
										(tx.onerror as (() => void) | null)?.();
									} else if (cleared && options.failCompact === "abort") {
										tx.error = null;
										(tx.onabort as (() => void) | null)?.();
									} else {
										(tx.oncomplete as (() => void) | null)?.();
									}
								});
							});
						}
						return tx;
					},
					close() {},
				};
				req.result = db;
				if (isNew) (req.onupgradeneeded as (() => void) | null)?.();
				(req.onsuccess as (() => void) | null)?.();
			});
			return req;
		},
	} as unknown as IDBFactory;
}

export function createPgTestPool(options: { now?: () => number } = {}): {
	pool: PostgresPool;
	sqlLog: string[];
	setFailRollback: (v: boolean) => void;
	closeRaw: () => void;
} {
	const raw = new DatabaseSync(":memory:");
	const sqlLog: string[] = [];
	let failRollback = false;
	let inTx = false;
	let queue = Promise.resolve();

	function runSql<Row>(text: string, params: readonly unknown[] = []): PostgresQueryResult<Row> {
		sqlLog.push(text.trim());
		const trimmed = text.trim();
		if (/^BEGIN\b/i.test(trimmed)) {
			raw.exec("BEGIN");
			inTx = true;
			return { rows: [] };
		}
		if (/^COMMIT\b/i.test(trimmed)) {
			raw.exec("COMMIT");
			inTx = false;
			return { rows: [] };
		}
		if (/^ROLLBACK\b/i.test(trimmed)) {
			if (inTx) {
				raw.exec("ROLLBACK");
				inTx = false;
			}
			if (failRollback) throw new Error("rollback failed");
			return { rows: [] };
		}
		if (/EXTRACT\s*\(\s*EPOCH\s+FROM\s+now\(\)\s*\)/i.test(trimmed)) {
			const ms = options.now ? options.now() : Date.now();
			return { rows: [{ now_ms: ms } as Row] };
		}
		if (/pg_advisory_xact_lock/i.test(trimmed)) {
			return { rows: [] };
		}
		const addColMatch = /^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+(.+)$/i.exec(trimmed);
		if (addColMatch) {
			const [, tbl, col, typeDef] = addColMatch;
			const cols = raw.prepare(`PRAGMA table_info(${tbl})`).all() as { name: string }[];
			if (!cols.some((c) => c.name === col)) {
				raw.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${typeDef}`);
			}
			return { rows: [], rowCount: 0 };
		}
		const sqliteSql = trimmed
			.replace(/\s+FOR\s+UPDATE\s+SKIP\s+LOCKED/gi, "")
			.replace(/\s+FOR\s+UPDATE/gi, "")
			.replace(/\s+FOR\s+SHARE/gi, "")
			.replace(/\s+COLLATE\s+"C"/gi, "")
			.replace(/\$(\d+)/g, "?$1");
		const stmt = raw.prepare(sqliteSql);
		const bindings = Object.fromEntries((params as never[]).map((value, index) => [`?${index + 1}`, value]));
		const returnsRows = /^\s*(SELECT|WITH)\b/i.test(sqliteSql) || /\bRETURNING\b/i.test(sqliteSql);
		if (returnsRows) {
			const rows = stmt.all(bindings) as Row[];
			return { rows, rowCount: rows.length };
		}
		const info = stmt.run(bindings);
		return { rows: [], rowCount: Number(info.changes) };
	}

	const pool: PostgresPool = {
		async query<Row = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
			return runSql<Row>(text, params);
		},
		async connect(): Promise<PostgresClient> {
			let releaseLock!: () => void;
			const prev = queue;
			queue = new Promise<void>((r) => {
				releaseLock = r;
			});
			await prev;
			return {
				async query<Row = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
					return runSql<Row>(text, params);
				},
				release() {
					releaseLock();
				},
			};
		},
		async end() {},
	};

	return {
		pool,
		sqlLog,
		setFailRollback(v) {
			failRollback = v;
		},
		closeRaw() {
			raw.close();
		},
	};
}

export function createMockDurableObjectStorage(): { storage: DurableObjectSqliteStorage; close: () => void } {
	const raw = new DatabaseSync(":memory:");
	const storage: DurableObjectSqliteStorage = {
		sql: {
			exec(query, ...bindings) {
				const trimmed = query.trim();
				if (trimmed.includes(";") && bindings.length === 0) {
					raw.exec(query);
					return { next: () => ({ done: true as const }), toArray: () => [] };
				}
				const stmt = raw.prepare(query);
				const isQuery = /^\s*(SELECT|PRAGMA|WITH)\b/i.test(trimmed);
				const rows = isQuery
					? (stmt.all(...(bindings as never[])) as Record<string, never>[])
					: (stmt.run(...(bindings as never[])), []);
				let idx = 0;
				return {
					next() {
						if (idx < rows.length) return { done: false as const, value: rows[idx++]! };
						return { done: true as const };
					},
					toArray: () => rows,
				};
			},
		},
		async transaction<T>(closure: () => Promise<T>): Promise<T> {
			raw.exec("BEGIN");
			try {
				const out = await closure();
				raw.exec("COMMIT");
				return out;
			} catch (err) {
				raw.exec("ROLLBACK");
				throw err;
			}
		},
	};
	return { storage, close: () => raw.close() };
}
