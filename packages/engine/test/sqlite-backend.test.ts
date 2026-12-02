import { describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
	ExpectedHeadMismatchError,
	InvalidCommitEffectError,
	MemoryJournalBackend,
	PreconditionFailedError,
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEngine,
} from "../src/index.ts";
import {
	openDurableObjectSqliteJournalBackend,
	openDurableObjectSqliteStore,
} from "../src/stores/sqlite/cloudflare.ts";
import { NodeSqliteDatabase, openNodeSqliteJournalBackend, openNodeSqliteStore } from "../src/stores/sqlite/node.ts";
import { SqliteJournalBackend, sqliteBackend, sqliteStore } from "../src/stores/sqlite/store.ts";
import { createMockDurableObjectStorage } from "./helpers/fakes.ts";
import { NODE_FIXTURE_TEST_TIMEOUT_MS, spawnNodeFixture } from "./helpers/node-process.ts";

describe("@evu/engine/sqlite adapters and SqliteJournalBackend semantics", () => {
	it("requires explicit creation to conditionally write a snapshot on a missing stream", async () => {
		const events = await openNodeSqliteStore(":memory:");
		try {
			const id = asStreamId("missing");
			await expect(events.tryWriteStreamSnapshot!(id, { kind: "config", expectedStream: false })).rejects.toThrow(
				"does not exist",
			);
			expect(await events.getStream(id)).toBeUndefined();
			for (const operation of ["createStream", "getStream", "getSnapshot", "putSnapshot"] as const) {
				const method = events[operation];
				Object.defineProperty(events, operation, { value: method.bind(events) });
				expect(events.tryWriteStreamSnapshot).toBeUndefined();
				Object.defineProperty(events, operation, { value: method });
			}
			expect(events.tryWriteStreamSnapshot).toBeTypeOf("function");
		} finally {
			await events.close();
		}
	});

	it("covers journalEngine notifyCommitted error isolation, default clock, sqlite-node modes/errors, and Cloudflare DO adapter", async () => {
		// journalEngine with transactional backend without .now (covers fallback clock)
		const mem = new MemoryJournalBackend();
		const txNoNow = Object.assign(Object.create(Object.getPrototypeOf(mem)), mem, {
			now: undefined,
			capabilities: { ...mem.capabilities, transactionalAdmit: true },
			admitInTransaction: async (_tx: unknown, draft: Parameters<typeof mem.submitInbox>[0], now: number) =>
				mem.submitInbox(draft, now),
		});
		const eng0 = await createEngine(txNoNow);
		await eng0.admitInTransaction({} as never, {
			streamId: asStreamId("t0"),
			requestId: asRequestId("q0"),
			kind: "write",
			payload: 1,
		});
		await eng0.close();

		const dir = await mkdtemp(join(tmpdir(), "evu-j-node-"));
		try {
			const dbPath = join(dir, "db.sqlite");
			// L10: invalid synchronous mode rejected at runtime
			await expect(openNodeSqliteJournalBackend(dbPath, { synchronous: "OFF" as "FULL" })).rejects.toThrow(RangeError);

			// M14 & M13: read-only on uninitialized DB fails cleanly and closes handle
			const emptyPath = join(dir, "empty.sqlite");
			const rawEmpty = new DatabaseSync(emptyPath);
			rawEmpty.close();
			await expect(openNodeSqliteJournalBackend(emptyPath, { mode: "read-only" })).rejects.toThrow(
				/schema not initialized/,
			);

			// Initialize with prefix + NORMAL + external timers + openNodeSqliteStore
			const b = await openNodeSqliteJournalBackend(dbPath, {
				prefix: "app_",
				now: () => 1000,
				timers: "external",
				synchronous: "NORMAL",
			});
			expect(b.capabilities.durableMarkers).toBe("os-cache");
			expect(b.capabilities.timers).toBe("external");
			const eng = await createEngine(b);
			const s = asStreamId("s1");
			await eng.events.createStream(s);
			eng.notifyCommitted(s);
			await eng.close();
			// M1: calling notifyCommitted on closed engine must NOT cause unhandled rejection!
			eng.notifyCommitted(s);
			await new Promise((r) => setTimeout(r, 10));

			// Read-only reopen succeeds without running DDL (M14), reopen() is a no-op
			const ro = await openNodeSqliteJournalBackend(dbPath, { prefix: "app_", mode: "read-only" });
			await ro.reopen(2000);
			expect((await ro.events.getStream(s))?.streamId).toBe(s);
			await ro.close();

			// openNodeSqliteJournalBackend & openNodeSqliteStore default options
			const defB = await openNodeSqliteJournalBackend(join(dir, "default.sqlite"));
			await defB.close();
			const store = await openNodeSqliteStore(join(dir, "store.sqlite"));
			try {
				await store.createStream(asStreamId("st1"));
				expect((await store.getStream(asStreamId("st1")))?.streamId).toBe("st1");
			} finally {
				await store.close();
			}

			// Pre-existing SQLite DB without fork_parent_head_seq migrates idempotently on open
			const legacyPath = join(dir, "legacy-streams.sqlite");
			const rawLegacy = new DatabaseSync(legacyPath);
			rawLegacy.exec(`
				CREATE TABLE ark_streams (
					stream_id TEXT PRIMARY KEY,
					root_stream_id TEXT NOT NULL,
					parent_stream_id TEXT,
					fork_seq INTEGER,
					next_seq INTEGER NOT NULL DEFAULT 1,
					owner_run_id TEXT,
					format_version INTEGER NOT NULL DEFAULT 1,
					metadata_json TEXT NOT NULL DEFAULT '{}',
					created_at INTEGER NOT NULL
				);
			`);
			rawLegacy.close();
			const migrated = await openNodeSqliteJournalBackend(legacyPath);
			await migrated.events.createStream(asStreamId("legacy-root"));
			await migrated.events.append(asStreamId("legacy-root"), [{ type: "e", payload: 1, schemaVersion: 1 }]);
			const forked = await migrated.events.createStream(asStreamId("legacy-fork"), {
				fork: { parentId: asStreamId("legacy-root"), forkSeq: 1 },
			});
			expect(forked.forkParentHeadSeq).toBe(1);
			await migrated.close();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}

		// Cloudflare Durable Object adapter + store helper
		const do1 = createMockDurableObjectStorage();
		try {
			const cfBackend = await openDurableObjectSqliteJournalBackend(do1.storage);
			expect(cfBackend.capabilities.timers).toBe("external");
			expect(cfBackend.capabilities.durableMarkers).toBe("fsync");
			await cfBackend.events.createStream(asStreamId("cf-s"));
			await cfBackend.events.append(asStreamId("cf-s"), [{ type: "msg", payload: "hi", schemaVersion: 1 }]);
			expect((await cfBackend.events.read(asStreamId("cf-s"))).length).toBe(1);
			await cfBackend.close();
		} finally {
			do1.close();
		}
		const do2 = createMockDurableObjectStorage();
		try {
			const cfStore = await openDurableObjectSqliteStore(do2.storage);
			await cfStore.createStream(asStreamId("cf-s2"));
			expect((await cfStore.getStream(asStreamId("cf-s2")))?.streamId).toBe("cf-s2");
		} finally {
			do2.close();
		}
	});

	it("C1, M3, M7, M8, M10, L3, L4: fork-of-fork, findLast, CAS tombstones, prefix/limit, idempotent appends", async () => {
		const db = new NodeSqliteDatabase(new DatabaseSync(":memory:"));
		const b = await sqliteBackend(db);
		const store = await sqliteStore(new NodeSqliteDatabase(new DatabaseSync(":memory:")));
		await store.createStream(asStreamId("ss"));

		// C1: Fork-of-fork (G -> P@8 -> C@5) narrows maxSeq with Math.min for events, findLast, and snapshots
		const g = asStreamId("g");
		const p = asStreamId("p");
		const c = asStreamId("c");
		await b.events.createStream(g, { metadata: { root: true } });
		await b.events.append(
			g,
			Array.from({ length: 10 }, (_, i) => ({
				type: i % 2 === 0 ? "even" : "odd",
				payload: `g${i + 1}`,
				schemaVersion: 1,
				...(i === 0 ? { meta: { first: true } } : {}),
			})),
		);
		await b.events.putSnapshot(g, "snap", 4, "g4");
		await b.events.putSnapshot(g, "snap", 4, "g4-v2");
		await b.events.putSnapshot(g, "snap", 7, "g7");
		await b.events.createStream(p, { fork: { parentId: g, forkSeq: 8 } });
		await b.events.append(p, [{ type: "even", payload: "p9", schemaVersion: 1 }]);
		await b.events.putSnapshot(p, "snap", 9, "p9");
		await b.events.createStream(c, { fork: { parentId: p, forkSeq: 5 } });
		await b.events.append(c, [{ type: "even", payload: "c6", schemaVersion: 1 }]);
		await b.events.putSnapshot(c, "snap", 2, "c2-older");

		expect((await b.events.read(c)).map((e) => [e.seq, e.payload])).toEqual([
			[1, "g1"],
			[2, "g2"],
			[3, "g3"],
			[4, "g4"],
			[5, "g5"],
			[6, "c6"],
		]);
		expect((await b.events.read(c))[0]?.meta).toEqual({ first: true });
		expect(
			(await b.events.read(c, { afterSeq: 2, upToSeq: 5, types: ["even"], direction: "desc", limit: 1 })).map(
				(e) => e.seq,
			),
		).toEqual([5]);
		expect(await b.events.read(asStreamId("missing"))).toEqual([]);
		expect(await b.events.getStream(asStreamId("missing"))).toBeUndefined();
		expect((await b.events.findLast(c, { types: ["odd"], upToSeq: 5 }))?.seq).toBe(4);
		expect((await b.events.findLast(c))?.seq).toBe(6);
		expect(await b.events.findLast(c, { types: ["nonexistent"] })).toBeUndefined();
		expect(await b.events.getSnapshot(c, "snap")).toEqual({ seq: 4, value: "g4-v2" });
		expect(await b.events.getSnapshot(c, "snap", 1)).toBeUndefined();
		expect(await b.events.getSnapshot(p, "snap", 8)).toEqual({ seq: 7, value: "g7" });

		// M10: createStream validation & conflict detection
		await expect(
			b.events.createStream(asStreamId("x1"), { fork: { parentId: asStreamId("no"), forkSeq: 0 } }),
		).rejects.toThrow();
		await expect(b.events.createStream(asStreamId("x2"), { fork: { parentId: g, forkSeq: 99 } })).rejects.toThrow(
			RangeError,
		);
		await expect(b.events.createStream(c, { fork: { parentId: g, forkSeq: 5 } })).rejects.toThrow(
			PreconditionFailedError,
		);
		expect((await b.events.createStream(c, { fork: { parentId: p, forkSeq: 5 } })).streamId).toBe(c);

		// M7 & M8: empty append, expectedHeadSeq mismatch, idempotent append returns real headSeq and rejects conflict
		const dbDef = new NodeSqliteDatabase(new DatabaseSync(":memory:"));
		const bDef = await SqliteJournalBackend.open(dbDef);
		await bDef.close();
		const se = asStreamId("s-emp");
		await b.events.createStream(se);
		expect(await b.events.append(se, [])).toEqual({ firstSeq: 1, lastSeq: 0, headSeq: 0 });
		const idemp = { runId: asRunId("r1"), stepKey: asStepKey("k1"), effectIdx: 0 };
		expect(
			await b.events.append(se, [{ type: "a", payload: 1, schemaVersion: 1, meta: { m: 1 } }], { idempotency: idemp }),
		).toEqual({
			firstSeq: 1,
			lastSeq: 1,
			headSeq: 1,
		});
		await b.events.append(se, [{ type: "a", payload: 2, schemaVersion: 1 }]);
		expect(
			await b.events.append(se, [{ type: "a", payload: 1, schemaVersion: 1, meta: { m: 1 } }], { idempotency: idemp }),
		).toEqual({
			firstSeq: 1,
			lastSeq: 1,
			headSeq: 2,
		});
		await expect(
			b.events.append(se, [{ type: "a", payload: 999, schemaVersion: 1 }], { idempotency: idemp }),
		).rejects.toThrow(PreconditionFailedError);
		await expect(
			b.events.append(se, [{ type: "a", payload: 3, schemaVersion: 1 }], { expectedHeadSeq: 0 }),
		).rejects.toThrow(ExpectedHeadMismatchError);

		// M3 & L4: Record CAS tombstones prevent ABA + SQL prefix/limit listing
		expect(await b.events.compareAndSetRecord("ns", "missing", null, null)).toEqual({
			ok: false,
			currentVersion: null,
		});
		expect(await b.events.compareAndSetRecord("ns", "k", null, "v1")).toEqual({ ok: true, version: 1 });
		expect(await b.events.compareAndSetRecord("ns", "k", 99, "bad")).toEqual({ ok: false, currentVersion: 1 });
		expect(await b.events.compareAndSetRecord("ns", "k", 1, null)).toEqual({ ok: true, version: 2 });
		expect(await b.events.getRecord("ns", "k")).toBeUndefined();
		expect(await b.events.compareAndSetRecord("ns", "k", null, "v3")).toEqual({ ok: true, version: 3 });
		expect(await b.events.compareAndSetRecord("ns", "k", 1, "aba")).toEqual({ ok: false, currentVersion: 3 });
		expect((await b.events.getRecord("ns", "k"))?.version).toBe(3);
		await b.events.compareAndSetRecord("ns", "pre/1", null, 1);
		await b.events.compareAndSetRecord("ns", "pre/2", null, 2);
		expect((await b.events.listRecords("ns")).map((r) => r.key)).toEqual(["k", "pre/1", "pre/2"]);
		expect((await b.events.listRecords("ns", { prefix: "pre/", limit: 1 })).map((r) => r.key)).toEqual(["pre/1"]);
		await b.close();
	});

	it("C5, C6, H1-H4, H8-H10, M4-M12: reopen, releaseRun, signals, steps, effects, waits, cancels, and lease takeover limit", async () => {
		const db = new NodeSqliteDatabase(new DatabaseSync(":memory:"));
		const b = await SqliteJournalBackend.open(db, { now: () => 100 });
		const s = asStreamId("s-tx");
		const s2 = asStreamId("s-tx-2");
		await b.events.createStream(s);
		await b.events.createStream(s2);

		// M4 & M5 & L9: transient idle/busy rejections NOT cached; payload mismatch -> request_id_conflict
		expect(
			await b.submitInbox(
				{ streamId: s, requestId: asRequestId("r-idle"), kind: "input", whenIdle: "reject", payload: 1 },
				10,
			),
		).toEqual({
			status: "rejected",
			reason: "idle",
		});
		const adm1 = await b.submitInbox(
			{
				streamId: s,
				requestId: asRequestId("r-start"),
				kind: "continue",
				payload: { a: 1 },
				onAbort: "keep",
				afterFailedRun: "keep",
				notify: { runId: asRunId("n"), name: "done" },
				startHandler: { handler: "h", input: {}, pinned: {}, abandonOnRestart: true, restartLimit: 2 },
			},
			10,
		);
		expect(adm1.status).toBe("admitted");
		const run1 = adm1.status === "admitted" ? adm1.runId! : asRunId("x");
		expect(
			await b.submitInbox({ streamId: s, requestId: asRequestId("r-start"), kind: "continue", payload: { a: 2 } }, 10),
		).toEqual({ status: "rejected", reason: "request_id_conflict" });
		expect(
			await b.submitInbox(
				{ streamId: s, requestId: asRequestId("r-busy"), kind: "input", whenBusy: "reject", payload: 1 },
				10,
			),
		).toEqual({ status: "rejected", reason: "busy" });
		const steer = await b.submitInbox(
			{ streamId: s, requestId: asRequestId("r-steer"), kind: "input", whenBusy: "steer", payload: "s" },
			10,
		);
		const steerId = steer.status === "admitted" ? steer.inboxId : asInboxId("x");
		await b.events.compareAndSetRecord("sub", "k-wr", null, { old: true });
		await b.events.compareAndSetRecord("sub", "k-wr", 1, null);
		const writeSub = await b.submitInbox(
			{
				streamId: s,
				requestId: asRequestId("r-wr"),
				kind: "write",
				payload: "w",
				record: { namespace: "sub", key: "k-wr", value: { ok: true } },
			},
			10,
		);
		expect((await b.events.getRecord("sub", "k-wr"))?.value).toEqual({ ok: true });
		// Parked abort-hook run transitions to pending on cancelRun instead of terminal
		const rAh = asRunId("r-ah-sql");
		await b.startRun(
			{ streamId: s2, runId: rAh, requestId: asRequestId("q-ah"), handler: "h", input: null, pinned: {}, startSeq: 0 },
			10,
		);
		const cAh = (await b.claimRun(rAh, "owner-1", 1000, 10))!;
		await b.addRunPatch(rAh, cAh.leaseEpoch, "ark:abort_hook");
		await b.suspendRun(
			rAh,
			cAh.leaseEpoch,
			"sleeping",
			undefined,
			{ signals: [{ stepKey: asStepKey("w"), name: "go" }] },
			10,
		);
		await b.cancelRun(rAh, "run_cancelled", 11);
		const ahAfter = await b.getRun(rAh);
		expect(ahAfter?.state).toBe("pending");
		expect(ahAfter?.cancelRequested).toBe(true);
		const cAh2 = (await b.claimRun(rAh, "owner-1", 1000, 12))!;
		await b.completeRun(rAh, cAh2.leaseEpoch, { status: "completed", value: "cleaned" }, 13);
		const writeId = writeSub.status === "admitted" ? writeSub.inboxId : asInboxId("w");

		// H9: startRun colliding runId throws PreconditionFailedError
		await expect(
			b.startRun(
				{
					streamId: s2,
					runId: run1,
					requestId: asRequestId("other"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				10,
			),
		).rejects.toThrow(PreconditionFailedError);

		// Claim, addRunPatch idempotency, recordStepStarted, H3 nulling & no-overwrite, H4 policy inside tx, effects
		const c1 = (await b.claimRun(run1, "owner-1", 1000, 10))!;
		// While writer lock is held, submitInbox hits #isStreamBusyTx writer check!
		expect(
			await b.submitInbox(
				{ streamId: s, requestId: asRequestId("r-busy-w"), kind: "input", whenBusy: "reject", payload: 1 },
				10,
			),
		).toEqual({ status: "rejected", reason: "busy" });
		expect(await b.claimRun(run1, "owner-2", 1000, 20)).toBeUndefined();
		await b.addRunPatch(run1, c1.leaseEpoch, "p1");
		await b.addRunPatch(run1, c1.leaseEpoch, "p1");

		// H3: recordStepStarted on once step, then H4 commitStepOutcome with entry.policy="safe" still enforces stored "once" policy!
		await b.recordStepStarted(run1, c1.leaseEpoch, {
			stepKey: asStepKey("once-s"),
			scope: "",
			ordinalInScope: 0,
			stepKind: "tool",
			policy: "once",
			handlerVersion: 1,
			startedAt: 10,
		});
		await expect(
			b.commitStepOutcome(
				run1,
				c1.leaseEpoch,
				{
					stepKey: asStepKey("once-s"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "tool",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 10,
					completedAt: 10,
				},
				[{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: 1 }],
				10,
			),
		).rejects.toThrow(InvalidCommitEffectError);

		// Commit all effect kinds (empty append, foreign append, snapshot without seq, record.cas, inbox.deliver, inbox.withdraw, signal, child.start)
		const comm = await b.commitStepOutcome(
			run1,
			c1.leaseEpoch,
			{
				stepKey: asStepKey("eff-all"),
				scope: "",
				ordinalInScope: 1,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: "ok",
				handlerVersion: 1,
				startedAt: 10,
				completedAt: 15,
			},
			[
				{ kind: "append", streamId: s2, expectedHeadSeq: 0, events: [] },
				{ kind: "append", streamId: s2, expectedHeadSeq: 0, events: [{ type: "e", payload: 1, schemaVersion: 1 }] },
				{ kind: "snapshot", streamId: s2, snapshotKind: "sn", value: { ok: 1 } },
				{ kind: "record.cas", namespace: "ns", key: "rk", expectedVersion: null, value: "v1" },
				{ kind: "inbox.deliver", ids: [steerId] },
				{ kind: "inbox.withdraw", ids: [writeId], reason: "drop" },
				{ kind: "signal", runId: run1, name: "self-sig", requestId: asRequestId("ss1"), payload: { s: 1 } },
			],
			15,
		);
		expect(comm.appendRanges).toEqual([{ streamId: s2, firstSeq: 1, lastSeq: 1 }]);
		expect(comm.headSeq).toBe(1);
		// Idempotent repeat of completed step & recordStepStarted does NOT overwrite completed step
		expect(
			(
				await b.commitStepOutcome(
					run1,
					c1.leaseEpoch,
					{
						stepKey: asStepKey("eff-all"),
						scope: "",
						ordinalInScope: 1,
						stepKind: "custom",
						policy: "safe",
						status: "completed",
						value: "ok",
						handlerVersion: 1,
						startedAt: 10,
						completedAt: 15,
					},
					[],
					15,
				)
			).status,
		).toBe("completed");
		expect(
			(
				await b.recordStepStarted(run1, c1.leaseEpoch, {
					stepKey: asStepKey("eff-all"),
					scope: "",
					ordinalInScope: 1,
					stepKind: "custom",
					policy: "safe",
					handlerVersion: 1,
					startedAt: 20,
				})
			).status,
		).toBe("completed");

		// Failed preconditions in commitStepOutcome (record.cas fail, inbox.deliver non-pending, M11 invalid signal)
		await expect(
			b.commitStepOutcome(
				run1,
				c1.leaseEpoch,
				{
					stepKey: asStepKey("bad-cas"),
					scope: "",
					ordinalInScope: 2,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 15,
					completedAt: 15,
				},
				[{ kind: "record.cas", namespace: "ns", key: "rk", expectedVersion: 99, value: "x" }],
				15,
			),
		).rejects.toThrow(PreconditionFailedError);
		await expect(
			b.commitStepOutcome(
				run1,
				c1.leaseEpoch,
				{
					stepKey: asStepKey("bad-in"),
					scope: "",
					ordinalInScope: 2,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 15,
					completedAt: 15,
				},
				[{ kind: "inbox.deliver", ids: [steerId] }],
				15,
			),
		).rejects.toThrow(PreconditionFailedError);
		await expect(
			b.commitStepOutcome(
				run1,
				c1.leaseEpoch,
				{
					stepKey: asStepKey("bad-sig"),
					scope: "",
					ordinalInScope: 2,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 15,
					completedAt: 15,
				},
				[{ kind: "signal", runId: run1, name: "", requestId: asRequestId("bs"), payload: 1 }],
				15,
			),
		).rejects.toThrow(PreconditionFailedError);

		// C6 & H1: signal consume idempotency + per-stepKey expiry + signal validation
		expect(await b.deliverSignal(asRunId("missing"), "n", asRequestId("m"), 1, 15)).toBe("not_found");
		expect(await b.deliverSignal(run1, "diff-name", asRequestId("ss1"), 1, 15)).toBe("invalid");
		const sig1 = await b.consumeSignal(run1, c1.leaseEpoch, asStepKey("w1"), "self-sig", 15);
		const sig2 = await b.consumeSignal(run1, c1.leaseEpoch, asStepKey("w1"), "self-sig", 15);
		expect(sig1).toEqual(sig2);
		expect((await b.listInbox("run", run1)).length).toBe(1);
		expect(await b.getRun(asRunId("no-such-run"))).toBeUndefined();
		await b.expireSignal(run1, c1.leaseEpoch, asStepKey("w1"), "self-sig", 15);
		expect(await b.deliverSignal(run1, "self-sig", asRequestId("ss2"), 2, 15)).toBe("closed");
		// Newer gate waiter reopens expired signal (and gate without signalCursor!)
		await b.suspendRun(
			run1,
			c1.leaseEpoch,
			"sleeping",
			5000,
			{ gates: [{ stepKey: asStepKey("g-new"), signals: ["self-sig"] }] },
			15,
		);
		expect(await b.deliverSignal(run1, "self-sig", asRequestId("ss-g"), 9, 16)).toBe("delivered");
		const c1g0 = (await b.claimRun(run1, "owner-1", 1000, 17))!;
		// Consume ss-g, re-expire, then newer signal waiter reopens it
		await b.consumeSignal(run1, c1g0.leaseEpoch, asStepKey("g-new"), "self-sig", 17);
		await b.expireSignal(run1, c1g0.leaseEpoch, asStepKey("w1b"), "self-sig", 17);
		await b.suspendRun(
			run1,
			c1g0.leaseEpoch,
			"sleeping",
			5000,
			{ signals: [{ stepKey: asStepKey("w2"), name: "self-sig" }] },
			17,
		);
		expect(await b.claimRun(run1, "owner-1", 1000, 20)).toBeUndefined();
		expect(await b.deliverSignal(run1, "self-sig", asRequestId("ss3"), 3, 20)).toBe("delivered");

		// C5: multi-node reopen skips live other-owner lease; releaseRun returns run to pending without bumping restartCount
		const c1b = (await b.claimRun(run1, "owner-1", 1000, 20))!;
		await b.reopen(50, "owner-2");
		expect((await b.getRun(run1))?.state).toBe("running");
		await b.releaseRun(run1, c1b.leaseEpoch, 55);
		expect((await b.getRun(run1))?.state).toBe("pending");
		expect((await b.getRun(run1))?.restartCount).toBe(0);
		await b.releaseRun(asRunId("missing"), 1, 55);

		// Reopen with cancelRequested + reopen on sleeping/waiting parked gate + wakeParkedGates registryVersion + H10 suspendRun already ready
		const c1c = (await b.claimRun(run1, "owner-1", 1000, 60))!;
		// H10: suspendRun while signal self-sig is ALREADY pending -> transitions immediately to pending!
		await b.suspendRun(
			run1,
			c1c.leaseEpoch,
			"sleeping",
			5000,
			{ signals: [{ stepKey: asStepKey("w2"), name: "self-sig" }] },
			60,
		);
		expect((await b.getRun(run1))?.state).toBe("pending");
		const c1d = (await b.claimRun(run1, "owner-1", 1000, 61))!;
		expect(await b.consumeSignal(run1, c1d.leaseEpoch, asStepKey("w2"), "self-sig", 61)).toMatchObject({
			status: "signaled",
			value: 3,
		});
		// Parked gate + non-matching signal + matching gate signal + registryVersion check
		await b.suspendRun(
			run1,
			c1d.leaseEpoch,
			"sleeping",
			6000,
			{
				gates: [
					{
						stepKey: asStepKey("g1"),
						signals: ["g-go"],
						signalCursor: 0,
						registryVersion: await b.getRegistryVersion(),
					},
				],
			},
			61,
		);
		expect(await b.deliverSignal(run1, "other", asRequestId("oth1"), 1, 62)).toBe("delivered");
		expect((await b.getRun(run1))?.state).toBe("sleeping");
		expect(await b.deliverSignal(run1, "g-go", asRequestId("ggo1"), 1, 63)).toBe("delivered");
		expect((await b.getRun(run1))?.state).toBe("pending");
		const c1e = (await b.claimRun(run1, "owner-1", 1000, 64))!;
		const regBefore = await b.getRegistryVersion();
		await b.wakeParkedGates(65);
		expect(await b.getRegistryVersion()).toBe(regBefore + 1);
		// Stale registryVersion in gate -> suspendRun immediately transitions to pending!
		await b.suspendRun(
			run1,
			c1e.leaseEpoch,
			"sleeping",
			6000,
			{ gates: [{ stepKey: asStepKey("g2"), signals: ["never"], signalCursor: 999, registryVersion: regBefore }] },
			65,
		);
		expect((await b.getRun(run1))?.state).toBe("pending");
		const c1f = (await b.claimRun(run1, "owner-1", 1000, 66))!;
		await b.suspendRun(
			run1,
			c1f.leaseEpoch,
			"sleeping",
			6000,
			{
				gates: [
					{
						stepKey: asStepKey("g3"),
						signals: ["never"],
						signalCursor: 999,
						registryVersion: await b.getRegistryVersion(),
					},
				],
			},
			66,
		);
		await b.reopen(67);
		expect((await b.getRun(run1))?.state).toBe("pending");

		// Cancel running run -> suspendRun on cancelRequested immediately transitions to pending -> then reopen settles cancelled
		const c1g = (await b.claimRun(run1, "owner-1", 1000, 68))!;
		await b.cancelRun(run1, "timeout", 69);
		await b.suspendRun(run1, c1g.leaseEpoch, "sleeping", 9999, {}, 69);
		expect((await b.getRun(run1))?.state).toBe("pending");
		const c1h = (await b.claimRun(run1, "owner-1", 1000, 69))!;
		// Gate with signalCursor=0 and already pending "g-go" signal hits #hasPendingSignal in suspendRun!
		await b.cancelRun(asRunId("missing-cancel"), "run_cancelled", 69);
		await b.reopen(70);
		expect((await b.getRun(run1))?.state).toBe("terminal");
		void c1h;
		expect(await b.claimRun(run1, "owner-1", 1000, 70)).toBeUndefined();
		expect(await b.claimRun(asRunId("missing"), "owner-1", 1000, 70)).toBeUndefined();

		// M6: Lease takeover exceeding restartLimit terminates run & returns undefined
		const rLim = asRunId("r-lim");
		await b.startRun(
			{
				streamId: asStreamId("s-lim"),
				runId: rLim,
				requestId: asRequestId("qlim"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
				restartLimit: 0,
			},
			80,
		);
		await b.claimRun(rLim, "w1", 50, 80);
		expect(await b.claimRun(rLim, "w2", 50, 200)).toBeUndefined();
		expect((await b.getRun(rLim))?.state).toBe("terminal");

		// H8, M12, children waits (any, failFast, empty, missing), completing drain=false, resolveFault abandon with live child, cancelStream dedup + bg
		const sP = asStreamId("s-par");
		const sC = asStreamId("s-ch-own");
		const rP = asRunId("rp");
		const rC1 = asRunId("rc1");
		const rC2 = asRunId("rc2");
		const rBg = asRunId("rbg");
		await b.startRun(
			{ streamId: sP, runId: rP, requestId: asRequestId("qp"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
			100,
		);
		await b.startRun(
			{
				streamId: sC,
				runId: rC1,
				requestId: asRequestId("qc1"),
				parentRunId: rP,
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			100,
		);
		await b.startRun(
			{
				streamId: sC,
				runId: rC2,
				requestId: asRequestId("qc2"),
				parentRunId: rP,
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			100,
		);
		await b.startRun(
			{
				streamId: sP,
				runId: rBg,
				requestId: asRequestId("qbg"),
				parentRunId: rP,
				isBackground: true,
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			100,
		);

		// listRuns with streamId, parentRunId, states (non-empty & empty)
		expect((await b.listRuns({ streamId: sP, states: ["pending"] })).length).toBe(2);
		expect((await b.listRuns({ parentRunId: rP })).length).toBe(3);
		expect(await b.listRuns({ states: [] })).toEqual([]);
		expect(await b.renewLease(asRunId("missing"), "w", 1, 100, 100)).toBe(false);

		const cp = (await b.claimRun(rP, "w", 5000, 100))!;
		await b.suspendRun(
			rP,
			cp.leaseEpoch,
			"waiting",
			undefined,
			{ children: [{ stepKey: asStepKey("e0"), runIds: [], policy: "allSettled" }] },
			100,
		);
		expect((await b.getRun(rP))?.state).toBe("pending");
		const cp2 = (await b.claimRun(rP, "w", 5000, 101))!;
		await b.suspendRun(
			rP,
			cp2.leaseEpoch,
			"waiting",
			undefined,
			{ children: [{ stepKey: asStepKey("e1"), runIds: [asRunId("ghost")], policy: "any" }] },
			101,
		);
		expect((await b.getRun(rP))?.state).toBe("pending");
		const cp3 = (await b.claimRun(rP, "w", 5000, 102))!;
		await b.suspendRun(
			rP,
			cp3.leaseEpoch,
			"waiting",
			9000,
			{ children: [{ stepKey: asStepKey("e2"), runIds: [rC1, rC2], policy: "failFast" }] },
			102,
		);
		expect(await b.getNextWakeAt(102)).toBe(9000);
		const cc1 = (await b.claimRun(rC1, "w", 5000, 103))!;
		// Second foreground child on same stream sC blocked while rC1 holds writer
		expect((await b.findRunnableRuns(103)).some((r) => r.runId === rC2)).toBe(false);
		expect(await b.claimRun(rC2, "w", 5000, 103)).toBeUndefined();
		await b.completeRun(rC1, cc1.leaseEpoch, { status: "failed", error: { name: "E", message: "boom" } }, 104);
		expect((await b.findRunnableRuns(104)).some((r) => r.runId === rP)).toBe(true);
		const cp4 = (await b.claimRun(rP, "w", 5000, 104))!;
		const cc2 = (await b.claimRun(rC2, "w", 5000, 104))!;
		// completeRun with live child -> completing, findRunnableRuns skips completing until child finishes!
		const compP = await b.completeRun(
			rP,
			cp4.leaseEpoch,
			{ status: "failed", error: { name: "E", message: "p" } },
			105,
		);
		expect(compP.state).toBe("completing");
		expect(compP.cancelledChildren).toContain(rC2);
		expect((await b.findRunnableRuns(105)).some((r) => r.runId === rP)).toBe(false);
		expect(await b.drainCompletingRun(rP, 105)).toBe(false);
		expect(await b.drainCompletingRun(asRunId("missing"), 105)).toBe(false);
		expect(await b.deliverSignal(rP, "late", asRequestId("sl"), 1, 105)).toBe("closed");
		await b.completeRun(rC2, cc2.leaseEpoch, { status: "cancelled", reason: "run_cancelled" }, 106);
		expect((await b.findRunnableRuns(106)).some((r) => r.runId === rP)).toBe(true);
		expect(await b.drainCompletingRun(rP, 106)).toBe(true);

		// Orphaned same-stream child whose parent is already terminal acquires the stream writer so the stream is busy
		const rSameCh = asRunId("r-same-ch");
		await b.startRun(
			{
				streamId: sP,
				runId: rSameCh,
				requestId: asRequestId("qsc"),
				parentRunId: rP,
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			107,
		);
		expect(
			await b.submitInbox(
				{ streamId: sP, requestId: asRequestId("sub-samech"), kind: "input", whenBusy: "reject", payload: 1 },
				107,
			),
		).toEqual({ status: "rejected", reason: "busy" });
		const csc = (await b.claimRun(rSameCh, "w", 5000, 108))!;
		await b.deliverSignal(rSameCh, "gate-now", asRequestId("gn1"), 1, 108);
		await b.suspendRun(
			rSameCh,
			csc.leaseEpoch,
			"sleeping",
			9999,
			{ gates: [{ stepKey: asStepKey("gn"), signals: ["gate-now"], signalCursor: 0 }] },
			108,
		);
		expect((await b.getRun(rSameCh))?.state).toBe("pending");
		const csc2 = (await b.claimRun(rSameCh, "w", 5000, 109))!;
		await b.suspendRun(
			rSameCh,
			csc2.leaseEpoch,
			"sleeping",
			9999,
			{ sleeps: [{ stepKey: asStepKey("sl"), until: 9999 }] },
			109,
		);
		await b.wakeParkedGates(109);
		expect((await b.getRun(rSameCh))?.state).toBe("sleeping");
		await b.cancelRun(rSameCh, "run_cancelled", 109);

		// resolveFault abandon with live child + cancelStream bg skip/include + diamond ownerRunId cascade
		const rF = asRunId("rf");
		const rFc = asRunId("rfc");
		const sF = asStreamId("sf");
		const sFc = asStreamId("sfc");
		await b.startRun(
			{ streamId: sF, runId: rF, requestId: asRequestId("qrf"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
			110,
		);
		await b.startRun(
			{
				streamId: sFc,
				runId: rFc,
				requestId: asRequestId("qrfc"),
				parentRunId: rF,
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			110,
		);
		await b.startRun(
			{
				streamId: sFc,
				runId: asRunId("rfc-bg"),
				isBackground: true,
				requestId: asRequestId("qrfcbg"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			110,
		);
		const cf = (await b.claimRun(rF, "w", 5000, 110))!;
		const cfc = (await b.claimRun(rFc, "w", 5000, 110))!;
		await b.faultRun(rF, cf.leaseEpoch, { name: "E", message: "f" }, 111);
		expect(await b.resolveFault(asRunId("missing"), "abandon", 112)).toEqual([]);
		const abandoned = await b.resolveFault(rF, "abandon", 112);
		expect(abandoned).toContain(rFc);
		await b.completeRun(rFc, cfc.leaseEpoch, { status: "cancelled", reason: "run_cancelled" }, 113);
		expect(await b.drainCompletingRun(rF, 113)).toBe(true);

		// Cancel waiting parent with running child -> completing + cascadeBackground true
		const rW = asRunId("rw");
		const rWc = asRunId("rwc");
		const sW = asStreamId("sw");
		const sWc = asStreamId("swc");
		await b.startRun(
			{ streamId: sW, runId: rW, requestId: asRequestId("qrw"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
			120,
		);
		await b.startRun(
			{
				streamId: sWc,
				runId: rWc,
				requestId: asRequestId("qrwc"),
				parentRunId: rW,
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			120,
		);
		const cw = (await b.claimRun(rW, "w", 5000, 120))!;
		await b.startRun(
			{
				streamId: sW,
				runId: asRunId("rw-bg"),
				parentRunId: rW,
				isBackground: true,
				requestId: asRequestId("qrwbg"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			120,
		);
		await b.startRun(
			{
				streamId: sWc,
				runId: asRunId("rwc-bg"),
				isBackground: true,
				requestId: asRequestId("qrwcbg"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			120,
		);
		await b.suspendRun(
			rW,
			cw.leaseEpoch,
			"waiting",
			undefined,
			{ children: [{ stepKey: asStepKey("j"), runIds: [rWc], policy: "allSettled" }] },
			120,
		);
		await b.claimRun(rWc, "w", 5000, 120);
		await b.cancelRun(rW, "run_cancelled", 121, { cascadeBackground: false });
		expect((await b.getRun(asRunId("rw-bg")))?.state).toBe("pending");
		expect((await b.getRun(asRunId("rwc-bg")))?.state).toBe("pending");
		await b.cancelRun(rW, "run_cancelled", 121, { cascadeBackground: true });
		expect((await b.getRun(rW))?.state).toBe("completing");

		// cancelStream skip bg then include bg
		await b.cancelStream(sP, "conversation_aborted", 122, { background: false });
		expect((await b.getRun(rBg))?.state).toBe("pending");
		await b.cancelStream(sP, "conversation_aborted", 123, { background: true });
		expect((await b.getRun(rBg))?.state).toBe("terminal");

		// EN-2: reopen re-fetches each running row after cascading parent cancellation to a running child
		const sParReopen = asStreamId("s-sq-reopen-par");
		const sChReopen = asStreamId("s-sq-reopen-ch");
		const rParReopen = asRunId("a-sq-reopen-par");
		const rChReopen = asRunId("z-sq-reopen-ch");
		await b.startRun(
			{
				streamId: sParReopen,
				runId: rParReopen,
				requestId: asRequestId("qsqp"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
				abandonOnRestart: true,
			},
			130,
		);
		await b.startRun(
			{
				streamId: sChReopen,
				runId: rChReopen,
				requestId: asRequestId("qsqc"),
				parentRunId: rParReopen,
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			130,
		);
		await b.claimRun(rParReopen, "w1", 5000, 130);
		await b.claimRun(rChReopen, "w1", 5000, 130);
		await b.reopen(132);
		expect((await b.getRun(rChReopen))?.state).toBe("terminal");
		expect((await b.getRun(rParReopen))?.state).toBe("terminal");

		// R2-EN-3: SQLite deliverSignal rejects late signals after waitForSignal deadline (until <= now)
		const rSqSigExp = asRunId("r-sq-sig-exp");
		await b.startRun(
			{
				streamId: asStreamId("s-sq-se"),
				runId: rSqSigExp,
				requestId: asRequestId("qsqse"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			140,
		);
		const cSqSe = (await b.claimRun(rSqSigExp, "w1", 5_000, 140))!;
		await b.suspendRun(
			rSqSigExp,
			cSqSe.leaseEpoch,
			"sleeping",
			240,
			{ signals: [{ stepKey: asStepKey("ws"), name: "late_sq", until: 240 }] },
			140,
		);
		expect(await b.deliverSignal(rSqSigExp, "late_sq", asRequestId("lsq1"), 1, 300)).toBe("closed");

		// R2-EN-6: completing parent with live child owned by another worker stays completing across reopen(now, ownerId)
		const rSqKeepPar = asRunId("a-sq-keep-par");
		const rSqKeepCh = asRunId("z-sq-keep-ch");
		await b.startRun(
			{
				streamId: asStreamId("s-sq-kp"),
				runId: rSqKeepPar,
				requestId: asRequestId("qsqkp"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
				abandonOnRestart: true,
			},
			150,
		);
		await b.startRun(
			{
				streamId: asStreamId("s-sq-kc"),
				runId: rSqKeepCh,
				requestId: asRequestId("qsqkc"),
				parentRunId: rSqKeepPar,
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			150,
		);
		await b.claimRun(rSqKeepPar, "w-dead", 5_000, 150);
		await b.claimRun(rSqKeepCh, "w-alive", 5_000, 150);
		await b.reopen(151, "w-dead");
		expect((await b.getRun(rSqKeepPar))?.state).toBe("completing");

		// R3-EN-5 & R3-EN-6: 3-level reopen fixed-point drain + deliverSignal closed on cancelRequested
		const rSqGp = asRunId("a-sq-gp");
		const rSqP = asRunId("a-sq-gp::child::p");
		const rSqC = asRunId("a-sq-gp::child::p::child::c");
		await b.startRun(
			{
				streamId: asStreamId("s-sq-gp"),
				runId: rSqGp,
				requestId: asRequestId("qsqgp"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
				abandonOnRestart: true,
			},
			160,
		);
		await b.startRun(
			{
				streamId: asStreamId("s-sq-p"),
				runId: rSqP,
				requestId: asRequestId("qsqp"),
				parentRunId: rSqGp,
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			160,
		);
		await b.startRun(
			{
				streamId: asStreamId("s-sq-c"),
				runId: rSqC,
				requestId: asRequestId("qsqc"),
				parentRunId: rSqP,
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			160,
		);
		await b.claimRun(rSqGp, "w1", 5_000, 160);
		await b.claimRun(rSqP, "w1", 5_000, 160);
		await b.claimRun(rSqC, "w1", 5_000, 160);
		await b.reopen(161);
		expect((await b.getRun(rSqGp))?.state).toBe("terminal");
		expect((await b.getRun(rSqP))?.state).toBe("terminal");
		expect((await b.getRun(rSqC))?.state).toBe("terminal");
		expect((await b.getRun(rSqC))?.restartCount).toBe(0);

		// ENG-1b: submitInbox stores JSON.stringify(draft.payload) rather than canonicalized payloadDigest
		const rawPayload = { z: 1, a: 2 };
		const subJson = await b.submitInbox(
			{ streamId: asStreamId("s-sq-json"), requestId: asRequestId("q-sq-json"), kind: "write", payload: rawPayload },
			165,
		);
		expect(subJson.status).toBe("admitted");
		const storedRow = await b.db.get<{ readonly payload_json: string }>(
			"SELECT payload_json FROM ark_inbox WHERE id = ?",
			subJson.status === "admitted" ? subJson.inboxId : "",
		);
		expect(storedRow?.payload_json).toBe(JSON.stringify(rawPayload));

		// ENG-13: cancelRun on pending run with ABORT_HOOK_PATCH preserves pending state for abort hook execution
		const rSqPendAh = asRunId("r-sq-pend-ah");
		await b.startRun(
			{
				streamId: asStreamId("s-sq-pend-ah"),
				runId: rSqPendAh,
				requestId: asRequestId("q-sq-pend-ah"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			166,
		);
		const cSqPendAh = (await b.claimRun(rSqPendAh, "w1", 5_000, 166))!;
		await b.addRunPatch(rSqPendAh, cSqPendAh.leaseEpoch, "ark:abort_hook");
		await b.releaseRun(rSqPendAh, cSqPendAh.leaseEpoch, 167);
		await b.cancelRun(rSqPendAh, "run_cancelled", 168);
		expect((await b.getRun(rSqPendAh))?.state).toBe("pending");
		expect((await b.getRun(rSqPendAh))?.cancelRequested).toBe(true);

		const rSqCanc = asRunId("r-sq-canc-sig");
		await b.startRun(
			{
				streamId: asStreamId("s-sq-gp"),
				runId: rSqCanc,
				requestId: asRequestId("qsqcs"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			170,
		);
		await b.claimRun(rSqCanc, "w1", 5_000, 170);
		await b.cancelRun(rSqCanc, "run_cancelled", 171);
		expect(await b.deliverSignal(rSqCanc, "sig", asRequestId("sqcs1"), 1, 172)).toBe("closed");

		// Check storage limits and stream owner conflicts.
		const sOwnedSq = asStreamId("s-sq-owned");
		await b.events.createStream(sOwnedSq, { ownerRunId: asRunId("own-a") });
		await expect(b.events.createStream(sOwnedSq, { ownerRunId: asRunId("own-b") })).rejects.toThrow(
			PreconditionFailedError,
		);
		await expect(b.events.read(sOwnedSq, { limit: -1 })).rejects.toThrow(RangeError);
		await expect(b.events.read(sOwnedSq, { limit: Number.POSITIVE_INFINITY })).rejects.toThrow(RangeError);
		await expect(b.events.listRecords("ns", { limit: -1 })).rejects.toThrow(RangeError);
		await expect(b.events.listStreams!({ limit: 1.5 })).rejects.toThrow(RangeError);

		// Pass 8: SqliteJournalBackend enforces readOnly uniformly across all write methods
		const roMem = await sqliteBackend(b.db, { readOnly: true });
		expect(roMem.capabilities.transactionalAdmit).toBe(false);
		await expect(roMem.events.createStream(asStreamId("ro-s"))).rejects.toThrow(PreconditionFailedError);
		await expect(roMem.events.append(sOwnedSq, [{ type: "e", payload: 1, schemaVersion: 1 }])).rejects.toThrow(
			PreconditionFailedError,
		);
		await expect(roMem.renewLease(rSqCanc, "w1", 1, 1000, 200)).rejects.toThrow(PreconditionFailedError);
		await expect(roMem.withdrawInbox([])).rejects.toThrow(PreconditionFailedError);
		await expect(
			roMem.db.transaction((tx) =>
				roMem.admitInTransaction(
					tx,
					{
						streamId: sOwnedSq,
						requestId: asRequestId("ro-admit"),
						kind: "write",
						whenBusy: "followUp",
						whenIdle: "start",
						payload: 1,
					},
					200,
				),
			),
		).rejects.toThrow(PreconditionFailedError);

		await b.close();
	});

	it(
		"retries PRAGMA journal_mode = WAL after native SQLITE_BUSY",
		async () => {
			const directory = await mkdtemp(join(tmpdir(), "evu-sqlite-wal-retry-"));
			try {
				const path = join(directory, "locked.sqlite");
				const locker = spawnNodeFixture(
					"SQLite WAL locker",
					`
import { DatabaseSync } from "node:sqlite";
const database = new DatabaseSync(${JSON.stringify(path)});
try {
	database.exec("BEGIN EXCLUSIVE");
	process.stdin.resume();
	const release = new Promise((resolve) => process.stdin.once("end", resolve));
	process.stdout.write("LOCKED\\n");
	await release;
	database.exec("ROLLBACK");
} finally {
	database.close();
}
`,
				);
				try {
					expect(await locker.nextLine("lock acquisition")).toBe("LOCKED");
					await expect(
						openNodeSqliteJournalBackend(path, { busyTimeoutMs: 0 }).then((backend) => backend.close()),
					).rejects.toThrow(/locked/i);

					const nativeExec = DatabaseSync.prototype.exec;
					let sawBusy = false;
					const exec = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (this: DatabaseSync, sql) {
						try {
							return nativeExec.call(this, sql);
						} catch (error) {
							const code = Number((error as { errcode?: unknown }).errcode) & 0xff;
							if (!sawBusy && sql === "PRAGMA journal_mode = WAL" && code === 5) {
								sawBusy = true;
								locker.child.stdin.end();
							}
							throw error;
						}
					});
					try {
						const recovered = await openNodeSqliteJournalBackend(path, { busyTimeoutMs: 1000 });
						await recovered.close();
						expect(sawBusy).toBe(true);
					} finally {
						exec.mockRestore();
					}
					await locker.waitForExit();
				} finally {
					await locker.stop();
				}
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
		NODE_FIXTURE_TEST_TIMEOUT_MS,
	);

	it.each([1, 2, 3, 4])(
		"survives concurrent multi-process fresh opens (round %i)",
		async (round) => {
			const directory = await mkdtemp(join(tmpdir(), `evu-sqlite-fresh-${round}-`));
			const freshPath = join(directory, "journal.sqlite");
			const sqliteNodeEntry = new URL("../src/stores/sqlite/node.ts", import.meta.url).href;
			const children = Array.from({ length: 6 }, (_, index) =>
				spawnNodeFixture(
					`SQLite peer ${index + 1}`,
					`
import { openNodeSqliteJournalBackend } from ${JSON.stringify(sqliteNodeEntry)};
process.stdin.resume();
const go = new Promise((resolve) => process.stdin.once("data", resolve));
process.stdout.write("READY\\n");
await go;
const backend = await openNodeSqliteJournalBackend(${JSON.stringify(freshPath)}, { busyTimeoutMs: 5000 });
try {
	const result = await backend.events.compareAndSetRecord("ns", "k-${index}", null, "v-${index}");
	process.stdout.write((result.ok ? "OK" : "FAIL_CAS") + "\\n");
} finally {
	await backend.close();
}
`,
				),
			);
			try {
				expect(await Promise.all(children.map((peer) => peer.nextLine("readiness")))).toEqual(Array(6).fill("READY"));
				for (const peer of children) peer.child.stdin.end("GO\n");
				expect(await Promise.all(children.map((peer) => peer.nextLine("write result")))).toEqual(Array(6).fill("OK"));
				await Promise.all(children.map((peer) => peer.waitForExit()));

				const check = await openNodeSqliteJournalBackend(freshPath, { mode: "read-only" });
				try {
					expect((await check.events.listRecords("ns")).map(({ key, value }) => [key, value])).toEqual(
						Array.from({ length: 6 }, (_, index) => [`k-${index}`, `v-${index}`]),
					);
				} finally {
					await check.close();
				}
			} finally {
				try {
					await Promise.all(children.map((peer) => peer.stop()));
				} finally {
					await rm(directory, { recursive: true, force: true });
				}
			}
		},
		NODE_FIXTURE_TEST_TIMEOUT_MS,
	);

	it("rejects a corrupt SQLite database on open", async () => {
		const directory = await mkdtemp(join(tmpdir(), "evu-sqlite-corrupt-"));
		try {
			const path = join(directory, "corrupt.sqlite");
			await writeFile(path, "not a valid sqlite database header");
			await expect(openNodeSqliteJournalBackend(path).then((backend) => backend.close())).rejects.toThrow();
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
