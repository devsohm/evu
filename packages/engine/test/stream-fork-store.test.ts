import { expect, it } from "vitest";
import { asStreamId, type EventStore, memoryStore } from "../src/index.ts";
import { sqliteStore } from "../src/stores/sqlite/index.ts";
import { openNodeSqliteDatabase } from "../src/stores/sqlite/node.ts";

const openers = {
	Memory: async () => memoryStore(),
	SQLite: async () => sqliteStore(await openNodeSqliteDatabase(":memory:")),
};

it.each(Object.entries(openers))(
	"%s forks without an admission record and preserves the winner on retry",
	async (_name, open) => {
		const store: EventStore & { close?: () => Promise<void> } = await open();
		try {
			const parentId = asStreamId("parent");
			const childId = asStreamId("child");
			await store.append(parentId, [
				{ type: "item", schemaVersion: 1, payload: "inherited" },
				{ type: "item", schemaVersion: 1, payload: "after the fork" },
			]);
			const fork = { parentId, forkSeq: 1 };
			const snapshots = { state: { owner: "first" }, session: "child-session" };
			const write = store.tryWriteStreamFork;
			expect(write).toBeTypeOf("function");
			await expect(write!(childId, { fork, snapshots })).resolves.toBe(true);
			expect(await store.getStream(childId)).toMatchObject({ parentStreamId: parentId, forkSeq: 1, nextSeq: 2 });
			expect((await store.read(childId)).map(({ payload }) => payload)).toEqual(["inherited"]);
			expect(await store.getSnapshot(childId, "state")).toEqual({ seq: 1, value: snapshots.state });
			expect(await store.getSnapshot(childId, "session")).toEqual({ seq: 1, value: snapshots.session });

			await expect(write!(childId, { fork, snapshots: { state: "stale retry" } })).resolves.toBe(false);
			expect(await store.getSnapshot(childId, "state")).toEqual({ seq: 1, value: snapshots.state });
		} finally {
			await store.close?.();
		}
	},
);

it("Memory resumes a fork with a matching legacy admission and rejects stale revisions", async () => {
	const store = memoryStore();
	const parentId = asStreamId("legacy-parent");
	const childId = asStreamId("legacy-child");
	const namespace = "fork-admission";
	const fork = { parentId, forkSeq: 0 };
	const pending = { state: "pending" };
	const ready = { state: "ready" };
	await store.createStream(parentId);
	await store.createStream(childId, { fork });
	expect(await store.compareAndSetRecord(namespace, childId, null, pending)).toEqual({ ok: true, version: 1 });

	const write = store.tryWriteStreamFork!;
	const admission = { namespace, expectedVersion: 1, value: ready };
	await expect(
		write(childId, { fork, snapshots: { state: "stale write" }, admission: { ...admission, expectedVersion: 2 } }),
	).resolves.toBe(false);
	expect(await store.getSnapshot(childId, "state")).toBeUndefined();
	expect(await store.getRecord(namespace, childId)).toMatchObject({ value: pending, version: 1 });

	await expect(write(childId, { fork, snapshots: { state: "accepted" }, admission })).resolves.toBe(true);
	expect(await store.getSnapshot(childId, "state")).toEqual({ seq: 0, value: "accepted" });
	expect(await store.getRecord(namespace, childId)).toMatchObject({ value: ready, version: 2 });
});

it("Memory leaves the target absent when a fork attempts to delete an absent admission record", async () => {
	const store = memoryStore();
	const parentId = asStreamId("parent");
	const childId = asStreamId("unadmitted-child");
	const namespace = "fork-admission";
	await store.createStream(parentId);
	await expect(
		store.tryWriteStreamFork!(childId, {
			fork: { parentId, forkSeq: 0 },
			snapshots: { state: "unpublished" },
			admission: { namespace, expectedVersion: null, value: null },
		}),
	).resolves.toBe(false);
	expect(await store.getStream(childId)).toBeUndefined();
	expect(await store.getSnapshot(childId, "state")).toBeUndefined();
	expect(await store.getRecord(namespace, childId)).toBeUndefined();
});
