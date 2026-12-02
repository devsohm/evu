import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { NodeExecutionEnv } from "@evu/env/node";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	MemoryJournalBackend,
	PreconditionFailedError,
} from "../src/index.ts";
import {
	IndexedDbJournalBackend,
	IndexedDbJournalLockedError,
	IndexedDbJournalReadOnlyError,
	type IndexedDbLockManager,
	indexedDbBackend,
	indexedDbStore,
} from "../src/stores/indexeddb.ts";
import { openNodeJsonlJournalBackend, openNodeJsonlReader, openNodeJsonlStore } from "../src/stores/jsonl/node.ts";
import { jsonlStore } from "../src/stores/jsonl/store.ts";
import { openNodeSqliteJournalBackend, openNodeSqliteStore } from "../src/stores/sqlite/node.ts";
import { sqliteStore } from "../src/stores/sqlite/store.ts";
import { createFakeIndexedDb, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("@evu/engine/indexeddb and store factory helpers", () => {
	it("keeps a blocked IndexedDB deletion pending until the database is deleted", async () => {
		const blocked = Promise.withResolvers<void>();
		const completed = Promise.withResolvers<void>();
		class ObservedFactory extends IDBFactory {
			override deleteDatabase(name: string): IDBOpenDBRequest {
				const request = super.deleteDatabase(name);
				request.addEventListener("blocked", () => blocked.resolve(), { once: true });
				request.addEventListener("success", () => completed.resolve(), { once: true });
				return request;
			}
		}
		const factory = new ObservedFactory();
		const name = "blocked-delete-fixture";
		const connection = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = factory.open(name, 1);
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		try {
			const deletion = IndexedDbJournalBackend.delete(name, factory).then(
				() => "resolved",
				() => "rejected",
			);
			await blocked.promise;
			const whileBlocked = await Promise.race([deletion, setImmediate("pending")]);
			const presentWhileBlocked = (await factory.databases()).some((database) => database.name === name);
			connection.close();
			await completed.promise;
			expect({
				whileBlocked,
				presentWhileBlocked,
				final: await deletion,
				remaining: await factory.databases(),
			}).toEqual({
				whileBlocked: "pending",
				presentWhileBlocked: true,
				final: "resolved",
				remaining: [],
			});
		} finally {
			connection.close();
		}
	});

	it("C2, C4, H5, H6, H7, M13, M19, M20, L1: IndexedDB strict durability, poisoning, versionchange, onblocked, and error handling", async () => {
		// Missing indexedDB factory throws
		await expect(IndexedDbJournalBackend.open("no-idb")).rejects.toThrow(/not available/);

		const factory = new IDBFactory();
		const name = `idb-edge-${Math.random().toString(36).slice(2)}`;
		const b = await indexedDbBackend(name, { indexedDB: factory, now: () => 500 });
		const s = asStreamId("s1");
		await b.events.createStream(s);
		expect((await b.events.getStream(s))?.streamId).toBe(s);
		await b.events.append(s, [{ type: "e", payload: { x: 1 }, schemaVersion: 1 }]);
		await b.events.putSnapshot(s, "k", 1, "v");
		expect((await b.events.findLast(s))?.seq).toBe(1);
		expect(await b.events.compareAndSetRecord("ns", "k", null, "v1")).toEqual({ ok: true, version: 1 });
		expect(await b.events.compareAndSetRecord("ns", "k", null, "no")).toEqual({ ok: false, currentVersion: 1 });
		expect((await b.events.getRecord("ns", "k"))?.value).toBe("v1");
		expect((await b.events.listRecords("ns")).length).toBe(1);
		// Non-JSON rejected before mutating memory
		await expect(
			b.events.append(s, [{ type: "bad", payload: Number.POSITIVE_INFINITY, schemaVersion: 1 }]),
		).rejects.toThrow(TypeError);
		const r = asRunId("r1");
		await b.startRun(
			{ streamId: s, runId: r, requestId: asRequestId("q1"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
			500,
		);
		const cl = (await b.claimRun(r, "w", 5000, 500))!;
		expect(await b.renewLease(r, "w", cl.leaseEpoch, 5000, 510)).toBe(true);
		expect(await b.renewLease(r, "bad", cl.leaseEpoch, 5000, 510)).toBe(false);
		await b.addRunPatch(r, cl.leaseEpoch, "p1");
		expect(await b.drainCompletingRun(r, 510)).toBe(false);
		await b.releaseRun(r, cl.leaseEpoch, 515);
		await b.reopen(516, "w");
		await b.cancelRun(asRunId("none"), "run_cancelled", 516);
		await b.cancelRun(r, "run_cancelled", 517, { cascadeBackground: true });
		await b.cancelStream(s, "conversation_aborted", 518, { background: true });
		expect(await b.getRegistryVersion()).toBe(0);
		expect(await b.getJournal(r)).toEqual([]);
		expect((await b.listRuns()).length).toBe(1);
		expect((await b.findRunnableRuns(518)).length).toBe(0);
		expect(await b.getNextWakeAt(518)).toBeUndefined();
		expect(await b.countActiveRuns()).toBe(0);
		await b.close();
		await expect(b.events.createStream(asStreamId("closed"))).rejects.toThrow(/closed/);

		// indexedDbBackend / indexedDbStore default options via globalThis.indexedDB
		const prevIdb = globalThis.indexedDB;
		(globalThis as { indexedDB?: IDBFactory }).indexedDB = factory;
		try {
			const bDef = await indexedDbBackend(name);
			await bDef.close();
			const st = await indexedDbStore(name);
			expect((await st.read(s)).length).toBe(1);
			await st.close();
		} finally {
			(globalThis as { indexedDB?: IDBFactory }).indexedDB = prevIdb;
		}

		// Inject unknown op directly into IndexedDB to verify M13 close-on-failed-open!
		const badName = `idb-bad-${Math.random().toString(36).slice(2)}`;
		const bSeed = await indexedDbBackend(badName, { indexedDB: factory });
		await bSeed.close();
		await new Promise<void>((resolve, reject) => {
			const req = factory.open(badName, 1);
			req.onsuccess = () => {
				const db = req.result;
				const tx = db.transaction("ark_frames", "readwrite");
				tx.objectStore("ark_frames").add({ frame: { op: "unknownOp", now: 1 } });
				tx.oncomplete = () => {
					db.close();
					resolve();
				};
				tx.onerror = () => reject(tx.error);
			};
			req.onerror = () => reject(req.error);
		});
		await expect(indexedDbBackend(badName, { indexedDB: factory })).rejects.toThrow(/Unknown journal frame op/);

		// Mock IDBFactory to test open onblocked, open onerror, read onerror, write onerror/onabort poisoning, and db.onversionchange
		const makeMockIdbFactory = (
			mode: "blocked" | "openErr" | "readErr" | "writeErr" | "writeAbort" | "versionChange",
		): IDBFactory => {
			let capturedDb: { onversionchange?: () => void; close: () => void } | undefined;
			return {
				open: () => {
					const req: Record<string, unknown> = {};
					queueMicrotask(() => {
						if (mode === "blocked") {
							(req.onblocked as (() => void) | undefined)?.();
							return;
						}
						if (mode === "openErr") {
							(req.onerror as (() => void) | undefined)?.();
							return;
						}
						const db = {
							objectStoreNames: { contains: () => true },
							onversionchange: undefined as (() => void) | undefined,
							close: () => {},
							transaction: (_store: string, txMode: string) => {
								const tx: Record<string, unknown> = {
									objectStore: () => ({
										getAll: () => {
											const getReq: Record<string, unknown> = { result: [] };
											queueMicrotask(() => {
												if (mode === "readErr") (getReq.onerror as (() => void) | undefined)?.();
												else (getReq.onsuccess as (() => void) | undefined)?.();
											});
											return getReq;
										},
										add: () => {
											queueMicrotask(() => {
												if (txMode === "readwrite") {
													if (mode === "writeErr") (tx.onerror as (() => void) | undefined)?.();
													else if (mode === "writeAbort") (tx.onabort as (() => void) | undefined)?.();
													else (tx.oncomplete as (() => void) | undefined)?.();
												}
											});
										},
									}),
								};
								return tx;
							},
						};
						capturedDb = db;
						req.result = db;
						(req.onupgradeneeded as (() => void) | undefined)?.();
						(req.onsuccess as (() => void) | undefined)?.();
						if (mode === "versionChange") {
							queueMicrotask(() => capturedDb?.onversionchange?.());
						}
					});
					return req as unknown as IDBOpenDBRequest;
				},
			} as unknown as IDBFactory;
		};

		await expect(indexedDbBackend("x", { indexedDB: makeMockIdbFactory("blocked") })).rejects.toThrow(/blocked/);
		await expect(indexedDbBackend("x", { indexedDB: makeMockIdbFactory("openErr") })).rejects.toThrow(/Failed to open/);
		await expect(indexedDbBackend("x", { indexedDB: makeMockIdbFactory("readErr") })).rejects.toThrow(/read failed/);

		const bWe = await indexedDbBackend("x", { indexedDB: makeMockIdbFactory("writeErr") });
		const wp1 = bWe.events.createStream(asStreamId("s1"));
		const wp2 = bWe.events.createStream(asStreamId("s2"));
		await expect(wp1).rejects.toThrow(/write transaction failed/);
		await expect(wp2).rejects.toThrow(/poisoned|closed/);

		const bWa = await indexedDbBackend("x", { indexedDB: makeMockIdbFactory("writeAbort") });
		await expect(bWa.events.createStream(asStreamId("s1"))).rejects.toThrow(/write transaction aborted/);

		const bVc = await indexedDbBackend("x", { indexedDB: makeMockIdbFactory("versionChange") });
		await new Promise((r) => setTimeout(r, 10));
		await expect(bVc.events.createStream(asStreamId("s1"))).rejects.toThrow(/closed/);

		// Late onsuccess after onblocked closes the database instead of leaking it
		let lateDbClosed = false;
		const lateOpenFactory: IDBFactory = {
			open: () => {
				const req: Record<string, unknown> = {};
				queueMicrotask(() => {
					(req.onblocked as (() => void) | undefined)?.();
					req.result = {
						close: () => {
							lateDbClosed = true;
						},
					};
					(req.onsuccess as (() => void) | undefined)?.();
				});
				return req as unknown as IDBOpenDBRequest;
			},
		} as unknown as IDBFactory;
		await expect(indexedDbBackend("late", { indexedDB: lateOpenFactory })).rejects.toThrow(/blocked/);
		expect(lateDbClosed).toBe(true);
	});

	it("covers store conveniences, memory/sqlite/jsonl/indexeddb backend branches", async () => {
		const dir = await makeTempDir("evu-stores-final-");

		// 1. MemoryJournalBackend direct edge branches
		const mem = new MemoryJournalBackend();
		const s = asStreamId("m-s");
		await mem.events.createStream(s);
		// Invalid snapshot seq on putSnapshot & commitStepOutcome
		await expect(mem.events.putSnapshot(s, "k", -1, 1)).rejects.toThrow(RangeError);
		// submitInbox runId collision
		const r1 = asRunId("m-r1");
		await mem.startRun(
			{ streamId: s, runId: r1, requestId: asRequestId("mr1"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
			1,
		);
		await expect(
			mem.submitInbox(
				{
					streamId: asStreamId("m-s2"),
					requestId: asRequestId("mr2"),
					kind: "input",
					payload: 1,
					startHandler: { handler: "h", input: {}, pinned: {}, runId: r1 },
				},
				2,
			),
		).rejects.toThrow(PreconditionFailedError);

		// claimRun leaseTakeover -> abandonOnRestart terminates run
		const rAb = asRunId("m-ab");
		await mem.startRun(
			{
				streamId: asStreamId("m-s-ab"),
				runId: rAb,
				requestId: asRequestId("mab"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
				abandonOnRestart: true,
			},
			1,
		);
		await mem.claimRun(rAb, "w1", 10, 1);
		expect(await mem.claimRun(rAb, "w2", 10, 50)).toBeUndefined();
		expect((await mem.getRun(rAb))?.state).toBe("terminal");

		// getNextWakeAt skips expired lease, includes active lease
		const rLease = asRunId("m-lease");
		await mem.startRun(
			{
				streamId: asStreamId("m-sl"),
				runId: rLease,
				requestId: asRequestId("ml"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			1,
		);
		const cLease = (await mem.claimRun(rLease, "w1", 100, 10))!;
		expect(await mem.getNextWakeAt(50)).toBe(110);

		// recordStepStarted once with stale epoch -> transitions to uncertain
		await mem.recordStepStarted(rLease, cLease.leaseEpoch, {
			stepKey: asStepKey("once-s"),
			scope: "",
			ordinalInScope: 0,
			stepKind: "tool",
			policy: "once",
			handlerVersion: 0,
			startedAt: 10,
		});
		// Manually simulate a stale started row with leaseEpoch != current by bumping epoch via release+claim? No, release doesn't touch started; claim only runs recoverInterruptedRunSync on lease takeover. So use direct state for stale once started row!
		const prevRow = mem.state.journalByRun.get(rLease)!.get(asStepKey("once-s"))!;
		mem.state.journalByRun.get(rLease)!.set(asStepKey("once-s"), { ...prevRow, leaseEpoch: cLease.leaseEpoch - 1 });
		const staleOnce = await mem.recordStepStarted(rLease, cLease.leaseEpoch, {
			stepKey: asStepKey("once-s"),
			scope: "",
			ordinalInScope: 0,
			stepKind: "tool",
			policy: "once",
			handlerVersion: 1,
			startedAt: 15,
		});
		expect(staleOnce.status).toBe("uncertain");

		// commitStepOutcome idempotency with handlerVersion===0, invalid signal/duplicate signal conflict, invalid snapshot seq
		await mem.commitStepOutcome(
			rLease,
			cLease.leaseEpoch,
			{
				stepKey: asStepKey("hv0"),
				scope: "",
				ordinalInScope: 1,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: 1,
				handlerVersion: 0,
				startedAt: 10,
				completedAt: 11,
			},
			[],
			11,
		);
		await mem.commitStepOutcome(
			rLease,
			cLease.leaseEpoch,
			{
				stepKey: asStepKey("hv0"),
				scope: "",
				ordinalInScope: 1,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: 1,
				handlerVersion: 2,
				startedAt: 10,
				completedAt: 11,
			},
			[],
			11,
		);
		await expect(
			mem.commitStepOutcome(
				rLease,
				cLease.leaseEpoch,
				{
					stepKey: asStepKey("bad-sig-1"),
					scope: "",
					ordinalInScope: 2,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 2,
					startedAt: 10,
					completedAt: 11,
				},
				[{ kind: "signal", runId: rLease, name: "", requestId: asRequestId("s1"), payload: 1 }],
				11,
			),
		).rejects.toThrow(PreconditionFailedError);
		await expect(
			mem.commitStepOutcome(
				rLease,
				cLease.leaseEpoch,
				{
					stepKey: asStepKey("bad-sig-2"),
					scope: "",
					ordinalInScope: 3,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 2,
					startedAt: 10,
					completedAt: 11,
				},
				[
					{ kind: "signal", runId: rLease, name: "a", requestId: asRequestId("same-r"), payload: 1 },
					{ kind: "signal", runId: rLease, name: "b", requestId: asRequestId("same-r"), payload: 2 },
				],
				11,
			),
		).rejects.toThrow(PreconditionFailedError);
		await expect(
			mem.commitStepOutcome(
				rLease,
				cLease.leaseEpoch,
				{
					stepKey: asStepKey("bad-snap"),
					scope: "",
					ordinalInScope: 4,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 2,
					startedAt: 10,
					completedAt: 11,
				},
				[{ kind: "snapshot", streamId: s, snapshotKind: "k", seq: -5, value: 1 }],
				11,
			),
		).rejects.toThrow(RangeError);

		// cancelRun draining a completing parent when its last foreground child is cancelled
		const rPar = asRunId("m-par");
		const rCh = asRunId("m-ch");
		await mem.startRun(
			{
				streamId: asStreamId("m-sp"),
				runId: rPar,
				requestId: asRequestId("mp"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			1,
		);
		await mem.startRun(
			{
				streamId: asStreamId("m-sc"),
				runId: rCh,
				requestId: asRequestId("mc"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
				parentRunId: rPar,
			},
			1,
		);
		const cp = (await mem.claimRun(rPar, "w1", 5_000, 1))!;
		await mem.completeRun(rPar, cp.leaseEpoch, { status: "completed", value: 1 }, 2);
		expect((await mem.getRun(rPar))?.state).toBe("completing");
		await mem.cancelRun(rPar, "run_cancelled", 3);
		expect((await mem.getRun(rPar))?.state).toBe("terminal");

		// 2. SQLite backend & store close() + empty filters + invalid snapshot seq + withdrawInbox + stale once + completing drain
		const dbPath = join(dir, "test.sqlite");
		const sqStore = await openNodeSqliteStore(dbPath);
		await sqStore.createStream(s);
		await sqStore.close();

		const sqBackend = await openNodeSqliteJournalBackend(join(dir, "test2.sqlite"));
		try {
			await sqBackend.events.createStream(s);
			expect(await sqBackend.events.read(s, { types: [] })).toEqual([]);
			expect(await sqBackend.events.read(s, { limit: 0 })).toEqual([]);
			expect(await sqBackend.events.findLast(s, { types: [] })).toBeUndefined();
			await expect(sqBackend.events.putSnapshot(s, "k", -1, 1)).rejects.toThrow(RangeError);
			const sqAdm = await sqBackend.submitInbox(
				{ streamId: s, requestId: asRequestId("sq-w"), kind: "write", payload: 1 },
				1,
			);
			await sqBackend.withdrawInbox([]);
			if (sqAdm.status === "admitted") {
				await sqBackend.withdrawInbox([sqAdm.inboxId]);
			}
			// Stale started once row -> uncertain on recordStepStarted
			const sr = asRunId("sq-once");
			await sqBackend.startRun(
				{ streamId: s, runId: sr, requestId: asRequestId("sqo"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
				1,
			);
			const sc1 = (await sqBackend.claimRun(sr, "w1", 100, 1))!;
			await sqBackend.recordStepStarted(sr, sc1.leaseEpoch, {
				stepKey: asStepKey("once1"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "tool",
				policy: "once",
				handlerVersion: 1,
				startedAt: 1,
			});
			await sqBackend.db.run(
				`UPDATE ark_journal SET lease_epoch = ? WHERE run_id = ? AND step_key = ?`,
				sc1.leaseEpoch - 1,
				sr,
				asStepKey("once1"),
			);
			const sqUnc = await sqBackend.recordStepStarted(sr, sc1.leaseEpoch, {
				stepKey: asStepKey("once1"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "tool",
				policy: "once",
				handlerVersion: 1,
				startedAt: 2,
			});
			expect(sqUnc.status).toBe("uncertain");
			await sqBackend.completeRun(sr, sc1.leaseEpoch, { status: "completed", value: 1 }, 3);

			// Completing parent drained by cancelRun
			const sp = asRunId("sq-par");
			const sc = asRunId("sq-ch");
			await sqBackend.startRun(
				{
					streamId: asStreamId("sq-sp"),
					runId: sp,
					requestId: asRequestId("sp"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				1,
			);
			await sqBackend.startRun(
				{
					streamId: asStreamId("sq-sc"),
					runId: sc,
					requestId: asRequestId("sc"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: sp,
				},
				1,
			);
			const spClaim = (await sqBackend.claimRun(sp, "w1", 5_000, 1))!;
			await sqBackend.completeRun(sp, spClaim.leaseEpoch, { status: "completed", value: 1 }, 2);
			await sqBackend.cancelRun(sp, "run_cancelled", 3);
			expect((await sqBackend.getRun(sp))?.state).toBe("terminal");

			// reopen where a running run disappears/changes mid-loop is covered via db wrapper or multi-run cancel
			const sr2 = asRunId("sq-reopen-par");
			const sr2c = asRunId("sq-reopen-ch");
			await sqBackend.startRun(
				{
					streamId: asStreamId("sq-rp"),
					runId: sr2,
					requestId: asRequestId("srp"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					abandonOnRestart: true,
				},
				1,
			);
			await sqBackend.startRun(
				{
					streamId: asStreamId("sq-rc"),
					runId: sr2c,
					requestId: asRequestId("src"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: sr2,
				},
				1,
			);
			await sqBackend.claimRun(sr2, "w1", 5_000, 1);
			await sqBackend.claimRun(sr2c, "w1", 5_000, 1);
			await sqBackend.reopen(2);
			expect((await sqBackend.getRun(sr2))?.state).toBe("terminal");

			const wrappedStore = await sqliteStore(sqBackend.db);
			await wrappedStore.close();
		} catch (e) {
			await sqBackend.close().catch(() => {});
			throw e;
		}

		// 3. JSONL store/node/reader/frame-log edges
		const jDir1 = join(dir, "jsonl-1");
		const jStore1 = await openNodeJsonlStore(jDir1);
		await jStore1.createStream(s);
		await jStore1.close();

		const jDir2 = join(dir, "jsonl-2");
		const fsEnv = new NodeExecutionEnv({ cwd: dir });
		const jStore2 = await jsonlStore(jDir2, fsEnv);
		await jStore2.createStream(s);
		await jStore2.close();

		const jDir3 = join(dir, "jsonl-3");
		const jb = await openNodeJsonlJournalBackend(jDir3);
		const jAdm = await jb.submitInbox({ streamId: s, requestId: asRequestId("jw"), kind: "write", payload: 1 }, 1);
		await jb.withdrawInbox([]);
		if (jAdm.status === "admitted") {
			await jb.withdrawInbox([jAdm.inboxId], "done");
			await jb.withdrawInbox([jAdm.inboxId]);
		}
		// consumeSignal clearing expiredSignals -> forcedPersist in jsonl
		const jr = asRunId("jr-sig");
		await jb.startRun(
			{ streamId: s, runId: jr, requestId: asRequestId("jrs"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
			1,
		);
		const jClaim = (await jb.claimRun(jr, "w1", 5_000, 1))!;
		await jb.expireSignal(jr, jClaim.leaseEpoch, asStepKey("w1"), "sigA", 2);
		await jb.consumeSignal(jr, jClaim.leaseEpoch, asStepKey("w2"), "sigA", 3);
		// R3-EN-4: deliverSignal deadline expiration persists across JSONL reopen
		await jb.suspendRun(
			jr,
			jClaim.leaseEpoch,
			"sleeping",
			100,
			{ signals: [{ stepKey: asStepKey("w-exp"), name: "sigExp", until: 100 }] },
			10,
		);
		expect(await jb.deliverSignal(jr, "sigExp", asRequestId("jexp1"), 1, 200)).toBe("closed");
		await jb.claimRun(jr, "w1", 5_000, 201);
		await jb.close();
		const jbReopened = await openNodeJsonlJournalBackend(jDir3);
		await jbReopened.reopen(202);
		expect(await jbReopened.deliverSignal(jr, "sigExp", asRequestId("jexp2"), 2, 203)).toBe("closed");
		await jbReopened.close();
		await expect(jb.listInbox("stream", s)).rejects.toThrow("closed");

		// Reader blank line + close() waking active tail()
		await appendFile(join(jDir3, "main.jsonl"), "\n\n");
		const jReader = await openNodeJsonlReader(jDir3);
		const tailDone = (async () => {
			for await (const _e of jReader.tail(s, { pollMs: 5_000 })) {
				// wait for close()
			}
		})();
		await new Promise((r) => setTimeout(r, 20));
		await jReader.close();
		await tailDone;

		// 4. IndexedDB backend compact(), withdrawInbox(), closed/poisoned #read & compact(), error/abort replaceFramesInIdb, indexedDbStore.close()
		const idb = createFakeIndexedDb();
		const idbStoreOnly = await indexedDbStore("db-store", { indexedDB: idb });
		await idbStoreOnly.createStream(s);
		await idbStoreOnly.close();

		const idbBack = await indexedDbBackend("db-main", { indexedDB: idb });
		const idbAdm = await idbBack.submitInbox(
			{ streamId: s, requestId: asRequestId("iw"), kind: "write", payload: 1 },
			1,
		);
		await idbBack.withdrawInbox([]);
		if (idbAdm.status === "admitted") {
			await idbBack.withdrawInbox([idbAdm.inboxId], "test");
			await idbBack.withdrawInbox([idbAdm.inboxId]);
		}
		// claimRun transition running->terminal (abandonOnRestart) + consumeSignal clearing expiredSignals
		const ir = asRunId("ir-ab");
		await idbBack.startRun(
			{
				streamId: asStreamId("is-ab"),
				runId: ir,
				requestId: asRequestId("ira"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
				abandonOnRestart: true,
			},
			1,
		);
		await idbBack.claimRun(ir, "w1", 10, 1);
		await idbBack.claimRun(ir, "w2", 10, 50);
		const ir2 = asRunId("ir-sig");
		await idbBack.startRun(
			{
				streamId: asStreamId("is-sig"),
				runId: ir2,
				requestId: asRequestId("irs"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			1,
		);
		const ir2c = (await idbBack.claimRun(ir2, "w1", 5_000, 1))!;
		await idbBack.expireSignal(ir2, ir2c.leaseEpoch, asStepKey("s1"), "sigB", 2);
		await idbBack.consumeSignal(ir2, ir2c.leaseEpoch, asStepKey("s2"), "sigB", 3);
		// R3-EN-4: deliverSignal deadline expiration persists across IndexedDB reopen
		await idbBack.suspendRun(
			ir2,
			ir2c.leaseEpoch,
			"sleeping",
			100,
			{ signals: [{ stepKey: asStepKey("s-exp"), name: "sigIdbExp", until: 100 }] },
			10,
		);
		expect(await idbBack.deliverSignal(ir2, "sigIdbExp", asRequestId("iexp1"), 1, 200)).toBe("closed");
		await idbBack.claimRun(ir2, "w1", 5_000, 201);
		const compactStats = await idbBack.compact();
		expect(compactStats.beforeFrames).toBeGreaterThanOrEqual(compactStats.afterFrames);
		// Close while compact is queued to hit inner closed guard inside compact()
		const pComp = idbBack.compact();
		await idbBack.close();
		await pComp.catch(() => {});
		const idbReopened = await indexedDbBackend("db-main", { indexedDB: idb });
		await idbReopened.reopen(202);
		expect(await idbReopened.deliverSignal(ir2, "sigIdbExp", asRequestId("iexp2"), 2, 203)).toBe("closed");
		await idbReopened.close();
		await expect(idbBack.compact()).rejects.toThrow("closed");
		await expect(idbBack.listInbox("stream", s)).rejects.toThrow("closed");

		// IndexedDB compact error & abort transaction failure branches
		for (const failCompact of ["error", "abort"] as const) {
			const failIdb = createFakeIndexedDb({ failCompact });
			const fb = await indexedDbBackend(`db-fail-${failCompact}`, { indexedDB: failIdb });
			await fb.events.createStream(s);
			await expect(fb.compact()).rejects.toThrow(/idb_compact_err|compact transaction/);
			await fb.close();
		}
	});

	it("enforces single-writer exclusivity across tabs and handles without losing acknowledged writes", async () => {
		const createSharedLockManager = (): IndexedDbLockManager => {
			const held = new Set<string>();
			return {
				async request(lockName, options, callback) {
					if (options.ifAvailable && held.has(lockName)) {
						return callback(null);
					}
					held.add(lockName);
					try {
						return await callback({ name: lockName, mode: options.mode ?? "exclusive" });
					} finally {
						held.delete(lockName);
					}
				},
			};
		};

		// Two simulated tabs sharing one IDBFactory and one LockManager: second writable open is rejected
		const sharedIdb = new IDBFactory();
		const sharedLocks = createSharedLockManager();
		const dbName = `multi-tab-${Date.now()}`;
		const tab1 = await indexedDbBackend(dbName, { indexedDB: sharedIdb, locks: sharedLocks });
		expect(await tab1.events.compareAndSetRecord("ns", "k", null, "from-tab-1")).toEqual({ ok: true, version: 1 });

		await expect(indexedDbBackend(dbName, { indexedDB: sharedIdb, locks: sharedLocks })).rejects.toThrow(
			IndexedDbJournalLockedError,
		);

		// Read-only handles can inspect committed state concurrently while tab1 holds the writer lock
		const roTab = await indexedDbBackend(dbName, { indexedDB: sharedIdb, locks: sharedLocks, readOnly: true });
		expect((await roTab.events.getRecord("ns", "k"))?.value).toBe("from-tab-1");
		await expect(roTab.events.compareAndSetRecord("ns", "k", 1, "nope")).rejects.toThrow(IndexedDbJournalReadOnlyError);
		await roTab.close();

		// Even with an independent LockManager, a second writable open on the same IDBFactory in-process is rejected
		const independentLocks = createSharedLockManager();
		await expect(indexedDbBackend(dbName, { indexedDB: sharedIdb, locks: independentLocks })).rejects.toThrow(
			IndexedDbJournalLockedError,
		);

		// Closing tab1 (even idempotently twice) releases the lock so tab2 can take over and build on tab1's commit
		await tab1.close();
		await tab1.close();

		const tab2 = await indexedDbBackend(dbName, { indexedDB: sharedIdb, locks: sharedLocks });
		expect(await tab2.events.compareAndSetRecord("ns", "k", null, "stale-create")).toEqual({
			ok: false,
			currentVersion: 1,
		});
		expect(await tab2.events.compareAndSetRecord("ns", "k", 1, "from-tab-2")).toEqual({ ok: true, version: 2 });
		await tab2.close();

		const reopened = await indexedDbBackend(dbName, { indexedDB: sharedIdb, locks: sharedLocks });
		expect(await reopened.events.getRecord("ns", "k")).toMatchObject({ value: "from-tab-2", version: 2 });
		await reopened.close();

		// Same-process duplicate open without LockManager rejects concurrently and recovers after close
		const localIdb = new IDBFactory();
		const [firstOpen, secondOpen] = await Promise.allSettled([
			indexedDbBackend("same-proc", { indexedDB: localIdb }),
			indexedDbBackend("same-proc", { indexedDB: localIdb }),
		]);
		const fulfilled = [firstOpen, secondOpen].filter((r) => r.status === "fulfilled");
		const rejected = [firstOpen, secondOpen].filter((r) => r.status === "rejected");
		expect(fulfilled).toHaveLength(1);
		expect(rejected).toHaveLength(1);
		expect((rejected[0] as PromiseRejectedResult).reason).toBeInstanceOf(IndexedDbJournalLockedError);
		await (fulfilled[0] as PromiseFulfilledResult<IndexedDbJournalBackend>).value.close();

		// Default global navigator.locks is used automatically when globalThis.indexedDB is used
		const prevIdb = globalThis.indexedDB;
		const prevNav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
		const globalLocks = createSharedLockManager();
		(globalThis as { indexedDB?: IDBFactory }).indexedDB = localIdb;
		Object.defineProperty(globalThis, "navigator", {
			value: { locks: globalLocks },
			configurable: true,
			writable: true,
		});
		try {
			const g1 = await indexedDbBackend("global-nav-db");
			// Isolated custom IDBFactory does not contend on global navigator.locks
			const isolated = await indexedDbBackend("global-nav-db", { indexedDB: new IDBFactory() });
			await isolated.close();
			await expect(indexedDbBackend("global-nav-db")).rejects.toThrow(IndexedDbJournalLockedError);
			await g1.close();

			// Missing global navigator falls back cleanly to in-process writer lock
			Object.defineProperty(globalThis, "navigator", {
				value: undefined,
				configurable: true,
				writable: true,
			});
			const noNav = await indexedDbBackend("no-nav-db");
			await expect(indexedDbBackend("no-nav-db")).rejects.toThrow(IndexedDbJournalLockedError);
			await noNav.close();
		} finally {
			(globalThis as { indexedDB?: IDBFactory }).indexedDB = prevIdb;
			if (prevNav) Object.defineProperty(globalThis, "navigator", prevNav);
			else Reflect.deleteProperty(globalThis, "navigator");
		}

		// Rejecting LockManager propagates cleanly without hanging
		const brokenLocks: IndexedDbLockManager = {
			request: () => Promise.reject(new Error("locks unavailable")),
		};
		await expect(indexedDbBackend("broken-lock-db", { indexedDB: localIdb, locks: brokenLocks })).rejects.toThrow(
			"locks unavailable",
		);
	});

	it("persists replaced expired signal step keys across reopen in JSONL and IndexedDB", async () => {
		const dir = await makeTempDir("evu-expired-replace-");
		const s = asStreamId("s-exp-replace");

		const verifyBackend = async (
			open: () => Promise<
				Awaited<ReturnType<typeof openNodeJsonlJournalBackend>> | Awaited<ReturnType<typeof indexedDbBackend>>
			>,
			runId: ReturnType<typeof asRunId>,
		) => {
			const b1 = await open();
			await b1.startRun(
				{
					streamId: s,
					runId,
					requestId: asRequestId(`req-${runId}`),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				1,
			);
			const claimed = (await b1.claimRun(runId, "w1", 5_000, 1))!;
			await b1.expireSignal(runId, claimed.leaseEpoch, asStepKey("s1"), "sig", 10);
			await b1.suspendRun(
				runId,
				claimed.leaseEpoch,
				"sleeping",
				100,
				{ signals: [{ stepKey: asStepKey("s2"), name: "sig", until: 100 }] },
				20,
			);
			expect(await b1.deliverSignal(runId, "sig", asRequestId(`exp-${runId}`), 1, 200)).toBe("closed");
			await b1.close();

			const b2 = await open();
			expect(await b2.deliverSignal(runId, "sig", asRequestId(`after-${runId}`), 2, 50)).toBe("closed");
			await b2.close();
		};

		await verifyBackend(() => openNodeJsonlJournalBackend(join(dir, "jsonl")), asRunId("r-jsonl-exp-replace"));
		const idb = createFakeIndexedDb();
		await verifyBackend(() => indexedDbBackend("db-exp-replace", { indexedDB: idb }), asRunId("r-idb-exp-replace"));

		let lockReleased = false;
		let finishLockRelease!: () => void;
		const slowLocks = {
			async request<T>(
				_name: string,
				_opts: { readonly mode?: "exclusive" | "shared"; readonly ifAvailable?: boolean },
				cb: (lock: unknown | null) => Promise<T> | T,
			): Promise<T> {
				const res = await cb({});
				await new Promise<void>((r) => {
					finishLockRelease = r;
				});
				lockReleased = true;
				return res;
			},
		};
		const idbSlow = await indexedDbBackend("db-slow-close", { indexedDB: idb, locks: slowLocks });
		const c1 = idbSlow.close();
		const c2 = idbSlow.close();
		let c2ResolvedEarly = false;
		void c2.then(() => {
			if (!lockReleased) c2ResolvedEarly = true;
		});
		await new Promise((r) => setTimeout(r, 15));
		expect(c2ResolvedEarly).toBe(false);
		finishLockRelease();
		await Promise.all([c1, c2]);
		expect(lockReleased).toBe(true);
	});
});
