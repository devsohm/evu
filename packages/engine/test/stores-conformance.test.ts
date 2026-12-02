import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, FileError } from "@evu/env";
import { createLocalEnv } from "@evu/env/node";
import { IDBDatabase, IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import {
	asRequestId,
	asStreamId,
	hasTransactionalAdmit,
	type EvuEngine,
	type JournalEngineImpl,
	type SubmissionDraft,
} from "../src/index.ts";
import { createEngineConformance } from "../src/conformance/index.ts";
import type { SqliteExecutor } from "../src/stores/sqlite/index.ts";
import { createEngine, memoryBackend } from "../src/index.ts";
import { indexedDbBackend } from "../src/stores/indexeddb.ts";
import { openNodeJsonlJournalBackend } from "../src/stores/jsonl/node.ts";
import { jsonlBackend } from "../src/stores/jsonl/store.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";
import type { SqliteJournalBackend } from "../src/stores/sqlite/store.ts";

it.each(["jsonl", "indexeddb"] as const)("preserves snapshot-created fork parents when compacting %s", async (kind) => {
	const dir = await mkdtemp(join(tmpdir(), "evu-compact-parent-"));
	const indexedDB = new IDBFactory();
	const open =
		kind === "jsonl" ? () => openNodeJsonlJournalBackend(dir) : () => indexedDbBackend("compact-parent", { indexedDB });
	const parent = asStreamId("parent");
	const child = asStreamId("child");
	let backend: Awaited<ReturnType<typeof open>> | undefined;
	try {
		backend = await open();
		expect(
			await backend.submitInbox(
				{ streamId: parent, requestId: asRequestId("rejected"), kind: "write", whenIdle: "reject", payload: null },
				1,
			),
		).toEqual({ status: "rejected", reason: "idle" });
		expect(await backend.events.getStream(parent)).toBeUndefined();
		await backend.events.putSnapshot(parent, "checkpoint", 0, "first");
		await backend.events.createStream(child, { fork: { parentId: parent, forkSeq: 0 } });
		await backend.events.putSnapshot(parent, "checkpoint", 0, "latest");
		await backend.compact();
		await backend.close();
		backend = await open();
		expect(await backend.events.getStream(child)).toMatchObject({ parentStreamId: parent });
		expect(await backend.events.getSnapshot(parent, "checkpoint")).toEqual({ seq: 0, value: "latest" });
	} finally {
		await backend?.close();
		await rm(dir, { force: true, recursive: true });
	}
});

it("JSONL registry reads wait for gate wake persistence and reject when it fails", async () => {
	const dir = await mkdtemp(join(tmpdir(), "evu-jsonl-committed-registry-"));
	const fs = createLocalEnv({ cwd: dir });
	const backend = await jsonlBackend(dir, fs);
	try {
		await backend.wakeParkedGates(100);
		expect(await backend.getRegistryVersion()).toBe(1);

		let reading: Promise<number> | undefined;
		using append = vi.spyOn(fs, "appendFile").mockImplementationOnce(async () => {
			reading = Promise.resolve(backend.getRegistryVersion());
			void reading.catch(() => {});
			return err(new FileError("unknown", "fixture gate wake append failed"));
		});
		await expect(backend.wakeParkedGates(200)).rejects.toThrow("fixture gate wake append failed");
		expect(append).toHaveBeenCalledTimes(1);
		await expect(reading).rejects.toThrow("poisoned");
		await expect(async () => backend.getRegistryVersion()).rejects.toThrow("poisoned");

		const recovered = await jsonlBackend(dir, fs);
		try {
			expect(await recovered.getRegistryVersion()).toBe(1);
		} finally {
			await recovered.close();
		}
	} finally {
		await backend.close();
		await rm(dir, { force: true, recursive: true });
	}
});

it("IndexedDB registry reads wait for gate wake persistence and reject when it aborts", async () => {
	const options = { indexedDB: new IDBFactory() };
	const backend = await indexedDbBackend("committed-registry", options);
	try {
		await backend.wakeParkedGates(100);
		expect(await backend.getRegistryVersion()).toBe(1);

		let reading: Promise<number> | undefined;
		const transaction = IDBDatabase.prototype.transaction;
		using inject = vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementationOnce(function (
			this: IDBDatabase,
			...args
		) {
			const tx = transaction.apply(this, args);
			reading = Promise.resolve(backend.getRegistryVersion());
			void reading.catch(() => {});
			tx.abort();
			return tx;
		});
		await expect(backend.wakeParkedGates(200)).rejects.toThrow();
		expect(inject).toHaveBeenCalledTimes(1);
		await expect(reading).rejects.toThrow("poisoned");
		await expect(async () => backend.getRegistryVersion()).rejects.toThrow("poisoned");

		const recovered = await indexedDbBackend("committed-registry", options);
		try {
			expect(await recovered.getRegistryVersion()).toBe(1);
		} finally {
			await recovered.close();
		}
	} finally {
		await backend.close();
	}
});

describe("@evu/engine conformance (SQLite WAL — all 17/17 cases)", () => {
	const cases = createEngineConformance({
		createHarness: async (opts) => {
			const dir = await mkdtemp(join(tmpdir(), "evu-journal-sqlite-"));
			const dbPath = join(dir, "journal.sqlite");
			let clock = 2_000_000;
			const opened: { engine: JournalEngineImpl; backend: SqliteJournalBackend }[] = [];

			const openOne = async (ownerId: string, leaseMs?: number, skipReopen = false) => {
				const backend = await openNodeSqliteJournalBackend(dbPath, {
					now: () => clock,
					synchronous: "FULL",
				});
				const engine = await createEngine(backend, {
					ownerId,
					leaseMs: leaseMs ?? opts?.leaseMs ?? 30_000,
					...(opts?.disableLeaseRenewal ? { leaseRenewMs: Number.POSITIVE_INFINITY } : {}),
					now: () => clock,
					skipReopen,
				});
				opened.push({ engine, backend });
				return { engine, backend };
			};

			let current = await openOne("sqlite-worker-1", opts?.leaseMs);
			return {
				get engine() {
					return current.engine;
				},
				now: () => clock,
				advanceTime: async (ms: number) => {
					clock += ms;
					await current.engine.execution.resume();
				},
				crashAndReopen: async () => {
					current.engine.abortForCrashTest();
					await current.backend.close();
					current = await openOne(`sqlite-reopen-${opened.length}`, opts?.leaseMs);
					return current.engine;
				},
				openSecondWorker: async (wOpts) => {
					const second = await openOne(wOpts?.ownerId ?? "sqlite-worker-2", wOpts?.leaseMs, true);
					return second.engine;
				},
				testTransactionalAdmitRollback: async (engine: EvuEngine, draft: SubmissionDraft) => {
					expect(hasTransactionalAdmit<SqliteExecutor>(engine)).toBe(true);
					if (!hasTransactionalAdmit<SqliteExecutor>(engine)) return;
					await expect(
						current.backend.db.transaction(async (tx) => {
							const admitted = await engine.admitInTransaction(tx, draft);
							expect(admitted.status).toBe("admitted");
							throw new Error("rollback caller transaction");
						}),
					).rejects.toThrow("rollback caller transaction");
				},
				cleanup: async () => {
					for (const item of opened) {
						try {
							await item.engine.close();
						} catch {}
					}
					await rm(dir, { recursive: true, force: true });
				},
			};
		},
	});

	for (const testCase of cases) {
		it(`case ${testCase.id}: ${testCase.name}`, async () => {
			const res = await testCase.run();
			expect(res.status).toBe("passed");
		});
	}
});

describe("@evu/engine conformance (JSONL)", () => {
	const cases = createEngineConformance({
		createHarness: async (opts) => {
			const dir = await mkdtemp(join(tmpdir(), "evu-journal-jsonl-"));
			let clock = 3_000_000;
			const opened: { readonly engine: JournalEngineImpl; readonly backend: { close(): Promise<void> } }[] = [];
			const openOne = async (ownerId: string, leaseMs?: number) => {
				const backend = await openNodeJsonlJournalBackend(dir, {
					fsync: false,
					now: () => clock,
				});
				const engine = await createEngine(backend, {
					ownerId,
					leaseMs: leaseMs ?? opts?.leaseMs ?? 30_000,
					...(opts?.disableLeaseRenewal ? { leaseRenewMs: Number.POSITIVE_INFINITY } : {}),
					now: () => clock,
				});
				const handle = { engine, backend };
				opened.push(handle);
				return handle;
			};
			let current = await openOne("jsonl-worker-1", opts?.leaseMs);
			return {
				get engine() {
					return current.engine;
				},
				now: () => clock,
				advanceTime: async (ms: number) => {
					clock += ms;
					await current.engine.execution.resume();
				},
				crashAndReopen: async () => {
					current.engine.abortForCrashTest();
					await current.backend.close();
					current = await openOne(`jsonl-reopen-${opened.length}`, opts?.leaseMs);
					return current.engine;
				},
				cleanup: async () => {
					for (const item of opened) {
						try {
							await item.engine.close();
						} catch {}
						try {
							await item.backend.close();
						} catch {}
					}
					await rm(dir, { recursive: true, force: true });
				},
			};
		},
	});

	for (const testCase of cases) {
		it(`case ${testCase.id}: ${testCase.name}`, async () => {
			const res = await testCase.run();
			if (testCase.id === 7 || testCase.id === 11) {
				expect(res.status).toBe("skipped");
			} else {
				expect(res.status).toBe("passed");
			}
		});
	}

	it("discards torn final line on reopen and discloses os-cache vs fsync durableMarkers", async () => {
		const dir = await mkdtemp(join(tmpdir(), "evu-journal-jsonl-torn-"));
		try {
			const b1 = await openNodeJsonlJournalBackend(dir, { fsync: false });
			expect(b1.capabilities.durableMarkers).toBe("os-cache");
			const s = asStreamId("torn-stream");
			await b1.events.createStream(s);
			await b1.events.append(s, [{ type: "msg", payload: "ok", schemaVersion: 1 }]);
			await b1.close();

			// Append truncated partial frame without trailing newline
			await appendFile(join(dir, "main.jsonl"), '{"v":1,"ok":true,"frame":{"op":"append"');

			const b2 = await openNodeJsonlJournalBackend(dir, { fsync: true });
			expect(b2.capabilities.durableMarkers).toBe("fsync");
			const events = await b2.events.read(s);
			expect(events).toHaveLength(1);
			expect(events[0]?.payload).toBe("ok");
			await b2.close();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

describe("@evu/engine conformance (IndexedDB via fake-indexeddb)", () => {
	const cases = createEngineConformance({
		createHarness: async (opts) => {
			const factory = new IDBFactory();
			const dbName = `evu-idb-${Math.random().toString(36).slice(2)}`;
			let clock = 4_000_000;
			const opened: { readonly engine: JournalEngineImpl; readonly backend: { close(): Promise<void> } }[] = [];
			const openOne = async (ownerId: string, leaseMs?: number) => {
				const backend = await indexedDbBackend(dbName, { indexedDB: factory, now: () => clock });
				const engine = await createEngine(backend, {
					ownerId,
					leaseMs: leaseMs ?? opts?.leaseMs ?? 30_000,
					...(opts?.disableLeaseRenewal ? { leaseRenewMs: Number.POSITIVE_INFINITY } : {}),
					now: () => clock,
				});
				const handle = { engine, backend };
				opened.push(handle);
				return handle;
			};
			let current = await openOne("idb-worker-1", opts?.leaseMs);
			return {
				get engine() {
					return current.engine;
				},
				now: () => clock,
				advanceTime: async (ms: number) => {
					clock += ms;
					await current.engine.execution.resume();
				},
				crashAndReopen: async () => {
					current.engine.abortForCrashTest();
					await current.backend.close();
					current = await openOne(`idb-reopen-${opened.length}`, opts?.leaseMs);
					return current.engine;
				},
				cleanup: async () => {
					for (const item of opened) {
						try {
							await item.engine.close();
						} catch {}
						try {
							await item.backend.close();
						} catch {}
					}
				},
			};
		},
	});

	for (const testCase of cases) {
		it(`case ${testCase.id}: ${testCase.name}`, async () => {
			const res = await testCase.run();
			if (testCase.id === 7 || testCase.id === 11) {
				expect(res.status).toBe("skipped");
			} else {
				expect(res.status).toBe("passed");
			}
		});
	}

	it("exports memoryBackend helper", async () => {
		const eng = await createEngine(memoryBackend());
		expect(eng.capabilities.atomicEffects).toBe(true);
		await eng.close();
	});
});
