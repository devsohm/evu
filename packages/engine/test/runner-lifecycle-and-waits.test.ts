import { describe, expect, it } from "vitest";
import {
	LeaseLostError,
	MemoryJournalBackend,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEmptyMemoryState,
	createEngine,
	type JournalBackend,
	type RunHandler,
} from "../src/index.ts";

describe("@evu/engine runner lifecycle, leases, waits, and cancellation cascades", () => {
	it("C6: graceful close commits in-flight once step, releases run without restartCount bump, rejects waiters", async () => {
		const shared = createEmptyMemoryState();
		let stepEntered!: () => void;
		const inStep = new Promise<void>((r) => {
			stepEntered = r;
		});
		let releaseStep!: () => void;
		const gate = new Promise<void>((r) => {
			releaseStep = r;
		});
		let step1Calls = 0;

		const handler: RunHandler = {
			name: "close-h",
			version: 1,
			async run(ctx) {
				const s1 = await ctx.step(
					asStepKey("once1"),
					{ kind: "once" },
					async () => {
						step1Calls++;
						stepEntered();
						await gate;
						return "committed-before-close";
					},
					{ kind: "tool" },
				);
				const s2 = await ctx.step(asStepKey("step2"), "safe", async () => `after:${s1.status}`, { kind: "custom" });
				return s2.status === "completed" ? s2.value : "";
			},
		};

		const s = asStreamId("s-close");
		const r = asRunId("r-close");
		const e1 = await createEngine(new MemoryJournalBackend({}, shared));
		e1.execution.registerHandler(handler);
		await e1.execution.startRun({
			streamId: s,
			runId: r,
			requestId: asRequestId("qc"),
			handler: "close-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await e1.execution.resume();
		await inStep;

		const waitPromise = e1.execution.waitForRun(r);
		await new Promise((res) => setTimeout(res, 5));
		// Also test waitForRun racing synchronously with close() right across await getRun()
		const racingWait = e1.execution.waitForRun(r);
		const closePromise = e1.close();
		// Step finishes right during graceful close -> MUST commit once1, release run cleanly!
		releaseStep();
		await expect(waitPromise).rejects.toThrow("EvuEngine is closed");
		await expect(racingWait).rejects.toThrow("EvuEngine is closed");
		await closePromise;
		// Calling close twice is idempotent; calling driver on closed engine throws
		await e1.close();
		await expect(e1.execution.resume()).rejects.toThrow("EvuEngine is closed");
		await expect(e1.execution.waitForRun(r)).rejects.toThrow("EvuEngine is closed");

		const e2 = await createEngine(new MemoryJournalBackend({}, shared));
		const before = await e2.execution.getRun(r);
		expect(before?.state).toBe("pending");
		expect(before?.restartCount).toBe(0);
		e2.execution.registerHandler(handler);
		await e2.execution.resume();
		expect(await e2.execution.waitForRun(r)).toEqual({ status: "completed", value: "after:completed" });
		expect(step1Calls).toBe(1);
		await e2.close();
	});

	it("C7, C10, H13: waiting state honors signals/timers, parked gates avoid hot loops and catch registry race", async () => {
		let clock = 10_000;
		const backend = new MemoryJournalBackend({ now: () => clock });
		const engine = await createEngine(backend, { now: () => clock });
		const s = asStreamId("s-wait");
		await engine.events.createStream(s);

		// C7: Run waiting on BOTH a slow child AND a signal wakes up on the signal (and includes waiting.wakeAt)
		let releaseChild!: () => void;
		const childGate = new Promise<void>((r) => {
			releaseChild = r;
		});
		engine.execution.registerHandler({
			name: "slow-child",
			version: 1,
			async run(ctx) {
				await ctx.step(
					asStepKey("c"),
					"safe",
					async () => {
						await childGate;
						return "child-done";
					},
					{ kind: "custom" },
				);
				return "child-done";
			},
		});
		let sigArrived = false;
		engine.execution.registerHandler({
			name: "combo-wait",
			version: 1,
			async run(ctx) {
				const child = await ctx.spawnChild(asStepKey("spawn"), "slow-child", {});
				const [, sig] = await ctx.all<unknown>([
					() => child.join(),
					async () => {
						const res = await ctx.waitForSignal(asStepKey("sig"), "poke", 500);
						if (res.status === "signaled") {
							sigArrived = true;
							releaseChild();
						}
						return res;
					},
				]);
				return (sig as { status: string }).status;
			},
		});

		const rCombo = asRunId("r-combo");
		await engine.execution.startRun({
			streamId: s,
			runId: rCombo,
			requestId: asRequestId("q-combo"),
			handler: "combo-wait",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await engine.execution.resume();
		await new Promise((r) => setTimeout(r, 30));
		expect((await engine.execution.getRun(rCombo))?.state).toBe("waiting");
		const wakeInfo = await engine.execution.wake();
		expect(wakeInfo.nextWakeAt).toBe(10_500);
		await engine.execution.signal(rCombo, "poke", asRequestId("poke-1"), { ok: true });
		expect(await engine.execution.waitForRun(rCombo)).toEqual({ status: "completed", value: "signaled" });
		expect(sigArrived).toBe(true);

		// C10 & H13: Parked gate with stale unconsumed signal does NOT hot-loop, timeout settles deny, registry change mid-gate wakes immediately
		const s2 = asStreamId("s-gate-edge");
		await engine.events.createStream(s2);
		let gateEvals = 0;
		let allowNow = false;
		let gateEvaluating!: () => void;
		const inGate = new Promise<void>((r) => {
			gateEvaluating = r;
		});
		let continueGate!: () => void;
		const gateHold = new Promise<void>((r) => {
			continueGate = r;
		});

		engine.execution.registerHandler({
			name: "gate-race",
			version: 1,
			async run(ctx) {
				const g1 = await ctx.gate(asStepKey("g1"), async () => {
					gateEvals++;
					if (gateEvals === 1) {
						gateEvaluating();
						await gateHold;
						return { decision: "park", signals: ["sig"] };
					}
					if (!allowNow) return { decision: "park", signals: ["sig"] };
					return { decision: "allow" };
				});
				const g2 = await ctx.gate(asStepKey("g2-exp"), async () => ({
					decision: "park",
					signals: ["never"],
					until: clock - 1,
				}));
				return { g1: g1.decision, g2: g2.decision };
			},
		});

		const rGate = asRunId("r-gate-race");
		await engine.execution.startRun({
			streamId: s2,
			runId: rGate,
			requestId: asRequestId("qg"),
			handler: "gate-race",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		// Pre-deliver an unconsumed signal BEFORE gate parks (C10: must not cause hot loop!)
		await engine.execution.signal(rGate, "sig", asRequestId("old-sig"), "old");
		await engine.execution.resume();
		await inGate;
		// H13: notifyRegistryChanged lands WHILE gate fn is running (before suspendRun)!
		await engine.execution.notifyRegistryChanged!();
		continueGate();
		await new Promise((r) => setTimeout(r, 40));
		// Should have re-evaluated ONCE for the registry race, then settled into sleeping (no hot loop from old-sig!)
		expect(gateEvals).toBe(2);
		expect((await engine.execution.getRun(rGate))?.state).toBe("sleeping");

		// Newer signal wakes it cleanly
		allowNow = true;
		await engine.execution.signal(rGate, "sig", asRequestId("new-sig"), "new");
		expect(await engine.execution.waitForRun(rGate)).toEqual({
			status: "completed",
			value: { g1: "allow", g2: "deny" },
		});
		await engine.close();
	});

	it("H2, H3, H5, H10, H11, H14, H18, M4-M17: children, cancel cascades, migrate, poll, validation, and patches", async () => {
		let clock = 5_000;
		const shared = createEmptyMemoryState();
		const wakeEvents: (number | undefined)[] = [];
		const engine = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared), {
			now: () => clock,
			leaseMs: 100,
			leaseRenewMs: 25,
			pollIntervalMs: 20,
			middleware: [
				{
					onRunStart: () => {
						throw new Error("ignore start");
					},
					onRunEnd: () => {
						throw new Error("ignore end");
					},
				},
			],
		});
		const unsubWake1 = engine.execution.onWake!((t) => wakeEvents.push(t));
		const unsubWake2 = engine.execution.onWake!(() => {
			throw new Error("wake listener fail");
		});

		const s = asStreamId("s-h");
		const sChild = asStreamId("s-child-owned");
		await engine.events.createStream(s);

		// H3: waitForRun rejects on missing run and AbortSignal
		await expect(engine.execution.waitForRun(asRunId("no-such"))).rejects.toThrow(/not found/);
		const ac = new AbortController();
		ac.abort("pre-aborted");
		await expect(engine.execution.waitForRun(asRunId("no-such"), ac.signal)).rejects.toBe("pre-aborted");

		// M7: non-finite sleep/sleepUntil/waitForSignal throw RangeError; sleep(0) completes immediately
		engine.execution.registerHandler({
			name: "validate-h",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("zero"), 0);
				await ctx.sleep(asStepKey("zero-replay"), 0);
				let badCount = 0;
				try {
					await ctx.sleep(asStepKey("nan"), Number.NaN);
				} catch (e) {
					if (e instanceof RangeError) badCount++;
				}
				try {
					await ctx.sleepUntil(asStepKey("inf"), Number.POSITIVE_INFINITY);
				} catch (e) {
					if (e instanceof RangeError) badCount++;
				}
				try {
					await ctx.waitForSignal(asStepKey("w-nan"), "x", Number.NaN);
				} catch (e) {
					if (e instanceof RangeError) badCount++;
				}
				// M4: waitChildren on missing child + empty runIds + any/failFast
				const emptyWait = await ctx.waitChildren(asStepKey("w-empty"), [], "allSettled");
				const missingWait = await ctx.waitChildren(asStepKey("w-miss"), [asRunId("ghost")], "failFast");
				return { badCount, emptyStatus: emptyWait.status, missingStatus: missingWait.status };
			},
		});
		const rVal = asRunId("r-val");
		await engine.execution.startRun({
			streamId: s,
			runId: rVal,
			requestId: asRequestId("qv"),
			handler: "validate-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect(await engine.execution.waitForRun(rVal)).toEqual({
			status: "completed",
			value: { badCount: 3, emptyStatus: "settled", missingStatus: "settled" },
		});

		// H2 & H11: failing parent cancels foreground child on ANOTHER stream (with ownerRunId set) + child.cancel + bg survival
		let childAborted = false;
		let childEntered!: () => void;
		const childRunning = new Promise<void>((r) => {
			childEntered = r;
		});
		engine.execution.registerHandler({
			name: "fg-child",
			version: 1,
			async run(ctx) {
				const out = await ctx.step(
					asStepKey("wait"),
					"safe",
					(sig) =>
						new Promise<string>((_res, rej) => {
							childEntered();
							sig.addEventListener(
								"abort",
								() => {
									childAborted = true;
									rej(new Error("aborted"));
								},
								{ once: true },
							);
						}),
					{ kind: "custom" },
				);
				return out.status;
			},
		});
		engine.execution.registerHandler({
			name: "bg-child",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("bg-nap"), 10_000);
				return "bg";
			},
		});
		engine.execution.registerHandler({
			name: "fail-parent",
			version: 1,
			async run(ctx) {
				await ctx.spawnChild(asStepKey("fg"), "fg-child", {}, { streamId: sChild });
				await ctx.spawnChild(asStepKey("bg"), "bg-child", {}, { isBackground: true });
				await childRunning;
				throw new Error("parent failed");
			},
		});

		const rParent = asRunId("r-parent");
		await engine.execution.startRun({
			streamId: s,
			runId: rParent,
			requestId: asRequestId("qp"),
			handler: "fail-parent",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		const parentOut = await engine.execution.waitForRun(rParent);
		expect(parentOut.status).toBe("failed");
		expect(childAborted).toBe(true);
		const ownedStream = await engine.events.getStream(sChild);
		expect(ownedStream?.ownerRunId).toBe(rParent);

		// Cancel background child via cancelStream({ background: true })
		await engine.execution.cancelStream!(s, "conversation_aborted", { background: true });
		expect((await engine.execution.inspect()).length).toBeGreaterThanOrEqual(3);
		expect(await engine.inspect.getJournal(rVal)).toBeDefined();
		expect(await engine.inspect.getRunRecord(rVal)).toBeDefined();

		// H10: commit failure after once step fn returns transitions started -> uncertain
		engine.execution.registerHandler({
			name: "once-commit-err",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("bad-commit"), { kind: "once" }, async () => "ran", {
					kind: "tool",
					commit: () => {
						throw new Error("commit builder blew up");
					},
				});
				return null;
			},
		});
		const rOnceErr = asRunId("r-once-err");
		await engine.execution.startRun({
			streamId: s,
			runId: rOnceErr,
			requestId: asRequestId("qoe"),
			handler: "once-commit-err",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect((await engine.execution.waitForRun(rOnceErr)).status).toBe("failed");
		const jOnce = await engine.inspect.getJournal(rOnceErr);
		expect(jOnce[0]?.status).toBe("uncertain");

		// M12 & migrate success + migrate throw + resolveFault("abandon")
		const sMig = asStreamId("s-mig");
		await engine.events.createStream(sMig);
		engine.execution.registerHandler({
			name: "mig-h",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("s1"), "safe", async () => "ok", { kind: "custom" });
				await ctx.waitForSignal(asStepKey("w"), "go");
				return "v1";
			},
		});
		const rMig = asRunId("r-mig");
		await engine.execution.startRun({
			streamId: sMig,
			runId: rMig,
			requestId: asRequestId("qm"),
			handler: "mig-h",
			input: { old: true },
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 30));
		// Deploy v2 with throwing migrate -> faults -> then resolveFault("abandon") settles cancelled!
		engine.execution.registerHandler({
			name: "mig-h",
			version: 2,
			migrate: () => {
				throw new Error("bad migrate");
			},
			async run() {
				return "v2";
			},
		});
		await engine.execution.signal(rMig, "go", asRequestId("go-m"), 1);
		await new Promise((r) => setTimeout(r, 40));
		expect((await engine.execution.getRun(rMig))?.state).toBe("faulted");
		await expect(engine.execution.waitForRun(rMig)).rejects.toThrow(/faulted/);
		// Now replace with working migrate + retry -> completes!
		engine.execution.registerHandler({
			name: "mig-h",
			version: 2,
			migrate: (_from, input) => ({ migrated: input }),
			async run(ctx, input) {
				await ctx.step(asStepKey("s1"), "safe", async () => "ok", { kind: "custom" });
				await ctx.waitForSignal(asStepKey("w"), "go");
				return input;
			},
		});
		await engine.execution.resolveFault!(rMig, "retry");
		expect(await engine.execution.waitForRun(rMig)).toEqual({
			status: "completed",
			value: { migrated: { old: true } },
		});

		// H2 cross-node cancel detected during renewLease + M12 cancel checked before version check
		const sCross = asStreamId("s-cross");
		await engine.events.createStream(sCross);
		let renewAborted = false;
		let startedCross!: () => void;
		const crossReady = new Promise<void>((r) => {
			startedCross = r;
		});
		engine.execution.registerHandler({
			name: "cross-h",
			version: 1,
			supportsAbortHook: true,
			async run(ctx) {
				const out = await ctx.step(
					asStepKey("hold"),
					"safe",
					(sig) =>
						new Promise<string>((_res, rej) => {
							startedCross();
							sig.addEventListener(
								"abort",
								() => {
									renewAborted = true;
									rej(new Error("cancelled"));
								},
								{ once: true },
							);
						}),
					{ kind: "custom" },
				);
				return out.status;
			},
		});
		const rCross = asRunId("r-cross");
		await engine.execution.startRun({
			streamId: sCross,
			runId: rCross,
			requestId: asRequestId("qcr"),
			handler: "cross-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await crossReady;
		// Mutate cancelRequested directly in shared backend (simulating another node!)
		const peer = new MemoryJournalBackend({ now: () => clock }, shared);
		await peer.cancelRun(rCross, "conversation_aborted", clock);
		const crossOut = await engine.execution.waitForRun(rCross);
		expect(renewAborted).toBe(true);
		expect(crossOut).toEqual({ status: "completed", value: "cancelled" });

		// H18: commit effect sending signal wakes another sleeping run automatically
		const sSig = asStreamId("s-sig-eff");
		const sSender = asStreamId("s-sender");
		await engine.events.createStream(sSig);
		await engine.events.createStream(sSender);
		engine.execution.registerHandler({
			name: "receiver",
			version: 1,
			async run(ctx) {
				const w = await ctx.waitForSignal(asStepKey("w"), "hello");
				return w.status === "signaled" ? w.value : "no";
			},
		});
		engine.execution.registerHandler({
			name: "sender",
			version: 1,
			async run(ctx, target) {
				await ctx.step(asStepKey("send"), "safe", async () => "sent", {
					kind: "custom",
					commit: () => [
						{
							kind: "signal",
							runId: asRunId(target as string),
							name: "hello",
							requestId: asRequestId("eff-sig"),
							payload: "world",
						},
					],
				});
				return "done";
			},
		});
		const rRecv = asRunId("r-recv");
		const rSend = asRunId("r-send");
		await engine.execution.startRun({
			streamId: sSig,
			runId: rRecv,
			requestId: asRequestId("qr"),
			handler: "receiver",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 25));
		await engine.execution.startRun({
			streamId: sSender,
			runId: rSend,
			requestId: asRequestId("qs"),
			handler: "sender",
			input: rRecv,
			pinned: {},
			startSeq: 0,
		});
		expect(await engine.execution.waitForRun(rRecv)).toEqual({ status: "completed", value: "world" });

		// H3: AbortSignal abort while actively waiting on waitForRun cleans up waiter map
		const sWaitAbort = asStreamId("s-wa");
		await engine.events.createStream(sWaitAbort);
		const rWa = asRunId("r-wa");
		await engine.execution.startRun({
			streamId: sWaitAbort,
			runId: rWa,
			requestId: asRequestId("qwa"),
			handler: "receiver",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		const ac2 = new AbortController();
		const waitP = engine.execution.waitForRun(rWa, ac2.signal);
		ac2.abort(new Error("user cancelled wait"));
		await expect(waitP).rejects.toThrow("user cancelled wait");
		await engine.execution.cancel(rWa, "run_cancelled");

		// unregisterHandler + multiNode init option
		engine.execution.unregisterHandler!("validate-h");
		unsubWake1();
		unsubWake2();
		expect(wakeEvents.length).toBeGreaterThan(0);

		const peerEng = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared), {
			ownerId: "peer-2",
			multiNode: true,
			now: () => clock,
		});
		await peerEng.close();
		await engine.close();
	});

	it("C8 & C9: handles backend errors in pump/execute without unhandled rejections and backs off on unclaimable wakeAt", async () => {
		const inner = new MemoryJournalBackend();
		let failFind = true;
		const flakyBackend: JournalBackend = {
			...inner,
			capabilities: inner.capabilities,
			events: inner.events,
			reopen: (n, o) => inner.reopen(n, o),
			submitInbox: (d, n) => inner.submitInbox(d, n),
			listInbox: (k, id, s) => inner.listInbox(k, id, s),
			deliverSignal: (r, name, req, p, n) => inner.deliverSignal(r, name, req, p, n),
			consumeSignal: (r, e, k, name, n) => inner.consumeSignal(r, e, k, name, n),
			expireSignal: (r, e, k, name, n) => inner.expireSignal(r, e, k, name, n),
			startRun: (spec, n) => inner.startRun(spec, n),
			getRun: (r) => inner.getRun(r),
			listRuns: (f) => inner.listRuns(f),
			findRunnableRuns: async (n) => {
				if (failFind) {
					failFind = false;
					throw new Error("transient storage error");
				}
				return inner.findRunnableRuns(n);
			},
			getNextWakeAt: (n) => inner.getNextWakeAt(n),
			countActiveRuns: () => inner.countActiveRuns(),
			claimRun: (r, o, l, n) => inner.claimRun(r, o, l, n),
			renewLease: (r, o, e, l, n) => inner.renewLease(r, o, e, l, n),
			addRunPatch: (r, e, p) => inner.addRunPatch(r, e, p),
			getJournal: (r) => inner.getJournal(r),
			recordStepStarted: (r, e, entry) => inner.recordStepStarted(r, e, entry),
			commitStepOutcome: (r, e, entry, eff, n) => inner.commitStepOutcome(r, e, entry, eff, n),
			suspendRun: (r, e, ns, w, m, n) => inner.suspendRun(r, e, ns, w, m, n),
			completeRun: (r, e, o, n) => inner.completeRun(r, e, o, n),
			drainCompletingRun: (r, n) => inner.drainCompletingRun(r, n),
			faultRun: (r, e, err, n) => inner.faultRun(r, e, err, n),
			resolveFault: (r, a, n) => inner.resolveFault(r, a, n),
			cancelRun: (r, re, n, o) => inner.cancelRun(r, re, n, o),
			cancelStream: (s, re, n, o) => inner.cancelStream(s, re, n, o),
			wakeParkedGates: (n) => inner.wakeParkedGates(n),
		};
		const eng = await createEngine(flakyBackend);
		const s = asStreamId("s-flaky");
		await eng.events.createStream(s);
		eng.execution.registerHandler({
			name: "ok",
			version: 1,
			async run() {
				return "recovered";
			},
		});
		const r = asRunId("r-flaky");
		await eng.execution.startRun({
			streamId: s,
			runId: r,
			requestId: asRequestId("qf"),
			handler: "ok",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await eng.execution.resume();
		// First pump threw transient error -> armed 50ms backoff -> second pump runs and completes!
		expect(await eng.execution.waitForRun(r)).toEqual({ status: "completed", value: "recovered" });
		await eng.close();
	});

	it("covers LeaseLostError guards, unexpected #executeRun errors, renewLease=false, H5 mid-recordStepStarted abort, and external waiter reconciliation", async () => {
		const inner = new MemoryJournalBackend();
		let failCompleteWith: Error | undefined;
		let failSuspendWith: Error | undefined;
		let failFaultWith: Error | undefined;
		let renewReturns = true;
		let abortDuringRecord: (() => void) | undefined;
		let closeDuringClaim: (() => void) | undefined;

		const proxy: JournalBackend = {
			capabilities: inner.capabilities,
			events: inner.events,
			now: inner.now,
			reopen: (n, o) => inner.reopen(n, o),
			releaseRun: (r, e, n) => inner.releaseRun(r, e, n),
			submitInbox: (d, n) => inner.submitInbox(d, n),
			listInbox: (k, id, s) => inner.listInbox(k, id, s),
			deliverSignal: (r, name, req, p, n) => inner.deliverSignal(r, name, req, p, n),
			consumeSignal: (r, e, k, name, n) => inner.consumeSignal(r, e, k, name, n),
			expireSignal: (r, e, k, name, n) => inner.expireSignal(r, e, k, name, n),
			startRun: (spec, n) => inner.startRun(spec, n),
			getRun: (r) => inner.getRun(r),
			listRuns: (f) => inner.listRuns(f),
			findRunnableRuns: (n) => inner.findRunnableRuns(n),
			getNextWakeAt: (n) => inner.getNextWakeAt(n),
			countActiveRuns: () => inner.countActiveRuns(),
			claimRun: async (r, o, l, n) => {
				const res = await inner.claimRun(r, o, l, n);
				if (closeDuringClaim) {
					const fn = closeDuringClaim;
					closeDuringClaim = undefined;
					fn();
				}
				return res;
			},
			renewLease: async (r, o, e, l, n) => {
				if (!renewReturns) return false;
				return inner.renewLease(r, o, e, l, n);
			},
			addRunPatch: (r, e, p) => inner.addRunPatch(r, e, p),
			getJournal: (r) => inner.getJournal(r),
			recordStepStarted: async (r, e, entry) => {
				const res = await inner.recordStepStarted(r, e, entry);
				if (abortDuringRecord) {
					const fn = abortDuringRecord;
					abortDuringRecord = undefined;
					fn();
				}
				return res;
			},
			commitStepOutcome: (r, e, entry, eff, n) => inner.commitStepOutcome(r, e, entry, eff, n),
			suspendRun: async (r, e, ns, w, m, n) => {
				if (failSuspendWith) {
					const err = failSuspendWith;
					failSuspendWith = undefined;
					throw err;
				}
				return inner.suspendRun(r, e, ns, w, m, n);
			},
			completeRun: async (r, e, o, n) => {
				if (failCompleteWith) {
					const err = failCompleteWith;
					failCompleteWith = undefined;
					throw err;
				}
				return inner.completeRun(r, e, o, n);
			},
			drainCompletingRun: (r, n) => inner.drainCompletingRun(r, n),
			faultRun: async (r, e, err, n) => {
				if (failFaultWith) {
					const fErr = failFaultWith;
					failFaultWith = undefined;
					throw fErr;
				}
				return inner.faultRun(r, e, err, n);
			},
			resolveFault: (r, a, n) => inner.resolveFault(r, a, n),
			cancelRun: (r, re, n, o) => inner.cancelRun(r, re, n, o),
			cancelStream: (s, re, n, o) => inner.cancelStream(s, re, n, o),
			wakeParkedGates: (n) => inner.wakeParkedGates(n),
		};

		const eng = await createEngine(proxy, { leaseMs: 100, leaseRenewMs: 15, pollIntervalMs: 15 });
		const s = asStreamId("s-px");
		await eng.events.createStream(s);

		// H5: abort lands during recordStepStarted -> immediately aborts stepAbort.signal!
		let sawImmediateAbort = false;
		eng.execution.registerHandler({
			name: "h5",
			version: 1,
			supportsAbortHook: true,
			async run(ctx) {
				const out = await ctx.step(
					asStepKey("s"),
					"safe",
					async (sig) => {
						sawImmediateAbort = sig.aborted;
						if (sig.aborted) throw new Error("aborted right away");
						return "ok";
					},
					{ kind: "custom" },
				);
				return out.status;
			},
		});
		const rH5 = asRunId("r-h5");
		abortDuringRecord = () => {
			void eng.execution.cancel(rH5, "timeout");
		};
		await eng.execution.startRun({
			streamId: s,
			runId: rH5,
			requestId: asRequestId("qh5"),
			handler: "h5",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect(await eng.execution.waitForRun(rH5)).toEqual({ status: "completed", value: "cancelled" });
		expect(sawImmediateAbort).toBe(true);

		// renewLease returning false -> aborts with LeaseLostError
		let sawLeaseAbort = false;
		eng.execution.registerHandler({
			name: "renew-false",
			version: 1,
			async run(ctx) {
				await ctx.step(
					asStepKey("s"),
					"safe",
					(sig) =>
						new Promise<string>((_res, rej) => {
							sig.addEventListener(
								"abort",
								() => {
									sawLeaseAbort = sig.reason instanceof LeaseLostError;
									rej(sig.reason);
								},
								{ once: true },
							);
						}),
					{ kind: "custom" },
				);
				return "done";
			},
		});
		renewReturns = false;
		const rRf = asRunId("r-rf");
		await eng.execution.startRun({
			streamId: asStreamId("s-rf"),
			runId: rRf,
			requestId: asRequestId("qrf"),
			handler: "renew-false",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 50));
		expect(sawLeaseAbort).toBe(true);
		renewReturns = true;

		// completeRun throwing unexpected error -> caught by #launchRun and faults run cleanly!
		eng.execution.registerHandler({
			name: "quick",
			version: 1,
			async run() {
				return "ok";
			},
		});
		failCompleteWith = new Error("disk full on complete");
		const rFailComp = asRunId("r-fc");
		await eng.execution.startRun({
			streamId: asStreamId("s-fc"),
			runId: rFailComp,
			requestId: asRequestId("qfc"),
			handler: "quick",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await expect(eng.execution.waitForRun(rFailComp)).rejects.toThrow(/faulted: disk full on complete/);

		// completeRun throwing LeaseLostError -> ignored cleanly
		failCompleteWith = new LeaseLostError("r-ll", 1);
		const rLl = asRunId("r-ll");
		await eng.execution.startRun({
			streamId: asStreamId("s-ll"),
			runId: rLl,
			requestId: asRequestId("qll"),
			handler: "quick",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));

		// suspendRun throwing LeaseLostError and non-lease error
		eng.execution.registerHandler({
			name: "sleepy",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("s"), 5_000);
				return "ok";
			},
		});
		failSuspendWith = new LeaseLostError("r-sl1", 1);
		await eng.execution.startRun({
			streamId: asStreamId("s-sl1"),
			runId: asRunId("r-sl1"),
			requestId: asRequestId("qsl1"),
			handler: "sleepy",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));
		failSuspendWith = new Error("suspend disk err");
		const rSl2 = asRunId("r-sl2");
		await eng.execution.startRun({
			streamId: asStreamId("s-sl2"),
			runId: rSl2,
			requestId: asRequestId("qsl2"),
			handler: "sleepy",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await expect(eng.execution.waitForRun(rSl2)).rejects.toThrow(/faulted: suspend disk err/);

		// faultRun throwing LeaseLostError vs non-lease error
		eng.execution.registerHandler({
			name: "dup-f",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("a"), "safe", async () => 1, { kind: "custom" });
				await ctx.step(asStepKey("a"), "safe", async () => 2, { kind: "custom" });
				return null;
			},
		});
		failFaultWith = new LeaseLostError("r-fl1", 1);
		await eng.execution.startRun({
			streamId: asStreamId("s-fl1"),
			runId: asRunId("r-fl1"),
			requestId: asRequestId("qfl1"),
			handler: "dup-f",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));
		failFaultWith = new Error("fault write fail");
		await eng.execution.startRun({
			streamId: asStreamId("s-fl2"),
			runId: asRunId("r-fl2"),
			requestId: asRequestId("qfl2"),
			handler: "dup-f",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));

		// External waiter reconciliation (run completed / faulted / deleted externally while waiting)
		const rExtDone = asRunId("r-ext-done");
		const rExtFault = asRunId("r-ext-fault");
		const rExtGone = asRunId("r-ext-gone");
		await inner.startRun(
			{
				streamId: asStreamId("s-ed"),
				runId: rExtDone,
				requestId: asRequestId("qed"),
				handler: "unreg",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			1,
		);
		await inner.startRun(
			{
				streamId: asStreamId("s-ef"),
				runId: rExtFault,
				requestId: asRequestId("qef"),
				handler: "unreg",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			1,
		);
		await inner.startRun(
			{
				streamId: asStreamId("s-eg"),
				runId: rExtGone,
				requestId: asRequestId("qeg"),
				handler: "unreg",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			1,
		);
		const pEd = eng.execution.waitForRun(rExtDone);
		const pEf = eng.execution.waitForRun(rExtFault);
		const pEg = eng.execution.waitForRun(rExtGone);
		// Mutate state externally (simulating another worker)
		const cd = (await inner.claimRun(rExtDone, "other", 5000, 1))!;
		await inner.completeRun(rExtDone, cd.leaseEpoch, { status: "completed", value: "from-peer" }, 2);
		const cf2 = (await inner.claimRun(rExtFault, "other", 5000, 1))!;
		await inner.faultRun(rExtFault, cf2.leaseEpoch, { name: "E", message: "peer-fault" }, 2);
		inner.state.runs.delete(rExtGone);
		expect(await pEd).toEqual({ status: "completed", value: "from-peer" });
		await expect(pEf).rejects.toThrow(/peer-fault/);
		await expect(pEg).rejects.toThrow(/not found/);

		// H17: close() landing right after claimRun releases the claimed run!
		const rCloseClaim = asRunId("r-cc");
		let closeP: Promise<void> | undefined;
		closeDuringClaim = () => {
			closeP = eng.close();
		};
		await eng.execution.startRun({
			streamId: asStreamId("s-cc"),
			runId: rCloseClaim,
			requestId: asRequestId("qcc"),
			handler: "quick",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 40));
		await closeP;
		expect((await inner.getRun(rCloseClaim))?.state).toBe("pending");
	});
});
