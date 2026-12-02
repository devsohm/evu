import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createModels, fauxProvider } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import { asRunId, asStreamId, type StepContext } from "@evu/engine";
import type { PostgresClient, PostgresPool, PostgresQueryResult } from "@evu/engine/postgres";
import { afterEach } from "vitest";

export function useTempDir(): { readonly makeTempDir: (prefix: string) => Promise<string> } {
	const tempDirs: string[] = [];
	afterEach(async () => {
		while (tempDirs.length > 0) {
			await rm(tempDirs.pop()!, { recursive: true, force: true });
		}
		delete process.env.EVU_STORAGE;
		delete process.env.EVU_DURABLE;
	});
	return {
		async makeTempDir(prefix: string): Promise<string> {
			const dir = await mkdtemp(path.join(tmpdir(), prefix));
			tempDirs.push(dir);
			return dir;
		},
	};
}

export function setupModels(
	arg:
		| number
		| {
				maxTokens?: number;
				contextWindow?: number;
				deferred?: { pendingFetches: number; pollAfterMs?: number };
		  } = {},
) {
	const opts = typeof arg === "number" ? { contextWindow: arg } : arg;
	const models = createModels();
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{
				id: "faux-1",
				contextWindow: opts.contextWindow ?? 4000,
				maxTokens: opts.maxTokens ?? 500,
				input: ["text", "image"],
			},
			{
				id: "faux-2",
				contextWindow: opts.contextWindow ?? 4000,
				maxTokens: opts.maxTokens ?? 500,
				input: ["text", "image"],
			},
		],
		...(opts.deferred ? { deferred: opts.deferred } : {}),
	});
	models.setProvider(faux.provider);
	return {
		models,
		faux,
		modelRef: { provider: "faux", modelId: "faux-1" },
		model2Ref: { provider: "faux", modelId: "faux-2" },
	};
}

export function setupTurnModels(options: Parameters<typeof fauxProvider>[0] = {}) {
	const models = createModels();
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{ id: "faux-1", contextWindow: 4000, maxTokens: 1000, input: ["text", "image"] },
			{ id: "faux-2", contextWindow: 4000, maxTokens: 1000, input: ["text", "image"] },
		],
		...options,
	});
	models.setProvider(faux.provider);
	return {
		models,
		faux,
		modelRef: { provider: "faux", modelId: "faux-1" },
		model2Ref: { provider: "faux", modelId: "faux-2" },
	};
}

export function setupImageModels() {
	const models = createModels();
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{
				id: "faux-1",
				contextWindow: 16_000,
				maxTokens: 2000,
				input: ["text", "image"],
				inputLimits: { images: { resize: { maxWidth: 4, maxHeight: 4, maxBytes: 100_000 } } },
			},
			{
				id: "faux-2",
				contextWindow: 16_000,
				maxTokens: 2000,
				input: ["text", "image"],
			},
		],
	});
	models.setProvider(faux.provider);
	return {
		models,
		faux,
		modelRef: { provider: "faux", modelId: "faux-1" },
		model2Ref: { provider: "faux", modelId: "faux-2" },
	};
}

export function setupFaux(opts: Parameters<typeof fauxProvider>[0] = {}) {
	const faux = fauxProvider(opts);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	return { faux, models, model, modelRef: { provider: model.provider, modelId: model.id } };
}

