import { describe, expect, it } from "vitest";
import { PreconditionFailedError, asRequestId, asRunId, asStepKey, asStreamId } from "../src/index.ts";
import {
	PostgresJournalBackend,
	postgresBackend,
	postgresStore,
	type PostgresPool,
} from "../src/stores/postgres/store.ts";
import { createPgTestPool } from "./helpers/fakes.ts";

describe("@evu/engine/postgres lifecycle, gates, children, and cancel cascades", () => {
	it("covers remaining PostgresJournalBackend branches (default opens, completing/children/gates/cancel cascades)", async () => {
		let clock = 50_000;
		const { pool, closeRaw } = createPgTestPool({ now: () => clock });
		try {
			// Default option arguments
			const bOpenDef = await PostgresJournalBackend.open(pool);
			const bDef = await postgresBackend(pool);
			const sDef = await postgresStore(pool);
			expect(bOpenDef.capabilities.multiNodeLeases).toBe(true);
			expect(bDef.capabilities.multiNodeLeases).toBe(true);
			expect(sDef).toBeDefined();

			const b = await PostgresJournalBackend.open(pool, { prefix: "pg_rem", now: () => clock });
			const s1 = asStreamId("s-b");
			const s2 = asStreamId("s-a");
			const s3 = asStreamId("s-c");
			await b.events.createStream(s1);
			await b.events.createStream(s2);
			await b.events.createStream(s3);

			// Idempotent append with meta + snapshot older in child than parent
			await b.events.append(
				s1,
				[
					{ type: "e", payload: 1, schemaVersion: 1, meta: { k: "v" } },
					{ type: "e", payload: 2, schemaVersion: 1 },
				],
				{
					idempotency: { runId: asRunId("r-meta"), stepKey: asStepKey("k-meta"), effectIdx: 0 },
				},
			);
			await b.events.putSnapshot(s1, "snap", 2, "p2");
			const sf = asStreamId("s-fork-old");
			await b.events.createStream(sf, { fork: { parentId: s1, forkSeq: 2 } });
			await b.events.putSnapshot(sf, "snap", 1, "c1-older");
			expect(await b.events.getSnapshot(sf, "snap")).toEqual({ seq: 2, value: "p2" });

			// getRun missing, claimRun missing
			expect(await b.getRun(asRunId("no-run"))).toBeUndefined();
			expect(await b.claimRun(asRunId("no-run"), "w1", 5_000, clock)).toBeUndefined();

			// submitInbox with kind: "continue", abandonOnRestart & restartLimit, plus busy check via pending run (not yet in stream_writers)
			const contAdm = await b.submitInbox(
				{
					streamId: s1,
					requestId: asRequestId("cont-1"),
					kind: "continue",
					payload: {},
					startHandler: { handler: "h", input: {}, pinned: {}, abandonOnRestart: true, restartLimit: 2 },
				},
				clock,
			);
			expect(contAdm.status).toBe("admitted");
			const r1 = contAdm.status === "admitted" ? contAdm.runId! : asRunId("x");
			// s1 has pending root run -> busy even before claimRun!
			expect(
				await b.submitInbox(
					{ streamId: s1, requestId: asRequestId("b-chk"), kind: "input", whenBusy: "reject", payload: 1 },
					clock,
				),
			).toEqual({ status: "rejected", reason: "busy" });

			// Same-stream child run doesn't count as independent stream writer
			const rChildSame = asRunId("r-child-same");
			await b.startRun(
				{
					streamId: s1,
					runId: rChildSame,
					requestId: asRequestId("cs-1"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: r1,
				},
				clock,
			);
			// Claim r1, test active-lease claimRun rejection, commit with 3 streams (both < and > in compareCodeUnit) + expectedHeadSeq
			const c1 = (await b.claimRun(r1, "w1", 5_000, clock))!;
			expect(await b.claimRun(r1, "w2", 5_000, clock)).toBeUndefined();
			await b.commitStepOutcome(
				r1,
				c1.leaseEpoch,
				{
					stepKey: asStepKey("k3"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: clock,
				},
				[
					{ kind: "append", streamId: s1, events: [{ type: "x", payload: 3, schemaVersion: 1 }], expectedHeadSeq: 2 },
					{ kind: "append", streamId: s2, events: [{ type: "x", payload: 1, schemaVersion: 1 }] },
					{ kind: "append", streamId: s3, events: [{ type: "x", payload: 1, schemaVersion: 1 }] },
				],
				clock,
			);

			// Deliver signal + consume + listInbox("run") to cover name/delivered_run_id/delivered_step_key
			await b.deliverSignal(r1, "sig-x", asRequestId("sx1"), { v: 1 }, clock);
			await b.consumeSignal(r1, c1.leaseEpoch, asStepKey("csx"), "sig-x", clock);
			expect((await b.listInbox("run", r1))[0]?.deliveredStepKey).toBe(asStepKey("csx"));

			// Expired signal cleared by newer parked gate waiter (without signalCursor) + non-matching signal delivered while sleeping + pending gate signal before suspend
			await b.expireSignal(r1, c1.leaseEpoch, asStepKey("old-g"), "gate-sig", clock);
			await b.suspendRun(
				r1,
				c1.leaseEpoch,
				"sleeping",
				clock + 100_000,
				{ gates: [{ stepKey: asStepKey("new-g"), signals: ["gate-sig"] }] },
				clock,
			);
			// Non-matching signal does NOT wake
			expect(await b.deliverSignal(r1, "unrelated", asRequestId("unrel"), 1, clock)).toBe("delivered");
			expect((await b.getRun(r1))?.state).toBe("sleeping");
			// Matching signal clears expired & wakes parked gate
			expect(await b.deliverSignal(r1, "gate-sig", asRequestId("gs1"), 1, clock)).toBe("delivered");
			expect((await b.getRun(r1))?.state).toBe("pending");

			// Pending signal / pending gate signal BEFORE suspendRun makes suspendRun immediately ready!
			const c1b = (await b.claimRun(r1, "w1", 5_000, clock))!;
			await b.suspendRun(
				r1,
				c1b.leaseEpoch,
				"sleeping",
				clock + 100_000,
				{ signals: [{ stepKey: asStepKey("w-unrel"), name: "unrelated" }] },
				clock,
			);
			expect((await b.getRun(r1))?.state).toBe("pending");
			const c1c = (await b.claimRun(r1, "w1", 5_000, clock))!;
			await b.suspendRun(
				r1,
				c1c.leaseEpoch,
				"sleeping",
				clock + 100_000,
				{ gates: [{ stepKey: asStepKey("w-gs"), signals: ["gate-sig"], signalCursor: 0 }] },
				clock,
			);
			expect((await b.getRun(r1))?.state).toBe("pending");

			// Reopen wakes sleeping gate run AND skips sleeping signal-only run
			const c1d = (await b.claimRun(r1, "w1", 5_000, clock))!;
			await b.suspendRun(
				r1,
				c1d.leaseEpoch,
				"sleeping",
				clock + 100_000,
				{ gates: [{ stepKey: asStepKey("reop-g"), signals: ["never-g"], signalCursor: 999 }] },
				clock,
			);
			const rSigSleep = asRunId("r-sig-sleep");
			await b.startRun(
				{
					streamId: s2,
					runId: rSigSleep,
					requestId: asRequestId("rss"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			const cs2 = (await b.claimRun(rSigSleep, "w1", 5_000, clock))!;
			await b.suspendRun(
				rSigSleep,
				cs2.leaseEpoch,
				"sleeping",
				clock + 100_000,
				{ signals: [{ stepKey: asStepKey("ss"), name: "never-s" }] },
				clock,
			);
			await b.reopen(clock);
			expect((await b.getRun(r1))?.state).toBe("pending");
			expect((await b.getRun(rSigSleep))?.state).toBe("sleeping");

			// Children wait: "any" satisfied, "failFast" all completed, cancelRequested on suspended run
			const cDone = asRunId("c-done-1");
			await b.startRun(
				{ streamId: s3, runId: cDone, requestId: asRequestId("cd1"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
				clock,
			);
			const cDoneClaim = (await b.claimRun(cDone, "w1", 5_000, clock))!;
			await b.completeRun(cDone, cDoneClaim.leaseEpoch, { status: "completed", value: "ok" }, clock);
			const c1e = (await b.claimRun(r1, "w1", 5_000, clock))!;
			await b.suspendRun(
				r1,
				c1e.leaseEpoch,
				"waiting",
				undefined,
				{ children: [{ stepKey: asStepKey("any-c"), runIds: [cDone], policy: "any" }] },
				clock,
			);
			expect((await b.getRun(r1))?.state).toBe("pending");
			const c1f = (await b.claimRun(r1, "w1", 5_000, clock))!;
			await b.suspendRun(
				r1,
				c1f.leaseEpoch,
				"waiting",
				undefined,
				{ children: [{ stepKey: asStepKey("ff-ok"), runIds: [cDone], policy: "failFast" }] },
				clock,
			);
			expect((await b.getRun(r1))?.state).toBe("pending");

			// Sleeping run with cancelRequested -> #isSuspendedRunReadyTx returns true (via cancelRun on running then suspend? No, cancelRun on sleeping transitions straight to terminal; simulate cancelRequested + sleeping via running child + completeRun!)
			const c1g = (await b.claimRun(r1, "w1", 5_000, clock))!;
			const rChildRun = asRunId("r-ch-run");
			await b.startRun(
				{
					streamId: asStreamId("ch-s"),
					runId: rChildRun,
					requestId: asRequestId("chr"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: r1,
				},
				clock,
			);
			const ccRun = (await b.claimRun(rChildRun, "w1", 5_000, clock))!;
			// completeRun with failed outcome cancels live child -> returns completing + cancelledChildren!
			const compFail = await b.completeRun(
				r1,
				c1g.leaseEpoch,
				{ status: "failed", error: { name: "E", message: "boom" } },
				clock,
			);
			expect(compFail.state).toBe("completing");
			expect(compFail.cancelledChildren).toContain(rChildRun);
			// findRunnableRuns skips completing while child is live, includes it once child finishes!
			expect((await b.findRunnableRuns(clock)).some((r) => r.runId === r1)).toBe(false);
			await b.completeRun(rChildRun, ccRun.leaseEpoch, { status: "cancelled", reason: "run_cancelled" }, clock);
			await b.cancelRun(rChildSame, "run_cancelled", clock);
			expect((await b.findRunnableRuns(clock)).some((r) => r.runId === r1)).toBe(true);
			await b.drainCompletingRun(r1, clock);

			// Cancel cascades: missing run, pending parent with running child (-> completing), background child (cascade false & true), owned stream with fg+bg runs (visited dedupe too!)
			expect(await b.cancelRun(asRunId("no-such-run"), "run_cancelled", clock)).toEqual([]);
			const rPar = asRunId("r-par");
			const sPar = asStreamId("s-par");
			const sOwned = asStreamId("s-owned-by-par");
			await b.events.createStream(sPar);
			await b.events.createStream(sOwned, { ownerRunId: rPar });
			await b.startRun(
				{ streamId: sPar, runId: rPar, requestId: asRequestId("rp"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
				clock,
			);
			const rFgCh = asRunId("r-fg-ch");
			const rBgCh = asRunId("r-bg-ch");
			const rOwnedBg = asRunId("r-owned-bg");
			await b.startRun(
				{
					streamId: sOwned,
					runId: rFgCh,
					requestId: asRequestId("rfc"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: rPar,
				},
				clock,
			);
			await b.startRun(
				{
					streamId: sPar,
					runId: rBgCh,
					requestId: asRequestId("rbc"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: rPar,
					isBackground: true,
				},
				clock,
			);
			await b.startRun(
				{
					streamId: sOwned,
					runId: rOwnedBg,
					requestId: asRequestId("rob"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					isBackground: true,
				},
				clock,
			);
			const cFg = (await b.claimRun(rFgCh, "w1", 5_000, clock))!;
			// Cancel pending parent while fg child is running -> parent becomes completing, fg child gets queued twice (parent_run_id + owner_run_id -> hits visited.has!), bg children skipped!
			const aff1 = await b.cancelRun(rPar, "run_cancelled", clock, { cascadeBackground: false });
			expect(aff1).toContain(rPar);
			expect(aff1).toContain(rFgCh);
			expect(aff1).not.toContain(rBgCh);
			expect((await b.getRun(rPar))?.state).toBe("completing");
			// Now cancel with cascadeBackground: true -> cancels background children & owned-stream background runs!
			const aff2 = await b.cancelRun(rPar, "timeout", clock, { cascadeBackground: true });
			expect(aff2).toContain(rBgCh);
			expect(aff2).toContain(rOwnedBg);
			// Running run with cancelRequested transitions to pending on suspendRun (covers cancelRequested true in #isSuspendedRunReadyTx)
			await b.suspendRun(rFgCh, cFg.leaseEpoch, "sleeping", clock + 100_000, {}, clock);
			expect((await b.getRun(rFgCh))?.state).toBe("pending");

			// Submit while stream has ONLY same-stream child (non-writer) -> not busy!
			const sSub = asStreamId("s-sub-only-child");
			await b.events.createStream(sSub);
			const rParentOther = asRunId("r-par-other");
			await b.startRun(
				{
					streamId: sSub,
					runId: rParentOther,
					requestId: asRequestId("rpo"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			const rChildSub = asRunId("r-ch-sub");
			await b.startRun(
				{
					streamId: sSub,
					runId: rChildSub,
					requestId: asRequestId("rcs"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: rParentOther,
				},
				clock,
			);
			// Mark parent terminal so ONLY rChildSub (with parent on same stream) is non-terminal
			const cp = (await b.claimRun(rParentOther, "w1", 5_000, clock))!;
			await b.completeRun(rParentOther, cp.leaseEpoch, { status: "completed", value: 1 }, clock);
			await b.cancelRun(rChildSub, "run_cancelled", clock);
			await b.drainCompletingRun(rParentOther, clock);
			// Now test with parent terminal + child pending on same stream: needsStreamWriter returns false!
			const rChildSub2 = asRunId("r-ch-sub-2");
			await b.startRun(
				{
					streamId: sSub,
					runId: rChildSub2,
					requestId: asRequestId("rcs2"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: rParentOther,
				},
				clock,
			);
			expect(
				await b.submitInbox({ streamId: sSub, requestId: asRequestId("idle-ok"), kind: "write", payload: 1 }, clock),
			).toMatchObject({ status: "admitted" });

			// Close pgStore + readOnly write rejection + withdrawInbox + cancelRun draining completing parent
			const sPgStore = await postgresStore(pool, { prefix: "pg_close_test" });
			await sPgStore.createStream(asStreamId("pgc"));
			await sPgStore.close();

			const roPg = await PostgresJournalBackend.open(pool, { prefix: "pg_rem", readOnly: true });
			await expect(roPg.events.createStream(asStreamId("ro-fail"))).rejects.toThrow(/read-only/);
			await expect(
				roPg.admitInTransaction(
					{ query: async () => ({ rows: [], rowCount: 0 }) },
					{ streamId: asStreamId("ro-fail"), requestId: asRequestId("ro-r"), kind: "write", payload: 1 },
					clock,
				),
			).rejects.toThrow(/read-only/);

			await b.withdrawInbox([]);
			const wAdm = await b.submitInbox(
				{ streamId: sSub, requestId: asRequestId("pg-w-1"), kind: "write", payload: 1 },
				clock,
			);
			if (wAdm.status === "admitted") {
				await b.withdrawInbox([wAdm.inboxId]);
			}

			// Stale started once row -> recordStepStarted transitions to uncertain
			const rPgOnce = asRunId("r-pg-once-stale");
			await b.startRun(
				{
					streamId: asStreamId("s-pg-once"),
					runId: rPgOnce,
					requestId: asRequestId("rpos"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			const cOnce = (await b.claimRun(rPgOnce, "w1", 5_000, clock))!;
			await b.recordStepStarted(rPgOnce, cOnce.leaseEpoch, {
				stepKey: asStepKey("o1"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "tool",
				policy: "once",
				handlerVersion: 1,
				startedAt: clock,
			});
			await pool.query(`UPDATE pg_rem_journal SET lease_epoch = $1 WHERE run_id = $2 AND step_key = $3`, [
				cOnce.leaseEpoch - 1,
				rPgOnce,
				asStepKey("o1"),
			]);
			const pgStaleUnc = await b.recordStepStarted(rPgOnce, cOnce.leaseEpoch, {
				stepKey: asStepKey("o1"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "tool",
				policy: "once",
				handlerVersion: 1,
				startedAt: clock,
			});
			expect(pgStaleUnc.status).toBe("uncertain");
			await b.completeRun(rPgOnce, cOnce.leaseEpoch, { status: "completed", value: 1 }, clock);

			// cancelRun draining completing parent when child cancelled
			const rPgPar = asRunId("r-pg-comp-par");
			const rPgCh = asRunId("r-pg-comp-ch");
			await b.startRun(
				{
					streamId: asStreamId("s-pg-cp"),
					runId: rPgPar,
					requestId: asRequestId("rpcp"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			await b.startRun(
				{
					streamId: asStreamId("s-pg-cc"),
					runId: rPgCh,
					requestId: asRequestId("rpcc"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: rPgPar,
				},
				clock,
			);
			const cPar = (await b.claimRun(rPgPar, "w1", 5_000, clock))!;
			await b.completeRun(rPgPar, cPar.leaseEpoch, { status: "completed", value: 1 }, clock);
			await b.cancelRun(rPgPar, "run_cancelled", clock);
			expect((await b.getRun(rPgPar))?.state).toBe("terminal");

			// reopen where a running run is already transitioned by a parent's abandonOnRestart cascade
			const rRePar = asRunId("r-pg-re-a-par");
			const rReCh = asRunId("r-pg-re-z-ch");
			await b.startRun(
				{
					streamId: asStreamId("s-pg-rep"),
					runId: rRePar,
					requestId: asRequestId("rprep"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					abandonOnRestart: true,
				},
				clock,
			);
			await b.startRun(
				{
					streamId: asStreamId("s-pg-rec"),
					runId: rReCh,
					requestId: asRequestId("rprec"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: rRePar,
				},
				clock,
			);
			await b.claimRun(rRePar, "w1", 5_000, clock);
			await b.claimRun(rReCh, "w1", 5_000, clock);
			await b.reopen(clock + 1);
			expect((await b.getRun(rRePar))?.state).toBe("terminal");

			// R2-EN-3: Postgres deliverSignal rejects late signals after waitForSignal deadline (until <= now)
			const rPgSigExp = asRunId("r-pg-sig-exp");
			await b.startRun(
				{
					streamId: asStreamId("s-pg-se"),
					runId: rPgSigExp,
					requestId: asRequestId("qpgse"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			const cPgSe = (await b.claimRun(rPgSigExp, "w1", 5_000, clock))!;
			await b.suspendRun(
				rPgSigExp,
				cPgSe.leaseEpoch,
				"sleeping",
				clock + 100,
				{ signals: [{ stepKey: asStepKey("ws"), name: "late_pg", until: clock + 100 }] },
				clock,
			);
			expect(await b.deliverSignal(rPgSigExp, "late_pg", asRequestId("lpg1"), 1, clock + 200)).toBe("closed");

			// R2-EN-6: completing parent with a live child owned by another worker stays completing across reopen(now, ownerId)
			const rPgKeepPar = asRunId("a-pg-keep-par");
			const rPgKeepCh = asRunId("z-pg-keep-ch");
			await b.startRun(
				{
					streamId: asStreamId("s-pg-kp"),
					runId: rPgKeepPar,
					requestId: asRequestId("qpgkp"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					abandonOnRestart: true,
				},
				clock,
			);
			await b.startRun(
				{
					streamId: asStreamId("s-pg-kc"),
					runId: rPgKeepCh,
					requestId: asRequestId("qpgkc"),
					parentRunId: rPgKeepPar,
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			await b.claimRun(rPgKeepPar, "w-dead", 5_000, clock);
			await b.claimRun(rPgKeepCh, "w-alive", 5_000, clock);
			await b.reopen(clock + 1, "w-dead");
			expect((await b.getRun(rPgKeepPar))?.state).toBe("completing");

			// currentTime(), canonical signal run lock order, and settled step overwrite rejection
			expect(typeof (await b.currentTime())).toBe("number");
			const rSigA = asRunId("r-pg-sig-a");
			const rSigB = asRunId("r-pg-sig-b");
			const sSig = asStreamId("s-pg-sig");
			await b.events.createStream(sSig);
			await b.startRun(
				{
					streamId: sSig,
					runId: rSigA,
					requestId: asRequestId("siga"),
					handler: "h",
					input: 1,
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			await b.startRun(
				{
					streamId: sSig,
					runId: rSigB,
					requestId: asRequestId("sigb"),
					handler: "h",
					input: 1,
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			const cSigA = (await b.claimRun(rSigA, "w1", 5_000, clock))!;
			await b.commitStepOutcome(
				rSigA,
				cSigA.leaseEpoch,
				{
					stepKey: asStepKey("sig-step"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: clock,
					completedAt: clock + 1,
				},
				[{ kind: "signal", runId: rSigB, name: "wake", requestId: asRequestId("pg-sig-req"), payload: 1 }],
				clock + 1,
			);
			await expect(
				b.commitStepOutcome(
					rSigA,
					cSigA.leaseEpoch,
					{
						stepKey: asStepKey("sig-step"),
						scope: "",
						ordinalInScope: 0,
						stepKind: "custom",
						policy: "safe",
						status: "failed",
						error: { name: "E", message: "no" },
						handlerVersion: 1,
						startedAt: clock,
						completedAt: clock + 2,
					},
					[],
					clock + 2,
				),
			).rejects.toThrow(PreconditionFailedError);

			// Simulated ON CONFLICT DO NOTHING race fallbacks + BEGIN failure rollback guard
			let raceMode:
				| "none"
				| "stream"
				| "record"
				| "signal_dup"
				| "signal_inv"
				| "run_dup"
				| "run_conflict"
				| "fail_begin"
				| "fail_read_begin" = "none";
			const racingPool: PostgresPool = {
				query: (sql, params) => pool.query(sql, params),
				async connect() {
					const client = await pool.connect();
					return {
						async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
							if (raceMode === "fail_begin" && sql === "BEGIN") throw new Error("begin_err");
							if (raceMode === "fail_read_begin" && sql.startsWith("BEGIN TRANSACTION"))
								throw new Error("read_begin_err");
							if (raceMode === "stream" && sql.includes("INSERT INTO pg_rem_streams")) {
								await client.query(sql, params);
								return { rows: [] as Row[], rowCount: 0 };
							}
							if (raceMode === "record" && sql.includes("INSERT INTO pg_rem_records")) {
								await client.query(sql, params);
								return { rows: [] as Row[], rowCount: 0 };
							}
							if (
								(raceMode === "signal_dup" || raceMode === "signal_inv") &&
								sql.includes("INSERT INTO pg_rem_inbox")
							) {
								const patched = params ? [...params] : [];
								if (raceMode === "signal_inv") patched[3] = "other_name";
								await client.query(sql, patched);
								return { rows: [] as Row[], rowCount: 0 };
							}
							if (raceMode === "run_dup" && sql.includes("INSERT INTO pg_rem_runs")) {
								await client.query(sql, params);
								return { rows: [] as Row[], rowCount: 0 };
							}
							if (raceMode === "run_conflict" && sql.includes("INSERT INTO pg_rem_runs")) {
								return { rows: [] as Row[], rowCount: 0 };
							}
							return client.query<Row>(sql, params);
						},
						release: (err) => client.release(err),
					};
				},
				end: async () => {
					await pool.end?.();
				},
			};
			const rb = await PostgresJournalBackend.open(racingPool, { prefix: "pg_rem" });
			raceMode = "fail_begin";
			await expect(rb.events.createStream(asStreamId("fb-s"))).rejects.toThrow("begin_err");
			raceMode = "fail_read_begin";
			await expect(rb.events.read(sSub)).rejects.toThrow("read_begin_err");
			raceMode = "stream";
			expect((await rb.events.createStream(asStreamId("race-s-1"))).streamId).toBe(asStreamId("race-s-1"));
			raceMode = "record";
			expect(await rb.events.compareAndSetRecord("ns", "race-k", null, 1)).toEqual({ ok: false, currentVersion: 1 });
			// Also raced deleted record -> currentVersion: null
			await rb.events.compareAndSetRecord("ns", "race-k", 1, null);
			const origConnect = racingPool.connect.bind(racingPool);
			let recSelects = 0;
			const deletedRacePool: PostgresPool = {
				...racingPool,
				async connect() {
					const client = await origConnect();
					return {
						async query<Row = Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
							if (sql.includes("SELECT version, deleted FROM pg_rem_records")) {
								recSelects++;
								if (recSelects === 2) {
									return { rows: [{ version: 1, deleted: 1 }] as Row[], rowCount: 1 };
								}
							}
							return client.query<Row>(sql, params);
						},
						release: (e) => client.release(e),
					};
				},
			};
			const rbDel = await PostgresJournalBackend.open(deletedRacePool, { prefix: "pg_rem" });
			raceMode = "record";
			expect(await rbDel.events.compareAndSetRecord("ns", "race-k-del", null, 1)).toEqual({
				ok: false,
				currentVersion: null,
			});
			raceMode = "none";
			// Recover running run with cancel_requested=1 and cancel_reason=NULL (hits fallback "run_cancelled")
			const rNullReason = asRunId("r-pg-null-cr");
			await rb.startRun(
				{
					streamId: asStreamId("s-ncr"),
					runId: rNullReason,
					requestId: asRequestId("rncr"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			await rb.claimRun(rNullReason, "w1", 5_000, clock);
			await pool.query(`UPDATE pg_rem_runs SET cancel_requested = 1, cancel_reason = NULL WHERE run_id = $1`, [
				rNullReason,
			]);
			await rb.reopen(clock + 1);
			expect((await rb.getRun(rNullReason))?.outcome).toEqual({ status: "cancelled", reason: "run_cancelled" });
			// #isStreamBusyTx with background parent + same-stream foreground child (needsStreamWriter=false) and pending root run (needsStreamWriter=true)
			const sPgBgCh = asStreamId("s-pg-bg-ch");
			const rPgBgPar = asRunId("r-pg-bg-par");
			await rb.startRun(
				{
					streamId: sPgBgCh,
					runId: rPgBgPar,
					requestId: asRequestId("rpbp"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					isBackground: true,
				},
				clock,
			);
			await rb.startRun(
				{
					streamId: sPgBgCh,
					runId: asRunId("r-pg-fg-ch"),
					requestId: asRequestId("rpfc"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					parentRunId: rPgBgPar,
				},
				clock,
			);
			expect(
				await rb.submitInbox(
					{ streamId: sPgBgCh, requestId: asRequestId("rpbg-sub"), kind: "write", payload: 1 },
					clock,
				),
			).toMatchObject({ status: "admitted" });
			const sPgPendingRoot = asStreamId("s-pg-proot");
			await rb.startRun(
				{
					streamId: sPgPendingRoot,
					runId: asRunId("r-pg-proot"),
					requestId: asRequestId("rppr"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			expect(
				await rb.submitInbox(
					{
						streamId: sPgPendingRoot,
						requestId: asRequestId("rppr-sub"),
						kind: "input",
						whenBusy: "reject",
						payload: 1,
					},
					clock,
				),
			).toEqual({ status: "rejected", reason: "busy" });
			const rSigRace = asRunId("r-sig-race");
			await rb.startRun(
				{
					streamId: asStreamId("s-sr"),
					runId: rSigRace,
					requestId: asRequestId("rsr"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			raceMode = "signal_dup";
			expect(await rb.deliverSignal(rSigRace, "sig", asRequestId("sd1"), 1, clock)).toBe("duplicate");
			raceMode = "signal_inv";
			expect(await rb.deliverSignal(rSigRace, "sig", asRequestId("sd2"), 1, clock)).toBe("invalid");
			raceMode = "run_dup";
			expect(
				await rb.startRun(
					{
						streamId: asStreamId("s-rd"),
						runId: asRunId("r-rd"),
						requestId: asRequestId("rrd"),
						handler: "h",
						input: {},
						pinned: {},
						startSeq: 0,
					},
					clock,
				),
			).toEqual({ runId: asRunId("r-rd"), deduplicated: true });
			raceMode = "run_conflict";
			await expect(
				rb.startRun(
					{
						streamId: asStreamId("s-rc2"),
						runId: asRunId("r-rc2"),
						requestId: asRequestId("rrc2"),
						handler: "h",
						input: {},
						pinned: {},
						startSeq: 0,
					},
					clock,
				),
			).rejects.toThrow(/already exists/);
			raceMode = "none";

			// EN-2: Postgres reopen re-fetches running rows after cascading parent cancellation to a running child
			const rPgParReopen = asRunId("a-pg-reopen-par");
			const rPgChReopen = asRunId("z-pg-reopen-ch");
			await rb.startRun(
				{
					streamId: asStreamId("s-pg-rp"),
					runId: rPgParReopen,
					requestId: asRequestId("qpgrp"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					abandonOnRestart: true,
				},
				clock,
			);
			await rb.startRun(
				{
					streamId: asStreamId("s-pg-rc"),
					runId: rPgChReopen,
					requestId: asRequestId("qpgrc"),
					parentRunId: rPgParReopen,
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock,
			);
			await rb.claimRun(rPgParReopen, "w1", 5_000, clock);
			await rb.claimRun(rPgChReopen, "w1", 5_000, clock);
			await rb.reopen(clock + 2);
			expect((await rb.getRun(rPgChReopen))?.state).toBe("terminal");
			expect((await rb.getRun(rPgParReopen))?.state).toBe("terminal");

			// R3-EN-5 & R3-EN-6: 3-level reopen fixed-point drain + deliverSignal closed on cancelRequested
			const rPgGp = asRunId("a-pg-gp");
			const rPgP = asRunId("a-pg-gp::child::p");
			const rPgC = asRunId("a-pg-gp::child::p::child::c");
			await rb.startRun(
				{
					streamId: asStreamId("s-pg-gp"),
					runId: rPgGp,
					requestId: asRequestId("qpggp"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
					abandonOnRestart: true,
				},
				clock + 10,
			);
			await rb.startRun(
				{
					streamId: asStreamId("s-pg-p"),
					runId: rPgP,
					requestId: asRequestId("qpgp"),
					parentRunId: rPgGp,
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock + 10,
			);
			await rb.startRun(
				{
					streamId: asStreamId("s-pg-c"),
					runId: rPgC,
					requestId: asRequestId("qpgc"),
					parentRunId: rPgP,
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock + 10,
			);
			await rb.claimRun(rPgGp, "w1", 5_000, clock + 10);
			await rb.claimRun(rPgP, "w1", 5_000, clock + 10);
			await rb.claimRun(rPgC, "w1", 5_000, clock + 10);
			await rb.reopen(clock + 11);
			expect((await rb.getRun(rPgC))?.state).toBe("terminal");
			expect((await rb.getRun(rPgP))?.state).toBe("terminal");
			expect((await rb.getRun(rPgGp))?.state).toBe("terminal");

			const rPgCanc = asRunId("r-pg-canc-sig");
			await rb.startRun(
				{
					streamId: asStreamId("s-pg-gp"),
					runId: rPgCanc,
					requestId: asRequestId("qpgcs"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock + 20,
			);
			await rb.claimRun(rPgCanc, "w1", 5_000, clock + 20);
			await rb.cancelRun(rPgCanc, "run_cancelled", clock + 21);
			expect(await rb.deliverSignal(rPgCanc, "sig", asRequestId("pgcs1"), 1, clock + 22)).toBe("closed");

			// ENG-A2: Postgres claimRun agrees with findRunnableRuns when a running row has lease_until = NULL
			const rNullLease = asRunId("r-pg-null-lease");
			await rb.startRun(
				{
					streamId: asStreamId("s-pg-nl"),
					runId: rNullLease,
					requestId: asRequestId("qpgnl"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				clock + 30,
			);
			await rb.claimRun(rNullLease, "w1", 5_000, clock + 30);
			await pool.query(`UPDATE pg_rem_runs SET lease_until = NULL WHERE run_id = $1`, [rNullLease]);
			expect((await rb.findRunnableRuns(clock + 31)).some((r) => r.runId === rNullLease)).toBe(true);
			const reclaimedNullLease = await rb.claimRun(rNullLease, "w2", 5_000, clock + 31);
			expect(reclaimedNullLease?.ownerId).toBe("w2");

			await b.close();
		} finally {
			closeRaw();
		}
	});
});
