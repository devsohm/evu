import { describe, expect, it } from "vitest";
import { createDocStore, defineDoc, defineDocFamily } from "../src/docs.ts";
import { asStreamId, memoryStore } from "../src/index.ts";

describe("document batch versions", () => {
	it("loads a no-op batch from one event head while another writer commits", async () => {
		const events = memoryStore();
		const stream = asStreamId("batch-consistent-head");
		const first = defineDoc<number>({ kind: "first", version: 1, initial: () => 0 });
		const second = defineDoc<number>({ kind: "second", version: 1, initial: () => 0 });
		const writer = createDocStore(events);
		const setBoth = (value: number) =>
			writer.commitDocs(stream, [
				{ token: first, updater: () => value },
				{ token: second, updater: () => value },
			]);
		await setBoth(1);
		let wrote = false;
		const reader = createDocStore({
			...events,
			async getSnapshot(...args) {
				if (!wrote) {
					wrote = true;
					await setBoth(2);
				}
				return events.getSnapshot(...args);
			},
		});
		const result = await reader.commitDocs(stream, [
			{ token: first, updater: (value) => value },
			{ token: second, updater: (value) => value },
		]);
		expect(result.map(({ value, seq }) => ({ value, seq }))).toEqual([
			{ value: 1, seq: 2 },
			{ value: 1, seq: 2 },
		]);
		expect(await writer.get(stream, second)).toBe(2);
	});

	it("rejects a repeated-key downgrade without committing any document or watcher update", async () => {
		const events = memoryStore();
		const stream = asStreamId("batch-downgrade");
		const docs = createDocStore(events);
		const oldToken = defineDoc({ kind: "counter", version: 1, initial: () => ({ n: 0 }) });
		const newToken = defineDoc({ kind: "counter", version: 2, initial: () => ({ count: 0 }) });
		const other = defineDoc<number>({ kind: "other", version: 1, initial: () => 0 });
		await docs.update(stream, newToken, () => ({ count: 5 }));
		await docs.update(stream, other, () => 1);
		const before = await events.read(stream);
		const watched: number[] = [];
		const detach = docs.watchDoc(stream, other, (event) => watched.push(event.value));
		try {
			await expect(
				docs.commitDocs(stream, [
					{ token: other, updater: () => 2 },
					{ token: newToken, updater: () => ({ count: 6 }) },
					{ token: oldToken, updater: () => ({ n: 99 }) },
				]),
			).rejects.toThrow("stored at version 2 is newer than declared version 1");
			expect(await events.read(stream)).toEqual(before);
			expect(await docs.get(stream, newToken)).toEqual({ count: 5 });
			expect(await docs.get(stream, other)).toBe(1);
			expect(watched).toEqual([]);
		} finally {
			detach();
		}
	});

	it.each(["missing", "throws"] as const)(
		"rejects an upgrade whose migration %s before the batch commits",
		async (migration) => {
			const events = memoryStore();
			const stream = asStreamId(`batch-migration-${migration}`);
			const docs = createDocStore(events);
			const oldToken = defineDocFamily({ kind: "counter", version: 1, initial: () => ({ n: 0 }) });
			const newToken = defineDocFamily({
				kind: "counter",
				version: 2,
				initial: () => ({ count: 0 }),
				...(migration === "throws"
					? {
							migrate: () => {
								throw new Error("migration failed");
							},
						}
					: {}),
			});
			await docs.update(stream, oldToken, "a", () => ({ n: 1 }));
			const before = await events.read(stream);
			await expect(
				docs.commitDocs(stream, [
					{ token: oldToken, key: "a", updater: () => ({ n: 2 }) },
					{ token: newToken, key: "a", updater: () => ({ count: 3 }) },
				]),
			).rejects.toThrow(migration === "missing" ? "requires migrate()" : "migration failed");
			expect(await events.read(stream)).toEqual(before);
			expect(await docs.get(stream, oldToken, "a")).toEqual({ n: 1 });
		},
	);

	it.each([false, true])("migrates a repeated family key before its next updater with no-op=%s", async (noop) => {
		const events = memoryStore();
		const stream = asStreamId(`batch-forward-${noop}`);
		const docs = createDocStore(events);
		const oldToken = defineDocFamily({ kind: "counter", version: 1, initial: () => ({ n: 0 }) });
		const migrations: number[] = [];
		const newToken = defineDocFamily({
			kind: "counter",
			version: 2,
			initial: () => ({ count: 0 }),
			migrate: (value, fromVersion) => {
				expect(value).toEqual({ n: 2 });
				migrations.push(fromVersion);
				return { count: 2 };
			},
		});
		await docs.update(stream, oldToken, "a", () => ({ n: 1 }));
		await docs.update(stream, oldToken, "b", () => ({ n: 10 }));
		const result = await docs.commitDocs(stream, [
			{ token: oldToken, key: "a", updater: () => ({ n: 2 }) },
			{
				token: newToken,
				key: "a",
				updater: (current) => {
					expect(current).toEqual({ count: 2 });
					return noop ? current : { count: 3 };
				},
			},
			{ token: oldToken, key: "b", updater: () => ({ n: 11 }) },
		]);
		expect(migrations).toEqual([1]);
		expect(await docs.get(stream, newToken, "a")).toEqual({ count: noop ? 2 : 3 });
		expect(await docs.snapshotAsOf(stream, newToken, "a", result[1]!.seq)).toEqual({ count: noop ? 2 : 3 });
		expect(await docs.get(stream, oldToken, "b")).toEqual({ n: 11 });
		await expect(docs.get(stream, oldToken, "a")).rejects.toThrow("newer than declared version");
	});
});