export function makeFakePgPoolClass(): new (opts: {
	readonly connectionString: string;
}) => PostgresPool & {
	readonly db: DatabaseSync;
	readonly opts: { readonly connectionString: string };
} {
	return class FakePool implements PostgresPool {
		readonly db = new DatabaseSync(":memory:");
		#closed = false;
		#lock: Promise<void> = Promise.resolve();
		readonly opts: { readonly connectionString: string };
		constructor(opts: { readonly connectionString: string }) {
			this.opts = opts;
		}
		async #acquire() {
			let release!: () => void;
			const next = new Promise<void>((r) => {
				release = r;
			});
			const prev = this.#lock;
			this.#lock = prev.then(() => next);
			await prev;
			return release;
		}
		#runSql<Row>(text: string, params: readonly unknown[] = []): PostgresQueryResult<Row> {
			const sql = text
				.replace(/BIGSERIAL PRIMARY KEY/gi, "INTEGER PRIMARY KEY AUTOINCREMENT")
				.replace(/BIGINT/gi, "INTEGER")
				.replace(/DOUBLE PRECISION/gi, "REAL")
				.replace(/JSONB/gi, "TEXT")
				.replace(/TIMESTAMPTZ/gi, "TEXT")
				.replace(/\s+FOR\s+UPDATE\s+SKIP\s+LOCKED/gi, "")
				.replace(/\s+FOR\s+UPDATE/gi, "")
				.replace(/\s+FOR\s+SHARE/gi, "")
				.replace(/\s+COLLATE\s+"C"/gi, "")
				.replace(/BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY/gi, "BEGIN")
				.replace(/\$(\d+)/g, "?$1");
			const trimmed = sql.trim();
			if (/pg_advisory_xact_lock/i.test(trimmed)) {
				return { rows: [], rowCount: 0 };
			}
			if (/EXTRACT\s*\(\s*EPOCH\s+FROM\s+now\(\)\s*\)/i.test(trimmed)) {
				return { rows: [{ now_ms: Date.now() } as Row], rowCount: 1 };
			}
			const addColMatch = /^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+IF\s+NOT\s+EXISTS\s+(\w+)\s+(.+)$/i.exec(trimmed);
			if (addColMatch) {
				const [, tbl, col, typeDef] = addColMatch;
				const cols = this.db.prepare(`PRAGMA table_info(${tbl})`).all() as { name: string }[];
				if (!cols.some((c) => c.name === col)) {
					this.db.exec(`ALTER TABLE ${tbl} ADD COLUMN ${col} ${typeDef}`);
				}
				return { rows: [], rowCount: 0 };
			}
			if (/^(BEGIN|COMMIT|ROLLBACK|CREATE|DROP)/i.test(trimmed)) {
				this.db.exec(trimmed);
				return { rows: [], rowCount: 0 };
			}
			const bindings = Object.fromEntries(
				params.map((p, index) => [
					`?${index + 1}`,
					p === undefined ? null : typeof p === "boolean" ? (p ? 1 : 0) : (p as never),
				]),
			);
			const stmt = this.db.prepare(trimmed);
			if (/^\s*(SELECT|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)) {
				const rows = stmt.all(bindings) as unknown as Row[];
				return { rows, rowCount: rows.length };
			}
			const info = stmt.run(bindings);
			return { rows: [], rowCount: Number(info.changes) };
		}
		async query<Row = Record<string, unknown>>(text: string, params?: readonly unknown[]) {
			const rel = await this.#acquire();
			try {
				return this.#runSql<Row>(text, params);
			} finally {
				rel();
			}
		}
		async connect(): Promise<PostgresClient> {
			const rel = await this.#acquire();
			let done = false;
			return {
				query: async <Row = Record<string, unknown>>(t: string, p?: readonly unknown[]) => this.#runSql<Row>(t, p),
				release() {
					if (!done) {
						done = true;
						rel();
					}
				},
			};
		}
		async end() {
			if (!this.#closed) {
				this.#closed = true;
				this.db.close();
			}
		}
	};
}

export function makeFakePostgresPool(): { readonly pool: PostgresPool; close: () => Promise<void> } {
	const PoolClass = makeFakePgPoolClass();
	const pool = new PoolClass({ connectionString: "postgres://fake" });
	return { pool, close: async () => pool.end?.() };
}

export function makeFakeStepCtx(
	overrides: {
		signal?: AbortSignal;
		step?: (key: string, fn: (signal: AbortSignal) => Promise<JsonValue>) => Promise<unknown>;
		sleep?: (key: string, ms: number) => Promise<void>;
		spawnChild?: StepContext["spawnChild"];
		waitForSignal?: (key: string, name: string, timeoutMs?: number) => Promise<unknown>;
		gate?: (key: string, fn: (signal: AbortSignal) => Promise<unknown>) => Promise<unknown>;
		patched?: (id: string) => boolean;
	} = {},
): StepContext {
	const ac = new AbortController();
	const signal = overrides.signal ?? ac.signal;
	const ctx = {
		runId: asRunId("run-reg"),
		streamId: asStreamId("stream-reg"),
		pinned: {},
		signal,
		async step<T extends JsonValue>(key: string, _policy: unknown, fn: (sig: AbortSignal) => Promise<T>) {
			if (overrides.step) {
				const custom = await overrides.step(key, fn as (sig: AbortSignal) => Promise<JsonValue>);
				if (custom !== undefined) return custom;
			}
			const value = await fn(signal);
			return { status: "completed", value, startedAt: 1, completedAt: 2, replayed: false };
		},
		async scope<R>(_name: string, fn: (nested: StepContext) => Promise<R>) {
			return fn(ctx as unknown as StepContext);
		},
		async all<R>(branches: readonly (() => Promise<R>)[]) {
			return Promise.all(branches.map((b) => b()));
		},
		async sleep(key: string, ms: number) {
			if (overrides.sleep) return overrides.sleep(key, ms);
		},
		async sleepUntil() {},
		async waitForSignal(key: string, name: string, timeoutMs?: number) {
			if (overrides.waitForSignal) return overrides.waitForSignal(key as never, name, timeoutMs);
			return { status: "timed_out" };
		},
		async gate(key: string, fn: (sig: AbortSignal) => Promise<unknown>) {
			if (overrides.gate) return overrides.gate(key as never, fn as never);
			return fn(signal);
		},
		async spawnChild(key: string, handler: string, input: JsonValue, opts?: Record<string, unknown>) {
			if (overrides.spawnChild) return overrides.spawnChild(key as never, handler, input, opts as never);
			return {
				runId: asRunId(`child:${key}`),
				async join() {
					return { status: "completed", value: { compacted: true } };
				},
				async cancel() {},
			};
		},
		async waitChildren() {
			return { status: "settled", ended: [] };
		},
		patched(id: string) {
			return overrides.patched ? overrides.patched(id) : true;
		},
		async now() {
			return 1_000;
		},
		async uuid() {
			return "uuid-reg";
		},
		async randomSeed() {
			return 42;
		},
	} as unknown as StepContext;
	return ctx;
}
