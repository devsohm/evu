import { link, symlink, unlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { asStreamId } from "../src/index.ts";
import { NodeSqliteDatabase, openNodeSqliteDatabase, openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";
import { useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("Node SQLite file coordination", () => {
	it.each(["same", "symbolic link", "hard link"])("serializes concurrent appends through %s paths", async (kind) => {
		const directory = await makeTempDir("evu-sqlite-file-"),
			path = join(directory, "journal.sqlite");
		const first = await openNodeSqliteJournalBackend(path, { busyTimeoutMs: 25 });
		let second: Awaited<ReturnType<typeof openNodeSqliteJournalBackend>> | undefined;
		try {
			const alias = kind === "same" ? path : join(directory, "alias.sqlite");
			if (kind === "symbolic link") await symlink(path, alias);
			if (kind === "hard link") await link(path, alias);
			second = await openNodeSqliteJournalBackend(alias, { busyTimeoutMs: 25 });
			const a = asStreamId("a"),
				b = asStreamId("b");
			await first.events.createStream(a);
			await second.events.createStream(b);
			const outcomes = await Promise.allSettled([
				first.events.append(a, [{ type: "event", payload: "a", schemaVersion: 1 }]),
				second.events.append(b, [{ type: "event", payload: "b", schemaVersion: 1 }]),
			]);
			expect(outcomes.map((outcome) => outcome.status)).toEqual(["fulfilled", "fulfilled"]);
			expect((await first.events.read(a)).map((event) => event.payload)).toEqual(["a"]);
			expect((await first.events.read(b)).map((event) => event.payload)).toEqual(["b"]);
			expect((await second.events.read(a)).map((event) => event.payload)).toEqual(["a"]);
		} finally {
			await second?.close();
			await first.close();
		}
	});

	it.each(["files", "memory"])("keeps independent %s databases available during another transaction", async (kind) => {
		const directory = await makeTempDir("evu-sqlite-independent-");
		const first = await openNodeSqliteDatabase(kind === "memory" ? ":memory:" : join(directory, "a.sqlite"));
		const second = await openNodeSqliteDatabase(kind === "memory" ? ":memory:" : join(directory, "b.sqlite"));
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		await first.exec("CREATE TABLE values_ (n INTEGER)");
		await second.exec("CREATE TABLE values_ (n INTEGER)");
		const writing = first.transaction(async (tx) => {
			await tx.run("INSERT INTO values_ VALUES (1)");
			entered.resolve();
			await release.promise;
		});
		let operation: Promise<void> | undefined;
		try {
			await entered.promise;
			let completed = false;
			operation = second.transaction(async (tx) => {
				await tx.run("INSERT INTO values_ VALUES (2)");
				completed = true;
			});
			await setImmediate();
			expect(completed).toBe(true);
			await operation;
			expect(await second.all("SELECT n FROM values_")).toEqual([{ n: 2 }]);
		} finally {
			release.resolve();
			await writing;
			await operation;
			await first.close();
			await second.close();
		}
	});

	it.skipIf(process.platform === "win32")("keeps an already-unlinked native reader usable", async () => {
		const path = join(await makeTempDir("evu-sqlite-unlinked-"), "journal.sqlite");
		const seed = new DatabaseSync(path);
		try {
			seed.exec("CREATE TABLE values_ (n INTEGER); INSERT INTO values_ VALUES (1)");
		} finally {
			seed.close();
		}
		const native = new DatabaseSync(path, { readOnly: true });
		let reader: NodeSqliteDatabase | undefined;
		try {
			await unlink(path);
			reader = new NodeSqliteDatabase(native, "read-only");
			expect(await reader.get("SELECT n FROM values_")).toEqual({ n: 1 });
		} finally {
			if (reader) await reader.close();
			else native.close();
		}
	});

	it.skipIf(process.platform === "win32")("refreshes surviving hard links after unlink", async () => {
		const directory = await makeTempDir("evu-sqlite-surviving-link-"),
			path = join(directory, "original.sqlite"),
			alias = join(directory, "alias.sqlite"),
			otherAlias = join(directory, "other.sqlite");
		const seed = new DatabaseSync(path);
		seed.exec("CREATE TABLE values_ (n INTEGER); INSERT INTO values_ VALUES (0)");
		seed.close();
		const reader = await openNodeSqliteDatabase(path, { mode: "read-only" });
		let second: NodeSqliteDatabase | undefined, third: NodeSqliteDatabase | undefined;
		try {
			await link(path, alias);
			await link(path, otherAlias);
			await unlink(path);
			second = await openNodeSqliteDatabase(alias, { busyTimeoutMs: 25 });
			third = await openNodeSqliteDatabase(otherAlias, { busyTimeoutMs: 25 });
			const increment = (database: NodeSqliteDatabase) =>
				database.transaction((tx) => tx.run("UPDATE values_ SET n = n + 1"));
			await Promise.all([increment(second), increment(third)]);
			expect(await second.get("SELECT n FROM values_")).toEqual({ n: 2 });
			expect(await third.get("SELECT n FROM values_")).toEqual({ n: 2 });
		} finally {
			await reader.close();
			await second?.close();
			await third?.close();
		}
	});

	it("closes the newly opened native handle when registration fails", async () => {
		const path = join(await makeTempDir("evu-sqlite-registration-"), "journal.sqlite"),
			failure = new Error("native metadata read failed");
		let native: DatabaseSync | undefined;
		const prepare = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementationOnce(function (this: DatabaseSync) {
			native = this;
			throw failure;
		});
		try {
			await expect(openNodeSqliteDatabase(path)).rejects.toBe(failure);
		} finally {
			prepare.mockRestore();
		}
		expect(native).toBeDefined();
		expect(() => native!.prepare("SELECT 1")).toThrow(/not open/i);
		const reopened = await openNodeSqliteDatabase(path);
		await reopened.close();
	});

	it("preserves read-only WAL readers while another connection writes", async () => {
		const path = join(await makeTempDir("evu-sqlite-reader-"), "journal.sqlite");
		const writer = await openNodeSqliteDatabase(path);
		await writer.exec("CREATE TABLE values_ (n INTEGER); INSERT INTO values_ VALUES (0)");
		const reader = await openNodeSqliteDatabase(path, { mode: "read-only" });
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const writing = writer.transaction(async (tx) => {
			await tx.run("UPDATE values_ SET n = 1");
			entered.resolve();
			await release.promise;
		});
		let reading: Promise<object[]> | undefined;
		try {
			await entered.promise;
			let completed = false;
			reading = reader
				.transaction((tx) => tx.all("SELECT n FROM values_"))
				.then((rows) => {
					completed = true;
					return rows;
				});
			await setImmediate();
			expect(completed).toBe(true);
			expect(await reading).toEqual([{ n: 0 }]);
			await reader.close();
		} finally {
			release.resolve();
			await writing;
			await reading;
			await reader.close();
			await writer.close();
		}
	});

	it("preserves a reader snapshot and committed data when its writable peer closes", async () => {
		const path = join(await makeTempDir("evu-sqlite-reader-close-"), "journal.sqlite");
		const writer = await openNodeSqliteDatabase(path, { busyTimeoutMs: 0 });
		await writer.exec("CREATE TABLE values_ (n INTEGER); INSERT INTO values_ VALUES (0)");
		const reader = await openNodeSqliteDatabase(path, { mode: "read-only" });
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const reading = reader.transaction(async (tx) => {
			expect(await tx.get("SELECT n FROM values_")).toEqual({ n: 0 });
			entered.resolve();
			await release.promise;
			return tx.get("SELECT n FROM values_");
		});
		try {
			await entered.promise;
			await writer.run("UPDATE values_ SET n = 1");
			await writer.close();
			release.resolve();
			expect(await reading).toEqual({ n: 0 });
			expect(await reader.get("SELECT n FROM values_")).toEqual({ n: 1 });
		} finally {
			release.resolve();
			await reading;
			await reader.close();
			await writer.close();
		}
		const reopened = await openNodeSqliteDatabase(path);
		try {
			expect(await reopened.get("SELECT n FROM values_")).toEqual({ n: 1 });
		} finally {
			await reopened.close();
		}
	});

	it.each(["factory", "native constructor"])(
		"orders writable peer statements and close after an active write via the %s",
		async (kind) => {
			const path = join(await makeTempDir("evu-sqlite-close-"), "journal.sqlite");
			const first = await openNodeSqliteDatabase(path, { busyTimeoutMs: 25 });
			await first.exec("CREATE TABLE values_ (n INTEGER); INSERT INTO values_ VALUES (0)");
			const second =
				kind === "factory"
					? await openNodeSqliteDatabase(path, { busyTimeoutMs: 25 })
					: new NodeSqliteDatabase(new DatabaseSync(path, { timeout: 25 }));
			const entered = Promise.withResolvers<void>(),
				release = Promise.withResolvers<void>();
			const writing = first.transaction(async (tx) => {
				await tx.run("UPDATE values_ SET n = 1");
				entered.resolve();
				await release.promise;
			});
			const pending: Promise<unknown>[] = [writing];
			try {
				await entered.promise;
				let read = false,
					closed = false;
				const reading = second.get("SELECT n FROM values_").then((row) => {
					read = true;
					return row;
				});
				const updating = second.get("UPDATE values_ SET n = n + 1 RETURNING n");
				const closing = second.close().then(() => {
					closed = true;
				});
				pending.push(reading, updating, closing);
				await setImmediate();
				expect(read).toBe(false);
				expect(closed).toBe(false);
				release.resolve();
				await writing;
				expect(await reading).toEqual({ n: 1 });
				expect(await updating).toEqual({ n: 2 });
				await closing;
				expect(await first.get("SELECT n FROM values_")).toEqual({ n: 2 });
			} finally {
				release.resolve();
				await Promise.allSettled(pending);
				await first.close();
				await second.close();
			}
		},
	);
});
