import { describe, expect, it } from "vitest";
import {
	JournalEngineImpl,
	LeaseLostError,
	MemoryJournalBackend,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	assertValidEffectsForPolicy,
	createEmptyMemoryState,
	createEngine,
	memoryEngine,
	type JournalBackend,
	type RunHandler,
} from "../src/index.ts";

describe("@evu/engine runner and memory backend recovery edge cases", () => {
	it("closes remaining 100% branch coverage across MemoryJournalBackend and JournalEngineImpl", async () => {
		// 1. MemoryJournalBackend remaining 10 branches
		const mb = new MemoryJournalBackend();
		const s1 = asStreamId("mb-s1");
		const sChild = asStreamId("mb-s2");
		await mb.events.createStream(s1);
		assertValidEffectsForPolicy("once", [{ kind: "snapshot", streamId: s1, snapshotKind: "k", value: 1 }]);
		await mb.events.append(s1, [
			{ type: "a", payload: 1, schemaVersion: 1, meta: { m: true } },
			{ type: "a", payload: 2, schemaVersion: 1 },
		]);
		expect((await mb.events.read(s1))[0]?.meta).toEqual({ m: true });
		await mb.events.putSnapshot(s1, "snap", 2, "p2");
		await mb.events.createStream(sChild, { fork: { parentId: s1, forkSeq: 2 } });
		await mb.events.putSnapshot(sChild, "snap", 1, "c1-older");
		expect(await mb.events.getSnapshot(sChild, "snap")).toEqual({ seq: 2, value: "p2" });

		const r1 = asRunId("mb-r1");
		await mb.startRun(
			{
				streamId: s1,
				runId: r1,
				requestId: asRequestId("mb-q1"),
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			10,
		);
		const c1 = (await mb.claimRun(r1, "w1", 5000, 10))!;
		// Commit append to brand-new uncreated stream
		await mb.commitStepOutcome(
			r1,
			c1.leaseEpoch,
			{
				stepKey: asStepKey("new-s"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: 1,
				handlerVersion: 1,
				startedAt: 10,
				completedAt: 10,
			},
			[
				{
					kind: "append",
					streamId: asStreamId("brand-new-s"),
					expectedHeadSeq: 0,
					events: [{ type: "e", payload: 1, schemaVersion: 1 }],
				},
			],
			10,
		);
		// Suspend with gate (no signalCursor) -> non-matching signal leaves sleeping -> matching signal wakes
		await mb.suspendRun(
			r1,
			c1.leaseEpoch,
			"sleeping",
			undefined,
			{ gates: [{ stepKey: asStepKey("g"), signals: ["go"] }] },
			10,
		);
		expect(await mb.deliverSignal(r1, "other", asRequestId("o1"), 1, 11)).toBe("delivered");
		expect((await mb.getRun(r1))?.state).toBe("sleeping");
		expect(await mb.deliverSignal(r1, "go", asRequestId("g1"), 1, 12)).toBe("delivered");
		expect((await mb.getRun(r1))?.state).toBe("pending");
		// Suspend while signal "other" is already pending -> immediately ready via signals & via gate signalCursor=0!
		const c1b = (await mb.claimRun(r1, "w1", 5000, 12))!;
		await mb.suspendRun(
			r1,
			c1b.leaseEpoch,
			"sleeping",
			undefined,
			{ signals: [{ stepKey: asStepKey("ws"), name: "other" }] },
			12,
		);
		expect((await mb.getRun(r1))?.state).toBe("pending");
		const c1c = (await mb.claimRun(r1, "w1", 5000, 13))!;
		await mb.suspendRun(
			r1,
			c1c.leaseEpoch,
			"sleeping",
			undefined,
			{ gates: [{ stepKey: asStepKey("wg"), signals: ["other"], signalCursor: 0 }] },
			13,
		);
		expect((await mb.getRun(r1))?.state).toBe("pending");

		// 2. Runner branches: submit while scheduling, cancelStream default arg, wake without nextWakeAt, resolveFault abandon via driver,
		//    pre-cancelled run before claim, handler throwing after cancel, child.join cancelled, waitChildren "any",
		//    re-parked waitForSignal, reconcile without commit effects, quiesce after finished, waiter re-check branches
		const eng = await memoryEngine();
		const s = asStreamId("r-cov");
		await eng.events.createStream(s);
		expect((await eng.execution.wake()).nextWakeAt).toBeUndefined();
		await eng.execution.resume();
		await eng.execution.submit({ streamId: s, requestId: asRequestId("sub-sched"), kind: "input", payload: "hi" });
		await eng.execution.cancelStream!(s);

		// resolveFault("abandon") via driver when scheduling is active AND with live child + terminal run
		const sF = asStreamId("r-cov-f");
		await eng.events.createStream(sF);
		eng.execution.registerHandler({
			name: "fault-with-child",
			version: 1,
			async run(ctx) {
				await ctx.spawnChild(asStepKey("ch"), "sleep-bg", {});
				await ctx.step(asStepKey("d"), "safe", async () => 1, { kind: "custom" });
				await ctx.step(asStepKey("d"), "safe", async () => 2, { kind: "custom" });
				return null;
			},
		});
		eng.execution.registerHandler({
			name: "sleep-bg",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("s"), 60_000);
				return "done";
			},
		});
		const rFwc = asRunId("r-fwc");
		await eng.execution.startRun({
			streamId: sF,
			runId: rFwc,
			requestId: asRequestId("qfwc"),
			handler: "fault-with-child",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));
		expect((await eng.execution.getRun(rFwc))?.state).toBe("faulted");
		await eng.execution.resolveFault!(rFwc, "abandon");
		expect((await eng.execution.getRun(rFwc))?.state).toBe("terminal");

		// Also resolveFault("abandon") while NOT scheduling
		const engIdle = await memoryEngine();
		const sI = asStreamId("s-idle-f");
		await engIdle.events.createStream(sI);
		engIdle.execution.registerHandler({
			name: "dup-idle",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("a"), "safe", async () => 1, { kind: "custom" });
				await ctx.step(asStepKey("a"), "safe", async () => 2, { kind: "custom" });
				return null;
			},
		});
		const rIdle = asRunId("r-idle-f");
		await engIdle.execution.startRun({
			streamId: sI,
			runId: rIdle,
			requestId: asRequestId("qi"),
			handler: "dup-idle",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await expect(engIdle.execution.waitForRun(rIdle)).rejects.toThrow(/faulted/);
		const engIdle2 = await createEngine(
			new MemoryJournalBackend(
				{},
				(engIdle as unknown as { constructor: unknown }) ? createEmptyMemoryState() : undefined,
			),
		);
		await engIdle2.execution.resolveFault!(asRunId("missing"), "abandon");
		await engIdle2.close();
		await engIdle.close();

		// Handler throws AFTER cancelRequested is set -> settles cancelled; plus child.join() returns cancelled & waitChildren("any")
		let blockThrow!: () => void;
		const readyThrow = new Promise<void>((res) => {
			blockThrow = res;
		});
		eng.execution.registerHandler({
			name: "throw-on-cancel",
			version: 1,
			async run(ctx) {
				const ch = await ctx.spawnChild(asStepKey("ch"), "sleep-bg", {});
				await ctx.step(
					asStepKey("w"),
					"safe",
					(sig) =>
						new Promise<string>((_res, rej) => {
							blockThrow();
							sig.addEventListener("abort", () => rej(new Error("boom")), { once: true });
						}),
					{ kind: "custom" },
				);
				const joined = await ch.join();
				expect(joined.status).toBe("cancelled");
				throw new Error("propagated cancel");
			},
		});
		const rTc = asRunId("r-tc");
		await eng.execution.startRun({
			streamId: asStreamId("s-tc"),
			runId: rTc,
			requestId: asRequestId("qtc"),
			handler: "throw-on-cancel",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await readyThrow;
		await eng.execution.cancel(rTc, "conversation_aborted");
		expect(await eng.execution.waitForRun(rTc)).toEqual({ status: "cancelled", reason: "conversation_aborted" });

		// waitChildren("any") + re-parked waitForSignal + quiesce canceled by sibling throw + two waiters aborted in order
		eng.execution.registerHandler({
			name: "quick-c",
			version: 1,
			async run() {
				return "q";
			},
		});
		eng.execution.registerHandler({
			name: "any-and-repark",
			version: 1,
			async run(ctx) {
				const c1 = await ctx.spawnChild(asStepKey("c1"), "quick-c", {});
				const c2 = await ctx.spawnChild(asStepKey("c2"), "sleep-bg", {});
				const ffOk = await ctx.waitChildren(asStepKey("ff-ok"), [c1.runId], "failFast");
				const anyOut = await ctx.waitChildren(asStepKey("any"), [c1.runId, c2.runId], "any");
				expect(ffOk.status).toBe("settled");
				await c2.cancel();
				await ctx.all([() => ctx.waitForSignal(asStepKey("w1"), "s1"), () => ctx.waitForSignal(asStepKey("w2"), "s2")]);
				return anyOut.status;
			},
		});
		const rAny = asRunId("r-any");
		await eng.execution.startRun({
			streamId: asStreamId("s-any"),
			runId: rAny,
			requestId: asRequestId("qany"),
			handler: "any-and-repark",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));
		// Two waiters on same run, abort both after microtask so onAbort runs (size 2->1 and 1->0!)
		const acA = new AbortController();
		const acB = new AbortController();
		const pA = eng.execution.waitForRun(rAny, acA.signal);
		const pB = eng.execution.waitForRun(rAny, acB.signal);
		await new Promise((res) => setTimeout(res, 10));
		acA.abort("abortA");
		acB.abort("abortB");
		await expect(pA).rejects.toBe("abortA");
		await expect(pB).rejects.toBe("abortB");
		// Wake with s1 -> w2 is already parked and re-parks! Then wake with s2 -> completes!
		await eng.execution.signal(rAny, "s1", asRequestId("s1-1"), 1);
		await new Promise((res) => setTimeout(res, 25));
		await eng.execution.signal(rAny, "s2", asRequestId("s2-1"), 2);
		expect(await eng.execution.waitForRun(rAny)).toEqual({ status: "completed", value: "settled" });

		// Quiesce scheduled then aborted by sibling rejection before setImmediate fires
		eng.execution.registerHandler({
			name: "quiesce-race",
			version: 1,
			async run(ctx) {
				await ctx.all([
					() => ctx.sleep(asStepKey("slp"), 10_000),
					async () => {
						await Promise.resolve();
						await Promise.resolve();
						throw new Error("fail before suspend");
					},
				]);
				return null;
			},
		});
		const rQr = asRunId("r-qr");
		await eng.execution.startRun({
			streamId: asStreamId("s-qr"),
			runId: rQr,
			requestId: asRequestId("qqr"),
			handler: "quiesce-race",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect((await eng.execution.waitForRun(rQr)).status).toBe("failed");

		// Reconcile without commit effects (headSeq === undefined, appendRanges === undefined) on fresh + cached replay
		const sharedNoEff = createEmptyMemoryState();
		let hitRecNoEff!: () => void;
		const recNoEffReady = new Promise<void>((res) => {
			hitRecNoEff = res;
		});
		const makeNoEffH = (phase: 1 | 2 | 3): RunHandler => ({
			name: "rec-noeff",
			version: 1,
			async run(ctx) {
				const o = await ctx.step(
					asStepKey("op"),
					{ kind: "once", reconcile: async () => ({ status: "completed" as const, value: "ok-noeff" }) },
					async () => {
						hitRecNoEff();
						return new Promise<never>(() => {});
					},
					{ kind: "tool" },
				);
				if (phase === 2) {
					hitRecNoEff();
					return new Promise<never>(() => {});
				}
				return o.status === "completed" ? o.value : "no";
			},
		});
		const rNe = asRunId("r-ne");
		const ne1 = await createEngine(new MemoryJournalBackend({}, sharedNoEff));
		ne1.execution.registerHandler(makeNoEffH(1));
		await ne1.execution.startRun({
			streamId: asStreamId("s-ne"),
			runId: rNe,
			requestId: asRequestId("qne"),
			handler: "rec-noeff",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await ne1.execution.resume();
		await recNoEffReady;
		ne1.abortForCrashTest();

		const recNoEffReady2 = new Promise<void>((res) => {
			hitRecNoEff = res;
		});
		const ne2 = await createEngine(new MemoryJournalBackend({}, sharedNoEff));
		ne2.execution.registerHandler(makeNoEffH(2));
		await ne2.execution.resume();
		await recNoEffReady2;
		ne2.abortForCrashTest();

		const ne3 = await createEngine(new MemoryJournalBackend({}, sharedNoEff));
		ne3.execution.registerHandler(makeNoEffH(3));
		await ne3.execution.resume();
		expect(await ne3.execution.waitForRun(rNe)).toEqual({ status: "completed", value: "ok-noeff" });
		await ne3.close();
		await eng.close();

		// 3. Surgical proxy scenarios for remaining runner edge branches:
		//    - pre-cancelled run before claim (#executeRun line 838)
		//    - backend without getRegistryVersion (gate line 1332)
		//    - close() during gate fn, waitForSignal consumeSignal, waitChildren getRun, and releaseRun throwing
		//    - waitForRun re-check returning undefined / faulted / rejecting
		//    - renewLease throwing error, renewLease finishing after run completes, crashed during step fn
		//    - rawDelay <= 0 with progressed=true vs progressed=false, drainCompletingRun=false, unregistered handler
		//    - toCancelReason fallback on non-CancelReason abort reason
		//    - #launchRun catch LeaseLostError and stale promise in finally
		let pClock = 50_000;
		const pInner = new MemoryJournalBackend({ now: () => pClock });
		let getRunMode: "normal" | "recheck-missing" | "recheck-fault" | "recheck-throw" = "normal";
		let getRunCount = 0;
		let throwOnRenew = false;
		let throwOnRelease = false;
		let closeOnConsume = false;
		let closeOnWaitChildrenGetRun = false;
		let closeOnGate = false;
		let proxyEng!: JournalEngineImpl;
		let failDrainOnce = false;
		let delayRenewResolve: ((ok: boolean) => void) | undefined;

		const pBackend: JournalBackend = {
			capabilities: pInner.capabilities,
			events: pInner.events,
			now: () => pClock,
			reopen: (n, o) => pInner.reopen(n, o),
			releaseRun: async (r, e, n) => {
				if (throwOnRelease) {
					throwOnRelease = false;
					throw new Error("release failed");
				}
				return pInner.releaseRun(r, e, n);
			},
			submitInbox: (d, n) => pInner.submitInbox(d, n),
			listInbox: (k, id, s) => pInner.listInbox(k, id, s),
			deliverSignal: (r, name, req, p, n) => pInner.deliverSignal(r, name, req, p, n),
			consumeSignal: async (r, e, k, name, n) => {
				const res = await pInner.consumeSignal(r, e, k, name, n);
				if (closeOnConsume) {
					closeOnConsume = false;
					void proxyEng.close();
				}
				return res;
			},
			expireSignal: (r, e, k, name, n) => pInner.expireSignal(r, e, k, name, n),
			startRun: (spec, n) => pInner.startRun(spec, n),
			getRun: async (r) => {
				getRunCount++;
				if (getRunMode !== "normal" && getRunCount === 2) {
					const m = getRunMode;
					getRunMode = "normal";
					if (m === "recheck-missing") return undefined;
					if (m === "recheck-fault") {
						const cur = (await pInner.getRun(r))!;
						return { ...cur, state: "faulted", fault: { name: "E", message: "recheck-faulted" } };
					}
					throw new Error("recheck-err");
				}
				if (closeOnWaitChildrenGetRun) {
					closeOnWaitChildrenGetRun = false;
					void proxyEng.close();
				}
				return pInner.getRun(r);
			},
			listRuns: (f) => pInner.listRuns(f),
			findRunnableRuns: (n) => pInner.findRunnableRuns(n),
			getNextWakeAt: (n) => pInner.getNextWakeAt(n),
			countActiveRuns: () => pInner.countActiveRuns(),
			claimRun: (r, o, l, n) => pInner.claimRun(r, o, l, n),
			renewLease: async (r, o, e, l, n) => {
				if (throwOnRenew) {
					throwOnRenew = false;
					throw new Error("renew err");
				}
				if (delayRenewResolve) {
					return new Promise<boolean>((res) => {
						delayRenewResolve = res;
					});
				}
				return pInner.renewLease(r, o, e, l, n);
			},
			addRunPatch: (r, e, p) => pInner.addRunPatch(r, e, p),
			getJournal: (r) => pInner.getJournal(r),
			recordStepStarted: (r, e, entry) => pInner.recordStepStarted(r, e, entry),
			commitStepOutcome: (r, e, entry, eff, n) => pInner.commitStepOutcome(r, e, entry, eff, n),
			suspendRun: (r, e, ns, w, m, n) => pInner.suspendRun(r, e, ns, w, m, n),
			completeRun: (r, e, o, n) => pInner.completeRun(r, e, o, n),
			drainCompletingRun: async (r, n) => {
				if (failDrainOnce) {
					failDrainOnce = false;
					return false;
				}
				return pInner.drainCompletingRun(r, n);
			},
			faultRun: (r, e, err, n) => pInner.faultRun(r, e, err, n),
			resolveFault: (r, a, n) => pInner.resolveFault(r, a, n),
			cancelRun: (r, re, n, o) => pInner.cancelRun(r, re, n, o),
			cancelStream: (s, re, n, o) => pInner.cancelStream(s, re, n, o),
			wakeParkedGates: (n) => pInner.wakeParkedGates(n),
		};

		proxyEng = await createEngine(pBackend, { now: () => pClock, leaseMs: 100, leaseRenewMs: 15 });
		// waitForRun re-check branches (missing / faulted / reject)
		const rRc = asRunId("r-recheck");
		await pInner.startRun(
			{
				streamId: asStreamId("s-rc"),
				runId: rRc,
				requestId: asRequestId("qrc"),
				handler: "unreg-rc",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			pClock,
		);
		getRunCount = 0;
		getRunMode = "recheck-missing";
		await expect(proxyEng.execution.waitForRun(rRc)).rejects.toThrow(/not found/);
		getRunCount = 0;
		getRunMode = "recheck-fault";
		await expect(proxyEng.execution.waitForRun(rRc)).rejects.toThrow(/recheck-faulted/);
		getRunCount = 0;
		getRunMode = "recheck-throw";
		await expect(proxyEng.execution.waitForRun(rRc)).rejects.toThrow(/recheck-err/);

		// Pre-cancelled run with cancelRequested=true BEFORE claim (#executeRun line 838)
		const rPreCanc = asRunId("r-precanc");
		await pInner.startRun(
			{
				streamId: asStreamId("s-pc"),
				runId: rPreCanc,
				requestId: asRequestId("qpc"),
				handler: "ok-h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			pClock,
		);
		const pcRec = pInner.state.runs.get(rPreCanc)!;
		pInner.state.runs.set(rPreCanc, { ...pcRec, cancelRequested: true, cancelReason: "timeout" });
		proxyEng.execution.registerHandler({
			name: "ok-h",
			version: 1,
			async run() {
				return "never";
			},
		});
		expect(await proxyEng.execution.waitForRun(rPreCanc)).toEqual({ status: "cancelled", reason: "timeout" });

		// Gate without getRegistryVersion + past wakeAt with unclaimable handler (rawDelay <= 0, progressed=false -> 50ms) and progressed=true (0ms)
		const rPast = asRunId("r-past");
		await pInner.startRun(
			{
				streamId: asStreamId("s-past"),
				runId: rPast,
				requestId: asRequestId("qpast"),
				handler: "unreg-past",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			pClock,
		);
		const cPast = (await pInner.claimRun(rPast, "w", 5000, pClock))!;
		await pInner.suspendRun(rPast, cPast.leaseEpoch, "sleeping", pClock + 10, {}, pClock);
		pClock += 50; // Now wakeAt is in the past (rawDelay <= 0)!
		// First pump with unreg-past makes no progress (progressed=false -> delay=50ms)
		await proxyEng.execution.resume();
		// Second pump makes progress on another run while rPast is still due (progressed=true -> delay=0ms)
		proxyEng.execution.registerHandler({
			name: "gate-noreg",
			version: 1,
			async run(ctx) {
				const d = await ctx.gate(asStepKey("g"), async () => ({ decision: "allow" }));
				return d.decision;
			},
		});
		const rGnr = asRunId("r-gnr");
		await proxyEng.execution.startRun({
			streamId: asStreamId("s-gnr"),
			runId: rGnr,
			requestId: asRequestId("qgnr"),
			handler: "gate-noreg",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect(await proxyEng.execution.waitForRun(rGnr)).toEqual({ status: "completed", value: "allow" });
		// Cancel rPast & test drainCompletingRun returning false once
		await pInner.cancelRun(rPast, "run_cancelled", pClock);

		const rCompFalse = asRunId("r-cf");
		await pInner.startRun(
			{
				streamId: asStreamId("s-cf"),
				runId: rCompFalse,
				requestId: asRequestId("qcf"),
				handler: "ok-h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			pClock,
		);
		const cfRun = pInner.state.runs.get(rCompFalse)!;
		pInner.state.runs.set(rCompFalse, {
			...cfRun,
			state: "completing",
			outcome: { status: "completed", value: "drained" },
		});
		failDrainOnce = true;
		await proxyEng.execution.resume();
		await proxyEng.execution.resume();
		expect(await proxyEng.execution.waitForRun(rCompFalse)).toEqual({ status: "completed", value: "drained" });

		// renewLease throwing error + toCancelReason non-CancelReason fallback (abort with LeaseLostError then run safe step!)
		throwOnRenew = true;
		proxyEng.execution.registerHandler({
			name: "renew-err-h",
			version: 1,
			async run(ctx) {
				await ctx.step(
					asStepKey("s1"),
					"safe",
					async () => {
						await new Promise((res) => setTimeout(res, 35));
						return "ok";
					},
					{ kind: "custom" },
				);
				return "done";
			},
		});
		const rRe = asRunId("r-re");
		await proxyEng.execution.startRun({
			streamId: asStreamId("s-re"),
			runId: rRe,
			requestId: asRequestId("qre"),
			handler: "renew-err-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect(await proxyEng.execution.waitForRun(rRe)).toEqual({ status: "completed", value: "done" });

		// Close during consumeSignal (waitForSignal line 1555) + throwOnRelease (#safeReleaseRun catch)
		throwOnRelease = true;
		closeOnConsume = true;
		proxyEng.execution.registerHandler({
			name: "close-sig",
			version: 1,
			async run(ctx) {
				await ctx.waitForSignal(asStepKey("ws"), "never");
				return "done";
			},
		});
		const rCs = asRunId("r-cs");
		await proxyEng.execution.startRun({
			streamId: asStreamId("s-cs"),
			runId: rCs,
			requestId: asRequestId("qcs"),
			handler: "close-sig",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));
		await proxyEng.close();

		// Close during gate fn (line 1340) + close during waitChildren getRun (line 1768) + crash during step fn (line 1238) + toCancelReason fallback
		const makeCloseTest = async (
			mode:
				| "gate"
				| "waitChildren"
				| "crashStep"
				| "badCancelReason"
				| "leaseOnJournal"
				| "lateRenew"
				| "closeMidPump"
				| "closeOnPumpErr",
		) => {
			const inn = new MemoryJournalBackend();
			let engLocal!: JournalEngineImpl;
			let triggerOnce = true;
			let releaseLateRenew: ((ok: boolean) => void) | undefined;
			const bk: JournalBackend = {
				...inn,
				capabilities: inn.capabilities,
				events: inn.events,
				now: inn.now,
				reopen: (n, o) => inn.reopen(n, o),
				releaseRun: (r, e, n) => inn.releaseRun(r, e, n),
				submitInbox: (d, n) => inn.submitInbox(d, n),
				listInbox: (k, id, s) => inn.listInbox(k, id, s),
				deliverSignal: (r, name, req, p, n) => inn.deliverSignal(r, name, req, p, n),
				consumeSignal: (r, e, k, name, n) => inn.consumeSignal(r, e, k, name, n),
				expireSignal: (r, e, k, name, n) => inn.expireSignal(r, e, k, name, n),
				startRun: (spec, n) => inn.startRun(spec, n),
				getRun: (r) => inn.getRun(r),
				listRuns: (f) => inn.listRuns(f),
				findRunnableRuns: async (n) => {
					if (mode === "closeOnPumpErr" && triggerOnce) {
						triggerOnce = false;
						void engLocal.close();
						throw new Error("pump err during close");
					}
					const found = await inn.findRunnableRuns(n);
					if (mode === "closeMidPump" && triggerOnce && found.length > 0) {
						triggerOnce = false;
						void engLocal.close();
					}
					return found;
				},
				getNextWakeAt: (n) => inn.getNextWakeAt(n),
				countActiveRuns: () => inn.countActiveRuns(),
				claimRun: async (r, o, l, n) => {
					const res = await inn.claimRun(r, o, l, n);
					if (mode === "closeMidPump" && triggerOnce) {
						triggerOnce = false;
						void engLocal.close();
					}
					return res;
				},
				renewLease: async (r, o, e, l, n) => {
					if (mode === "badCancelReason") return false;
					if (mode === "lateRenew" && triggerOnce) {
						triggerOnce = false;
						return new Promise<boolean>((res) => {
							releaseLateRenew = res;
						});
					}
					return inn.renewLease(r, o, e, l, n);
				},
				addRunPatch: async (r, e, p) => {
					await inn.addRunPatch(r, e, p);
					if (mode === "waitChildren" && triggerOnce) {
						triggerOnce = false;
						void engLocal.close();
					}
				},
				getJournal: async (r) => {
					if (mode === "leaseOnJournal") throw new LeaseLostError(r, 1);
					return inn.getJournal(r);
				},
				recordStepStarted: (r, e, entry) => inn.recordStepStarted(r, e, entry),
				commitStepOutcome: (r, e, entry, eff, n) => inn.commitStepOutcome(r, e, entry, eff, n),
				suspendRun: (r, e, ns, w, m, n) => inn.suspendRun(r, e, ns, w, m, n),
				completeRun: (r, e, o, n) => inn.completeRun(r, e, o, n),
				drainCompletingRun: (r, n) => inn.drainCompletingRun(r, n),
				faultRun: (r, e, err, n) => inn.faultRun(r, e, err, n),
				resolveFault: (r, a, n) => inn.resolveFault(r, a, n),
				cancelRun: (r, re, n, o) => inn.cancelRun(r, re, n, o),
				cancelStream: (s, re, n, o) => inn.cancelStream(s, re, n, o),
				wakeParkedGates: (n) => inn.wakeParkedGates(n),
			};
			engLocal = await createEngine(bk, { leaseMs: 100, leaseRenewMs: 10 });
			engLocal.execution.registerHandler({
				name: "h",
				version: 1,
				async run(ctx) {
					if (mode === "gate") {
						await ctx.gate(asStepKey("g"), async () => {
							void engLocal.close();
							return { decision: "allow" };
						});
					} else if (mode === "waitChildren") {
						ctx.patched("trigger-wc-close");
						await ctx.waitChildren(asStepKey("wc"), [asRunId("dummy-child")], "allSettled");
					} else if (mode === "crashStep") {
						await ctx.step(
							asStepKey("cs"),
							"safe",
							async () => {
								engLocal.abortForCrashTest();
								return "finished-after-crash";
							},
							{ kind: "custom" },
						);
					} else if (mode === "lateRenew") {
						await ctx.step(
							asStepKey("lr"),
							"safe",
							async () => {
								await new Promise((res) => setTimeout(res, 25));
								return "done";
							},
							{ kind: "custom" },
						);
					} else if (mode === "badCancelReason") {
						await ctx.step(
							asStepKey("s1"),
							"safe",
							async (sig) => {
								await new Promise((res) => sig.addEventListener("abort", res, { once: true }));
								throw new Error("aborted by lease error");
							},
							{ kind: "custom" },
						);
					}
					return "done";
				},
			});
			await engLocal.execution.startRun({
				streamId: asStreamId("s-m1"),
				runId: asRunId("r-m1"),
				requestId: asRequestId("qm1"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			if (mode === "closeMidPump") {
				await engLocal.execution.startRun({
					streamId: asStreamId("s-m2"),
					runId: asRunId("r-m2"),
					requestId: asRequestId("qm2"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				});
			}
			await engLocal.execution.resume();
			await new Promise((res) => setTimeout(res, 40));
			releaseLateRenew?.(true);
			await new Promise((res) => setTimeout(res, 5));
			await engLocal.close();
		};
		await makeCloseTest("gate");
		await makeCloseTest("waitChildren");
		await makeCloseTest("crashStep");
		await makeCloseTest("badCancelReason");
		await makeCloseTest("leaseOnJournal");
		await makeCloseTest("lateRenew");
		await makeCloseTest("closeMidPump");
		await makeCloseTest("closeOnPumpErr");
		void closeOnGate;
	});
});
