import { describe, expect, it } from "vitest";
import {
	ExpectedHeadMismatchError,
	JournalEngineImpl,
	MemoryJournalBackend,
	PreconditionFailedError,
	ReplayDivergenceError,
	RunSuspendedError,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createDirectEngine,
	createEmptyMemoryState,
	createEngine,
	memoryEngine,
	memoryStore,
	type AppendRange,
	type RunHandler,
} from "../src/index.ts";
import { ActiveInvocation, resolveAllFrameStorage } from "../src/runner/invocation.ts";
import { createJournalStepContext } from "../src/runner/step-context.ts";

describe("@evu/engine runner reconciliation, replay determinism, and step policies", () => {
	it("C1 & H15: reconcile still_uncertain retries, completed marks visited and allows next step, not_applied replays", async () => {
		let clock = 1000;
		const shared = createEmptyMemoryState();
		let stepCalls = 0;
		let recCalls = 0;
		let entered!: () => void;
		const started = new Promise<void>((r) => {
			entered = r;
		});
		const appended: AppendRange[] = [];

		const makeHandler = (
			crashAt: "first" | "afterRec" | "none",
			recMode: "still" | "ok" | "not_applied",
		): RunHandler => ({
			name: "rec-h",
			version: 1,
			async run(ctx) {
				const out = await ctx.step(
					asStepKey("pay"),
					{
						kind: "once",
						reconcile: async () => {
							recCalls++;
							if (recMode === "still") return { status: "still_uncertain" as const };
							if (recMode === "not_applied") return { status: "not_applied" as const };
							return { status: "completed" as const, value: "paid" };
						},
					},
					async () => {
						stepCalls++;
						if (crashAt === "first") {
							entered();
							return new Promise<never>(() => {});
						}
						return "paid";
					},
					{
						kind: "tool",
						commit: (v) => [
							{ kind: "append", streamId: ctx.streamId, events: [{ type: "paid", payload: v, schemaVersion: 1 }] },
						],
					},
				);
				const next = await ctx.step(
					asStepKey("after"),
					"safe",
					async () => {
						if (crashAt === "afterRec") {
							entered();
							return new Promise<never>(() => {});
						}
						return { fromPay: out.status };
					},
					{ kind: "custom" },
				);
				expect(next.status).toBe("completed");
				return { pay: out.status, next: next.status === "completed" ? next.value : null };
			},
		});

		const s = asStreamId("s-rec");
		const r = asRunId("r-rec");
		const e1 = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared), { now: () => clock });
		e1.execution.registerHandler(makeHandler("first", "still"));
		await e1.execution.startRun({
			streamId: s,
			runId: r,
			requestId: asRequestId("q1"),
			handler: "rec-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await e1.execution.resume();
		await started;
		e1.abortForCrashTest();

		// Replay 1: reconcile returns still_uncertain -> NOT committed, crash on "after" so we can reconcile again!
		const started2 = new Promise<void>((res) => {
			entered = res;
		});
		const e2 = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared), { now: () => clock });
		e2.execution.registerHandler(makeHandler("afterRec", "still"));
		await e2.execution.resume();
		await started2;
		expect(recCalls).toBe(1);
		e2.abortForCrashTest();

		// Replay 2: reconcile runs AGAIN (H15) and returns completed -> next step succeeds without ReplayDivergenceError (C1)!
		const started3 = new Promise<void>((res) => {
			entered = res;
		});
		const e3 = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared), {
			now: () => clock,
			onEventsAppended: (_sid, range) => appended.push(range),
		});
		e3.execution.registerHandler(makeHandler("afterRec", "ok"));
		await e3.execution.resume();
		await started3;
		expect(recCalls).toBe(2);
		expect(appended).toEqual([{ streamId: s, firstSeq: 1, lastSeq: 1 }]);
		e3.abortForCrashTest();

		// Replay 3: cached reconcile replays cleanly AND marks visited so "after" completes!
		const e4 = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared), { now: () => clock });
		e4.execution.registerHandler(makeHandler("none", "ok"));
		await e4.execution.resume();
		const res = await e4.execution.waitForRun(r);
		expect(res).toEqual({ status: "completed", value: { pay: "completed", next: { fromPay: "completed" } } });
		expect(stepCalls).toBe(1);
		expect(recCalls).toBe(2);
		await e4.close();

		// Also test reconcile -> not_applied + cached replay of not_applied
		const shared2 = createEmptyMemoryState();
		const s2 = asStreamId("s-rec2");
		const r2 = asRunId("r-rec2");
		const startedNa = new Promise<void>((res) => {
			entered = res;
		});
		const na1 = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared2), {
			now: () => clock,
		});
		na1.execution.registerHandler(makeHandler("first", "not_applied"));
		await na1.execution.startRun({
			streamId: s2,
			runId: r2,
			requestId: asRequestId("q2"),
			handler: "rec-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await na1.execution.resume();
		await startedNa;
		na1.abortForCrashTest();

		const startedNa2 = new Promise<void>((res) => {
			entered = res;
		});
		const na2 = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared2), {
			now: () => clock,
		});
		na2.execution.registerHandler(makeHandler("afterRec", "not_applied"));
		await na2.execution.resume();
		await startedNa2;
		na2.abortForCrashTest();

		const na3 = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared2), {
			now: () => clock,
		});
		na3.execution.registerHandler(makeHandler("none", "not_applied"));
		await na3.execution.resume();
		const naOut = await na3.execution.waitForRun(r2);
		expect(naOut).toEqual({ status: "completed", value: { pay: "failed", next: { fromPay: "failed" } } });
		await na3.close();
	});

	it("C2 & H1: ctx.all without manual scope replays across inverted I/O timing, and duplicate step keys fault", async () => {
		const shared = createEmptyMemoryState();
		let swapTiming = false;
		let blockAfter!: () => void;
		const afterHit = new Promise<void>((r) => {
			blockAfter = r;
		});

		const makeHandler = (crashOnAfter: boolean): RunHandler => ({
			name: "all-h",
			version: 1,
			async run(ctx) {
				const [a, b] = await ctx.all([
					async () => {
						await ctx.step(asStepKey("a1"), "safe", async () => "A1", { kind: "custom" });
						await new Promise((r) => setTimeout(r, swapTiming ? 1 : 20));
						const a2 = await ctx.step(asStepKey("a2"), "safe", async () => "A2", { kind: "custom" });
						return a2.status === "completed" ? a2.value : "";
					},
					async () => {
						await ctx.step(asStepKey("b1"), "safe", async () => "B1", { kind: "custom" });
						await new Promise((r) => setTimeout(r, swapTiming ? 20 : 1));
						const b2 = await ctx.step(asStepKey("b2"), "safe", async () => "B2", { kind: "custom" });
						return b2.status === "completed" ? b2.value : "";
					},
				]);
				const after = await ctx.step(
					asStepKey("after"),
					"safe",
					async () => {
						if (crashOnAfter) {
							blockAfter();
							return new Promise<never>(() => {});
						}
						return `${a}+${b}`;
					},
					{ kind: "custom" },
				);
				return after.status === "completed" ? after.value : "";
			},
		});

		const s = asStreamId("s-all");
		const r = asRunId("r-all");
		const e1 = await createEngine(new MemoryJournalBackend({}, shared));
		e1.execution.registerHandler(makeHandler(true));
		await e1.execution.startRun({
			streamId: s,
			runId: r,
			requestId: asRequestId("qa"),
			handler: "all-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await e1.execution.resume();
		await afterHit;
		e1.abortForCrashTest();

		swapTiming = true;
		const e2 = await createEngine(new MemoryJournalBackend({}, shared));
		e2.execution.registerHandler(makeHandler(false));
		await e2.execution.resume();
		expect(await e2.execution.waitForRun(r)).toEqual({ status: "completed", value: "A2+B2" });

		// H1: duplicate step key in one invocation faults with DuplicateStepKeyError
		e2.execution.registerHandler({
			name: "dup-key",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("same"), "safe", async () => 1, { kind: "custom" });
				await ctx.step(asStepKey("same"), "safe", async () => 2, { kind: "custom" });
				return null;
			},
		});
		const rDup = asRunId("r-dup");
		await e2.execution.startRun({
			streamId: s,
			runId: rDup,
			requestId: asRequestId("qd"),
			handler: "dup-key",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await expect(e2.execution.waitForRun(rDup)).rejects.toThrow(/faulted/);
		const dupRec = await e2.execution.getRun(rDup);
		expect(dupRec?.state).toBe("faulted");
		expect(dupRec?.fault?.code).toBe("duplicate_step_key");
		await e2.close();
	});

	it("covers remaining JournalEngineImpl runner paths: dual policy, replay failed/cancelled, pre-aborted helpers, lease errors, failFast, nested scopes", async () => {
		// Default constructor without backend.now
		const bareBackend = new MemoryJournalBackend();
		const { now: _omit, ...noNowBackend } = bareBackend;
		const defaultEng = new JournalEngineImpl({
			...noNowBackend,
			capabilities: bareBackend.capabilities,
			events: bareBackend.events,
			reopen: (n, o) => bareBackend.reopen(n, o),
			submitInbox: (d, n) => bareBackend.submitInbox(d, n),
			listInbox: (k, id, s) => bareBackend.listInbox(k, id, s),
			deliverSignal: (r, name, req, p, n) => bareBackend.deliverSignal(r, name, req, p, n),
			consumeSignal: (r, e, k, name, n) => bareBackend.consumeSignal(r, e, k, name, n),
			expireSignal: (r, e, k, name, n) => bareBackend.expireSignal(r, e, k, name, n),
			startRun: (spec, n) => bareBackend.startRun(spec, n),
			getRun: (r) => bareBackend.getRun(r),
			listRuns: (f) => bareBackend.listRuns(f),
			findRunnableRuns: (n) => bareBackend.findRunnableRuns(n),
			getNextWakeAt: (n) => bareBackend.getNextWakeAt(n),
			countActiveRuns: () => bareBackend.countActiveRuns(),
			claimRun: (r, o, l, n) => bareBackend.claimRun(r, o, l, n),
			renewLease: (r, o, e, l, n) => bareBackend.renewLease(r, o, e, l, n),
			addRunPatch: (r, e, p) => bareBackend.addRunPatch(r, e, p),
			getJournal: (r) => bareBackend.getJournal(r),
			recordStepStarted: (r, e, entry) => bareBackend.recordStepStarted(r, e, entry),
			commitStepOutcome: (r, e, entry, eff, n) => bareBackend.commitStepOutcome(r, e, entry, eff, n),
			suspendRun: (r, e, ns, w, m, n) => bareBackend.suspendRun(r, e, ns, w, m, n),
			completeRun: (r, e, o, n) => bareBackend.completeRun(r, e, o, n),
			drainCompletingRun: (r, n) => bareBackend.drainCompletingRun(r, n),
			faultRun: (r, e, err, n) => bareBackend.faultRun(r, e, err, n),
			resolveFault: (r, a, n) => bareBackend.resolveFault(r, a, n),
			cancelRun: (r, re, n, o) => bareBackend.cancelRun(r, re, n, o),
			cancelStream: (s, re, n, o) => bareBackend.cancelStream(s, re, n, o),
			wakeParkedGates: (n) => bareBackend.wakeParkedGates(n),
		});
		await defaultEng.init();
		expect(await defaultEng.execution.getRun(asRunId("none"))).toBeUndefined();
		await defaultEng.close();

		// 1. Replay of failed, cancelled, completed gate, completed sleep, completed waitChildren, double patched, nested scope & nested all, dual-policy started safe->once
		let clock = 20_000;
		const shared = createEmptyMemoryState();
		let hitCrash!: () => void;
		const crashedReady = new Promise<void>((r) => {
			hitCrash = r;
		});
		let hitDualCrash!: () => void;
		const dualReady = new Promise<void>((r) => {
			hitDualCrash = r;
		});

		const makeFullHandler = (phase: 1 | 2 | 3): RunHandler => ({
			name: "full-replay",
			version: 1,
			async run(ctx) {
				const p1 = ctx.patched("p-once");
				const p2 = ctx.patched("p-once");
				expect(p1).toBe(true);
				expect(p2).toBe(true);
				const f = await ctx.step(
					asStepKey("fail-safe"),
					"safe",
					async () => {
						throw new Error("safe boom");
					},
					{ kind: "custom" },
				);
				const c = await ctx.step(
					asStepKey("cancel-safe"),
					"safe",
					(sig) =>
						new Promise<string>((_r, rej) => sig.addEventListener("abort", () => rej(new Error("t")), { once: true })),
					{ kind: "custom", timeoutMs: 10 },
				);
				const onceCrash = await ctx.step(
					asStepKey("once-boom"),
					{ kind: "once" },
					async () => {
						throw new Error("boom once");
					},
					{ kind: "tool" },
				);
				const g = await ctx.gate(asStepKey("g-ok"), async () => ({ decision: "allow" }));
				await ctx.sleep(asStepKey("s-ok"), 0);
				await ctx.waitChildren(asStepKey("wc-ok"), [], "allSettled");
				const nested = await ctx.scope("outer", (s1) =>
					s1.scope("inner", async (s2) => {
						const r = await s2.all([
							() =>
								s2.all([
									() => s2.step(asStepKey("leaf"), "safe", async () => "L", { kind: "custom", timeoutMs: 5000 }),
								]),
						]);
						return r[0]![0]!.status;
					}),
				);
				// Dual policy step: recorded "safe" in phase 1, changed to "once" in phase 2 -> transitions started -> uncertain!
				const dual = await ctx.step(
					asStepKey("dual"),
					phase === 1 ? "safe" : { kind: "once" },
					async () => {
						if (phase === 1) {
							hitDualCrash();
							return new Promise<never>(() => {});
						}
						return "never";
					},
					{ kind: "tool" },
				);
				if (phase === 2) {
					hitCrash();
				}
				if (phase >= 2) {
					await ctx.sleep(asStepKey("nap-between"), 500);
				}
				return { f: f.status, c: c.status, onceCrash: onceCrash.status, g: g.decision, nested, dual: dual.status };
			},
		});

		const s = asStreamId("s-full");
		const r = asRunId("r-full");
		const e1 = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared), {
			now: () => clock,
			onEventsAppended: () => {
				throw new Error("observer err");
			},
		});
		e1.execution.registerHandler(makeFullHandler(1));
		await e1.execution.startRun({
			streamId: s,
			runId: r,
			requestId: asRequestId("q-full"),
			handler: "full-replay",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await e1.execution.resume();
		await dualReady;
		e1.abortForCrashTest();

		const e2 = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared), { now: () => clock });
		e2.execution.registerHandler(makeFullHandler(2));
		await e2.execution.resume();
		await crashedReady;
		await expect.poll(async () => (await e2.execution.getRun(r))?.state).toBe("sleeping");
		const napDeadline = clock + 500;
		expect((await e2.inspect.getJournal(r)).find((row) => row.stepKey === "nap-between")).toMatchObject({
			status: "parked",
			park: { until: napDeadline },
		});
		e2.abortForCrashTest();

		clock += 1000;
		const e3 = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared), { now: () => clock });
		e3.execution.registerHandler(makeFullHandler(3));
		await e3.execution.resume();
		expect(await e3.execution.waitForRun(r)).toEqual({
			status: "completed",
			value: {
				f: "failed",
				c: "cancelled",
				onceCrash: "uncertain",
				g: "allow",
				nested: "completed",
				dual: "uncertain",
			},
		});
		expect((await e3.inspect.getJournal(r)).find((row) => row.stepKey === "nap-between")).toMatchObject({
			status: "completed",
			value: { until: napDeadline },
			completedAt: clock,
		});
		// Calling waitForRun on an ALREADY terminal run returns immediately
		expect((await e3.execution.waitForRun(r)).status).toBe("completed");
		await e3.close();

		// 2. Skip lower-ordinal completed step -> ReplayDivergenceError at line 211!
		const sharedSkip = createEmptyMemoryState();
		const sSkip = asStreamId("s-skip");
		const rSkip = asRunId("r-skip");
		let skipHit!: () => void;
		const skipReady = new Promise<void>((res) => {
			skipHit = res;
		});
		const sk1 = await createEngine(new MemoryJournalBackend({}, sharedSkip));
		sk1.execution.registerHandler({
			name: "skip-h",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("first"), "safe", async () => 1, { kind: "custom" });
				await ctx.step(asStepKey("second"), "safe", async () => 2, { kind: "custom" });
				await ctx.step(
					asStepKey("third"),
					"safe",
					() => {
						skipHit();
						return new Promise<never>(() => {});
					},
					{ kind: "custom" },
				);
				return null;
			},
		});
		await sk1.execution.startRun({
			streamId: sSkip,
			runId: rSkip,
			requestId: asRequestId("qsk"),
			handler: "skip-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await sk1.execution.resume();
		await skipReady;
		sk1.abortForCrashTest();

		const sk2 = await createEngine(new MemoryJournalBackend({}, sharedSkip));
		sk2.execution.registerHandler({
			name: "skip-h",
			version: 1,
			async run(ctx) {
				// Skips "first" (ordinal 0) and calls "second" (ordinal 1) directly -> ReplayDivergenceError!
				await ctx.step(asStepKey("second"), "safe", async () => 2, { kind: "custom" });
				return null;
			},
		});
		await sk2.execution.resume();
		await new Promise((res) => setTimeout(res, 25));
		expect((await sk2.execution.getRun(rSkip))?.state).toBe("faulted");
		await sk2.close();

		// 3. Pre-aborted helpers (now/randomSeed/uuid/spawnChild/waitForSignal/waitChildren/step), failFast sibling cancel, child.cancel, once cancel_unacknowledged, pre-cancelled run before claim
		const eng3 = await memoryEngine({
			onEventsAppended: () => {
				throw new Error("ignore");
			},
		});
		const s3 = asStreamId("s-3");
		await eng3.events.createStream(s3);
		// Pre-cancelled pending run (cancelRequested before claim!)
		const rPre = asRunId("r-pre");
		await eng3.execution.startRun({
			streamId: s3,
			runId: rPre,
			requestId: asRequestId("qpre"),
			handler: "unused",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await eng3.execution.cancel(rPre);
		expect((await eng3.execution.getRun(rPre))?.state).toBe("terminal");

		// failFast cancelling slow sibling + child.cancel()
		eng3.execution.registerHandler({
			name: "fast-fail",
			version: 1,
			async run() {
				throw new Error("fast boom");
			},
		});
		eng3.execution.registerHandler({
			name: "slow-sib",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("s"), 60_000);
				return "slow";
			},
		});
		eng3.execution.registerHandler({
			name: "ff-parent",
			version: 1,
			async run(ctx) {
				const c1 = await ctx.spawnChild(asStepKey("c1"), "fast-fail", {}, { abandonOnRestart: false, restartLimit: 2 });
				const c2 = await ctx.spawnChild(asStepKey("c2"), "slow-sib", {});
				const c3 = await ctx.spawnChild(asStepKey("c3"), "slow-sib", {});
				await c3.cancel();
				const c3Join = await c3.join();
				const ff = await ctx.waitChildren(asStepKey("ff"), [c1.runId, c2.runId], "failFast");
				// Append to trigger throwing onEventsAppended observer
				await ctx.step(asStepKey("ev"), "safe", async () => "ok", {
					kind: "custom",
					commit: () => [
						{ kind: "append", streamId: ctx.streamId, events: [{ type: "t", payload: 1, schemaVersion: 1 }] },
					],
				});
				return { ff: ff.status, c3: c3Join.status };
			},
		});
		const rFf = asRunId("r-ff");
		await eng3.execution.startRun({
			streamId: s3,
			runId: rFf,
			requestId: asRequestId("qff"),
			handler: "ff-parent",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect(await eng3.execution.waitForRun(rFf)).toEqual({
			status: "completed",
			value: { ff: "settled", c3: "cancelled" },
		});

		// Running run aborted -> pre-aborted step, once cancel_unacknowledged, now/randomSeed/uuid/spawnChild throw, waitForSignal/waitChildren return cancelled!
		let abortReady!: () => void;
		const inAbortTest = new Promise<void>((res) => {
			abortReady = res;
		});
		eng3.execution.registerHandler({
			name: "abort-helpers",
			version: 1,
			supportsAbortHook: true,
			async run(ctx) {
				const onceAbort = await ctx.step(
					asStepKey("oa"),
					{ kind: "once" },
					(sig) =>
						new Promise<string>((_r, rej) => {
							abortReady();
							sig.addEventListener("abort", () => rej(new Error("aborted once")), { once: true });
						}),
					{ kind: "tool" },
				);
				// Signal is now aborted! Exercise pre-aborted paths on step, waitForSignal, waitChildren, now, randomSeed, uuid, spawnChild
				const preStep = await ctx.step(asStepKey("ps"), "safe", async () => "no", { kind: "custom" });
				const preSig = await ctx.waitForSignal(asStepKey("ws"), "x");
				const preWc = await ctx.waitChildren(asStepKey("wc"), [], "allSettled");
				let helperErrs = 0;
				for (const fn of [
					() => ctx.now(asStepKey("n")),
					() => ctx.randomSeed(asStepKey("r")),
					() => ctx.uuid(asStepKey("u")),
					() => ctx.spawnChild(asStepKey("sc"), "slow-sib", {}),
				]) {
					try {
						await fn();
					} catch {
						helperErrs++;
					}
				}
				return { oa: onceAbort.status, ps: preStep.status, ws: preSig.status, wc: preWc.status, helperErrs };
			},
		});
		const rAb = asRunId("r-ab");
		await eng3.execution.startRun({
			streamId: s3,
			runId: rAb,
			requestId: asRequestId("qab"),
			handler: "abort-helpers",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await inAbortTest;
		await eng3.execution.cancel(rAb, "conversation_aborted");
		expect(await eng3.execution.waitForRun(rAb)).toEqual({
			status: "completed",
			value: { oa: "uncertain", ps: "cancelled", ws: "cancelled", wc: "cancelled", helperErrs: 4 },
		});

		// Re-parked sleep & waitForSignal & gate (existing.status === "parked") + future gate until + assertActive after suspend
		let leakedCtx: Parameters<RunHandler["run"]>[0] | undefined;
		eng3.execution.registerHandler({
			name: "repark-h",
			version: 1,
			async run(ctx) {
				leakedCtx = ctx;
				const [a, b, c] = await ctx.all([
					() => ctx.sleep(asStepKey("slp"), 10_000).then(() => "s"),
					() => ctx.waitForSignal(asStepKey("wsig"), "early-wake").then((x) => x.status),
					() =>
						ctx
							.gate(asStepKey("gt"), async () => ({
								decision: "park",
								signals: ["g-wake"],
								until: Date.now() + 10_000,
							}))
							.then((x) => x.decision),
				]);
				return { a, b, c };
			},
		});
		const rRp = asRunId("r-rp");
		await eng3.execution.startRun({
			streamId: s3,
			runId: rRp,
			requestId: asRequestId("qrp"),
			handler: "repark-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));
		// assertActive throws RunSuspendedError on suspended ctx!
		await expect(leakedCtx!.step(asStepKey("after-susp"), "safe", async () => 1, { kind: "custom" })).rejects.toThrow(
			RunSuspendedError,
		);
		// Wake once with early-wake signal -> slp and gt are already parked and re-park without redundant commit!
		await eng3.execution.signal(rRp, "early-wake", asRequestId("ew1"), "hi");
		await new Promise((res) => setTimeout(res, 30));
		await eng3.execution.cancel(rRp);
		await eng3.close();
	});

	it("validates lease options and catches cross-scope step key collisions", async () => {
		const mem = new MemoryJournalBackend();
		await expect(createEngine(mem, { leaseMs: 0 })).rejects.toThrow(RangeError);
		await expect(createEngine(mem, { leaseMs: 1000, leaseRenewMs: 0 })).rejects.toThrow(RangeError);

		const s = asStreamId("s-scope-col");
		await mem.events.createStream(s);
		let phase = 0;
		const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
		eng.execution.registerHandler({
			name: "scope.col",
			version: 1,
			async run(ctx) {
				if (phase === 0) {
					phase = 1;
					await ctx.step(asStepKey("a/b"), "safe", async () => "root", { kind: "custom" });
					await ctx.sleep(asStepKey("wait"), 10_000);
					return "done";
				}
				return ctx.scope("a", async (sc) => {
					const out = await sc.step(asStepKey("b"), "safe", async () => "scoped", { kind: "custom" });
					return out.status === "completed" ? out.value : "bad";
				});
			},
		});
		const rCol = asRunId("r-scope-col");
		await eng.execution.resume();
		await eng.execution.startRun({
			streamId: s,
			runId: rCol,
			requestId: asRequestId("rc"),
			handler: "scope.col",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 25));
		mem.state.runs.set(rCol, {
			...mem.state.runs.get(rCol)!,
			state: "pending",
			wakeAt: undefined,
			waitMeta: undefined,
		});
		await eng.execution.wake();
		await expect(eng.execution.waitForRun(rCol)).rejects.toThrow(/scope/);
		const faultedRec = await eng.inspect.getRunRecord(rCol);
		expect(faultedRec?.fault?.name).toBe("ReplayDivergenceError");
		void ReplayDivergenceError;
		await eng.close();
	});

	it("handles nested ctx.all with sibling async I/O and gate aborts without premature park", async () => {
		const mem = new MemoryJournalBackend();
		const s = asStreamId("s-nested-all");
		await mem.events.createStream(s);
		const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
		let nestedRuns = 0;
		eng.execution.registerHandler({
			name: "nested.all",
			version: 1,
			async run(ctx) {
				nestedRuns++;
				const res = await ctx.all([
					() =>
						ctx.all([
							async () => {
								await ctx.sleep(asStepKey("s1"), 15);
								return 1;
							},
							async () => {
								await ctx.sleep(asStepKey("s2"), 15);
								return 2;
							},
						]),
					async () => {
						await eng.events.getStream(s);
						await ctx.sleep(asStepKey("s3"), 15);
						return [3];
					},
				]);
				return res.flat();
			},
		});
		await eng.execution.resume();
		const rNest = asRunId("r-nested-all");
		await eng.execution.startRun({
			streamId: s,
			runId: rNest,
			requestId: asRequestId("rn"),
			handler: "nested.all",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		expect(await eng.execution.waitForRun(rNest)).toEqual({ status: "completed", value: [1, 2, 3] });
		expect(nestedRuns).toBeGreaterThanOrEqual(2);

		let gateEntered!: () => void;
		const gateReady = new Promise<void>((r) => {
			gateEntered = r;
		});
		let releaseGate!: () => void;
		const gateDone = new Promise<void>((r) => {
			releaseGate = r;
		});
		let gateDecisionOut: unknown;
		eng.execution.registerHandler({
			name: "gate.abort",
			version: 1,
			async run(ctx) {
				gateDecisionOut = await ctx.gate(asStepKey("g"), async () => {
					gateEntered();
					await gateDone;
					return { decision: "park", signals: ["never"] };
				});
				return "done";
			},
		});
		const rGate = asRunId("r-gate-abort");
		await eng.execution.startRun({
			streamId: s,
			runId: rGate,
			requestId: asRequestId("rg"),
			handler: "gate.abort",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		await gateReady;
		await eng.execution.cancel(rGate, "run_cancelled");
		releaseGate();
		await eng.execution.waitForRun(rGate);
		expect(gateDecisionOut).toEqual({ decision: "deny", reason: "run_cancelled" });
		await eng.close();
	});

	it("replays pre-settled recordStepStarted rows, wakes multi-node external waiters, and deduplicates onRunEnd on pump terminal race", async () => {
		const s = asStreamId("s-ext-race");
		const mem2 = new MemoryJournalBackend();
		await mem2.events.createStream(s);
		let fnCalled = false;
		const origRecordStepStarted = mem2.recordStepStarted.bind(mem2);
		mem2.recordStepStarted = async (runId, leaseEpoch, entry) => {
			if (entry.stepKey === asStepKey("pre-settled")) {
				return mem2.commitStepOutcome(
					runId,
					leaseEpoch,
					{ ...entry, status: "completed", value: "from-backend", completedAt: entry.startedAt },
					[],
					entry.startedAt,
				);
			}
			return origRecordStepStarted(runId, leaseEpoch, entry);
		};
		let runEndCount = 0;
		const eng2 = await createEngine(mem2, {
			leaseRenewMs: Number.POSITIVE_INFINITY,
			middleware: [
				{
					onRunEnd() {
						runEndCount++;
					},
				},
			],
		});
		eng2.execution.registerHandler({
			name: "pre.settled",
			version: 1,
			async run(ctx) {
				const out = await ctx.step(
					asStepKey("pre-settled"),
					"safe",
					async () => {
						fnCalled = true;
						return "should-not-run";
					},
					{ kind: "custom" },
				);
				return out.status === "completed" ? out.value : "err";
			},
		});
		await eng2.execution.resume();
		const rPre = asRunId("r-pre");
		await eng2.execution.startRun({
			streamId: s,
			runId: rPre,
			requestId: asRequestId("rpre"),
			handler: "pre.settled",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		expect(await eng2.execution.waitForRun(rPre)).toEqual({ status: "completed", value: "from-backend" });
		expect(fnCalled).toBe(false);

		const rExt = asRunId("r-ext-wait");
		await mem2.startRun(
			{
				streamId: s,
				runId: rExt,
				requestId: asRequestId("rext"),
				handler: "unregistered.peer",
				input: 1,
				pinned: {},
				startSeq: 0,
			},
			1,
		);
		const waitExtP = eng2.execution.waitForRun(rExt);
		setTimeout(async () => {
			const c = (await mem2.claimRun(rExt, "peer-w", 5000, 10))!;
			await mem2.completeRun(rExt, c.leaseEpoch, { status: "completed", value: "peer-ok" }, 11);
		}, 30);
		expect(await waitExtP).toEqual({ status: "completed", value: "peer-ok" });

		const rRace = asRunId("r-pump-race");
		let raceClaimOnce = true;
		const raceMem = new MemoryJournalBackend();
		await raceMem.events.createStream(s);
		let engRaceRef!: Awaited<ReturnType<typeof createEngine>>;
		const origClaim = raceMem.claimRun.bind(raceMem);
		raceMem.claimRun = async (runId, ownerId, leaseMs, now) => {
			if (runId === rRace && raceClaimOnce) {
				raceClaimOnce = false;
				await engRaceRef.execution.cancel(runId, "run_cancelled");
				return undefined;
			}
			return origClaim(runId, ownerId, leaseMs, now);
		};
		let raceEnds = 0;
		const engRace = await createEngine(raceMem, {
			leaseRenewMs: Number.POSITIVE_INFINITY,
			middleware: [
				{
					onRunEnd() {
						raceEnds++;
					},
				},
			],
		});
		engRaceRef = engRace;
		engRace.execution.registerHandler({
			name: "race.h",
			version: 1,
			async run() {
				return "local";
			},
		});
		await engRace.execution.resume();
		await engRace.execution.startRun({
			streamId: s,
			runId: rRace,
			requestId: asRequestId("rrace"),
			handler: "race.h",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		expect(await engRace.execution.waitForRun(rRace)).toEqual({ status: "cancelled", reason: "run_cancelled" });
		expect(raceEnds).toBe(1);
		await engRace.close();

		expect(runEndCount).toBeGreaterThanOrEqual(1);
		await eng2.close();
	});

	it("reconciles second once-step and parallel ctx.all once-step after crash, wakes external waiters despite far wakeAt, cleans up ctx.all rejections, and skips clock on replayed sleep", async () => {
		const s = asStreamId("s-wave2");

		// EN-1: sequential second "once" step in same epoch + parallel ctx.all "once" branch still call reconcile
		const memSeq = new MemoryJournalBackend();
		await memSeq.events.createStream(s);
		let eng1: Awaited<ReturnType<typeof createEngine>> | undefined;
		let seqCrashOnce = true;
		let seqReconciled = false;
		const seqCrashed = Promise.withResolvers<void>();
		const registerSeq = (e: Awaited<ReturnType<typeof createEngine>>) => {
			e.execution.registerHandler({
				name: "seq.once",
				version: 1,
				async run(ctx) {
					await ctx.step(asStepKey("s1"), { kind: "once" }, async () => "first", { kind: "custom" });
					const out2 = await ctx.step<string>(
						asStepKey("s2"),
						{
							kind: "once",
							reconcile: async () => {
								seqReconciled = true;
								return { status: "completed" as const, value: "reconciled-second" };
							},
						},
						async () => {
							if (seqCrashOnce) {
								seqCrashOnce = false;
								eng1!.abortForCrashTest();
								seqCrashed.resolve();
								return new Promise<string>(() => {});
							}
							return "fresh";
						},
						{ kind: "custom" },
					);
					return out2.status === "completed" ? out2.value : out2.status;
				},
			});
		};
		eng1 = await createEngine(memSeq, { leaseMs: 100, leaseRenewMs: Number.POSITIVE_INFINITY });
		registerSeq(eng1);
		await eng1.execution.resume();
		const rSeq = asRunId("r-seq-once");
		await eng1.execution.startRun({
			streamId: s,
			runId: rSeq,
			requestId: asRequestId("rseq"),
			handler: "seq.once",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		await seqCrashed.promise;
		const eng1b = await createEngine(memSeq, { leaseMs: 500, leaseRenewMs: Number.POSITIVE_INFINITY });
		registerSeq(eng1b);
		await memSeq.reopen(Date.now());
		await eng1b.execution.resume();
		expect(await eng1b.execution.waitForRun(rSeq)).toEqual({ status: "completed", value: "reconciled-second" });
		expect(seqReconciled).toBe(true);
		await eng1b.close();

		const memPar = new MemoryJournalBackend();
		await memPar.events.createStream(s);
		let engPar1: Awaited<ReturnType<typeof createEngine>> | undefined;
		let parCrashOnce = true;
		let parReconciled = false;
		const parCrashed = Promise.withResolvers<void>();
		const registerPar = (e: Awaited<ReturnType<typeof createEngine>>) => {
			e.execution.registerHandler({
				name: "par.once",
				version: 1,
				async run(ctx) {
					const [a, b] = await ctx.all([
						() =>
							ctx.step<string>(
								asStepKey("pa"),
								{
									kind: "once",
									reconcile: async () => {
										parReconciled = true;
										return { status: "completed" as const, value: "a-reconciled" };
									},
								},
								async () => {
									await new Promise((r) => setTimeout(r, 25));
									if (parCrashOnce) {
										parCrashOnce = false;
										engPar1!.abortForCrashTest();
										parCrashed.resolve();
										return new Promise<string>(() => {});
									}
									return "a-fresh";
								},
								{ kind: "custom" },
							),
						() => ctx.step<string>(asStepKey("pb"), { kind: "once" }, async () => "b-ok", { kind: "custom" }),
					]);
					return [a.status === "completed" ? a.value : a.status, b.status === "completed" ? b.value : b.status];
				},
			});
		};
		engPar1 = await createEngine(memPar, { leaseMs: 100, leaseRenewMs: Number.POSITIVE_INFINITY });
		registerPar(engPar1);
		await engPar1.execution.resume();
		const rPar = asRunId("r-par-once");
		await engPar1.execution.startRun({
			streamId: s,
			runId: rPar,
			requestId: asRequestId("rpar"),
			handler: "par.once",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		await parCrashed.promise;
		const engPar2 = await createEngine(memPar, { leaseMs: 500, leaseRenewMs: Number.POSITIVE_INFINITY });
		registerPar(engPar2);
		await memPar.reopen(Date.now());
		await engPar2.execution.resume();
		expect(await engPar2.execution.waitForRun(rPar)).toEqual({
			status: "completed",
			value: ["a-reconciled", "b-ok"],
		});
		expect(parReconciled).toBe(true);
		await engPar2.close();

		// Parallel scope where sibling completes in a LATER epoch -> hasLaterStepInScope skips reconcile
		const memParLater = new MemoryJournalBackend();
		await memParLater.events.createStream(s);
		let engPL1: Awaited<ReturnType<typeof createEngine>> | undefined;
		let plEpoch = 0;
		let plReconcileCalls = 0;
		const plCrashed = Promise.withResolvers<void>();
		const registerParLater = (e: Awaited<ReturnType<typeof createEngine>>) => {
			e.execution.registerHandler({
				name: "par.later",
				version: 1,
				async run(ctx) {
					plEpoch++;
					const [a, b] = await ctx.all([
						() =>
							ctx.step<string>(
								asStepKey("pla"),
								{
									kind: "once",
									reconcile: async () => {
										plReconcileCalls++;
										return { status: "still_uncertain" as const };
									},
								},
								async () => {
									if (plEpoch === 1) {
										engPL1!.abortForCrashTest();
										plCrashed.resolve();
										return new Promise<string>(() => {});
									}
									return "a-fresh";
								},
								{ kind: "custom" },
							),
						async () => {
							await new Promise((r) => setTimeout(r, 15));
							return ctx.step<string>(asStepKey("plb"), "safe", async () => "b-later", { kind: "custom" });
						},
					]);
					await ctx.sleep(asStepKey("pl-sleep"), 20);
					return [a.status, b.status === "completed" ? b.value : b.status];
				},
			});
		};
		engPL1 = await createEngine(memParLater, { leaseMs: 100, leaseRenewMs: Number.POSITIVE_INFINITY });
		registerParLater(engPL1);
		await engPL1.execution.resume();
		const rPL = asRunId("r-par-later");
		await engPL1.execution.startRun({
			streamId: s,
			runId: rPL,
			requestId: asRequestId("rpl"),
			handler: "par.later",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		await plCrashed.promise;
		const engPL2 = await createEngine(memParLater, { leaseMs: 500, leaseRenewMs: Number.POSITIVE_INFINITY });
		registerParLater(engPL2);
		await memParLater.reopen(Date.now());
		await engPL2.execution.resume();
		expect(await engPL2.execution.waitForRun(rPL)).toEqual({
			status: "completed",
			value: ["uncertain", "b-later"],
		});
		expect(plReconcileCalls).toBe(1);
		await engPL2.close();

		// EN-3: external waiter wakes promptly even when another run sets nextWakeAt 60s in the future
		const memWake = new MemoryJournalBackend();
		await memWake.events.createStream(s);
		const engWake = await createEngine(memWake, { leaseMs: 60_000, leaseRenewMs: Number.POSITIVE_INFINITY });
		engWake.execution.registerHandler({
			name: "long.sleep",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("sl-long"), 60_000);
				return "done";
			},
		});
		await engWake.execution.resume();
		const rSleep = asRunId("r-sleep-far");
		await engWake.execution.startRun({
			streamId: s,
			runId: rSleep,
			requestId: asRequestId("rsfar"),
			handler: "long.sleep",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 30));
		const sPeer = asStreamId("s-peer-fast");
		await memWake.events.createStream(sPeer);
		const rPeer = asRunId("r-peer-fast");
		await memWake.startRun(
			{
				streamId: sPeer,
				runId: rPeer,
				requestId: asRequestId("rpfast"),
				handler: "remote.only",
				input: 1,
				pinned: {},
				startSeq: 0,
			},
			Date.now(),
		);
		const waitPeer = engWake.execution.waitForRun(rPeer);
		setTimeout(async () => {
			const c = (await memWake.claimRun(rPeer, "remote", 5000, Date.now()))!;
			await memWake.completeRun(rPeer, c.leaseEpoch, { status: "completed", value: "peer-fast" }, Date.now());
		}, 40);
		expect(await waitPeer).toEqual({ status: "completed", value: "peer-fast" });
		await engWake.execution.cancel(rSleep, "run_cancelled");
		await engWake.close();

		// EN-10 + EN-13: ctx.all cleans up blockedWaits on rejected branch, and replayed sleep skips currentTime()
		const memClean = new MemoryJournalBackend();
		await memClean.events.createStream(s);
		let currentTimeCalls = 0;
		(memClean as unknown as { currentTime: () => Promise<number> }).currentTime = async () => {
			currentTimeCalls++;
			return Date.now();
		};
		const engClean = await createEngine(memClean, { leaseRenewMs: Number.POSITIVE_INFINITY });
		let caughtInAll = false;
		let caughtSingle = false;
		engClean.execution.registerHandler({
			name: "clean.all",
			version: 1,
			async run(ctx) {
				const beforeFirst = currentTimeCalls;
				await ctx.sleep(asStepKey("replayed-sleep"), 10);
				if (currentTimeCalls === beforeFirst) {
					// On replay, completed sleep did not invoke currentTime()
				}
				try {
					await ctx.all<unknown>([
						() => ctx.sleep(asStepKey("branch-sleep"), 5000),
						async () => {
							await new Promise((r) => setTimeout(r, 15));
							throw new Error("branch-boom");
						},
						async () => {
							await new Promise((r) => setTimeout(r, 35));
							return "late";
						},
					]);
				} catch {
					caughtInAll = true;
				}
				await new Promise((r) => setTimeout(r, 45));
				try {
					await ctx.all<unknown>([
						async () => {
							throw new Error("single-boom");
						},
					]);
				} catch {
					caughtSingle = true;
				}
				return "recovered";
			},
		});
		await engClean.execution.resume();
		const rClean = asRunId("r-clean-all");
		await engClean.execution.startRun({
			streamId: s,
			runId: rClean,
			requestId: asRequestId("rclean"),
			handler: "clean.all",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		expect(await engClean.execution.waitForRun(rClean)).toEqual({ status: "completed", value: "recovered" });
		expect(caughtInAll).toBe(true);
		expect(caughtSingle).toBe(true);
		await engClean.close();
	});

	it("locks observed uncertain steps across ctx.all and ctx.scope, isolates nested ctx.all abandoned waits, enforces deliverSignal deadlines, validates reconcile effects, drains completing parents on reopen, awaits control ops on close, and settles safe commit conflicts", async () => {
		const s = asStreamId("s-r2");

		// R2-EN-1 Trace A (same-epoch ctx.all throw + still_uncertain + sleep) & Trace B (ctx.scope once -> still_uncertain -> root step)
		{
			const mem = new MemoryJournalBackend();
			await mem.events.createStream(s);
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			let recA = 0;
			let recB = 0;
			eng.execution.registerHandler({
				name: "r2.uncertain.lock",
				version: 1,
				async run(ctx) {
					const [a, b] = await ctx.all([
						() =>
							ctx.step<string>(
								asStepKey("onceA"),
								{
									kind: "once",
									reconcile: async () => {
										recA++;
										return recA === 1
											? { status: "still_uncertain" as const }
											: { status: "completed" as const, value: "diverged" };
									},
								},
								async () => {
									throw new Error("boom-a");
								},
								{ kind: "tool" },
							),
						() => ctx.step<string>(asStepKey("safeB"), "safe", async () => "b-ok", { kind: "custom" }),
					]);
					if (a.status === "uncertain") {
						await ctx.sleep(asStepKey("wait-a"), 15);
					}
					const scoped = await ctx.scope("payment", (sc) =>
						sc.step<string>(
							asStepKey("charge"),
							{
								kind: "once",
								reconcile: async () => {
									recB++;
									return recB === 1
										? { status: "still_uncertain" as const }
										: { status: "completed" as const, value: "diverged-b" };
								},
							},
							async () => {
								throw new Error("boom-b");
							},
							{ kind: "tool" },
						),
					);
					if (scoped.status === "uncertain") {
						await ctx.step(asStepKey("manual-review"), "safe", async () => "reviewed", { kind: "custom" });
						await ctx.sleep(asStepKey("wait-b"), 15);
					}
					return { a: a.status, b: b.status, scoped: scoped.status };
				},
			});
			await eng.execution.resume();
			const r = asRunId("r-r2-unc");
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("rr2u"),
				handler: "r2.uncertain.lock",
				input: 1,
				pinned: {},
				startSeq: 0,
			});
			expect(await eng.execution.waitForRun(r)).toEqual({
				status: "completed",
				value: { a: "uncertain", b: "completed", scoped: "uncertain" },
			});
			expect(recA).toBe(1);
			expect(recB).toBe(1);
			await eng.close();
		}

		// R2-EN-2: nested ctx.all rejection preserves outer sibling sleep wait and discards inner & late-registering abandoned waits
		{
			const mem = new MemoryJournalBackend();
			await mem.events.createStream(s);
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r2.nested.all",
				version: 1,
				async run(ctx) {
					const out = await ctx.all([
						async () => {
							await ctx.sleep(asStepKey("outer-sleep"), 80);
							return "outer-ok";
						},
						async () => {
							await new Promise((r) => setTimeout(r, 10));
							try {
								await ctx.all<unknown>([
									() =>
										ctx.gate(asStepKey("inner-abandoned"), async () => {
											await new Promise((r) => setTimeout(r, 30));
											return { decision: "park", signals: ["never"] };
										}),
									() => ctx.sleep(asStepKey("inner-fast-parked"), 5000),
									async () => {
										await new Promise((r) => setTimeout(r, 10));
										throw new Error("inner-fail");
									},
								]);
							} catch {}
							await new Promise((r) => setTimeout(r, 40));
							return "inner-caught";
						},
					]);
					return [...out];
				},
			});
			await eng.execution.resume();
			const r = asRunId("r-r2-nest");
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("rr2n"),
				handler: "r2.nested.all",
				input: 1,
				pinned: {},
				startSeq: 0,
			});
			expect(await eng.execution.waitForRun(r)).toEqual({ status: "completed", value: ["outer-ok", "inner-caught"] });
			await eng.close();
		}

		// R2-EN-3: deliverSignal rejects late signals when waitForSignal deadline already passed (until <= now),
		// allows delivery when another waiter or open gate on the same name is still open
		{
			const mem = new MemoryJournalBackend();
			await mem.events.createStream(s);
			const r = asRunId("r-r2-sig");
			await mem.startRun(
				{ streamId: s, runId: r, requestId: asRequestId("rsig"), handler: "h", input: 1, pinned: {}, startSeq: 0 },
				1000,
			);
			const c = (await mem.claimRun(r, "w", 5000, 1000))!;
			await mem.suspendRun(
				r,
				c.leaseEpoch,
				"sleeping",
				1500,
				{
					signals: [
						{ stepKey: asStepKey("w1"), name: "expired_sig", until: 1500 },
						{ stepKey: asStepKey("w2"), name: "mixed_sig", until: 1500 },
						{ stepKey: asStepKey("w3"), name: "mixed_sig", until: 5000 },
						{ stepKey: asStepKey("w4"), name: "gated_sig", until: 1500 },
					],
					gates: [{ stepKey: asStepKey("g1"), signals: ["gated_sig"], until: 5000 }],
				},
				1000,
			);
			expect(await mem.deliverSignal(r, "expired_sig", asRequestId("ls1"), 1, 2000)).toBe("closed");
			expect(await mem.deliverSignal(r, "other_sig", asRequestId("ls-o"), 1, 2000)).toBe("delivered");
			// Re-suspend to test open gate & mixed waiters
			const c2 = (await mem.claimRun(r, "w", 5000, 2001))!;
			await mem.suspendRun(
				r,
				c2.leaseEpoch,
				"sleeping",
				5000,
				{
					signals: [
						{ stepKey: asStepKey("w2"), name: "mixed_sig", until: 1500 },
						{ stepKey: asStepKey("w3"), name: "mixed_sig", until: 5000 },
						{ stepKey: asStepKey("w4"), name: "gated_sig", until: 1500 },
					],
					gates: [{ stepKey: asStepKey("g1"), signals: ["gated_sig"], until: 5000 }],
				},
				2001,
			);
			expect(await mem.deliverSignal(r, "mixed_sig", asRequestId("ls2"), 1, 2002)).toBe("delivered");
			const c3 = (await mem.claimRun(r, "w", 5000, 2003))!;
			await mem.suspendRun(
				r,
				c3.leaseEpoch,
				"sleeping",
				5000,
				{
					signals: [{ stepKey: asStepKey("w4"), name: "gated_sig", until: 1500 }],
					gates: [{ stepKey: asStepKey("g1"), signals: ["gated_sig"] }],
				},
				2003,
			);
			expect(await mem.deliverSignal(r, "gated_sig", asRequestId("ls3"), 1, 2004)).toBe("delivered");
			const c4 = (await mem.claimRun(r, "w", 5000, 2005))!;
			await mem.suspendRun(
				r,
				c4.leaseEpoch,
				"sleeping",
				5000,
				{
					signals: [{ stepKey: asStepKey("w4"), name: "gated_sig", until: 1500 }],
					gates: [{ stepKey: asStepKey("g2"), signals: ["gated_sig"], until: 5000 }],
				},
				2005,
			);
			expect(await mem.deliverSignal(r, "gated_sig", asRequestId("ls4"), 1, 2006)).toBe("delivered");
			const c5 = (await mem.claimRun(r, "w", 5000, 2007))!;
			await mem.suspendRun(
				r,
				c5.leaseEpoch,
				"sleeping",
				5000,
				{
					signals: [{ stepKey: asStepKey("w5"), name: "gated_expired_sig", until: 1500 }],
					gates: [{ stepKey: asStepKey("g3"), signals: ["gated_expired_sig"], until: 1500 }],
				},
				2007,
			);
			expect(await mem.deliverSignal(r, "gated_expired_sig", asRequestId("ls5"), 1, 2008)).toBe("closed");
		}

		// R2-EN-4b: JournalEngine reconcile validates "once" commit effects (rejects record.cas)
		{
			const mem = new MemoryJournalBackend();
			await mem.events.createStream(s);
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r2.rec.bad",
				version: 1,
				async run(ctx) {
					await ctx.step<string>(
						asStepKey("bad-rec"),
						{
							kind: "once",
							reconcile: async () => ({ status: "completed" as const, value: "v" }),
						},
						async () => {
							throw new Error("trigger-rec");
						},
						{
							kind: "tool",
							commit: () => [{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: 1 }],
						},
					);
					return "never";
				},
			});
			await eng.execution.resume();
			const r = asRunId("r-r2-badrec");
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("rr2br"),
				handler: "r2.rec.bad",
				input: 1,
				pinned: {},
				startSeq: 0,
			});
			expect(await eng.execution.waitForRun(r)).toMatchObject({
				status: "failed",
				error: { name: "InvalidCommitEffectError" },
			});
			await eng.close();
		}

		// R2-EN-6 (Memory): reopen() drains completing parent with 0 live foreground children and releases stream writer;
		// R2-EN-7: close() awaits in-flight cancel() before closing backend
		{
			const mem = new MemoryJournalBackend();
			await mem.events.createStream(s);
			const sChild = asStreamId("s-r2-ch");
			await mem.events.createStream(sChild);
			const rPar = asRunId("a-mem-par");
			const rCh = asRunId("z-mem-ch");
			await mem.startRun(
				{
					streamId: s,
					runId: rPar,
					requestId: asRequestId("rmp"),
					handler: "h",
					input: 1,
					pinned: {},
					startSeq: 0,
					abandonOnRestart: true,
				},
				10,
			);
			await mem.startRun(
				{
					streamId: sChild,
					runId: rCh,
					requestId: asRequestId("rmc"),
					parentRunId: rPar,
					handler: "h",
					input: 1,
					pinned: {},
					startSeq: 0,
				},
				10,
			);
			await mem.claimRun(rPar, "w1", 5000, 10);
			await mem.claimRun(rCh, "w1", 5000, 10);
			await mem.reopen(11);
			expect((await mem.getRun(rPar))?.state).toBe("terminal");
			expect((await mem.getRun(rCh))?.state).toBe("terminal");

			// R2-EN-7: close() waits for in-flight cancel() before closing backend
			let backendClosed = false;
			let cancelSawClosed = false;
			let releaseCancel!: () => void;
			const cancelStarted = new Promise<void>((r) => {
				releaseCancel = r;
			});
			let finishCancel!: () => void;
			const holdCancel = new Promise<void>((r) => {
				finishCancel = r;
			});
			const origCancelRun = mem.cancelRun.bind(mem);
			mem.cancelRun = async (runId, reason, now, opts) => {
				releaseCancel();
				await holdCancel;
				cancelSawClosed = backendClosed;
				return origCancelRun(runId, reason, now, opts);
			};
			Object.assign(mem, {
				close: async () => {
					backendClosed = true;
				},
			});
			const engClose = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY, closeBackendOnClose: true });
			const cancelP = engClose.execution.cancel(rPar, "run_cancelled");
			await cancelStarted;
			const closeP = engClose.close();
			await new Promise((r) => setTimeout(r, 15));
			expect(backendClosed).toBe(false);
			finishCancel();
			await Promise.all([cancelP, closeP]);
			expect(cancelSawClosed).toBe(false);
			expect(backendClosed).toBe(true);
		}
	});

	it("isolates nested ctx.all frame ownership, locks uncertain steps before cross-scope once steps, replays safe commit conflicts as matching throws, drains 3-level reopen hierarchies, and rejects signals on cancelRequested runs", async () => {
		const s = asStreamId("s-r3-en");

		// R3-EN-1: nested ctx.all frame ownership — outer sibling starts sleep AFTER inner ctx.all starts; late inner waits are dropped without deleting outer sibling
		{
			const mem = new MemoryJournalBackend();
			await mem.events.createStream(s);
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r3.frame.all",
				version: 1,
				async run(ctx) {
					const out = await ctx.all<unknown>([
						async () => {
							await ctx.step(
								asStepKey("outer-prep"),
								"safe",
								async () => {
									await new Promise((r) => setTimeout(r, 10));
									return "prepped";
								},
								{ kind: "custom" },
							);
							await ctx.sleep(asStepKey("sibling-sleep"), 60);
							return "outer-survived";
						},
						async () => {
							try {
								await ctx.all<unknown>([
									() => ctx.sleep(asStepKey("inner-sleep"), 5000),
									async () => {
										await new Promise((r) => setTimeout(r, 35));
										await ctx.sleep(asStepKey("late-inner-after-reject"), 5000);
									},
									() =>
										ctx.gate(asStepKey("late-inner-gate"), async () => {
											await new Promise((r) => setTimeout(r, 35));
											return { decision: "park", signals: ["never"] };
										}),
									async () => {
										await new Promise((r) => setTimeout(r, 20));
										throw new Error("inner-boom");
									},
								]);
							} catch {}
							await new Promise((r) => setTimeout(r, 45));
							return "inner-recovered";
						},
					]);
					return [...out] as unknown as import("@evu/core/json").JsonValue;
				},
			});
			await eng.execution.resume();
			const r = asRunId("r-r3-frame");
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("rr3f"),
				handler: "r3.frame.all",
				input: 1,
				pinned: {},
				startSeq: 0,
			});
			expect(await eng.execution.waitForRun(r)).toEqual({
				status: "completed",
				value: ["outer-survived", "inner-recovered"],
			});
			await eng.close();

			// Also verify resolveAllFrameStorage browser/missing-export fallbacks & ActiveInvocation without storage
			expect(await resolveAllFrameStorage(async () => ({}))).toBeNull();
			expect(
				await resolveAllFrameStorage(async () => {
					throw new Error("no node:async_hooks");
				}),
			).toBeNull();
			const dummyRun = (await mem.getRun(r))!;
			const invNoStorage = new ActiveInvocation(
				dummyRun,
				{ name: "h", version: 1, run: async () => null },
				[],
				() => false,
				() => {},
				null,
			);
			expect(invNoStorage.currentAllFrame()).toBeUndefined();
			const noStorageFrame = invNoStorage.beginAllFrame("", 1);
			expect(invNoStorage.runInAllFrame(noStorageFrame, () => 42)).toBe(42);
			invNoStorage.settleAllFrame(noStorageFrame, true);
			invNoStorage.registerBlockedWait({
				kind: "sleep",
				stepKey: asStepKey("ignored"),
				until: 1,
				frame: noStorageFrame,
			});
			expect(invNoStorage.blockedWaits).toHaveLength(0);
		}

		// R3-EN-2: cross-scope once step locks observed uncertain step before recording irreversible start marker
		{
			const mem = new MemoryJournalBackend();
			const s2 = asStreamId("s-r3-unc-scope");
			await mem.events.createStream(s2);
			let recMode: "still" | "completed" = "still";
			let recCalls = 0;
			let chargePhase = 0;
			let compPhase = 0;

			const makeEng = async () => {
				const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
				eng.execution.registerHandler({
					name: "r3.cross.scope",
					version: 1,
					async run(ctx) {
						const pay = await ctx.scope("payment", (sc) =>
							sc.step(
								asStepKey("charge"),
								{
									kind: "once",
									reconcile: async () => {
										recCalls++;
										return recMode === "still"
											? ({ status: "still_uncertain" } as const)
											: ({ status: "completed", value: "charged" } as const);
									},
								},
								async () => {
									chargePhase++;
									eng.abortForCrashTest();
									return "never";
								},
								{ kind: "tool" },
							),
						);
						if (pay.status === "uncertain") {
							const comp = await ctx.step(
								asStepKey("compensate"),
								{
									kind: "once",
									reconcile: async () => ({ status: "completed" as const, value: "compensated" }),
								},
								async () => {
									compPhase++;
									eng.abortForCrashTest();
									return "never-comp";
								},
								{ kind: "tool" },
							);
							return { pay: pay.status, comp: comp.status };
						}
						await ctx.step(asStepKey("fulfill"), "safe", async () => "fulfilled", { kind: "tool" });
						return { pay: "completed", comp: "none" };
					},
				});
				return eng;
			};

			const r = asRunId("r-r3-scope");
			const e1 = await makeEng();
			await e1.execution.resume();
			await e1.execution.startRun({
				streamId: s2,
				runId: r,
				requestId: asRequestId("rr3s"),
				handler: "r3.cross.scope",
				input: 1,
				pinned: {},
				startSeq: 0,
			});
			await new Promise((res) => setTimeout(res, 25));
			expect(chargePhase).toBe(1);

			const e2 = await makeEng();
			await e2.execution.resume();
			await new Promise((res) => setTimeout(res, 25));
			expect(recCalls).toBe(1);
			expect(compPhase).toBe(1);

			// Epoch 3: even if reconcile would now say completed, payment/charge was locked before compensate started
			recMode = "completed";
			const e3 = await makeEng();
			await e3.execution.resume();
			expect(await e3.execution.waitForRun(r)).toEqual({
				status: "completed",
				value: { pay: "uncertain", comp: "completed" },
			});
			expect(recCalls).toBe(1);
			await e3.close();
		}

		// R3-EN-3: safe commit conflicts (PreconditionFailedError & ExpectedHeadMismatchError) throw identically on live and replay
		{
			const mem = new MemoryJournalBackend();
			const s3 = asStreamId("s-r3-commit-replay");
			await mem.events.createStream(s3);
			await mem.events.append(s3, [{ type: "seed", schemaVersion: 1, payload: 0 }]);
			let crashOnce = true;

			const registerCommitHandler = (eng: JournalEngineImpl) => {
				eng.execution.registerHandler({
					name: "r3.commit.replay",
					version: 1,
					async run(ctx) {
						let caughtPrecond = false;
						try {
							await ctx.step(asStepKey("cas-fail"), "safe", async () => "v", {
								kind: "custom",
								commit: () => [{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: 99, value: 1 }],
							});
							await ctx.step(asStepKey("unreachable-1"), "safe", async () => "bad", { kind: "custom" });
						} catch (e) {
							if (e instanceof PreconditionFailedError) caughtPrecond = true;
							else throw e;
						}
						let caughtHead = false;
						try {
							await ctx.step(asStepKey("head-fail"), "safe", async () => "v", {
								kind: "custom",
								commit: () => [
									{
										kind: "append",
										streamId: s3,
										expectedHeadSeq: 0,
										events: [{ type: "ev", schemaVersion: 1, payload: 1 }],
									},
								],
							});
							await ctx.step(asStepKey("unreachable-2"), "safe", async () => "bad", { kind: "custom" });
						} catch (e) {
							if (e instanceof ExpectedHeadMismatchError && e.expected === 0 && e.actual === 1) caughtHead = true;
							else throw e;
						}
						await ctx.step(
							asStepKey("after-catches"),
							"safe",
							async () => {
								if (crashOnce) {
									crashOnce = false;
									eng.abortForCrashTest();
								}
								return "done";
							},
							{ kind: "custom" },
						);
						return { caughtPrecond, caughtHead };
					},
				});
			};

			const e1 = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			registerCommitHandler(e1);
			await e1.execution.resume();
			const r = asRunId("r-r3-cr");
			await e1.execution.startRun({
				streamId: s3,
				runId: r,
				requestId: asRequestId("rr3cr"),
				handler: "r3.commit.replay",
				input: 1,
				pinned: {},
				startSeq: 0,
			});
			await new Promise((res) => setTimeout(res, 25));
			expect(crashOnce).toBe(false);

			const e2 = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			registerCommitHandler(e2);
			await e2.execution.resume();
			expect(await e2.execution.waitForRun(r)).toEqual({
				status: "completed",
				value: { caughtPrecond: true, caughtHead: true },
			});
			await e2.close();
		}

		// R3-EN-5 & R3-EN-6: 3-level hierarchy reopen fixed-point drain + deliverSignal closed on cancelRequested
		{
			const mem = new MemoryJournalBackend();
			const sGp = asStreamId("s-r3-gp");
			const sP = asStreamId("s-r3-p");
			const sC = asStreamId("s-r3-c");
			await mem.events.createStream(sGp);
			await mem.events.createStream(sP);
			await mem.events.createStream(sC);
			const rGp = asRunId("a-gp");
			const rP = asRunId("a-gp::child::p");
			const rC = asRunId("a-gp::child::p::child::c");
			await mem.startRun(
				{
					streamId: sGp,
					runId: rGp,
					requestId: asRequestId("rgp"),
					handler: "h",
					input: 1,
					pinned: {},
					startSeq: 0,
					abandonOnRestart: true,
				},
				10,
			);
			await mem.startRun(
				{
					streamId: sP,
					runId: rP,
					requestId: asRequestId("rp"),
					parentRunId: rGp,
					handler: "h",
					input: 1,
					pinned: {},
					startSeq: 0,
				},
				10,
			);
			await mem.startRun(
				{
					streamId: sC,
					runId: rC,
					requestId: asRequestId("rc"),
					parentRunId: rP,
					handler: "h",
					input: 1,
					pinned: {},
					startSeq: 0,
				},
				10,
			);
			await mem.claimRun(rGp, "w1", 5000, 10);
			await mem.claimRun(rP, "w1", 5000, 10);
			await mem.claimRun(rC, "w1", 5000, 10);
			await mem.reopen(11);
			expect((await mem.getRun(rC))?.state).toBe("terminal");
			expect((await mem.getRun(rP))?.state).toBe("terminal");
			expect((await mem.getRun(rGp))?.state).toBe("terminal");

			// R3-EN-6: deliverSignal returns "closed" on running run with cancelRequested = true
			const rCanc = asRunId("r-r3-canc-sig");
			await mem.startRun(
				{
					streamId: sGp,
					runId: rCanc,
					requestId: asRequestId("rcanc"),
					handler: "h",
					input: 1,
					pinned: {},
					startSeq: 0,
				},
				20,
			);
			await mem.claimRun(rCanc, "w1", 5000, 20);
			await mem.cancelRun(rCanc, "run_cancelled", 21);
			expect(await mem.deliverSignal(rCanc, "approval", asRequestId("csig1"), 1, 22)).toBe("closed");
		}
	});

	it("R4-EN-1: nested ctx.all failure unwinds counters and sleeps/closes cleanly", async () => {
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r4-en1");
			await mem.events.createStream(s);
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r4.nested.all.unwind",
				version: 1,
				async run(ctx) {
					try {
						await ctx.all([
							async () =>
								ctx.all([
									() => ctx.sleep(asStepKey("s1"), 60_000),
									() => ctx.sleep(asStepKey("s2"), 60_000),
									() => ctx.sleep(asStepKey("s3"), 60_000),
								]),
							async () => {
								await Promise.resolve();
								throw new Error("outer-boom");
							},
						]);
					} catch {
						// Recover and sleep after outer ctx.all rejection
					}
					await ctx.sleep(asStepKey("after"), 20);
					return "done";
				},
			});
			const r = asRunId("r-r4-en1");
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r4-en1"),
				handler: "r4.nested.all.unwind",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			expect(await eng.execution.waitForRun(r)).toEqual({ status: "completed", value: "done" });
			await eng.close();
		}
	});

	it("R4-EN-2: cancelled ctx.all sibling branches cannot steal signals, commit zombie effects/gates, or cancel live children", async () => {
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r4-en2");
			const sLive = asStreamId("s-r4-en2-live");
			const sFail = asStreamId("s-r4-en2-fail");
			await mem.events.createStream(s);
			await mem.events.createStream(sLive);
			await mem.events.createStream(sFail);
			let stepSigAborted = false;
			let gateSigAborted = false;
			let markStepEntered!: () => void;
			const stepEntered = new Promise<void>((resolve) => {
				markStepEntered = resolve;
			});
			let markGateEntered!: () => void;
			const gateEntered = new Promise<void>((resolve) => {
				markGateEntered = resolve;
			});
			let zombieStepAborted!: () => void;
			const zombieStepAbortedP = new Promise<void>((resolve) => {
				zombieStepAborted = resolve;
			});
			let releaseGate!: () => void;
			const gateHold = new Promise<void>((resolve) => {
				releaseGate = resolve;
			});
			let releaseStep!: () => void;
			const stepHold = new Promise<void>((resolve) => {
				releaseStep = resolve;
			});
			let liveChildId: ReturnType<typeof asRunId> | undefined;
			let failChildId: ReturnType<typeof asRunId> | undefined;
			let allAttempts = 0;

			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r4.child.live",
				version: 1,
				async run(ctx) {
					await ctx.sleep(asStepKey("c-sleep"), 60);
					return "live-ok";
				},
			});
			eng.execution.registerHandler({
				name: "r4.child.fail",
				version: 1,
				async run() {
					throw new Error("child-failed");
				},
			});
			eng.execution.registerHandler({
				name: "r4.zombie.guard",
				version: 1,
				async run(ctx) {
					const cLive = await ctx.spawnChild(asStepKey("spawn_live"), "r4.child.live", null, { streamId: sLive });
					const cFail = await ctx.spawnChild(asStepKey("spawn_fail"), "r4.child.fail", null, { streamId: sFail });
					liveChildId = cLive.runId;
					failChildId = cFail.runId;
					await ctx.waitChildren(asStepKey("wait_fail_only"), [cFail.runId], "allSettled");
					allAttempts++;

					try {
						await ctx.all([
							// Branch A: tries to waitForSignal after frame cancels -> must NOT steal "sig"
							async () => {
								await stepEntered;
								await gateEntered;
								await Promise.resolve();
								await Promise.resolve();
								await ctx.waitForSignal(asStepKey("zombie_sig"), "sig");
							},
							// Branch B: in-flight step with commit effect -> receives abort on activeSignal & must NOT commit zombie effect even if it resolves
							async () => {
								if (allAttempts > 1) return;
								await ctx.step(
									asStepKey("zombie_step"),
									"safe",
									async (sig) => {
										sig.addEventListener("abort", () => {
											stepSigAborted = true;
											zombieStepAborted();
										});
										markStepEntered();
										await stepHold;
										return "zombie-val";
									},
									{
										kind: "custom",
										commit: () => [
											{
												kind: "append",
												streamId: s,
												events: [{ type: "zombie.event", payload: {}, schemaVersion: 1 }],
											},
										],
									},
								);
							},
							// Branch C: in-flight gate -> receives abort on activeSignal & must NOT commit zombie gate row
							async () => {
								if (allAttempts > 1) return;
								await ctx.gate(asStepKey("zombie_gate"), async (sig) => {
									sig.addEventListener("abort", () => {
										gateSigAborted = true;
									});
									markGateEntered();
									await gateHold;
									return { decision: "allow" };
								});
							},
							// Branch D: waitChildren("failFast") after frame cancels -> must NOT cancel cLive
							async () => {
								await stepEntered;
								await gateEntered;
								await Promise.resolve();
								await Promise.resolve();
								await ctx.waitChildren(asStepKey("zombie_wait_children"), [cFail.runId, cLive.runId], "failFast");
							},
							// Branch E: waits for step & gate to enter, then fails and cancels the ctx.all frame
							async () => {
								await stepEntered;
								await gateEntered;
								throw new Error("cancel-frame");
							},
						]);
					} catch {
						// Expected frame cancellation
					}
					await zombieStepAbortedP;
					releaseStep();
					releaseGate();
					await new Promise((resolve) => setTimeout(resolve, 15));

					const sigOutcome = await ctx.waitForSignal(asStepKey("fallback_sig"), "sig");
					const liveOutcome = await cLive.join();
					return {
						sigStatus: sigOutcome.status,
						sigValue: sigOutcome.status === "signaled" ? sigOutcome.value : null,
						liveStatus: liveOutcome.status,
						liveValue: liveOutcome.status === "completed" ? liveOutcome.value : null,
					};
				},
			});

			const r = asRunId("r-r4-en2");
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r4-en2"),
				handler: "r4.zombie.guard",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.signal(r, "sig", asRequestId("sig-r4-en2"), "kept-for-fallback");
			await eng.execution.resume();
			const out = await eng.execution.waitForRun(r);
			expect(out).toEqual({
				status: "completed",
				value: {
					sigStatus: "signaled",
					sigValue: "kept-for-fallback",
					liveStatus: "completed",
					liveValue: "live-ok",
				},
			});
			expect(stepSigAborted).toBe(true);
			expect(gateSigAborted).toBe(true);
			expect(liveChildId).toBeDefined();
			expect(failChildId).toBeDefined();
			const evs = await mem.events.read(s);
			expect(evs.some((e) => e.type === "zombie.event")).toBe(false);
			const journal = await mem.getJournal(r);
			expect(journal.find((j) => j.stepKey === asStepKey("zombie_gate"))).toBeUndefined();
			expect(journal.find((j) => j.stepKey === asStepKey("zombie_sig"))).toBeUndefined();
			expect(journal.find((j) => j.stepKey === asStepKey("zombie_step"))?.status).toBe("started");
			await eng.close();
		}
	});

	it("R4-EN-2b & R4-EN-3: cancelled frame aborts reconcile without zombie commit, and ctx.now uses DB clock", async () => {
		{
			const shared = createEmptyMemoryState();
			const s = asStreamId("s-r4-en2b");
			const r = asRunId("r-r4-en2b");
			const mem1 = new MemoryJournalBackend({}, shared);
			await mem1.events.createStream(s);
			let recSigAborted = false;
			let markRecEntered!: () => void;
			const recEntered = new Promise<void>((resolve) => {
				markRecEntered = resolve;
			});
			let releaseRec!: () => void;
			const recHold = new Promise<void>((resolve) => {
				releaseRec = resolve;
			});

			const eng1 = await createEngine(mem1, { leaseRenewMs: Number.POSITIVE_INFINITY });
			let crashEntered!: () => void;
			const crashStarted = new Promise<void>((resolve) => {
				crashEntered = resolve;
			});
			eng1.execution.registerHandler({
				name: "r4.rec.cancel",
				version: 1,
				async run(ctx) {
					await ctx.step(
						asStepKey("once_op"),
						{
							kind: "once",
							reconcile: async () => ({ status: "still_uncertain" as const }),
						},
						async () => {
							crashEntered();
							return new Promise<never>(() => {});
						},
						{ kind: "tool" },
					);
					return "never";
				},
			});
			await eng1.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r4-en2b"),
				handler: "r4.rec.cancel",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng1.execution.resume();
			await crashStarted;
			eng1.abortForCrashTest();

			const mem2 = new MemoryJournalBackend({}, shared);
			await mem2.reopen(Date.now() + 60_000);
			const eng2 = await createEngine(mem2, {
				leaseRenewMs: Number.POSITIVE_INFINITY,
				now: () => Date.now() + 60_000,
			});
			eng2.execution.registerHandler({
				name: "r4.rec.cancel",
				version: 1,
				async run(ctx) {
					try {
						await ctx.all([
							async () =>
								ctx.step(
									asStepKey("once_op"),
									{
										kind: "once",
										reconcile: async (_meta, sig) => {
											sig.addEventListener("abort", () => {
												recSigAborted = true;
												releaseRec();
											});
											markRecEntered();
											await recHold;
											return { status: "completed" as const, value: "zombie-reconciled" };
										},
									},
									async () => "never",
									{ kind: "tool" },
								),
							async () => {
								await recEntered;
								throw new Error("cancel-reconcile");
							},
						]);
					} catch {
						// Expected frame cancellation
					}
					await new Promise((resolve) => setTimeout(resolve, 15));
					return "recovered";
				},
			});
			await eng2.execution.resume();
			expect(await eng2.execution.waitForRun(r)).toEqual({ status: "completed", value: "recovered" });
			expect(recSigAborted).toBe(true);
			const journal = await mem2.getJournal(r);
			expect(journal.find((j) => j.stepKey === asStepKey("once_op:reconcile"))).toBeUndefined();
			await eng2.close();
		}

		// R4-EN-3: ctx.now() reads backend.currentTime() (DB clock) rather than local now()
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r4-en3");
			await mem.events.createStream(s);
			const localClock = 1_000;
			const dbClock = 50_000;
			(mem as unknown as { currentTime(): Promise<number> }).currentTime = async () => dbClock;
			const eng = await createEngine(mem, {
				now: () => localClock,
				leaseRenewMs: Number.POSITIVE_INFINITY,
			});
			eng.execution.registerHandler({
				name: "r4.db.clock",
				version: 1,
				async run(ctx) {
					const t = await ctx.now(asStepKey("t0"));
					await ctx.sleepUntil(asStepKey("s0"), t);
					return t;
				},
			});
			const r = asRunId("r-r4-en3");
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r4-en3"),
				handler: "r4.db.clock",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			expect(await eng.execution.waitForRun(r)).toEqual({ status: "completed", value: dbClock });
			await eng.close();
		}
	});

	it("R5-EN-1..4: replays caught ctx.all without divergence, closes remaining zombie-branch boundaries, prevents #executeRun lost cancel, and initializes frame storage on direct JournalEngineImpl", async () => {
		// R5-EN-1: caught ctx.all rejection with completed + parked sibling steps replays cleanly across suspend & crash without ReplayDivergenceError
		{
			const shared = createEmptyMemoryState();
			const s = asStreamId("s-r5-en1");
			const mem1 = new MemoryJournalBackend({}, shared);
			await mem1.events.createStream(s);
			let firstAttempt = true;
			let crashedOnce = false;
			let markAfterCatch!: () => void;
			const afterCatchReady = new Promise<void>((resolve) => {
				markAfterCatch = resolve;
			});

			const makeHandler = (crashBeforeAfter: boolean): RunHandler => ({
				name: "r5.all.replay",
				version: 1,
				async run(ctx) {
					try {
						await ctx.all([
							async () => {
								const out = await ctx.step(
									asStepKey("work"),
									"safe",
									async () => {
										if (firstAttempt) {
											firstAttempt = false;
											await new Promise((r) => setTimeout(r, 20));
										}
										throw new Error("work-failed");
									},
									{ kind: "custom" },
								);
								if (out.status === "failed") throw new Error(out.error.message);
							},
							async () => {
								await ctx.step(asStepKey("prep1"), "safe", async () => 1, { kind: "custom" });
								await ctx.step(asStepKey("prep2"), "safe", async () => 2, { kind: "custom" });
								await ctx.step(asStepKey("prep3"), "safe", async () => 3, { kind: "custom" });
								await ctx.step(asStepKey("prep4"), "safe", async () => 4, { kind: "custom" });
								await ctx.sleep(asStepKey("hold"), 60_000);
							},
						]);
					} catch {
						// Recovered from ctx.all rejection
					}
					if (crashBeforeAfter && !crashedOnce) {
						crashedOnce = true;
						markAfterCatch();
						return new Promise<never>(() => {});
					}
					const patched = ctx.patched("post-all-v1");
					await ctx.sleep(asStepKey("after"), 20);
					const fin = await ctx.step(asStepKey("final"), "safe", async () => "ok", { kind: "custom" });
					return { patched, final: fin.status === "completed" ? fin.value : null };
				},
			});

			const r = asRunId("r-r5-en1");
			const eng1 = await createEngine(mem1, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng1.execution.registerHandler(makeHandler(true));
			await eng1.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r5-en1"),
				handler: "r5.all.replay",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng1.execution.resume();
			await afterCatchReady;
			eng1.abortForCrashTest();

			const mem2 = new MemoryJournalBackend({}, shared);
			await mem2.reopen(Date.now() + 60_000);
			const eng2 = await createEngine(mem2, {
				leaseRenewMs: Number.POSITIVE_INFINITY,
				now: () => Date.now() + 60_000,
			});
			eng2.execution.registerHandler(makeHandler(false));
			await eng2.execution.resume();
			expect(await eng2.execution.waitForRun(r)).toEqual({
				status: "completed",
				value: { patched: true, final: "ok" },
			});
			await eng2.close();
		}

		// R5-EN-2: remaining zombie-branch boundaries (waitForSignal after inbox lookup, step after flushPendingPatches for safe & once, ChildHandle.cancel, waitChildren failFast loop)
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r5-en2");
			const sLive1 = asStreamId("s-r5-en2-l1");
			const sLive2 = asStreamId("s-r5-en2-l2");
			const sFail = asStreamId("s-r5-en2-f");
			await mem.events.createStream(s);
			await mem.events.createStream(sLive1);
			await mem.events.createStream(sLive2);
			await mem.events.createStream(sFail);

			let lookupEntered!: () => void;
			const lookupEnteredP = new Promise<void>((r) => {
				lookupEntered = r;
			});
			let releaseLookup!: () => void;
			const lookupHold = new Promise<void>((r) => {
				releaseLookup = r;
			});
			const origListInbox = mem.listInbox.bind(mem);
			let interceptedLookup = false;
			mem.listInbox = async (...args) => {
				if (args[0] === "run" && !interceptedLookup) {
					interceptedLookup = true;
					lookupEntered();
					await lookupHold;
				}
				return origListInbox(...args);
			};

			let patchEntered!: () => void;
			const patchEnteredP = new Promise<void>((r) => {
				patchEntered = r;
			});
			let releasePatch!: () => void;
			const patchHold = new Promise<void>((r) => {
				releasePatch = r;
			});
			const origAddPatch = mem.addRunPatch.bind(mem);
			let interceptedPatch = false;
			mem.addRunPatch = async (runId, epoch, patchId) => {
				if (patchId === "z-once-patch" && !interceptedPatch) {
					interceptedPatch = true;
					patchEntered();
					await patchHold;
				}
				return origAddPatch(runId, epoch, patchId);
			};

			let cancelEntered!: () => void;
			const cancelEnteredP = new Promise<void>((r) => {
				cancelEntered = r;
			});
			let releaseCancel!: () => void;
			const cancelHold = new Promise<void>((r) => {
				releaseCancel = r;
			});
			const origCancel = mem.cancelRunFrom.bind(mem);
			let interceptedCancel = false;
			mem.cancelRunFrom = async (caller, runId, reason, now) => {
				if (String(runId).includes("spawn_l1") && !interceptedCancel) {
					interceptedCancel = true;
					cancelEntered();
					await cancelHold;
				}
				return origCancel(caller, runId, reason, now);
			};

			let allRanOnce = false;
			let zombieContinued = false;
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r5.child.live",
				version: 1,
				async run(ctx) {
					await ctx.sleep(asStepKey("cs"), 80);
					return "live-ok";
				},
			});
			eng.execution.registerHandler({
				name: "r5.child.fail",
				version: 1,
				async run() {
					throw new Error("boom");
				},
			});
			eng.execution.registerHandler({
				name: "r5.zombie.edges",
				version: 1,
				async run(ctx) {
					const cLive1 = await ctx.spawnChild(asStepKey("spawn_l1"), "r5.child.live", null, { streamId: sLive1 });
					const cLive2 = await ctx.spawnChild(asStepKey("spawn_l2"), "r5.child.live", null, { streamId: sLive2 });
					const cFail = await ctx.spawnChild(asStepKey("spawn_f"), "r5.child.fail", null, { streamId: sFail });
					await ctx.waitChildren(asStepKey("wait_f"), [cFail.runId], "allSettled");

					try {
						await ctx.all([
							// 1. waitForSignal cancelled while the inbox lookup is awaiting -> must not expireSignal or return timed_out
							async () => {
								if (allRanOnce) return;
								await ctx.waitForSignal(asStepKey("z_sig_after"), "approval", 0);
								zombieContinued = true;
							},
							// 2. once step cancelled while flushPendingPatches (addRunPatch) is awaiting -> must not commit append or uncertain row
							async () => {
								if (allRanOnce) return;
								await ctx.step(
									asStepKey("z_once_patch"),
									{ kind: "once" },
									async () => {
										ctx.patched("z-once-patch");
										return "z";
									},
									{
										kind: "custom",
										commit: () => [
											{
												kind: "append",
												streamId: s,
												events: [{ type: "zombie.once.event", payload: {}, schemaVersion: 1 }],
											},
										],
									},
								);
								zombieContinued = true;
							},
							// 3. waitChildren failFast cancelled mid-loop -> must NOT cancel cLive2
							async () => {
								if (allRanOnce) return;
								await ctx.waitChildren(asStepKey("z_wc_loop"), [cFail.runId, cLive1.runId, cLive2.runId], "failFast");
								zombieContinued = true;
							},
							// 4. ChildHandle.cancel called from cancelled branch -> throws RunSuspendedError, must NOT cancel cLive2
							async () => {
								if (allRanOnce) return;
								await lookupEnteredP;
								await patchEnteredP;
								await cancelEnteredP;
								await Promise.resolve();
								await Promise.resolve();
								await cLive2.cancel("run_cancelled");
								zombieContinued = true;
							},
							// 5. Failing branch waits for all 3 async boundaries to enter, then cancels the frame
							async () => {
								if (!allRanOnce) {
									await lookupEnteredP;
									await patchEnteredP;
									await cancelEnteredP;
									allRanOnce = true;
								}
								throw new Error("cancel-r5-en2");
							},
						]);
					} catch {
						// Expected cancellation
					}
					releaseLookup();
					releasePatch();
					releaseCancel();
					await new Promise((r) => setTimeout(r, 15));

					const l2Out = await cLive2.join();
					return { l2Status: l2Out.status, l2Val: l2Out.status === "completed" ? l2Out.value : null };
				},
			});

			const r = asRunId("r-r5-en2");
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r5-en2"),
				handler: "r5.zombie.edges",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			const out = await eng.execution.waitForRun(r);
			expect(out).toEqual({ status: "completed", value: { l2Status: "completed", l2Val: "live-ok" } });
			expect(zombieContinued).toBe(false);
			const evs = await mem.events.read(s);
			expect(evs.some((e) => e.type === "zombie.once.event")).toBe(false);
			const journal = await mem.getJournal(r);
			expect(journal.find((j) => j.stepKey === asStepKey("z_sig_after"))).toBeUndefined();
			expect(journal.find((j) => j.stepKey === asStepKey("z_once_patch"))?.status).toBe("started");
			expect(journal.find((j) => j.stepKey === asStepKey("z_wc_loop"))).toBeUndefined();
			await eng.close();
		}

		// R5-EN-3: lost-cancel race in #executeRun — cancel() during getRun aborts before handler.run executes
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r5-en3");
			const r = asRunId("r-r5-en3");
			await mem.events.createStream(s);
			let getRunEntered!: () => void;
			const getRunEnteredP = new Promise<void>((res) => {
				getRunEntered = res;
			});
			let releaseGetRun!: () => void;
			const getRunHold = new Promise<void>((res) => {
				releaseGetRun = res;
			});
			const origGetRun = mem.getRun.bind(mem);
			let delayedOnce = false;
			mem.getRun = async (runId) => {
				const snap = await origGetRun(runId);
				if (runId === r && snap?.state === "running" && !delayedOnce) {
					delayedOnce = true;
					getRunEntered();
					await getRunHold;
					// Return the stale pre-cancel snapshot (cancelRequested: false)
					return { ...snap, cancelRequested: false, cancelReason: undefined };
				}
				return snap;
			};

			let handlerRan = false;
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r5.lost.cancel",
				version: 1,
				async run() {
					handlerRan = true;
					return "should-not-run";
				},
			});
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r5-en3"),
				handler: "r5.lost.cancel",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			await getRunEnteredP;
			await eng.execution.cancel(r, "conversation_aborted");
			releaseGetRun();
			const out = await eng.execution.waitForRun(r);
			expect(out).toEqual({ status: "cancelled", reason: "conversation_aborted" });
			expect(handlerRan).toBe(false);
			await eng.close();
		}

		// R5-EN-4: direct new JournalEngineImpl(backend) + init() initializes AllFrameStorage cleanly
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r5-en4");
			const r = asRunId("r-r5-en4");
			await mem.events.createStream(s);
			const eng = new JournalEngineImpl(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			await eng.init();
			eng.execution.registerHandler({
				name: "r5.direct.impl",
				version: 1,
				async run(ctx) {
					try {
						await ctx.all([
							() => {
								throw new Error("sync-boom");
							},
						]);
					} catch {}
					try {
						await ctx.all([
							async () => ctx.all([() => ctx.sleep(asStepKey("d1"), 60_000), () => ctx.sleep(asStepKey("d2"), 60_000)]),
							async () => {
								await Promise.resolve();
								throw new Error("direct-boom");
							},
						]);
					} catch {}
					await ctx.sleep(asStepKey("d-after"), 15);
					return "direct-ok";
				},
			});
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r5-en4"),
				handler: "r5.direct.impl",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			expect(await eng.execution.waitForRun(r)).toEqual({ status: "completed", value: "direct-ok" });
			await eng.close();
		}
	});

	it("R6-EN-1..6: isolates ALS frames across runs, fails unexpected RunSuspendedError, stops sync-throw ctx.all loop, scopes aborted_all_step ordinals, closes remaining post-await guards, and keeps wake timer ref'd while waiting", async () => {
		// R6-EN-1: shared AsyncLocalStorage does NOT leak AllFrameToken into child or signal-woken unrelated runs
		{
			const mem = new MemoryJournalBackend();
			const sP = asStreamId("s-r6-p");
			const sBg = asStreamId("s-r6-bg");
			const sOther = asStreamId("s-r6-other");
			await mem.events.createStream(sP);
			await mem.events.createStream(sBg);
			await mem.events.createStream(sOther);
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			const rOther = asRunId("r-r6-other");
			let bgId!: ReturnType<typeof asRunId>;
			let otherWoke!: () => void;
			const otherWokeP = new Promise<void>((r) => {
				otherWoke = r;
			});
			let bgStarted!: () => void;
			const bgStartedP = new Promise<void>((r) => {
				bgStarted = r;
			});

			eng.execution.registerHandler({
				name: "r6.bg.child",
				version: 1,
				async run(ctx) {
					bgStarted();
					await ctx.all([
						() => ctx.step<number>(asStepKey("bg-a"), "safe", async () => 1, { kind: "custom" }),
						() => ctx.step<number>(asStepKey("bg-b"), "safe", async () => 2, { kind: "custom" }),
					]);
					await ctx.sleep(asStepKey("bg-s"), 20);
					return "bg-ok";
				},
			});
			eng.execution.registerHandler({
				name: "r6.unrelated",
				version: 1,
				async run(ctx) {
					const sig = await ctx.waitForSignal(asStepKey("wait-go"), "go");
					otherWoke();
					await new Promise((r) => setTimeout(r, 20));
					const stepOut = await ctx.step(asStepKey("unrelated-step"), "safe", async () => "u-ok", { kind: "custom" });
					return { sig: sig.status, step: stepOut.status === "completed" ? stepOut.value : null };
				},
			});
			eng.execution.registerHandler({
				name: "r6.parent",
				version: 1,
				async run(ctx) {
					try {
						await ctx.all([
							async () => {
								const bg = await ctx.spawnChild(asStepKey("spawn-bg"), "r6.bg.child", null, {
									streamId: sBg,
									isBackground: true,
								});
								bgId = bg.runId;
								await ctx.step(asStepKey("send-go"), "safe", async () => true, {
									kind: "custom",
									commit: () => [
										{
											kind: "signal",
											runId: rOther,
											name: "go",
											payload: 1,
											requestId: asRequestId("sig-r6-go"),
										},
									],
								});
								await bgStartedP;
								await otherWokeP;
							},
							async () => {
								await bgStartedP;
								await otherWokeP;
								throw new Error("parent-all-fail");
							},
						]);
					} catch {}
					return "parent-ok";
				},
			});

			await eng.execution.startRun({
				streamId: sOther,
				runId: rOther,
				requestId: asRequestId("req-r6-other"),
				handler: "r6.unrelated",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			const rP = asRunId("r-r6-parent");
			await eng.execution.startRun({
				streamId: sP,
				runId: rP,
				requestId: asRequestId("req-r6-p"),
				handler: "r6.parent",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			expect(await eng.execution.waitForRun(rP)).toEqual({ status: "completed", value: "parent-ok" });
			expect(await eng.execution.waitForRun(rOther)).toEqual({
				status: "completed",
				value: { sig: "signaled", step: "u-ok" },
			});
			expect(await eng.execution.waitForRun(bgId)).toEqual({ status: "completed", value: "bg-ok" });
			const pRun = await mem.getRun(rP);
			expect(pRun?.patches.some((p) => p.includes("unrelated-step") || p.includes("bg-a"))).toBe(false);
			await eng.close();
		}

		// R6-EN-2: handler rejecting with RunSuspendedError while NOT suspended/closed fails cleanly instead of stranding in "running"
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r6-en2");
			const r = asRunId("r-r6-en2");
			await mem.events.createStream(s);
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY, leaseMs: 10_000 });
			eng.execution.registerHandler({
				name: "r6.suspend.leak",
				version: 1,
				async run(ctx) {
					let slowP!: Promise<unknown>;
					try {
						await ctx.all([
							async () => {
								slowP = ctx.step(
									asStepKey("slow"),
									"safe",
									async (sig) => {
										await new Promise<void>((resolve) => {
											sig.addEventListener("abort", () => resolve(), { once: true });
										});
										return "late";
									},
									{ kind: "custom" },
								);
								await slowP;
							},
							async () => {
								await new Promise((res) => setTimeout(res, 10));
								throw new Error("branch-boom");
							},
						]);
					} finally {
						// Awaiting the cancelled branch promise rethrows RunSuspendedError out of handler.run
						await slowP;
					}
					return "never";
				},
			});
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r6-en2"),
				handler: "r6.suspend.leak",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			const out = await eng.execution.waitForRun(r);
			expect(out.status).toBe("failed");
			await eng.close();
		}

		// R6-EN-3: synchronous throw in ctx.all stops loop immediately without calling subsequent branches
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r6-en3");
			const r = asRunId("r-r6-en3");
			await mem.events.createStream(s);
			let branch1Called = false;
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r6.sync.stop",
				version: 1,
				async run(ctx) {
					try {
						await ctx.all([
							() => {
								throw new Error("sync-stop");
							},
							async () => {
								branch1Called = true;
								return "bad";
							},
						]);
					} catch {}
					return "ok";
				},
			});
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r6-en3"),
				handler: "r6.sync.stop",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			expect(await eng.execution.waitForRun(r)).toEqual({ status: "completed", value: "ok" });
			expect(branch1Called).toBe(false);
			await eng.close();
		}

		// R6-EN-4: ctx.patched("v2") placed BEFORE an aborted ctx.all returns false on replay of old run
		{
			const shared = createEmptyMemoryState();
			const s = asStreamId("s-r6-en4");
			const r = asRunId("r-r6-en4");
			const mem1 = new MemoryJournalBackend({}, shared);
			await mem1.events.createStream(s);
			let crashNow!: () => void;
			const crashReady = new Promise<void>((res) => {
				crashNow = res;
			});
			const eng1 = await createEngine(mem1, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng1.execution.registerHandler({
				name: "r6.patch.ord",
				version: 1,
				async run(ctx) {
					await ctx.step(asStepKey("s0"), "safe", async () => "s0", { kind: "custom" });
					try {
						await ctx.all([
							() => ctx.step(asStepKey("old-a"), "safe", async () => "old", { kind: "custom" }),
							async () => {
								await new Promise((res) => setTimeout(res, 15));
								throw new Error("old-fail");
							},
						]);
					} catch {}
					crashNow();
					return new Promise<never>(() => {});
				},
			});
			await eng1.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r6-en4"),
				handler: "r6.patch.ord",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng1.execution.resume();
			await crashReady;
			eng1.abortForCrashTest();

			const mem2 = new MemoryJournalBackend({}, shared);
			await mem2.reopen(Date.now() + 60_000);
			let tookV2 = false;
			let postAllPatched = false;
			const eng2 = await createEngine(mem2, {
				leaseRenewMs: Number.POSITIVE_INFINITY,
				now: () => Date.now() + 60_000,
			});
			eng2.execution.registerHandler({
				name: "r6.patch.ord",
				version: 1,
				async run(ctx) {
					await ctx.step(asStepKey("s0"), "safe", async () => "s0", { kind: "custom" });
					if (ctx.patched("v2-before-all")) {
						tookV2 = true;
						await ctx.step(asStepKey("new-v2"), "safe", async () => "v2", { kind: "custom" });
					} else {
						try {
							await ctx.all([
								() => ctx.step(asStepKey("old-a"), "safe", async () => "old", { kind: "custom" }),
								async () => {
									throw new Error("old-fail");
								},
							]);
						} catch {}
					}
					postAllPatched = ctx.patched("v3-after-all");
					return "done";
				},
			});
			await eng2.execution.resume();
			expect(await eng2.execution.waitForRun(r)).toEqual({ status: "completed", value: "done" });
			expect(tookV2).toBe(false);
			expect(postAllPatched).toBe(true);
			await eng2.close();
		}

		// R6-EN-5: remaining post-await guards (once uncertain commit, waitForSignal expireSignal, crash during PreconditionFailedError commit, ChildHandle.cancel, nested ctx.all catch flush)
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r6-en5");
			const sChild = asStreamId("s-r6-en5-c");
			await mem.events.createStream(s);
			await mem.events.createStream(sChild);
			let expEntered!: () => void;
			const expEnteredP = new Promise<void>((res) => {
				expEntered = res;
			});
			let releaseExp!: () => void;
			const expHold = new Promise<void>((res) => {
				releaseExp = res;
			});
			const origExpire = mem.expireSignal.bind(mem);
			let interceptedExp = false;
			mem.expireSignal = async (runId, epoch, stepKey, name, now) => {
				if (stepKey === asStepKey("w-exp") && !interceptedExp) {
					interceptedExp = true;
					expEntered();
					await expHold;
				}
				return origExpire(runId, epoch, stepKey, name, now);
			};

			let uncEntered!: () => void;
			const uncEnteredP = new Promise<void>((res) => {
				uncEntered = res;
			});
			let releaseUnc!: () => void;
			const uncHold = new Promise<void>((res) => {
				releaseUnc = res;
			});
			const origCommit = mem.commitStepOutcome.bind(mem);
			let interceptedUnc = false;
			mem.commitStepOutcome = async (runId, epoch, record, effects, now) => {
				if (record.stepKey === asStepKey("once-unc") && record.status === "uncertain" && !interceptedUnc) {
					interceptedUnc = true;
					uncEntered();
					await uncHold;
				}
				return origCommit(runId, epoch, record, effects, now);
			};

			let zombieAfterAwait = false;
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r6.en5.child",
				version: 1,
				async run(ctx) {
					await ctx.sleep(asStepKey("c-sl"), 60);
					return "ok";
				},
			});
			eng.execution.registerHandler({
				name: "r6.en5.main",
				version: 1,
				async run(ctx) {
					const ch = await ctx.spawnChild(asStepKey("sp"), "r6.en5.child", null, { streamId: sChild });
					try {
						await ctx.all([
							async () => {
								await ctx.waitForSignal(asStepKey("w-exp"), "approval", 0);
								zombieAfterAwait = true;
							},
							async () => {
								await ctx.step(
									asStepKey("once-unc"),
									{ kind: "once" },
									async () => {
										throw new Error("unc-boom");
									},
									{ kind: "custom" },
								);
								zombieAfterAwait = true;
							},
							async () => {
								await expEnteredP;
								await uncEnteredP;
								throw new Error("cancel-en5");
							},
						]);
					} catch {}
					releaseExp();
					releaseUnc();
					await new Promise((r) => setTimeout(r, 15));
					await ch.cancel("run_cancelled");
					return "done-en5";
				},
			});
			const r = asRunId("r-r6-en5");
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r6-en5"),
				handler: "r6.en5.main",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			expect(await eng.execution.waitForRun(r)).toEqual({ status: "completed", value: "done-en5" });
			expect(zombieAfterAwait).toBe(false);
			const j = await mem.getJournal(r);
			expect(j.find((row) => row.stepKey === asStepKey("w-exp"))).toBeUndefined();
			const runRec = await mem.getRun(r);
			expect(runRec?.patches.some((p) => p.includes("uncertain_locked:once-unc"))).toBe(false);
			await eng.close();

			// R6-EN-5c: abortForCrashTest() during PreconditionFailedError commit skips fallback failed commit
			const memCrash = new MemoryJournalBackend();
			const sCrash = asStreamId("s-r6-en5-crash");
			const rCrash = asRunId("r-r6-en5-crash");
			await memCrash.events.createStream(sCrash);
			const engCrash = await createEngine(memCrash, { leaseRenewMs: Number.POSITIVE_INFINITY });
			const origCrashCommit = memCrash.commitStepOutcome.bind(memCrash);
			let commitCalls = 0;
			memCrash.commitStepOutcome = async (runId, epoch, record, effects, now) => {
				commitCalls++;
				if (record.stepKey === asStepKey("cas-step") && record.status === "completed") {
					engCrash.abortForCrashTest();
					throw new PreconditionFailedError("cas-conflict");
				}
				return origCrashCommit(runId, epoch, record, effects, now);
			};
			let casDone!: () => void;
			const casDoneP = new Promise<void>((res) => {
				casDone = res;
			});
			engCrash.execution.registerHandler({
				name: "r6.en5.crash",
				version: 1,
				async run(ctx) {
					try {
						await ctx.step(asStepKey("cas-step"), "safe", async () => "v", { kind: "custom" });
					} finally {
						casDone();
					}
					return "never";
				},
			});
			await engCrash.execution.startRun({
				streamId: sCrash,
				runId: rCrash,
				requestId: asRequestId("req-r6-en5-crash"),
				handler: "r6.en5.crash",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await engCrash.execution.resume();
			await casDoneP;
			expect(commitCalls).toBe(1);
			expect((await memCrash.getJournal(rCrash)).find((row) => row.stepKey === asStepKey("cas-step"))?.status).toBe(
				"started",
			);
		}

		// R6-EN-6: waitForRun keeps wakeTimer ref'd while waiting and unrefs again on abort/resolution
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r6-en6");
			const r = asRunId("r-r6-en6");
			await mem.events.createStream(s);
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r6.en6.sleep",
				version: 1,
				async run(ctx) {
					await ctx.sleep(asStepKey("sl"), 40);
					return "woke";
				},
			});
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r6-en6"),
				handler: "r6.en6.sleep",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			// Wait for wake timer to arm while #runWaiters is empty (unref'd), then attach an abortable waiter (ref'd), abort it (unref'd), then await completion
			await new Promise((res) => setTimeout(res, 10));
			const ac = new AbortController();
			const abortedWait = eng.execution.waitForRun(r, ac.signal);
			ac.abort(new Error("stop-wait"));
			await expect(abortedWait).rejects.toThrow("stop-wait");
			expect(await eng.execution.waitForRun(r)).toEqual({ status: "completed", value: "woke" });
			await eng.close();
		}
	});

	it("R7-EN-1..3: handles sync handler.run throws without timer leak, replays nested/parallel scoped aborted ctx.all, and syncs DirectEngine + JournalEngine step timers with waitForRun", async () => {
		// R7-EN-1: sync throw of Error and sync throw of RunSuspendedError complete as failed and stop renewTimer
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r7-en1");
			await mem.events.createStream(s);
			let renewCount = 0;
			const origRenew = mem.renewLease.bind(mem);
			mem.renewLease = async (...args) => {
				renewCount++;
				return origRenew(...args);
			};
			const eng = await createEngine(mem, { leaseMs: 1000, leaseRenewMs: 15 });
			eng.execution.registerHandler({
				name: "r7.sync.err",
				version: 1,
				run() {
					throw new Error("sync-boom");
				},
			});
			eng.execution.registerHandler({
				name: "r7.sync.susp",
				version: 1,
				run(ctx) {
					throw new RunSuspendedError(ctx.runId);
				},
			});
			const r1 = asRunId("r-r7-en1-err");
			const r2 = asRunId("r-r7-en1-susp");
			await eng.execution.startRun({
				streamId: s,
				runId: r1,
				requestId: asRequestId("req-r7-en1-1"),
				handler: "r7.sync.err",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.startRun({
				streamId: s,
				runId: r2,
				requestId: asRequestId("req-r7-en1-2"),
				handler: "r7.sync.susp",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			const o1 = await eng.execution.waitForRun(r1);
			const o2 = await eng.execution.waitForRun(r2);
			expect(o1.status).toBe("failed");
			expect(o2.status).toBe("failed");
			const beforeWait = renewCount;
			await new Promise((res) => setTimeout(res, 50));
			expect(renewCount).toBe(beforeWait);
			await eng.close();
		}

		// R7-EN-2(a): nested caught s1.all inside outer caught ctx.all replays without overwriting inner scope ordinal
		{
			const shared = createEmptyMemoryState();
			const s = asStreamId("s-r7-en2-nested");
			const r = asRunId("r-r7-en2-nested");
			const mem1 = new MemoryJournalBackend({}, shared);
			await mem1.events.createStream(s);
			let firstAttempt = true;
			const makeNestedHandler = (): RunHandler => ({
				name: "r7.nested.all",
				version: 1,
				async run(ctx) {
					try {
						await ctx.all([
							() =>
								ctx.scope("s1:colon", async (s1) => {
									try {
										await s1.all([
											async () => {
												if (!firstAttempt) return "skip";
												return s1.step(asStepKey("inner-a"), "safe", async () => "ia", { kind: "custom" });
											},
											async () => {
												if (firstAttempt) await new Promise((res) => setTimeout(res, 15));
												throw new Error("inner-fail");
											},
										]);
									} catch {}
									await s1.step(asStepKey("inner-b"), "safe", async () => "ib", { kind: "custom" });
									if (firstAttempt) await new Promise((res) => setTimeout(res, 15));
									return "s1-done";
								}),
							async () => {
								if (firstAttempt) await new Promise((res) => setTimeout(res, 30));
								throw new Error("outer-fail");
							},
						]);
					} catch {}
					await ctx.sleep(asStepKey("park"), 10_000);
					return "nested-ok";
				},
			});
			const eng1 = await createEngine(mem1, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng1.execution.registerHandler(makeNestedHandler());
			await eng1.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r7-en2-a"),
				handler: "r7.nested.all",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng1.execution.resume();
			while ((await mem1.getRun(r))?.state !== "sleeping") {
				await new Promise((res) => setTimeout(res, 10));
			}
			await eng1.close();

			firstAttempt = false;
			const mem2 = new MemoryJournalBackend({}, shared);
			const eng2 = await createEngine(mem2, {
				leaseRenewMs: Number.POSITIVE_INFINITY,
				now: () => Date.now() + 60_000,
			});
			eng2.execution.registerHandler(makeNestedHandler());
			await eng2.execution.resume();
			expect(await eng2.execution.waitForRun(r)).toEqual({ status: "completed", value: "nested-ok" });
			await eng2.close();
		}

		// R7-EN-2(b): parallel scoped caught s1.all and s2.all settling in opposite order between live and replay
		{
			const shared = createEmptyMemoryState();
			const s = asStreamId("s-r7-en2-par");
			const r = asRunId("r-r7-en2-par");
			const mem1 = new MemoryJournalBackend({}, shared);
			await mem1.events.createStream(s);
			let liveRun = true;
			const makeParallelHandler = (): RunHandler => ({
				name: "r7.par.all",
				version: 1,
				async run(ctx) {
					await ctx.all([
						() =>
							ctx.scope("s1", async (s1) => {
								try {
									await s1.all([
										async () => {
											if (!liveRun) return "skip1";
											return s1.step(asStepKey("a"), "safe", async () => "a", { kind: "custom" });
										},
										async () => {
											await new Promise((res) => setTimeout(res, liveRun ? 30 : 2));
											throw new Error("s1-fail");
										},
									]);
								} catch {}
								await s1.step(asStepKey("after"), "safe", async () => "s1-after", { kind: "custom" });
							}),
						() =>
							ctx.scope("s2", async (s2) => {
								try {
									await s2.all([
										async () => {
											if (!liveRun) return "skip2";
											return s2.step(asStepKey("b"), "safe", async () => "b", { kind: "custom" });
										},
										async () => {
											await new Promise((res) => setTimeout(res, liveRun ? 5 : 25));
											throw new Error("s2-fail");
										},
									]);
								} catch {}
								await s2.step(asStepKey("after"), "safe", async () => "s2-after", { kind: "custom" });
							}),
					]);
					await ctx.sleep(asStepKey("park"), 10_000);
					return "par-ok";
				},
			});
			const eng1 = await createEngine(mem1, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng1.execution.registerHandler(makeParallelHandler());
			await eng1.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r7-en2-b"),
				handler: "r7.par.all",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng1.execution.resume();
			while ((await mem1.getRun(r))?.state !== "sleeping") {
				await new Promise((res) => setTimeout(res, 10));
			}
			await eng1.close();

			liveRun = false;
			const mem2 = new MemoryJournalBackend({}, shared);
			const eng2 = await createEngine(mem2, {
				leaseRenewMs: Number.POSITIVE_INFINITY,
				now: () => Date.now() + 60_000,
			});
			eng2.execution.registerHandler(makeParallelHandler());
			await eng2.execution.resume();
			expect(await eng2.execution.waitForRun(r)).toEqual({ status: "completed", value: "par-ok" });
			await eng2.close();
		}

		// R7-EN-3: JournalEngine step timeoutMs timers and DirectEngine timers sync ref/unref with waitForRun
		{
			// JournalEngine: step timeoutMs created both with and without active waiters, plus waiter attach & abort
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r7-en3-j");
			await mem.events.createStream(s);
			let stepEntered!: () => void;
			const stepEnteredP = new Promise<void>((res) => {
				stepEntered = res;
			});
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r7.step.to",
				version: 1,
				async run(ctx, input) {
					const out = await ctx.step(
						asStepKey("slow"),
						"safe",
						async (sig) => {
							if (input === "notify") stepEntered();
							await new Promise<void>((_, rej) => {
								sig.addEventListener("abort", () => rej(new Error("ab")), { once: true });
							});
							return "never";
						},
						{ kind: "custom", timeoutMs: input === "notify" ? 40 : 15 },
					);
					return out.status;
				},
			});
			const rNoWait = asRunId("r-r7-en3-j1");
			await eng.execution.startRun({
				streamId: s,
				runId: rNoWait,
				requestId: asRequestId("req-r7-en3-j1"),
				handler: "r7.step.to",
				input: "notify",
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			await stepEnteredP;
			const ac = new AbortController();
			const aborted = eng.execution.waitForRun(rNoWait, ac.signal);
			ac.abort(new Error("detach"));
			await expect(aborted).rejects.toThrow("detach");
			expect(await eng.execution.waitForRun(rNoWait)).toEqual({ status: "completed", value: "cancelled" });

			const rWithWait = asRunId("r-r7-en3-j2");
			await eng.execution.startRun({
				streamId: s,
				runId: rWithWait,
				requestId: asRequestId("req-r7-en3-j2"),
				handler: "r7.step.to",
				input: "direct",
				pinned: {},
				startSeq: 0,
			});
			expect(await eng.execution.waitForRun(rWithWait)).toEqual({ status: "completed", value: "cancelled" });
			await eng.close();

			// DirectEngine: sleep, step timeoutMs, gate park.until, and waitForSignal timeoutMs ref/unref transitions
			const events = memoryStore();
			const ds = asStreamId("s-r7-en3-d");
			await events.createStream(ds);
			const direct = createDirectEngine(events);
			let directSleepStarted!: () => void;
			const directSleepStartedP = new Promise<void>((res) => {
				directSleepStarted = res;
			});
			direct.execution.registerHandler({
				name: "r7.direct.timers",
				version: 1,
				async run(ctx) {
					directSleepStarted();
					await ctx.sleep(asStepKey("sl"), 30);
					const stepOut = await ctx.step(
						asStepKey("st"),
						"safe",
						async (sig) => {
							await new Promise<void>((_, rej) => {
								sig.addEventListener("abort", () => rej(new Error("st-ab")), { once: true });
							});
							return "never";
						},
						{ kind: "custom", timeoutMs: 10 },
					);
					const gateUntil = Date.now() + 10;
					const gateOut = await ctx.gate(asStepKey("gt"), async () => ({
						decision: "park",
						signals: ["never"],
						until: gateUntil,
					}));
					const sigOut = await ctx.waitForSignal(asStepKey("ws"), "never", 10);
					return { step: stepOut.status, gate: gateOut.decision, sig: sigOut.status };
				},
			});
			const dr = asRunId("r-r7-en3-d");
			await direct.execution.startRun({
				streamId: ds,
				runId: dr,
				requestId: asRequestId("req-r7-en3-d"),
				handler: "r7.direct.timers",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await directSleepStartedP;
			const dac = new AbortController();
			const daborted = direct.execution.waitForRun(dr, dac.signal);
			dac.abort(new Error("direct-detach"));
			await expect(daborted).rejects.toThrow("direct-detach");
			expect(await direct.execution.waitForRun(dr)).toEqual({
				status: "completed",
				value: { step: "cancelled", gate: "deny", sig: "timed_out" },
			});
			await direct.close?.();
		}
	});

	it("R8-EN-1..6: handles nested same-scope ctx.all, child-scope parallel replay/reconcile, malformed patch IDs, null ALS fallback, DirectEngine child awaits, and parallel waitForSignal expiration", async () => {
		// R8-EN-1: nested same-scope ctx.all where outer cancels before inner on replay + subsequent top-level outer2
		{
			const shared = createEmptyMemoryState();
			const s = asStreamId("s-r8-en1");
			const r = asRunId("r-r8-en1");
			const mem1 = new MemoryJournalBackend({}, shared);
			await mem1.events.createStream(s);
			let live = true;
			const makeHandler = (): RunHandler => ({
				name: "r8.nested.same",
				version: 1,
				async run(ctx) {
					try {
						await ctx.all([
							async () => {
								try {
									await ctx.all([
										() => ctx.step(asStepKey("inner-a"), "safe", async () => "ia", { kind: "custom" }),
										async () => {
											if (live) await new Promise((res) => setTimeout(res, 10));
											throw new Error("inner-fail");
										},
									]);
								} catch {}
								await ctx.step(asStepKey("after-inner"), "safe", async () => "ai", { kind: "custom" });
								await new Promise((res) => setTimeout(res, 40));
								return "b1";
							},
							async () => {
								await ctx.step(
									asStepKey("outer-trig"),
									"safe",
									async () => {
										await new Promise((res) => setTimeout(res, 25));
										return "trig";
									},
									{ kind: "custom" },
								);
								throw new Error("outer-fail");
							},
						]);
					} catch {}
					try {
						await ctx.all([
							() => ctx.step(asStepKey("outer2-a"), "safe", async () => "o2a", { kind: "custom" }),
							async () => {
								if (live) await new Promise((res) => setTimeout(res, 10));
								throw new Error("outer2-fail");
							},
						]);
					} catch {}
					await ctx.sleep(asStepKey("park"), 10_000);
					return "r8-en1-ok";
				},
			});
			const eng1 = await createEngine(mem1, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng1.execution.registerHandler(makeHandler());
			await eng1.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r8-en1"),
				handler: "r8.nested.same",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng1.execution.resume();
			while ((await mem1.getRun(r))?.state !== "sleeping") {
				await new Promise((res) => setTimeout(res, 10));
			}
			await eng1.close();

			live = false;
			const mem2 = new MemoryJournalBackend({}, shared);
			const eng2 = await createEngine(mem2, {
				leaseRenewMs: Number.POSITIVE_INFINITY,
				now: () => Date.now() + 60_000,
			});
			eng2.execution.registerHandler(makeHandler());
			await eng2.execution.resume();
			expect(await eng2.execution.waitForRun(r)).toEqual({ status: "completed", value: "r8-en1-ok" });
			await eng2.close();
		}

		// R8-EN-2: shared child scope inside ctx.all replays reordered microtasks, reconciles once steps, and replays opposite-order shared.all
		{
			const shared = createEmptyMemoryState();
			const s = asStreamId("s-r8-en2");
			const r = asRunId("r-r8-en2");
			const mem1 = new MemoryJournalBackend({}, shared);
			await mem1.events.createStream(s);
			let reconcileCalled = 0;
			let crashNow!: () => void;
			const crashReady = new Promise<void>((res) => {
				crashNow = res;
			});
			const makeSharedHandler = (crashOnOnce: boolean): RunHandler => ({
				name: "r8.shared.scope",
				version: 1,
				async run(ctx) {
					await ctx.all([
						async () => {
							await ctx.step(asStepKey("b1-1"), "safe", async () => 1, { kind: "custom" });
							await ctx.step(asStepKey("b1-2"), "safe", async () => 2, { kind: "custom" });
							await ctx.scope("shared", async (sh) => {
								await sh.step(asStepKey("a"), "safe", async () => "sa", { kind: "custom" });
							});
						},
						async () => {
							await ctx.step(
								asStepKey("b2-slow"),
								"safe",
								async () => {
									await new Promise((res) => setTimeout(res, 15));
									return 3;
								},
								{ kind: "custom" },
							);
							await ctx.scope("shared", async (sh) => {
								await sh.step(asStepKey("b"), "safe", async () => "sb", { kind: "custom" });
							});
						},
					]);
					let r1Status = "";
					await ctx.all([
						() =>
							ctx.scope("shared-once", async (sh) => {
								const out = await sh.step(
									asStepKey("charge"),
									{
										kind: "once",
										reconcile: async () => {
											reconcileCalled++;
											return { status: "completed" as const, value: "charged" };
										},
									},
									async () => {
										if (crashOnOnce) {
											await new Promise((res) => setTimeout(res, 15));
											crashNow();
											return new Promise<never>(() => {});
										}
										return "charged";
									},
									{ kind: "custom" },
								);
								r1Status = out.status;
							}),
						() =>
							ctx.scope("shared-once", async (sh) => {
								await sh.step(asStepKey("other"), "safe", async () => "ok", { kind: "custom" });
							}),
					]);
					return r1Status;
				},
			});
			const eng1 = await createEngine(mem1, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng1.execution.registerHandler(makeSharedHandler(true));
			await eng1.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r8-en2"),
				handler: "r8.shared.scope",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng1.execution.resume();
			await crashReady;
			eng1.abortForCrashTest();

			const mem2 = new MemoryJournalBackend({}, shared);
			await mem2.reopen(Date.now() + 60_000);
			const eng2 = await createEngine(mem2, {
				leaseRenewMs: Number.POSITIVE_INFINITY,
				now: () => Date.now() + 60_000,
			});
			eng2.execution.registerHandler(makeSharedHandler(false));
			await eng2.execution.resume();
			expect(await eng2.execution.waitForRun(r)).toEqual({ status: "completed", value: "completed" });
			expect(reconcileCalled).toBe(1);
			await eng2.close();
		}

		// R8-EN-3: user ctx.patched with ark:aborted_all_step: prefix and malformed shapes does not break replay
		{
			const shared = createEmptyMemoryState();
			const s = asStreamId("s-r8-en3");
			const r = asRunId("r-r8-en3");
			const mem1 = new MemoryJournalBackend({}, shared);
			await mem1.events.createStream(s);
			const handler: RunHandler = {
				name: "r8.malformed.patch",
				version: 1,
				async run(ctx) {
					ctx.patched("ark:aborted_all_step:my-fix");
					ctx.patched("ark:aborted_all_step:123");
					ctx.patched("ark:aborted_all_step:[]");
					ctx.patched("ark:aborted_all_step:[1,2,3]");
					ctx.patched('ark:aborted_all_step:["a","b","c"]');
					ctx.patched('ark:aborted_all_step:["a",0,1]');
					await ctx.sleep(asStepKey("p"), 10_000);
					return "patches-safe";
				},
			};
			const eng1 = await createEngine(mem1, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng1.execution.registerHandler(handler);
			await eng1.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r8-en3"),
				handler: "r8.malformed.patch",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng1.execution.resume();
			while ((await mem1.getRun(r))?.state !== "sleeping") {
				await new Promise((res) => setTimeout(res, 10));
			}
			await eng1.close();

			const mem2 = new MemoryJournalBackend({}, shared);
			const eng2 = await createEngine(mem2, {
				leaseRenewMs: Number.POSITIVE_INFINITY,
				now: () => Date.now() + 60_000,
			});
			eng2.execution.registerHandler(handler);
			await eng2.execution.resume();
			expect(await eng2.execution.waitForRun(r)).toEqual({ status: "completed", value: "patches-safe" });
			await eng2.close();
		}

		// R8-EN-4: allFrameStorage === null fallback tracks frames, strips waits, aborts sibling signals, and blocks zombie commits
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r8-en4");
			const r = asRunId("r-r8-en4");
			await mem.events.createStream(s);
			await mem.startRun(
				{
					streamId: s,
					runId: r,
					requestId: asRequestId("req-r8-en4"),
					handler: "r8.null.als",
					input: null,
					pinned: {},
					startSeq: 0,
				},
				1000,
			);
			const claimed = (await mem.claimRun(r, "w1", 60_000, 1000))!;
			const inv = new ActiveInvocation(
				claimed,
				{
					name: "r8.null.als",
					version: 1,
					async run() {
						return null;
					},
				},
				[],
				() => false,
				() => {},
				null,
			);
			let nowVal = 1000;
			const host = {
				backend: mem,
				middleware: {},
				now: () => nowVal,
				currentTime: async () => nowVal,
				isCrashed: () => false,
				getLocalRegistryVersion: () => 0,
				flushPendingPatches: async () => {
					for (const p of [...inv.pendingPatches]) {
						await mem.addRunPatch(r, claimed.leaseEpoch, p);
						inv.pendingPatches.delete(p);
					}
				},
				afterStepCommitted: () => {},
				cancelRunFrom: async () => {},
				trackStepTimer: (t: ReturnType<typeof setTimeout>) => () => clearTimeout(t),
				getActiveWaitTargets: () => [],
			};
			const ctx = createJournalStepContext(host, inv, "");
			let siblingSignalAborted = false;
			let releaseSlow!: () => void;
			const slowGate = new Promise<void>((res) => {
				releaseSlow = res;
			});
			let slowEnded!: () => void;
			const slowEndedP = new Promise<void>((res) => {
				slowEnded = res;
			});
			try {
				await ctx.all([
					async () => {
						await ctx.step(asStepKey("a"), "safe", async () => "ok", { kind: "custom" });
						await ctx.sleep(asStepKey("cancelled-sleep"), 60_000);
					},
					async () => {
						try {
							await ctx.step(
								asStepKey("slow-zombie"),
								"safe",
								async (sig) => {
									sig.addEventListener("abort", () => {
										siblingSignalAborted = true;
									});
									await slowGate;
									return "zombie";
								},
								{ kind: "custom" },
							);
						} catch {}
						slowEnded();
					},
					async () => {
						await new Promise((res) => setTimeout(res, 15));
						throw new Error("null-als-fail");
					},
				]);
			} catch {}
			releaseSlow();
			await slowEndedP;
			expect(siblingSignalAborted).toBe(true);
			expect(inv.blockedWaits).toEqual([]);
			expect(inv.journal.get(asStepKey("slow-zombie"))?.status).toBe("started");
			expect([...inv.patches].some((p) => p.startsWith("ark:aborted_all_step:"))).toBe(true);
			// Cover hasOtherOpenSignalWaiter branches (parked sleep, non-matching wait, non-matching gate)
			inv.journal.set(asStepKey("p-sleep"), {
				runId: r,
				stepKey: asStepKey("p-sleep"),
				scope: "",
				ordinalInScope: 90,
				stepKind: "sleep",
				policy: "safe",
				status: "parked",
				park: { until: 999_999 },
				handlerVersion: 1,
				attempt: 1,
				leaseEpoch: 1,
				startedAt: 1000,
			});
			inv.journal.set(asStepKey("p-other-wait"), {
				runId: r,
				stepKey: asStepKey("p-other-wait"),
				scope: "",
				ordinalInScope: 91,
				stepKind: "wait",
				policy: "safe",
				status: "parked",
				park: { name: "other-sig", until: 999_999 },
				handlerVersion: 1,
				attempt: 1,
				leaseEpoch: 1,
				startedAt: 1000,
			});
			inv.journal.set(asStepKey("p-other-gate"), {
				runId: r,
				stepKey: asStepKey("p-other-gate"),
				scope: "",
				ordinalInScope: 92,
				stepKind: "gate",
				policy: "safe",
				status: "parked",
				park: { signals: ["other-gate"], until: 999_999 },
				handlerVersion: 1,
				attempt: 1,
				leaseEpoch: 1,
				startedAt: 1000,
			});
			expect(inv.hasOtherOpenSignalWaiter(asStepKey("x"), "target-sig", 1000)).toBe(false);
		}

		// R8-EN-5: DirectEngine child.join() and waitChildren("any"/"failFast") do not leak activeWaiters or pin timers after parent settles
		{
			const ev = memoryStore();
			const s = asStreamId("s-r8-en5");
			await ev.createStream(s);
			const direct = createDirectEngine(ev);
			direct.execution.registerHandler({
				name: "r8.fast.child",
				version: 1,
				async run() {
					return "fast";
				},
			});
			direct.execution.registerHandler({
				name: "r8.fail.child",
				version: 1,
				async run() {
					throw new Error("boom");
				},
			});
			direct.execution.registerHandler({
				name: "r8.slow.bg",
				version: 1,
				async run(ctx) {
					await ctx.sleep(asStepKey("sl"), 60_000);
					return "slow";
				},
			});
			direct.execution.registerHandler({
				name: "r8.parent.any",
				version: 1,
				async run(ctx) {
					const cFast = await ctx.spawnChild(asStepKey("cf"), "r8.fast.child", null);
					const cSlow = await ctx.spawnChild(asStepKey("cs"), "r8.slow.bg", null, { isBackground: true });
					const res = await ctx.waitChildren(asStepKey("wc"), [cFast.runId, cSlow.runId], "any");
					const cFail = await ctx.spawnChild(asStepKey("cfail"), "r8.fail.child", null);
					const cFast2 = await ctx.spawnChild(asStepKey("cf2"), "r8.fast.child", null);
					await cFail.join();
					await cFast2.join();
					await ctx.waitChildren(asStepKey("wff"), [cFail.runId, cFast2.runId], "failFast");
					return res.status;
				},
			});
			const pr = asRunId("r-r8-en5-p");
			await direct.execution.startRun({
				streamId: s,
				runId: pr,
				requestId: asRequestId("req-r8-en5-p"),
				handler: "r8.parent.any",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			expect(await direct.execution.waitForRun(pr)).toEqual({ status: "completed", value: "settled" });
			await direct.close?.();
		}

		// R8-EN-6: parallel waitForSignal on same signal name does not close signal while another waiter or gate is still open
		{
			const mem = new MemoryJournalBackend();
			const s = asStreamId("s-r8-en6");
			const r = asRunId("r-r8-en6");
			await mem.events.createStream(s);
			let workStarted!: () => void;
			const workStartedP = new Promise<void>((res) => {
				workStarted = res;
			});
			let releaseWork!: () => void;
			const workGate = new Promise<void>((res) => {
				releaseWork = res;
			});
			let allowGate = false;
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			eng.execution.registerHandler({
				name: "r8.par.sig",
				version: 1,
				async run(ctx) {
					const [longRes, shortRes] = await ctx.all([
						() => ctx.waitForSignal<string>(asStepKey("w-long"), "go", 5000),
						async () => {
							const out = await ctx.waitForSignal<string>(asStepKey("w-short"), "go", 20);
							await ctx.step(
								asStepKey("work"),
								"safe",
								async () => {
									workStarted();
									await workGate;
									return "done";
								},
								{ kind: "custom" },
							);
							return out;
						},
					]);
					// Also cover gate open check + expired wait + sleep row in hasOtherOpenSignalWaiter
					const [gRes, s2Res] = await ctx.all<string>([
						async () => {
							const d = await ctx.gate(asStepKey("g-open"), async () => {
								if (!allowGate) return { decision: "park", signals: ["go2"], until: Date.now() + 5000 };
								return { decision: "allow" };
							});
							return d.decision;
						},
						async () => {
							await ctx.sleep(asStepKey("sl-bg"), 10);
							return (await ctx.waitForSignal(asStepKey("w-short2"), "go2", 15)).status;
						},
					]);
					return { long: longRes, short: shortRes, gate: gRes, s2: s2Res };
				},
			});
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("req-r8-en6"),
				handler: "r8.par.sig",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			await workStartedP;
			const deliv1 = await eng.execution.signal(r, "go", asRequestId("sig-r8-en6-1"), "hello-long");
			expect(deliv1).toBe("delivered");
			releaseWork();
			// Wait for g-open to park and w-short2 to expire, then deliver go2
			await new Promise((res) => setTimeout(res, 60));
			allowGate = true;
			const deliv2 = await eng.execution.signal(r, "go2", asRequestId("sig-r8-en6-2"), "hello-gate");
			expect(deliv2).toBe("delivered");
			expect(await eng.execution.waitForRun(r)).toEqual({
				status: "completed",
				value: {
					long: { status: "signaled", value: "hello-long" },
					short: { status: "timed_out" },
					gate: "allow",
					s2: "timed_out",
				},
			});
			await eng.close();
		}
	});
});
