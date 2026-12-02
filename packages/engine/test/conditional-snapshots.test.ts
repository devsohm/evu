import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	assertValidEffectsForPolicy,
	createDirectEngine,
	createEffectsOutbox,
	createEngine,
	createMemoryOutboxStore,
	memoryStore,
	MemoryJournalBackend,
	type CommitEffect,
	type EvuEngine,
	type JournalBackend,
} from "../src/index.ts";
import { indexedDbBackend } from "../src/stores/indexeddb.ts";
import { openNodeJsonlJournalBackend } from "../src/stores/jsonl/node.ts";
import { postgresBackend } from "../src/stores/postgres/store.ts";
import { openNodeSqliteJournalBackend, openNodeSqliteStore } from "../src/stores/sqlite/node.ts";
import { createPgTestPool, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();
const stream = asStreamId("conditional-snapshot");
const runId = asRunId("conditional-run");
const marker = { kind: "record.cas", namespace: "test", key: "guard", expectedVersion: null, value: true } as const;
const appended = {
	kind: "append",
	streamId: stream,
	events: [{ type: "test", schemaVersion: 1, payload: null }],
} as const;
const snapshot = { kind: "snapshot", streamId: stream, snapshotKind: "config", value: { after: true } } as const;
const guarded = { ...snapshot, expectedSnapshot: null };
const start = (engine: EvuEngine) =>
	engine.execution.startRun({
		streamId: stream,
		runId,
		requestId: asRequestId("request"),
		handler: "test",
		startSeq: 0,
		pinned: {},
		input: {},
	});

const journals = {
	Memory: async () => ({ backend: new MemoryJournalBackend() }),
	SQLite: async () => ({ backend: await openNodeSqliteJournalBackend(":memory:") }),
	PostgreSQL: async () => {
		const { pool, closeRaw } = createPgTestPool();
		return { backend: await postgresBackend(pool), close: closeRaw };
	},
	JSONL: async () => ({ backend: await openNodeJsonlJournalBackend(await makeTempDir("evu-snapshot-fencing-")) }),
	IndexedDB: async () => ({ backend: await indexedDbBackend("snapshot-fencing", { indexedDB: new IDBFactory() }) }),
} satisfies Record<string, () => Promise<{ backend: JournalBackend; close?: () => void }>>;

describe("snapshot effect preconditions", () => {
	it.each(Object.entries(journals))("%s checks before committing other effects", async (_name, open) => {
		const { backend, close } = (await open()) as { backend: JournalBackend; close?: () => void };
		const engine = await createEngine(backend, { closeBackendOnClose: true });
		try {
			expect(engine.capabilities.supportsConditionalSnapshots).toBe(true);
			const parent = asStreamId("conditional-parent");
			const prior = { first: 1, second: 2 };
			await backend.events.createStream(parent);
			await backend.events.putSnapshot(parent, "config", 0, prior);
			await backend.events.createStream(stream, { fork: { parentId: parent, forkSeq: 0 } });
			if (backend.events.tryWriteStreamSnapshot) {
				await backend.events.putSnapshot(parent, "standalone", 0, prior);
				expect(
					await backend.events.tryWriteStreamSnapshot(stream, {
						kind: "standalone",
						expectedStream: true,
						expectedSnapshot: { seq: 0, value: prior },
						value: { child: true },
					}),
				).toBe(true);
				expect(await backend.events.getSnapshot(stream, "standalone")).toEqual({ seq: 0, value: { child: true } });
			}
			engine.execution.registerHandler({
				name: "test",
				version: 1,
				async run(ctx) {
					await expect(
						ctx.step(asStepKey("conflict"), "safe", async () => null, {
							kind: "custom",
							commit: () => [marker, appended, guarded],
						}),
					).rejects.toMatchObject({ name: "PreconditionFailedError" });
					expect(await backend.events.getRecord("test", "guard")).toBeUndefined();
					expect(await backend.events.read(stream)).toEqual([]);
					expect(await backend.events.getSnapshot(stream, "config")).toEqual({ seq: 0, value: prior });
					await ctx.step(asStepKey("matching"), "safe", async () => null, {
						kind: "custom",
						commit: () => [
							marker,
							appended,
							{ ...snapshot, expectedSnapshot: { seq: 0, value: { second: 2, first: 1 } } },
							{ ...guarded, snapshotKind: "previously-absent" },
							{ ...snapshot, snapshotKind: "legacy" },
						],
					});
					return true;
				},
			});
			await engine.execution.resume();
			await start(engine);
			expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: true });
			expect(await backend.events.getRecord("test", "guard")).toMatchObject({ version: 1, value: true });
			expect(await backend.events.read(stream)).toHaveLength(1);
			for (const name of ["config", "previously-absent", "legacy"]) {
				expect(await backend.events.getSnapshot(stream, name)).toEqual({ seq: 1, value: { after: true } });
			}
		} finally {
			await engine.close?.();
			close?.();
		}
	});

	it("rejects guarded effects before recording work in an external outbox or a once step", async () => {
		const store = createMemoryOutboxStore();
		const events = memoryStore();
		const outbox = createEffectsOutbox({ store, events });
		expect(() => assertValidEffectsForPolicy("once", [guarded])).toThrow(/once.*snapshot preconditions/);
		await expect(
			outbox.recordAndApply(runId, stream, asStepKey("guarded"), 0, [marker, appended, guarded]),
		).rejects.toThrow(/External outbox cannot replay guarded snapshots safely/);
		expect(await store.listPendingSteps(runId)).toEqual([]);
		expect(await events.getRecord("test", "guard")).toBeUndefined();
		expect(await events.getStream(stream)).toBeUndefined();
	});

	it.each(["no atomic store", "multiple effects", "explicit seq"] as const)(
		"rejects unsupported guarded effects before direct execution writes anything (%s)",
		async (unsupported) => {
			const sqlite = unsupported === "no atomic store" ? undefined : await openNodeSqliteStore(":memory:");
			const events = sqlite ?? memoryStore();
			const engine = createDirectEngine(events);
			try {
				expect(engine.capabilities.supportsConditionalSnapshots).toBe(sqlite !== undefined);
				const effects: readonly CommitEffect[] =
					unsupported === "multiple effects"
						? [marker, appended, guarded]
						: [{ ...guarded, ...(unsupported === "explicit seq" ? { seq: 0 } : {}) }];
				engine.execution.registerHandler({
					name: "test",
					version: 1,
					async run(ctx) {
						await ctx.step(asStepKey("guarded"), "safe", async () => null, {
							kind: "custom",
							commit: () => effects,
						});
						return true;
					},
				});
				await start(engine);
				expect(await engine.execution.waitForRun(runId)).toMatchObject({
					status: "failed",
					error: { name: "InvalidCommitEffectError" },
				});
				expect(await events.getRecord("test", "guard")).toBeUndefined();
				expect(await events.read(stream)).toEqual([]);
				expect(await events.getSnapshot(stream, "config")).toBeUndefined();
			} finally {
				await engine.close?.();
				await sqlite?.close();
			}
		},
	);

	it("direct execution atomically creates a standalone missing snapshot when absence matches", async () => {
		const events = await openNodeSqliteStore(":memory:");
		const engine = createDirectEngine(events);
		const target = asStreamId("other-stream");
		try {
			engine.execution.registerHandler({
				name: "test",
				version: 1,
				async run(ctx) {
					await ctx.step(asStepKey("guarded"), "safe", async () => null, {
						kind: "custom",
						commit: () => [{ ...guarded, streamId: target }],
					});
					return true;
				},
			});
			await start(engine);
			expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: true });
			expect(await events.getSnapshot(target, "config")).toEqual({ seq: 0, value: { after: true } });
		} finally {
			await engine.close?.();
			await events.close();
		}
	});
});
