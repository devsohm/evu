import {
	type AppendRange,
	type EvuEngine,
	createDirectEngine,
	createEngine,
	type EngineMiddleware,
	type EventStore,
	type JournalBackend,
	memoryEngine,
	memoryStore,
	type PostgresPool,
	type SetTimer,
	type StreamEventRecord,
	type StreamId,
} from "@evu/engine";
import type { TelemetryContext } from "@evu/telemetry";
import type { StorageTarget } from "./types.ts";

export interface ResolveStorageOptions {
	readonly engine?: EvuEngine;
	readonly storage?: StorageTarget;
	readonly pool?: PostgresPool;
	readonly durable?: boolean;
	readonly readOnly?: boolean;
	readonly defaultDurable?: boolean;
	readonly defaultIndexedDbName?: string;
	readonly multiNode?: boolean;
	readonly ownerId?: string;
	readonly leaseMs?: number;
	readonly leaseRenewMs?: number;
	readonly pollIntervalMs?: number;
	readonly middleware?: readonly EngineMiddleware[];
	readonly telemetry?: TelemetryContext;
	readonly setTimer?: SetTimer;
	readonly now?: () => number;
	readonly onDirectEventsAppended?: (streamId: StreamId, events: readonly StreamEventRecord[]) => void;
	readonly onJournalEventsAppended?: (streamId: StreamId, range: AppendRange) => void;
	readonly loadPostgresModule?: () => Promise<{
		readonly Pool?: new (opts: { readonly connectionString: string }) => PostgresPool;
	}>;
}

export interface ResolvedStorageEngine {
	readonly engine: EvuEngine;
	readonly durable: boolean;
	readonly externalEngine: boolean;
	readonly close: () => Promise<void>;
}

function isJournalBackend(value: StorageTarget): value is JournalBackend {
	return typeof value === "object" && value !== null && "commitStepOutcome" in value && "events" in value;
}

function isEventStore(value: StorageTarget): value is EventStore {
	return (
		typeof value === "object" &&
		value !== null &&
		"append" in value &&
		"createStream" in value &&
		!("commitStepOutcome" in value)
	);
}

export function readEnvString(name: string): string | undefined {
	const proc = (globalThis as { readonly process?: { readonly env?: Readonly<Record<string, string | undefined>> } })
		.process;
	return proc?.env?.[name];
}

export function parseEnvBoolean(value: string | undefined, fallback: boolean): boolean {
	if (value === undefined) return fallback;
	const normalized = value.trim().toLowerCase();
	if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
	if (normalized === "0" || normalized === "false" || normalized === "no") return false;
	return fallback;
}

async function openPostgresPoolFromUrl(
	connectionString: string,
	loader?: ResolveStorageOptions["loadPostgresModule"],
): Promise<PostgresPool> {
	const pgModule = "pg";
	const mod = await (loader
		? loader()
		: (import(pgModule) as Promise<{
				readonly Pool?: new (opts: { readonly connectionString: string }) => PostgresPool;
			}>)
	).catch(() => undefined);
	if (!mod?.Pool) {
		throw new Error('Opening a "postgres://" storage URL requires the "pg" package or an explicit `pool` option.');
	}
	return new mod.Pool({ connectionString });
}

