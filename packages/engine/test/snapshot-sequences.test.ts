import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import { asStreamId, type EventStore, memoryStore } from "../src/index.ts";
import { indexedDbBackend, indexedDbStore } from "../src/stores/indexeddb.ts";
import { openNodeJsonlJournalBackend, openNodeJsonlReader, openNodeJsonlStore } from "../src/stores/jsonl/node.ts";
import { postgresStore } from "../src/stores/postgres/store.ts";
import { openDurableObjectSqliteStore } from "../src/stores/sqlite/cloudflare.ts";
import { sqliteStore } from "../src/stores/sqlite/index.ts";
import { openNodeSqliteDatabase, openNodeSqliteStore } from "../src/stores/sqlite/node.ts";
import { createMockDurableObjectStorage, createPgTestPool, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();
const streamId = asStreamId("hydrated");
const legacyFrames = [1, 2].map((value) => ({
	op: "putSnapshot",
	streamId,
	kind: "state",
	seq: 7,
	value,
	now: 1000,
}));

it("preserves legacy future snapshots across JSONL hydration, compaction, and reader reopen", async () => {
	const directory = await makeTempDir("evu-snapshot-jsonl-");
	await writeFile(
		join(directory, "main.jsonl"),
		legacyFrames.map((frame) => `${JSON.stringify({ v: 1, ok: true, frame })}\n`).join(""),
	);
	let backend = await openNodeJsonlJournalBackend(directory);
	try {
		expect((await backend.events.getStream(streamId))?.nextSeq).toBe(1);
		expect(await backend.events.getSnapshot(streamId, "state")).toEqual({ seq: 7, value: 2 });
		expect(await backend.events.getSnapshot(streamId, "state", 6)).toBeUndefined();
		await backend.compact();
		await backend.close();
		const reader = await openNodeJsonlReader(directory);
		try {
			expect((await reader.getStream(streamId))?.nextSeq).toBe(1);
			expect(await reader.getSnapshot(streamId, "state")).toEqual({ seq: 7, value: 2 });
		} finally {
			await reader.close();
		}
		backend = await openNodeJsonlJournalBackend(directory);
		expect(await backend.events.append(streamId, [{ type: "new", payload: 1, schemaVersion: 1 }])).toMatchObject({
			firstSeq: 1,
			lastSeq: 1,
		});
		expect(await backend.events.getSnapshot(streamId, "state")).toEqual({ seq: 7, value: 2 });
	} finally {
		await backend.close();
	}
});

it("preserves legacy future snapshots across IndexedDB hydration, compaction, and reopen", async () => {
	const factory = new IDBFactory();
	const name = "legacy-snapshot-sequences";
	const database = await new Promise<IDBDatabase>((resolve, reject) => {
		const request = factory.open(name, 1);
		request.onupgradeneeded = () => {
			request.result.createObjectStore("ark_frames", { keyPath: "seq", autoIncrement: true });
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	try {
		await new Promise<void>((resolve, reject) => {
			const transaction = database.transaction("ark_frames", "readwrite");
			for (const frame of legacyFrames) transaction.objectStore("ark_frames").add({ frame });
			transaction.oncomplete = () => resolve();
			transaction.onabort = () => reject(transaction.error);
		});
	} finally {
		database.close();
	}
	let backend = await indexedDbBackend(name, { indexedDB: factory });
	try {
		expect((await backend.events.getStream(streamId))?.nextSeq).toBe(1);
		expect(await backend.events.getSnapshot(streamId, "state")).toEqual({ seq: 7, value: 2 });
		expect(await backend.events.getSnapshot(streamId, "state", 6)).toBeUndefined();
		await backend.compact();
		await backend.close();
		backend = await indexedDbBackend(name, { indexedDB: factory });
		expect((await backend.events.getStream(streamId))?.nextSeq).toBe(1);
		expect(await backend.events.getSnapshot(streamId, "state")).toEqual({ seq: 7, value: 2 });
		expect(await backend.events.append(streamId, [{ type: "new", payload: 1, schemaVersion: 1 }])).toMatchObject({
			firstSeq: 1,
			lastSeq: 1,
		});
	} finally {
		await backend.close();
	}
});

type SnapshotTestStore = EventStore & { close?: () => void | Promise<void> };
const transactionalSnapshotStores = {
	"Node SQLite": () => openNodeSqliteStore(":memory:"),
	"Durable Object SQLite fixture": async () => {
		const { storage, close } = createMockDurableObjectStorage();
		return Object.assign(await openDurableObjectSqliteStore(storage), { close });
	},
	"PostgreSQL fixture": async () => {
		const { pool, closeRaw } = createPgTestPool();
		return Object.assign(await postgresStore(pool), { close: closeRaw });
	},
} satisfies Record<string, () => Promise<SnapshotTestStore>>;
const snapshotStores = {
	Memory: async () => memoryStore(),
	...transactionalSnapshotStores,
	JSONL: async () => openNodeJsonlStore(await makeTempDir("evu-snapshot-write-")),
	"IndexedDB fixture": () => indexedDbStore("snapshot-write", { indexedDB: new IDBFactory() }),
} satisfies Record<string, () => Promise<SnapshotTestStore>>;

it.each(Object.entries(snapshotStores))(
	"%s rejects invalid snapshot writes without changing streams",
	async (_name, open) => {
		const store: SnapshotTestStore = await open();
		try {
			const missing = asStreamId("missing-snapshot");
			const existing = asStreamId("existing-snapshot");
			const previous = { seq: 1, value: { result: 7 } };
			const invalid = { result: NaN };
			const valid = { result: 42 };
			await store.putSnapshot(existing, "state", previous.seq, previous.value);
			const existingStream = await store.getStream(existing);

			await expect(store.putSnapshot(missing, "state", 1, invalid)).rejects.toThrow("non-finite");
			expect(await store.getStream(missing)).toBeUndefined();
			expect(await store.getSnapshot(missing, "state")).toBeUndefined();

			await expect(store.putSnapshot(existing, "state", previous.seq, invalid)).rejects.toThrow("non-finite");
			expect(await store.getStream(existing)).toEqual(existingStream);
			expect(await store.getSnapshot(existing, "state")).toEqual(previous);

			for (const id of [missing, existing]) {
				await store.putSnapshot(id, "state", 1, valid);
				expect(await store.getSnapshot(id, "state")).toEqual({ seq: 1, value: valid });
			}
		} finally {
			await store.close?.();
		}
	},
);

it.each(Object.entries(transactionalSnapshotStores))(
	"%s rejects invalid compare-and-write snapshots before creating a stream",
	async (_name, open) => {
		const store = await open();
		try {
			const id = asStreamId("compare-snapshot");
			const proposal = { kind: "state", expectedStream: false, create: {} };
			await expect(store.tryWriteStreamSnapshot!(id, { ...proposal, value: { result: NaN } })).rejects.toThrow(
				"non-finite",
			);
			expect(await store.getStream(id)).toBeUndefined();
			const value = { result: 42 };
			expect(await store.tryWriteStreamSnapshot!(id, { ...proposal, value })).toBe(true);
			expect(await store.getSnapshot(id, "state")).toEqual({ seq: 0, value });
		} finally {
			await store.close();
		}
	},
);

it("generic SQLite store rolls back stream creation when the initial snapshot insert fails", async () => {
	const database = await openNodeSqliteDatabase(":memory:");
	const store = await sqliteStore(database);
	try {
		const write = store.tryWriteStreamSnapshot;
		expect(write).toBeTypeOf("function");
		const id = asStreamId("generic-sqlite-snapshot");
		const value = { ready: true };
		const proposal = { kind: "state", expectedStream: false, create: {}, value };
		await database.exec(
			"CREATE TRIGGER reject_snapshot BEFORE INSERT ON ark_snapshots BEGIN SELECT RAISE(ABORT, 'fixture snapshot failure'); END;",
		);
		await expect(write!(id, proposal)).rejects.toThrow("fixture snapshot failure");
		expect(await store.getStream(id)).toBeUndefined();

		await database.exec("DROP TRIGGER reject_snapshot");
		expect(await write!(id, proposal)).toBe(true);
		expect(await store.getSnapshot(id, "state")).toEqual({ seq: 0, value });
	} finally {
		await store.close();
	}
});
