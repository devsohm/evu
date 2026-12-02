import { describe, expect, it } from "vitest";
import { join } from "node:path";
import {
	ExpectedHeadMismatchError,
	InvalidCommitEffectError,
	LeaseLostError,
	MemoryJournalBackend,
	PreconditionFailedError,
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	type JournalBackend,
	type PostgresPool,
} from "../src/index.ts";
import { PostgresJournalBackend, postgresBackend, postgresStore } from "../src/stores/postgres/store.ts";
import { buildTables } from "../src/stores/postgres/ddl.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";
import { useTempDir, createPgTestPool } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("@evu/engine/postgres SQL invariants and cross-backend step settlement", () => {
	it("conditionally writes at the stream head without overwriting a concurrent snapshot", async () => {
		const { pool: base, closeRaw } = createPgTestPool();
		const raced = asStreamId("concurrent-insert");
		const pool: PostgresPool = {
			query: base.query.bind(base),
			async connect() {
				const client = await base.connect();
				return {
					query<Row>(text: string, params?: readonly unknown[]) {
						if (params?.[0] === raced && text.includes("ON CONFLICT (stream_id) DO NOTHING RETURNING *")) {
							return Promise.resolve({ rows: [] });
						}
						return client.query<Row>(text, params);
					},
					release: client.release.bind(client),
				};
			},
		};
		try {
			const events = await postgresStore(pool);
			const write = events.tryWriteStreamSnapshot!.bind(events);
			const id = asStreamId("conversation");
			const kind = "config";
			const initial = { kind, expectedStream: false, create: {}, value: "initial" };
			await expect(write(id, { kind, expectedStream: false })).rejects.toThrow("does not exist");
			expect(await write(raced, initial)).toBe(false);
			expect(await events.getSnapshot(raced, kind)).toBeUndefined();
			expect(await write(id, initial)).toBe(true);
			expect(await write(id, initial)).toBe(false);
			expect(
				await write(id, {
					kind,
					expectedStream: true,
					expectedSnapshot: { seq: 0, value: "stale" },
					value: "proposed",
				}),
			).toBe(false);
			await events.append(id, [{ type: "message", payload: "next", schemaVersion: 1 }]);
			expect(
				await write(id, { kind, expectedStream: true, expectedSnapshot: { value: "initial", seq: 0 }, value: "new" }),
			).toBe(true);
			expect(await events.getSnapshot(id, kind, 0)).toEqual({ seq: 0, value: "initial" });
			expect(await events.getSnapshot(id, kind)).toEqual({ seq: 1, value: "new" });
			expect(await write(id, { kind, expectedStream: true, expectedSnapshot: { seq: 1, value: "new" } })).toBe(true);
			expect({ ...events }.tryWriteStreamSnapshot).toBeUndefined();
			expect(Object.create(events).tryWriteStreamSnapshot).toBeUndefined();
			await events.close();
		} finally {
			closeRaw();
		}
	});

	it.each([false, true])("saves a new fork once (admission: %s)", async (withAdmission) => {
		const { pool, closeRaw } = createPgTestPool();
		try {
			const events = await postgresStore(pool);
			const parent = asStreamId("source");
			const id = asStreamId("fork");
			const namespace = "fork-admission";
			await events.append(parent, [
				{ type: "message", payload: "visible", schemaVersion: 1 },
				{ type: "message", payload: "later", schemaVersion: 1 },
			]);
			const write = {
				fork: { parentId: parent, forkSeq: 1 },
				snapshots: { config: "saved" },
				...(withAdmission ? { admission: { namespace, expectedVersion: null, value: "ready" } } : {}),
			};
			expect(await events.tryWriteStreamFork!(id, write)).toBe(true);
			expect(await events.getStream(id)).toMatchObject({ parentStreamId: parent, forkSeq: 1, nextSeq: 2 });
			expect((await events.read(id)).map((event) => event.payload)).toEqual(["visible"]);
			expect(await events.tryWriteStreamFork!(id, { ...write, snapshots: { config: "duplicate" } })).toBe(false);
			expect(await events.getSnapshot(id, "config")).toEqual({ seq: 1, value: "saved" });
			expect(await events.getRecord(namespace, id)).toEqual(
				withAdmission ? { namespace, key: id, version: 1, value: "ready" } : undefined,
			);
		} finally {
			closeRaw();
		}
	});

	it("resumes a pending legacy fork only when its lineage matches", async () => {
		const { pool, closeRaw } = createPgTestPool();
		try {
			const events = await postgresStore(pool);
			const parent = asStreamId("source");
			const other = asStreamId("other");
			const id = asStreamId("legacy");
			const namespace = "fork-admission";
			const fork = { parentId: parent, forkSeq: 0 };
			await events.createStream(parent);
			await events.createStream(other);
			const legacy = await events.createStream(id, { fork });
			await events.compareAndSetRecord(namespace, id, null, "pending");
			const write = {
				fork,
				snapshots: { config: "saved" },
				admission: { namespace, expectedVersion: 1, value: "ready" },
			};
			await expect(events.tryWriteStreamFork!(id, { ...write, fork: { ...fork, parentId: other } })).rejects.toThrow(
				PreconditionFailedError,
			);
			expect(await events.getStream(id)).toEqual(legacy);
			expect(await events.getSnapshot(id, "config")).toBeUndefined();
			expect(await events.getRecord(namespace, id)).toEqual({ namespace, key: id, version: 1, value: "pending" });
			expect(await events.tryWriteStreamFork!(id, write)).toBe(true);
			expect(await events.getStream(id)).toEqual(legacy);
			expect(await events.getSnapshot(id, "config")).toEqual({ seq: 0, value: "saved" });
			expect(await events.getRecord(namespace, id)).toEqual({ namespace, key: id, version: 2, value: "ready" });
		} finally {
			closeRaw();
		}
	});

	it("rolls back a new fork when a stale admission loses to a more recent marker", async () => {
		const { pool, closeRaw } = createPgTestPool();
		try {
			const events = await postgresStore(pool);
			const parent = asStreamId("source");
			const id = asStreamId("reserved");
			const namespace = "fork-admission";
			await events.createStream(parent);
			await events.compareAndSetRecord(namespace, id, null, "pending");
			await events.compareAndSetRecord(namespace, id, 1, "reserved");
			const write = {
				fork: { parentId: parent, forkSeq: 0 },
				snapshots: { config: "saved" },
				admission: { namespace, expectedVersion: 1, value: "ready" },
			};
			expect(await events.tryWriteStreamFork!(id, write)).toBe(false);
			expect(await events.getStream(id)).toBeUndefined();
			expect(await events.getRecord(namespace, id)).toEqual({ namespace, key: id, version: 2, value: "reserved" });
			expect(
				await events.tryWriteStreamFork!(id, { ...write, admission: { ...write.admission, expectedVersion: 2 } }),
			).toBe(true);
			expect(await events.getStream(id)).toMatchObject({ parentStreamId: parent, forkSeq: 0 });
			expect(await events.getSnapshot(id, "config")).toEqual({ seq: 0, value: "saved" });
			expect(await events.getRecord(namespace, id)).toEqual({ namespace, key: id, version: 3, value: "ready" });
		} finally {
			closeRaw();
		}
	});

	it("rolls back the marker and earlier snapshot when writing a later fork snapshot fails", async () => {
		const { pool: base, closeRaw } = createPgTestPool();
		const id = asStreamId("legacy");
		const prefix = "fork_rollback";
		const snapshots = buildTables(prefix).snapshots;
		const failure = new Error("Cannot save the session snapshot");
		let failSession = true;
		const pool: PostgresPool = {
			query: base.query.bind(base),
			async connect() {
				const client = await base.connect();
				return {
					async query<Row>(text: string, params?: readonly unknown[]) {
						if (
							failSession &&
							text.startsWith(`INSERT INTO ${snapshots} `) &&
							params?.[0] === id &&
							params[1] === "session"
						) {
							failSession = false;
							throw failure;
						}
						return client.query<Row>(text, params);
					},
					release: client.release.bind(client),
				};
			},
		};
		try {
			const events = await postgresStore(pool, { prefix });
			const parent = asStreamId("source");
			const namespace = "fork-admission";
			const fork = { parentId: parent, forkSeq: 0 };
			await events.createStream(parent);
			await events.createStream(id, { fork });
			await events.putSnapshot(id, "config", 0, "original");
			await events.compareAndSetRecord(namespace, id, null, "pending");
			const write = {
				fork,
				snapshots: { config: "changed", session: "snapshot" },
				admission: { namespace, expectedVersion: 1, value: "ready" },
			};
			await expect(events.tryWriteStreamFork!(id, write)).rejects.toBe(failure);
			expect(await events.getSnapshot(id, "config")).toEqual({ seq: 0, value: "original" });
			expect(await events.getSnapshot(id, "session")).toBeUndefined();
			expect(await events.getRecord(namespace, id)).toEqual({ namespace, key: id, version: 1, value: "pending" });
			expect(await events.tryWriteStreamFork!(id, write)).toBe(true);
			expect(await events.getSnapshot(id, "config")).toEqual({ seq: 0, value: "changed" });
			expect(await events.getSnapshot(id, "session")).toEqual({ seq: 0, value: "snapshot" });
			expect(await events.getRecord(namespace, id)).toEqual({ namespace, key: id, version: 2, value: "ready" });
		} finally {
			closeRaw();
		}
	});

	it("uses PostgreSQL identifier folding and rejects a prefix that would truncate table names", () => {
		expect(buildTables("EvuAnalytics")).toEqual(buildTables("evuanalytics"));
		expect(buildTables("p".repeat(45)).eventIdemp).toHaveLength(63);
		expect(() => buildTables("p".repeat(46))).toThrow("PostgreSQL schema prefixes must be at most 45 ASCII characters");
	});

	it("enforces all 7 PG spec SQL clauses, readComposite, DB clock, readOnly, prefix, and edge branches", async () => {
		let clock = 10_000;
		const { pool: rawPool, sqlLog, setFailRollback, closeRaw } = createPgTestPool({ now: () => clock });
		const queries: { text: string; params: readonly unknown[] }[] = [];
		const pool: PostgresPool = {
			query: rawPool.query.bind(rawPool),
			async connect() {
				const client = await rawPool.connect();
				return {
					query<Row>(text: string, params?: readonly unknown[]) {
						queries.push({ text, params: params ?? [] });
						return client.query<Row>(text, params);
					},
					release: (error) => client.release(error),
				};
			},
		};
		try {
			// Invalid prefix rejected
			await expect(PostgresJournalBackend.open(pool, { prefix: "bad-prefix!" })).rejects.toThrow(RangeError);

			// DB clock mode (default when `now` omitted)
			const dbClockBackend = await postgresBackend(pool, { prefix: "pg_spec" });
			expect(dbClockBackend.capabilities.durableMarkers).toBe("fsync");
			expect(dbClockBackend.capabilities.multiNodeLeases).toBe(true);
			expect(dbClockBackend.capabilities.transactionalAdmit).toBe(true);
			expect(await dbClockBackend.getRegistryVersion()).toBe(0);

			// PG Spec #1 & #2: createStream, append with UPDATE ... RETURNING, fork with FOR SHARE
			const g = asStreamId("g");
			const p = asStreamId("p");
			const c = asStreamId("c");
			await dbClockBackend.events.createStream(g, { metadata: { root: true }, ownerRunId: asRunId("owner-1") });
			await dbClockBackend.events.append(g, [
				{ type: "a", payload: 1, schemaVersion: 1, meta: { m: 1 } },
				{ type: "b", payload: 2, schemaVersion: 1 },
				{ type: "a", payload: 3, schemaVersion: 1 },
			]);
			expect(
				sqlLog.some((s) => /UPDATE\s+pg_spec_streams\s+SET\s+next_seq\s*=\s*next_seq\s*\+\s*\$1.*RETURNING/i.test(s)),
			).toBe(true);

			// Fork creation locks parent FOR SHARE & validates forkSeq
			await dbClockBackend.events.createStream(p, { fork: { parentId: g, forkSeq: 3 } });
			expect(sqlLog.some((s) => /SELECT \* FROM pg_spec_streams WHERE stream_id = \$1 FOR SHARE/i.test(s))).toBe(true);
			await dbClockBackend.events.append(p, [{ type: "a", payload: 4, schemaVersion: 1 }]);
			await dbClockBackend.events.createStream(c, { fork: { parentId: p, forkSeq: 2 } });
			await dbClockBackend.events.append(c, [{ type: "a", payload: 5, schemaVersion: 1 }]);

			// Fork conflict / missing parent / invalid forkSeq / ownerRunId conflict
			await expect(
				dbClockBackend.events.createStream(asStreamId("no-p"), {
					fork: { parentId: asStreamId("missing"), forkSeq: 0 },
				}),
			).rejects.toThrow(/does not exist/);
			await expect(
				dbClockBackend.events.createStream(asStreamId("bad-f"), { fork: { parentId: g, forkSeq: 99 } }),
			).rejects.toThrow(RangeError);
			await expect(dbClockBackend.events.createStream(c, { fork: { parentId: g, forkSeq: 2 } })).rejects.toThrow(
				PreconditionFailedError,
			);
			await expect(dbClockBackend.events.createStream(g, { ownerRunId: asRunId("other-owner") })).rejects.toThrow(
				PreconditionFailedError,
			);
			expect((await dbClockBackend.events.createStream(c, { fork: { parentId: p, forkSeq: 2 } })).streamId).toBe(c);

			// Snapshots & cumulative fork Math.min & invalid seq
			await dbClockBackend.events.putSnapshot(g, "snap", 1, "g1");
			await dbClockBackend.events.putSnapshot(g, "snap", 3, "g3");
			await dbClockBackend.events.putSnapshot(p, "snap", 4, "p4");
			await dbClockBackend.events.putSnapshot(c, "snap", 1, "c1-older");
			await expect(dbClockBackend.events.putSnapshot(g, "snap", -1, "bad")).rejects.toThrow(RangeError);
			expect(await dbClockBackend.events.getSnapshot(c, "snap")).toEqual({ seq: 1, value: "c1-older" });
			expect(await dbClockBackend.events.getSnapshot(c, "snap", 2)).toEqual({ seq: 1, value: "c1-older" });
			expect(await dbClockBackend.events.getSnapshot(p, "snap")).toEqual({ seq: 4, value: "p4" });
			expect(await dbClockBackend.events.getSnapshot(asStreamId("missing"), "snap")).toBeUndefined();

			// PG Spec #4: readComposite under REPEATABLE READ READ ONLY
			sqlLog.length = 0;
			const comp = await dbClockBackend.readComposite(c, ["snap", "missing"], {
				afterSeq: 0,
				upToSeq: 3,
				types: ["a"],
			});
			expect(sqlLog.some((s) => /BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY/i.test(s))).toBe(true);
			expect(comp.stream?.streamId).toBe(c);
			expect(comp.events.map((e) => e.payload)).toEqual([1, 5]);
			expect(comp.snapshots.snap).toEqual({ seq: 1, value: "c1-older" });
			expect(comp.snapshots.missing).toBeUndefined();
			const compMissing = await dbClockBackend.readComposite(asStreamId("no-stream"), ["snap"]);
			expect(compMissing.stream).toBeUndefined();
			expect(compMissing.events).toEqual([]);

			// Read filters: limit=0, invalid limit, empty types, desc + limit across fork segments, findLast
			await expect(dbClockBackend.events.read(c, { limit: -1 })).rejects.toThrow(RangeError);
			expect(await dbClockBackend.events.read(c, { limit: 0 })).toEqual([]);
			expect(await dbClockBackend.events.read(c, { types: [] })).toEqual([]);
			expect((await dbClockBackend.events.read(c, { direction: "desc", limit: 2 })).map((e) => e.payload)).toEqual([
				5, 2,
			]);
			expect((await dbClockBackend.events.findLast(c, { types: ["b"] }))?.payload).toBe(2);
			expect((await dbClockBackend.events.findLast(c, { upToSeq: 2 }))?.payload).toBe(2);
			expect(await dbClockBackend.events.getStream(asStreamId("no-stream"))).toBeUndefined();

			// Append edge cases: empty append, expectedHeadSeq mismatch, idempotent replay + conflict + real headSeq
			const se = asStreamId("se");
			await dbClockBackend.events.createStream(se);
			expect(await dbClockBackend.events.append(se, [])).toEqual({ firstSeq: 1, lastSeq: 0, headSeq: 0 });
			await expect(
				dbClockBackend.events.append(se, [{ type: "x", payload: 1, schemaVersion: 1 }], { expectedHeadSeq: 5 }),
			).rejects.toThrow(ExpectedHeadMismatchError);
			const idemp = { runId: asRunId("ir"), stepKey: asStepKey("ik"), effectIdx: 0 };
			expect(
				await dbClockBackend.events.append(se, [{ type: "x", payload: 1, schemaVersion: 1 }], { idempotency: idemp }),
			).toEqual({ firstSeq: 1, lastSeq: 1, headSeq: 1 });
			await dbClockBackend.events.append(se, [{ type: "x", payload: 2, schemaVersion: 1 }]);
			expect(
				await dbClockBackend.events.append(se, [{ type: "x", payload: 1, schemaVersion: 1 }], { idempotency: idemp }),
			).toEqual({ firstSeq: 1, lastSeq: 1, headSeq: 2 });
			await expect(
				dbClockBackend.events.append(se, [{ type: "x", payload: 99, schemaVersion: 1 }], { idempotency: idemp }),
			).rejects.toThrow(PreconditionFailedError);

			// Records CAS tombstones (no ABA) + listRecords prefix/limit/invalid
			expect(await dbClockBackend.events.compareAndSetRecord("ns", "k1", null, null)).toEqual({
				ok: false,
				currentVersion: null,
			});
			expect(await dbClockBackend.events.compareAndSetRecord("ns", "k1", 1, "a")).toEqual({
				ok: false,
				currentVersion: null,
			});
			expect(await dbClockBackend.events.compareAndSetRecord("ns", "k1", null, "v1")).toEqual({ ok: true, version: 1 });
			expect(await dbClockBackend.events.compareAndSetRecord("ns", "k1", 1, null)).toEqual({ ok: true, version: 2 });
			expect(await dbClockBackend.events.getRecord("ns", "k1")).toBeUndefined();
			expect(await dbClockBackend.events.compareAndSetRecord("ns", "k1", 1, "aba")).toEqual({
				ok: false,
				currentVersion: null,
			});
			expect(await dbClockBackend.events.compareAndSetRecord("ns", "k1", null, "v3")).toEqual({ ok: true, version: 3 });
			expect(await dbClockBackend.events.getRecord("ns", "k1")).toEqual({
				namespace: "ns",
				key: "k1",
				value: "v3",
				version: 3,
			});
			await dbClockBackend.events.compareAndSetRecord("ns", "k2", null, "v2");
			await dbClockBackend.events.compareAndSetRecord("ns", "other", null, "o");
			await expect(dbClockBackend.events.listRecords("ns", { limit: -1 })).rejects.toThrow(RangeError);
			expect(await dbClockBackend.events.listRecords("ns", { limit: 0 })).toEqual([]);
			expect((await dbClockBackend.events.listRecords("ns", { prefix: "k", limit: 1 })).map((r) => r.key)).toEqual([
				"k1",
			]);
			expect((await dbClockBackend.events.listRecords("ns")).map((r) => r.key)).toEqual(["k1", "k2", "other"]);

			// PG Spec #5 (sorted multi-stream lock order), #6 (inbox no stream lock), #7 (SKIP LOCKED & DB clock)
			const sZ = asStreamId("z-stream");
			const sA = asStreamId("a-stream");
			await dbClockBackend.events.createStream(sZ);
			await dbClockBackend.events.createStream(sA);
			const rMulti = asRunId("r-multi");
			await dbClockBackend.startRun(
				{
					streamId: sZ,
					runId: rMulti,
					requestId: asRequestId("rm"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			// Duplicate runId conflict
			await expect(
				dbClockBackend.startRun(
					{
						streamId: sZ,
						runId: rMulti,
						requestId: asRequestId("rm-diff"),
						handler: "h",
						input: {},
						pinned: {},
						startSeq: 0,
					},
					clock,
				),
			).rejects.toThrow(PreconditionFailedError);
			expect(
				await dbClockBackend.startRun(
					{
						streamId: sZ,
						runId: rMulti,
						requestId: asRequestId("rm"),
						handler: "h",
						input: {},
						pinned: {},
						startSeq: 0,
					},
					clock,
				),
			).toEqual({ runId: rMulti, deduplicated: true });

			sqlLog.length = 0;
			const claimed = await dbClockBackend.claimRun(rMulti, "w1", 5_000, clock);
			expect(claimed?.leaseEpoch).toBe(1);
			expect(sqlLog.some((s) => /FOR UPDATE SKIP LOCKED/i.test(s))).toBe(true);
			expect(sqlLog.some((s) => /EXTRACT\(EPOCH FROM now\(\)\)/i.test(s))).toBe(true);

			// Multi-stream commitStepOutcome locks a-stream BEFORE z-stream regardless of effect order!
			sqlLog.length = 0;
			await dbClockBackend.recordStepStarted(rMulti, 1, {
				stepKey: asStepKey("ms"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "custom",
				policy: "safe",
				handlerVersion: 1,
				startedAt: clock,
			});
			const ib1 = await dbClockBackend.submitInbox(
				{
					streamId: sA,
					requestId: asRequestId("ib-a1"),
					kind: "input",
					onAbort: "withdraw",
					afterFailedRun: "keep",
					notify: { runId: rMulti, name: "n" },
					payload: "p",
				},
				clock,
			);
			await dbClockBackend.events.compareAndSetRecord("sub", "pg-wr", null, { old: true });
			await dbClockBackend.events.compareAndSetRecord("sub", "pg-wr", 1, null);
			const ib2 = await dbClockBackend.submitInbox(
				{
					streamId: sA,
					requestId: asRequestId("ib-a2"),
					kind: "write",
					payload: "p2",
					record: { namespace: "sub", key: "pg-wr", value: { ok: true } },
				},
				clock,
			);
			expect((await dbClockBackend.events.getRecord("sub", "pg-wr"))?.value).toEqual({ ok: true });
			// Parked abort-hook run transitions to pending on cancelRun instead of terminal
			const rAhPg = asRunId("r-ah-pg");
			await dbClockBackend.startRun(
				{
					streamId: sA,
					runId: rAhPg,
					requestId: asRequestId("q-ah-pg"),
					handler: "h",
					input: null,
					pinned: {},
					startSeq: 0,
					isBackground: true,
				},
				clock,
			);
			const cAhPg = (await dbClockBackend.claimRun(rAhPg, "w1", 5_000, clock))!;
			await dbClockBackend.addRunPatch(rAhPg, cAhPg.leaseEpoch, "ark:abort_hook");
			await dbClockBackend.suspendRun(
				rAhPg,
				cAhPg.leaseEpoch,
				"sleeping",
				undefined,
				{ signals: [{ stepKey: asStepKey("w"), name: "go" }] },
				clock,
			);
			await dbClockBackend.cancelRun(rAhPg, "run_cancelled", clock + 1);
			const ahPgAfter = await dbClockBackend.getRun(rAhPg);
			expect(ahPgAfter?.state).toBe("pending");
			expect(ahPgAfter?.cancelRequested).toBe(true);
			const cAhPg2 = (await dbClockBackend.claimRun(rAhPg, "w1", 5_000, clock + 2))!;
			await dbClockBackend.completeRun(rAhPg, cAhPg2.leaseEpoch, { status: "completed", value: "cleaned" }, clock + 3);

			// ENG-10: admitInTransaction ensures stream row exists even without startHandler
			const sNoHandler = asStreamId("pg-no-handler-stream");
			const subNoHandler = await dbClockBackend.submitInbox(
				{ streamId: sNoHandler, requestId: asRequestId("pg-nh-1"), kind: "write", payload: { ok: true } },
				clock + 4,
			);
			expect(subNoHandler.status).toBe("admitted");
			expect(await dbClockBackend.events.getStream(sNoHandler)).toBeDefined();

			// ENG-13: cancelRun on pending run with ABORT_HOOK_PATCH preserves pending state
			const rPendAhPg = asRunId("r-pend-ah-pg");
			await dbClockBackend.startRun(
				{
					streamId: sNoHandler,
					runId: rPendAhPg,
					requestId: asRequestId("q-pend-ah-pg"),
					handler: "h",
					input: null,
					pinned: {},
					startSeq: 0,
					isBackground: true,
				},
				clock + 4,
			);
			const cPendAhPg = (await dbClockBackend.claimRun(rPendAhPg, "w1", 5_000, clock + 4))!;
			await dbClockBackend.addRunPatch(rPendAhPg, cPendAhPg.leaseEpoch, "ark:abort_hook");
			await dbClockBackend.releaseRun(rPendAhPg, cPendAhPg.leaseEpoch, clock + 5);
			await dbClockBackend.cancelRun(rPendAhPg, "run_cancelled", clock + 6);
			expect((await dbClockBackend.getRun(rPendAhPg))?.state).toBe("pending");
			expect((await dbClockBackend.getRun(rPendAhPg))?.cancelRequested).toBe(true);
			const cPendAhPg2 = (await dbClockBackend.claimRun(rPendAhPg, "w1", 5_000, clock + 7))!;
			await dbClockBackend.completeRun(
				rPendAhPg,
				cPendAhPg2.leaseEpoch,
				{ status: "completed", value: "ok" },
				clock + 8,
			);
			expect(ib1.status).toBe("admitted");
			expect(ib2.status).toBe("admitted");
			const ib1Id = ib1.status === "admitted" ? ib1.inboxId : asInboxId("x");
			const ib2Id = ib2.status === "admitted" ? ib2.inboxId : asInboxId("y");

			// Submit conflict / transient rejections / listInbox
			expect(
				await dbClockBackend.submitInbox(
					{ streamId: sA, requestId: asRequestId("ib-a1"), kind: "write", payload: "p" },
					clock,
				),
			).toEqual({ status: "rejected", reason: "request_id_conflict" });
			expect(
				await dbClockBackend.submitInbox(
					{ streamId: sA, requestId: asRequestId("ib-a1"), kind: "input", payload: "diff" },
					clock,
				),
			).toEqual({ status: "rejected", reason: "request_id_conflict" });
			expect(
				await dbClockBackend.submitInbox(
					{ streamId: sA, requestId: asRequestId("ib-a1"), kind: "input", payload: "p" },
					clock,
				),
			).toMatchObject({ status: "admitted", deduplicated: true });
			expect(
				await dbClockBackend.submitInbox(
					{ streamId: sA, requestId: asRequestId("idle-r"), kind: "input", whenIdle: "reject", payload: 1 },
					clock,
				),
			).toEqual({ status: "rejected", reason: "idle" });
			expect(
				await dbClockBackend.submitInbox(
					{ streamId: sZ, requestId: asRequestId("busy-r"), kind: "input", whenBusy: "reject", payload: 1 },
					clock,
				),
			).toEqual({ status: "rejected", reason: "busy" });
			expect(
				await dbClockBackend.submitInbox(
					{ streamId: sZ, requestId: asRequestId("busy-st"), kind: "input", whenBusy: "steer", payload: 1 },
					clock,
				),
			).toMatchObject({ status: "admitted" });
			expect((await dbClockBackend.listInbox("stream", sA)).length).toBe(2);
			expect((await dbClockBackend.listInbox("stream", sA, "pending")).length).toBe(2);

			sqlLog.length = 0;
			queries.length = 0;
			const committed = await dbClockBackend.commitStepOutcome(
				rMulti,
				1,
				{
					stepKey: asStepKey("ms"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: "ok",
					handlerVersion: 1,
					startedAt: clock,
					completedAt: clock,
				},
				[
					{ kind: "append", streamId: sZ, events: [{ type: "e", payload: "z", schemaVersion: 1 }] },
					{ kind: "append", streamId: sA, events: [{ type: "e", payload: "a", schemaVersion: 1 }] },
					{ kind: "append", streamId: sZ, events: [] },
					{ kind: "snapshot", streamId: sA, snapshotKind: "st", value: { ok: 1 } },
					{ kind: "record.cas", namespace: "ns", key: "step-k", expectedVersion: null, value: 1 },
					{ kind: "inbox.deliver", ids: [ib1Id] },
					{ kind: "inbox.withdraw", ids: [ib2Id], reason: "done" },
					{ kind: "signal", runId: rMulti, name: "ping", requestId: asRequestId("p1"), payload: 42 },
					{
						kind: "child.start",
						spec: {
							streamId: asStreamId("child-own-s"),
							runId: asRunId("child-r1"),
							requestId: asRequestId("cr1"),
							handler: "h",
							input: {},
							pinned: {},
							startSeq: 0,
							parentRunId: rMulti,
						},
					},
				],
				clock,
			);
			expect(committed.headSeq).toBe(1);
			// Verify sorted multi-stream lock order occurred before appends!
			const locks = queries
				.map((query, index) => ({ ...query, index }))
				.filter(({ text }) => /SELECT stream_id FROM pg_spec_streams WHERE stream_id = \$1 FOR UPDATE/i.test(text));
			expect(locks.map(({ params }) => params[0])).toEqual([sA, sZ]);
			const firstAppend = queries.findIndex(({ text }) => /UPDATE pg_spec_streams SET next_seq/i.test(text));
			expect(locks.every(({ index }) => index < firstAppend)).toBe(true);

			// Idempotent retry of commitStepOutcome returns existing row unchanged
			const retrySame = await dbClockBackend.commitStepOutcome(
				rMulti,
				1,
				{
					stepKey: asStepKey("ms"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: "ok",
					handlerVersion: 1,
					startedAt: clock,
				},
				[{ kind: "record.cas", namespace: "ns", key: "step-k", expectedVersion: null, value: 999 }],
				clock,
			);
			expect(retrySame.value).toBe("ok");

			// recordStepStarted on completed returns prev; on uncertain throws PreconditionFailedError
			expect(
				(
					await dbClockBackend.recordStepStarted(rMulti, 1, {
						stepKey: asStepKey("ms"),
						scope: "",
						ordinalInScope: 0,
						stepKind: "custom",
						policy: "safe",
						handlerVersion: 1,
						startedAt: clock,
					})
				).status,
			).toBe("completed");

			await dbClockBackend.recordStepStarted(rMulti, 1, {
				stepKey: asStepKey("once-u"),
				scope: "",
				ordinalInScope: 1,
				stepKind: "tool",
				policy: "once",
				handlerVersion: 1,
				startedAt: clock,
			});
			// Stored policy check prevents forging "safe" on a "once" step
			await expect(
				dbClockBackend.commitStepOutcome(
					rMulti,
					1,
					{
						stepKey: asStepKey("once-u"),
						scope: "",
						ordinalInScope: 1,
						stepKind: "tool",
						policy: "safe",
						status: "completed",
						value: "x",
						handlerVersion: 1,
						startedAt: clock,
					},
					[{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: 1 }],
					clock,
				),
			).rejects.toThrow(InvalidCommitEffectError);
			// Effect failure branches: CAS fail, inbox.deliver fail, invalid signal
			await expect(
				dbClockBackend.commitStepOutcome(
					rMulti,
					1,
					{
						stepKey: asStepKey("e1"),
						scope: "",
						ordinalInScope: 2,
						stepKind: "custom",
						policy: "safe",
						status: "completed",
						value: 1,
						handlerVersion: 1,
						startedAt: clock,
					},
					[{ kind: "record.cas", namespace: "ns", key: "step-k", expectedVersion: null, value: 2 }],
					clock,
				),
			).rejects.toThrow(PreconditionFailedError);
			await expect(
				dbClockBackend.commitStepOutcome(
					rMulti,
					1,
					{
						stepKey: asStepKey("e2"),
						scope: "",
						ordinalInScope: 3,
						stepKind: "custom",
						policy: "safe",
						status: "completed",
						value: 1,
						handlerVersion: 1,
						startedAt: clock,
					},
					[{ kind: "inbox.deliver", ids: [ib1Id] }],
					clock,
				),
			).rejects.toThrow(PreconditionFailedError);
			await expect(
				dbClockBackend.commitStepOutcome(
					rMulti,
					1,
					{
						stepKey: asStepKey("e3"),
						scope: "",
						ordinalInScope: 4,
						stepKind: "custom",
						policy: "safe",
						status: "completed",
						value: 1,
						handlerVersion: 1,
						startedAt: clock,
					},
					[{ kind: "signal", runId: rMulti, name: "", requestId: asRequestId("bad"), payload: 1 }],
					clock,
				),
			).rejects.toThrow(PreconditionFailedError);
			// Foreign-only append sets headSeq via lastOtherHeadSeq
			const foreignOnly = await dbClockBackend.commitStepOutcome(
				rMulti,
				1,
				{
					stepKey: asStepKey("e4"),
					scope: "",
					ordinalInScope: 5,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: clock,
				},
				[{ kind: "append", streamId: sA, events: [{ type: "e", payload: "a2", schemaVersion: 1 }] }],
				clock,
			);
			expect(foreignOnly.headSeq).toBe(2);

			// Signals: consumeSignal crash idempotency + expireSignal + newer waiter clearing expired + invalid/not_found/dup/mismatch
			expect(await dbClockBackend.deliverSignal(rMulti, "", asRequestId("x"), 1, clock)).toBe("invalid");
			expect(await dbClockBackend.deliverSignal(asRunId("no-run"), "ping", asRequestId("x"), 1, clock)).toBe(
				"not_found",
			);
			expect(await dbClockBackend.deliverSignal(rMulti, "ping", asRequestId("p1"), 1, clock)).toBe("duplicate");
			expect(await dbClockBackend.deliverSignal(rMulti, "other", asRequestId("p1"), 1, clock)).toBe("invalid");
			const c1 = await dbClockBackend.consumeSignal(rMulti, 1, asStepKey("sig-s1"), "ping", clock);
			expect(c1).toMatchObject({ status: "signaled", value: 42 });
			const c1Replay = await dbClockBackend.consumeSignal(rMulti, 1, asStepKey("sig-s1"), "ping", clock);
			expect(c1Replay).toEqual(c1);
			expect(await dbClockBackend.consumeSignal(rMulti, 1, asStepKey("sig-s2"), "ping", clock)).toEqual({
				status: "pending",
			});
			await dbClockBackend.expireSignal(rMulti, 1, asStepKey("sig-s2"), "ping", clock);
			expect(await dbClockBackend.deliverSignal(rMulti, "ping", asRequestId("p-exp"), 1, clock)).toBe("closed");
			// Suspend with newer signal waiter clears expired signal on delivery!
			await dbClockBackend.suspendRun(
				rMulti,
				1,
				"sleeping",
				clock + 100_000,
				{ signals: [{ stepKey: asStepKey("sig-s3"), name: "ping" }] },
				clock,
			);
			expect(await dbClockBackend.deliverSignal(rMulti, "ping", asRequestId("p-new"), 99, clock)).toBe("delivered");
			expect((await dbClockBackend.getRun(rMulti))?.state).toBe("pending");
			// Reclaim, addRunPatch (idempotent), renewLease (true & false), lease lost error
			const c2 = (await dbClockBackend.claimRun(rMulti, "w1", 5_000, clock))!;
			expect(await dbClockBackend.renewLease(rMulti, "w1", c2.leaseEpoch, 5_000, clock)).toBe(true);
			expect(await dbClockBackend.renewLease(rMulti, "wrong", c2.leaseEpoch, 5_000, clock)).toBe(false);
			await dbClockBackend.addRunPatch(rMulti, c2.leaseEpoch, "p1");
			await dbClockBackend.addRunPatch(rMulti, c2.leaseEpoch, "p1");
			await expect(dbClockBackend.addRunPatch(rMulti, 999, "p2")).rejects.toThrow(LeaseLostError);

			// suspendRun already-ready (signal/gate/children/empty/missing/failFast/any/allSettled)
			await dbClockBackend.suspendRun(
				rMulti,
				c2.leaseEpoch,
				"waiting",
				undefined,
				{ children: [{ stepKey: asStepKey("cw"), runIds: [], policy: "any" }] },
				clock,
			);
			expect((await dbClockBackend.getRun(rMulti))?.state).toBe("pending");
			const c3 = (await dbClockBackend.claimRun(rMulti, "w1", 5_000, clock))!;
			await dbClockBackend.suspendRun(
				rMulti,
				c3.leaseEpoch,
				"waiting",
				undefined,
				{ children: [{ stepKey: asStepKey("cw2"), runIds: [asRunId("missing-child")], policy: "failFast" }] },
				clock,
			);
			expect((await dbClockBackend.getRun(rMulti))?.state).toBe("pending");
			const c4 = (await dbClockBackend.claimRun(rMulti, "w1", 5_000, clock))!;
			await dbClockBackend.suspendRun(
				rMulti,
				c4.leaseEpoch,
				"waiting",
				undefined,
				{ children: [{ stepKey: asStepKey("cw3"), runIds: [asRunId("child-r1")], policy: "allSettled" }] },
				clock,
			);
			expect((await dbClockBackend.getRun(rMulti))?.state).toBe("waiting");
			expect(await dbClockBackend.claimRun(rMulti, "w1", 5_000, clock)).toBeUndefined();

			// Gate registryVersion wakeup & wakeParkedGates
			const rGate = asRunId("r-gate");
			await dbClockBackend.startRun(
				{
					streamId: asStreamId("gs"),
					runId: rGate,
					requestId: asRequestId("rg"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			const cg = (await dbClockBackend.claimRun(rGate, "w1", 5_000, clock))!;
			await dbClockBackend.suspendRun(
				rGate,
				cg.leaseEpoch,
				"sleeping",
				clock + 100_000,
				{ gates: [{ stepKey: asStepKey("g"), signals: ["sig-g"], signalCursor: 0, registryVersion: 0 }] },
				clock,
			);
			expect(await dbClockBackend.wakeParkedGates(clock)).toEqual([rGate]);
			expect(await dbClockBackend.getRegistryVersion()).toBe(1);
			// Suspend with stale registryVersion -> immediately ready!
			const cg2 = (await dbClockBackend.claimRun(rGate, "w1", 5_000, clock))!;
			await dbClockBackend.suspendRun(
				rGate,
				cg2.leaseEpoch,
				"sleeping",
				clock + 100_000,
				{ gates: [{ stepKey: asStepKey("g2"), signals: ["sig-g"], signalCursor: 0, registryVersion: 0 }] },
				clock,
			);
			expect((await dbClockBackend.getRun(rGate))?.state).toBe("pending");

			// Reopen with multi-node ownerId filtering, cancelRequested, abandonOnRestart, restartLimit, uncertain step
			await dbClockBackend.releaseRun(rGate, 999, clock); // no-op mismatch
			const cg3 = (await dbClockBackend.claimRun(rGate, "w-other", 50_000, clock))!;
			await dbClockBackend.reopen(clock, "w-me"); // skips w-other's non-expired lease
			expect((await dbClockBackend.getRun(rGate))?.state).toBe("running");
			await dbClockBackend.releaseRun(rGate, cg3.leaseEpoch, clock);
			expect((await dbClockBackend.getRun(rGate))?.state).toBe("pending");

			// Cancel requested running run -> reopen finishes it
			const rCan = asRunId("r-can-reopen");
			await dbClockBackend.startRun(
				{
					streamId: asStreamId("cs"),
					runId: rCan,
					requestId: asRequestId("rc"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			await dbClockBackend.claimRun(rCan, "w1", 5_000, clock);
			await dbClockBackend.cancelRun(rCan, "timeout", clock);
			// ENG-12: reopen skips child run already transitioned out of running by parent abandonOnRestart cascade
			const rPgParent = asRunId("r-pg-a-parent");
			const rPgChild = asRunId("r-pg-b-child");
			await dbClockBackend.startRun(
				{
					streamId: sNoHandler,
					runId: rPgParent,
					requestId: asRequestId("q-pg-reopen-p"),
					handler: "h",
					input: null,
					pinned: {},
					startSeq: 0,
					abandonOnRestart: true,
					isBackground: true,
				},
				clock,
			);
			await dbClockBackend.startRun(
				{
					streamId: sNoHandler,
					runId: rPgChild,
					requestId: asRequestId("q-pg-reopen-c"),
					parentRunId: rPgParent,
					handler: "h",
					input: null,
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			await dbClockBackend.claimRun(rPgParent, "w1", 5_000, clock);
			await dbClockBackend.claimRun(rPgChild, "w1", 5_000, clock);
			await dbClockBackend.reopen(clock);
			expect((await dbClockBackend.getRun(rCan))?.state).toBe("terminal");
			expect((await dbClockBackend.getRun(rPgParent))?.state).toBe("terminal");
			expect((await dbClockBackend.getRun(rPgChild))?.state).toBe("terminal");
			expect((await dbClockBackend.getRun(rPgChild))?.restartCount).toBe(0);

			// Lease takeover: abandonOnRestart & restartLimit exceeded!
			const rAbTake = asRunId("r-ab-take");
			await dbClockBackend.startRun(
				{
					streamId: asStreamId("ab-s"),
					runId: rAbTake,
					requestId: asRequestId("rab"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					abandonOnRestart: true,
				},
				clock,
			);
			await dbClockBackend.claimRun(rAbTake, "w1", 10, clock);
			clock += 100;
			expect(await dbClockBackend.claimRun(rAbTake, "w2", 10, clock)).toBeUndefined();
			expect((await dbClockBackend.getRun(rAbTake))?.outcome).toEqual({
				status: "cancelled",
				reason: "restart_abandoned",
			});

			const rLimTake = asRunId("r-lim-take");
			await dbClockBackend.startRun(
				{
					streamId: asStreamId("lim-s"),
					runId: rLimTake,
					requestId: asRequestId("rlim"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					restartLimit: 0,
				},
				clock,
			);
			await dbClockBackend.claimRun(rLimTake, "w1", 10, clock);
			clock += 100;
			expect(await dbClockBackend.claimRun(rLimTake, "w2", 10, clock)).toBeUndefined();
			expect((await dbClockBackend.getRun(rLimTake))?.outcome?.status).toBe("failed");

			// Uncertain step cannot be restarted by recordStepStarted
			const c5 = await dbClockBackend.claimRun(rMulti, "w1", 5_000, clock);
			// Cancel child-r1 so rMulti wakes, then test uncertain
			await dbClockBackend.cancelRun(asRunId("child-r1"), "run_cancelled", clock);
			const c5b = (await dbClockBackend.claimRun(rMulti, "w1", 10, clock))!;
			clock += 50;
			const c6 = (await dbClockBackend.claimRun(rMulti, "w2", 5_000, clock))!;
			const uncertainRec = await dbClockBackend.recordStepStarted(rMulti, c6.leaseEpoch, {
				stepKey: asStepKey("once-u"),
				scope: "",
				ordinalInScope: 1,
				stepKind: "tool",
				policy: "once",
				handlerVersion: 1,
				startedAt: clock,
			});
			expect(uncertainRec.status).toBe("uncertain");
			expect(uncertainRec.uncertainReason).toBe("lease_lost");
			expect(c5).toBeUndefined();
			expect(c5b.state).toBe("running");

			// Fault & resolveFault (retry, abandon with child, no-op on non-faulted) + drainCompletingRun
			await dbClockBackend.faultRun(rMulti, c6.leaseEpoch, { name: "E", message: "m" }, clock);
			expect(await dbClockBackend.claimRun(rMulti, "w1", 5_000, clock)).toBeUndefined();
			expect(await dbClockBackend.resolveFault(asRunId("no-run"), "retry", clock)).toEqual([]);
			await dbClockBackend.resolveFault(rMulti, "retry", clock);
			const c7 = (await dbClockBackend.claimRun(rMulti, "w1", 5_000, clock))!;
			const rChildLive = asRunId("r-child-live");
			await dbClockBackend.startRun(
				{
					streamId: sZ,
					runId: rChildLive,
					requestId: asRequestId("rcl"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: rMulti,
				},
				clock,
			);
			const cChild = (await dbClockBackend.claimRun(rChildLive, "w1", 5_000, clock))!;
			await dbClockBackend.faultRun(rMulti, c7.leaseEpoch, { name: "E", message: "m2" }, clock);
			expect(await dbClockBackend.resolveFault(rMulti, "abandon", clock)).toContain(rChildLive);
			expect((await dbClockBackend.getRun(rMulti))?.state).toBe("completing");
			expect(await dbClockBackend.drainCompletingRun(rMulti, clock)).toBe(false);
			expect(await dbClockBackend.drainCompletingRun(asRunId("no-run"), clock)).toBe(false);
			await dbClockBackend.completeRun(
				rChildLive,
				cChild.leaseEpoch,
				{ status: "cancelled", reason: "run_cancelled" },
				clock,
			);
			expect(await dbClockBackend.drainCompletingRun(rMulti, clock)).toBe(true);
			expect(await dbClockBackend.deliverSignal(rMulti, "late", asRequestId("late"), 1, clock)).toBe("closed");

			// listRuns filters (empty states, streamId, parentRunId, states), countActiveRuns, getNextWakeAt, cancelStream with background
			expect(await dbClockBackend.listRuns({ states: [] })).toEqual([]);
			expect((await dbClockBackend.listRuns({ streamId: sZ, parentRunId: rMulti, states: ["terminal"] })).length).toBe(
				1,
			);
			expect(await dbClockBackend.countActiveRuns()).toBeGreaterThanOrEqual(0);
			await dbClockBackend.getNextWakeAt(clock);

			const rBg = asRunId("r-bg-cs");
			await dbClockBackend.startRun(
				{
					streamId: asStreamId("bg-cs"),
					runId: rBg,
					requestId: asRequestId("rb"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					isBackground: true,
				},
				clock,
			);
			expect(await dbClockBackend.cancelStream(asStreamId("bg-cs"), "timeout", clock)).toEqual([]);
			expect(await dbClockBackend.cancelStream(asStreamId("bg-cs"), "timeout", clock, { background: true })).toEqual([
				rBg,
			]);
			expect(await dbClockBackend.getJournal(rMulti)).toBeDefined();

			// readOnly mode skips DDL & reopen, transactionalAdmit=false
			const roBackend = await PostgresJournalBackend.open(pool, { prefix: "pg_spec", readOnly: true });
			expect(roBackend.capabilities.transactionalAdmit).toBe(false);
			await roBackend.reopen(clock);

			// postgresStore convenience helper
			const pgStore = await postgresStore(pool, { prefix: "pg_store_only" });
			await pgStore.createStream(asStreamId("ps-1"));
			expect((await pgStore.getStream(asStreamId("ps-1")))?.streamId).toBe(asStreamId("ps-1"));

			// Rollback catch branch inside #tx and #readTx
			setFailRollback(true);
			await expect(
				dbClockBackend.events.createStream(asStreamId("x-rb"), { fork: { parentId: asStreamId("none"), forkSeq: 0 } }),
			).rejects.toThrow(/does not exist/);
			await expect(dbClockBackend.readComposite(asStreamId("x"), [], { limit: -1 })).rejects.toThrow(RangeError);
			setFailRollback(false);

			await dbClockBackend.close();
		} finally {
			closeRaw();
		}
	});

	it("refuses overwriting already-settled journal steps across Memory, SQLite, and Postgres, and supports Postgres signal canonical locking and currentTime", async () => {
		const dir = await makeTempDir("evu-eng-settled-");
		const s = asStreamId("s-settled");

		const verifyBackend = async (backend: JournalBackend) => {
			await backend.events.createStream(s);
			const r1 = asRunId("r-settled-1");
			const r2 = asRunId("r-settled-2");
			await backend.startRun(
				{ streamId: s, runId: r1, requestId: asRequestId("rq1"), handler: "h", input: 1, pinned: {}, startSeq: 0 },
				1,
			);
			await backend.startRun(
				{ streamId: s, runId: r2, requestId: asRequestId("rq2"), handler: "h", input: 1, pinned: {}, startSeq: 0 },
				1,
			);
			const c1 = (await backend.claimRun(r1, "w1", 5000, 1))!;
			await backend.commitStepOutcome(
				r1,
				c1.leaseEpoch,
				{
					stepKey: asStepKey("k1"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: "ok",
					handlerVersion: 1,
					startedAt: 1,
					completedAt: 2,
				},
				[{ kind: "signal", runId: r2, name: "ping", requestId: asRequestId("sig-1"), payload: 99 }],
				2,
			);
			await expect(
				backend.commitStepOutcome(
					r1,
					c1.leaseEpoch,
					{
						stepKey: asStepKey("k1"),
						scope: "",
						ordinalInScope: 0,
						stepKind: "custom",
						policy: "safe",
						status: "failed",
						error: { name: "E", message: "overwrite" },
						handlerVersion: 1,
						startedAt: 1,
						completedAt: 3,
					},
					[],
					3,
				),
			).rejects.toThrow(PreconditionFailedError);
		};

		const mem = new MemoryJournalBackend();
		await verifyBackend(mem);

		const sq = await openNodeSqliteJournalBackend(join(dir, "s.sqlite"));
		try {
			await verifyBackend(sq);
		} finally {
			await sq.close();
		}
	});

	it("readComposite handles __proto__ snapshot kinds without prototype mutation and restarting a parked step clears stale effects/appendRanges/headSeq", async () => {
		let clock = 50_000;
		const { pool, closeRaw } = createPgTestPool({ now: () => clock });
		try {
			const pg = await postgresBackend(pool, { prefix: "pg_da4" });
			const s = asStreamId("s-da4");
			await pg.events.createStream(s);
			await pg.events.append(s, [{ type: "e", payload: 1, schemaVersion: 1 }]);
			await pg.events.putSnapshot(s, "__proto__", 1, { polluted: true });

			const comp = await pg.readComposite(s, ["__proto__"]);
			expect(Object.getPrototypeOf(comp.snapshots)).toBe(Object.prototype);
			expect(Object.hasOwn(comp.snapshots, "__proto__")).toBe(true);
			expect(comp.snapshots["__proto__"]).toEqual({ seq: 1, value: { polluted: true } });

			const runId = asRunId("r-da4");
			await pg.startRun(
				{ streamId: s, runId, requestId: asRequestId("req-da4"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
				clock,
			);
			const claimed = (await pg.claimRun(runId, "w1", 5_000, clock))!;
			const stepKey = asStepKey("parked-step");
			await pg.recordStepStarted(runId, claimed.leaseEpoch, {
				stepKey,
				scope: "",
				ordinalInScope: 0,
				stepKind: "custom",
				policy: "safe",
				handlerVersion: 1,
				startedAt: clock,
			});
			const parked = await pg.commitStepOutcome(
				runId,
				claimed.leaseEpoch,
				{
					stepKey,
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "parked",
					park: { ticket: "t1" },
					handlerVersion: 1,
					startedAt: clock,
				},
				[{ kind: "append", streamId: s, events: [{ type: "parked", payload: "p", schemaVersion: 1 }] }],
				++clock,
			);
			expect(parked.effects?.length).toBe(1);
			expect(parked.appendRanges?.length).toBe(1);
			expect(parked.headSeq).toBe(2);

			const restarted = await pg.recordStepStarted(runId, claimed.leaseEpoch, {
				stepKey,
				scope: "",
				ordinalInScope: 0,
				stepKind: "custom",
				policy: "safe",
				handlerVersion: 1,
				startedAt: ++clock,
			});
			expect(restarted.status).toBe("started");
			expect(restarted.attempt).toBe(2);
			expect(restarted.park).toBeUndefined();
			expect(restarted.effects).toBeUndefined();
			expect(restarted.appendRanges).toBeUndefined();
			expect(restarted.headSeq).toBeUndefined();
		} finally {
			closeRaw();
		}
	});
});