export async function resolveStorageEngine(options: ResolveStorageOptions): Promise<ResolvedStorageEngine> {
	if (options.engine) {
		return {
			engine: options.engine,
			durable: options.durable ?? options.engine.capabilities.durable,
			externalEngine: true,
			close: async () => {},
		};
	}

	const defaultDurable = options.defaultDurable ?? false;
	const durable = options.durable ?? parseEnvBoolean(readEnvString("EVU_DURABLE"), defaultDurable);
	const storage: StorageTarget | undefined = options.storage ?? readEnvString("EVU_STORAGE");
	const journalOpts = {
		...(options.multiNode !== undefined ? { multiNode: options.multiNode } : {}),
		...(options.ownerId !== undefined ? { ownerId: options.ownerId } : {}),
		...(options.leaseMs !== undefined ? { leaseMs: options.leaseMs } : {}),
		...(options.leaseRenewMs !== undefined ? { leaseRenewMs: options.leaseRenewMs } : {}),
		...(options.pollIntervalMs !== undefined ? { pollIntervalMs: options.pollIntervalMs } : {}),
		...(options.middleware ? { middleware: options.middleware } : {}),
		...(options.telemetry ? { telemetry: options.telemetry } : {}),
		...(options.setTimer ? { setTimer: options.setTimer } : {}),
		...(options.now ? { now: options.now } : {}),
		...(options.onJournalEventsAppended ? { onEventsAppended: options.onJournalEventsAppended } : {}),
	};
	const directOpts = {
		...(options.now ? { now: options.now } : {}),
		...(options.middleware ? { middleware: options.middleware } : {}),
		...(options.telemetry ? { telemetry: options.telemetry } : {}),
		...(options.setTimer ? { setTimer: options.setTimer } : {}),
		...(options.onDirectEventsAppended ? { onEventsAppended: options.onDirectEventsAppended } : {}),
	};

	const finishBackend = async (
		target: JournalBackend,
		ownsBackend: boolean,
		defaultMultiNode = false,
	): Promise<ResolvedStorageEngine> => {
		if (durable) {
			try {
				const engine = await createEngine(target, {
					...journalOpts,
					...(options.multiNode === undefined && defaultMultiNode ? { multiNode: true } : {}),
					closeBackendOnClose: ownsBackend,
				});
				return {
					engine,
					durable: true,
					externalEngine: false,
					close: async () => {
						await engine.close?.();
					},
				};
			} catch (error) {
				if (ownsBackend) await target.close?.();
				throw error;
			}
		}
		const direct = createDirectEngine(target.events, directOpts);
		return {
			engine: direct,
			durable: false,
			externalEngine: false,
			close: async () => {
				try {
					await direct.close?.();
				} finally {
					if (ownsBackend) await target.close?.();
				}
			},
		};
	};

	if (options.pool) {
		const pool = options.pool;
		const nonOwningPool: PostgresPool = {
			query: (text, params) => pool.query(text, params),
			connect: () => pool.connect(),
		};
		const { postgresBackend } = await import("@evu/engine/postgres");
		const backend = await postgresBackend(nonOwningPool, {
			...(options.now ? { now: options.now } : {}),
			...(options.readOnly ? { readOnly: true } : {}),
		});
		return finishBackend(backend, true, true);
	}

	if (!storage || storage === ":memory:") {
		if (durable) {
			const engine = await memoryEngine(journalOpts);
			return {
				engine,
				durable: true,
				externalEngine: false,
				close: async () => {
					await engine.close?.();
				},
			};
		}
		const direct = createDirectEngine(memoryStore({ now: options.now }), directOpts);
		return {
			engine: direct,
			durable: false,
			externalEngine: false,
			close: async () => {
				await direct.close?.();
			},
		};
	}

	if (isEventStore(storage)) {
		if (durable) {
			throw new Error("Durable mode requires a JournalBackend, EvuEngine, or storage path/URL, not a bare EventStore.");
		}
		const direct = createDirectEngine(storage, directOpts);
		return {
			engine: direct,
			durable: false,
			externalEngine: false,
			close: async () => {
				await direct.close?.();
			},
		};
	}

	if (isJournalBackend(storage)) {
		return finishBackend(storage, false);
	}

	let backend: JournalBackend;
	let defaultMultiNode = false;
	if (storage.startsWith("postgres://") || storage.startsWith("postgresql://")) {
		defaultMultiNode = true;
		const ownedPool = await openPostgresPoolFromUrl(storage, options.loadPostgresModule);
		try {
			const { postgresBackend } = await import("@evu/engine/postgres");
			backend = await postgresBackend(ownedPool, {
				...(options.now ? { now: options.now } : {}),
				...(options.readOnly ? { readOnly: true } : {}),
			});
		} catch (error) {
			await ownedPool.end?.();
			throw error;
		}
	} else if (storage.startsWith("indexeddb://")) {
		const { indexedDbBackend } = await import("@evu/engine/indexeddb");
		backend = await indexedDbBackend(storage.slice("indexeddb://".length) || (options.defaultIndexedDbName ?? "ark"), {
			...(options.now ? { now: options.now } : {}),
			...(options.readOnly ? { readOnly: true } : {}),
		});
	} else if (storage.endsWith(".sqlite") || storage.endsWith(".db") || storage.endsWith(".sqlite3")) {
		const { openNodeSqliteJournalBackend } = await import("@evu/engine/sqlite/node");
		backend = await openNodeSqliteJournalBackend(storage, {
			...(options.now ? { now: options.now } : {}),
			...(options.readOnly ? { mode: "read-only" } : {}),
		});
	} else {
		const { openNodeJsonlJournalBackend } = await import("@evu/engine/jsonl/node");
		backend = await openNodeJsonlJournalBackend(storage, {
			...(options.now ? { now: options.now } : {}),
			...(options.readOnly ? { readOnly: true } : {}),
		});
	}

	return finishBackend(backend, true, defaultMultiNode);
}
