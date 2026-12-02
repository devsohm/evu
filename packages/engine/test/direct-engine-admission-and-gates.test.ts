import { describe, expect, it } from "vitest";
import { InMemoryTelemetryContext } from "@evu/telemetry";
import {
	InvalidCommitEffectError,
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createDirectEngine,
	directEngine,
	memoryStore,
	type EventStore,
} from "../src/index.ts";

describe("@evu/engine directEngine admission, gates, and inbox lifecycle", () => {
	it("deduplicates callers that retry together after a failed record write", async () => {
		const store = memoryStore();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let writes = 0;
		const engine = createDirectEngine({
			...store,
			async compareAndSetRecord(...args) {
				if (++writes === 1) {
					entered.resolve();
					await release.promise;
					throw new Error("write failed");
				}
				return store.compareAndSetRecord(...args);
			},
		});
		const draft = {
			streamId: asStreamId("stream"),
			requestId: asRequestId("same-request"),
			kind: "write" as const,
			payload: "one submission",
			record: { namespace: "admit", key: "request", value: "one record" },
		};
		try {
			const failed = expect(engine.execution.submit(draft)).rejects.toThrow("write failed");
			await entered.promise;
			const retries = [engine.execution.submit(draft), engine.execution.submit(draft)];
			release.resolve();
			await failed;
			const [first, second] = await Promise.all(retries);
			expect(first).toMatchObject({ status: "admitted", deduplicated: false });
			expect(second).toMatchObject({ ...first, deduplicated: true });
			expect(await engine.execution.listInbox("stream", draft.streamId)).toHaveLength(1);
			expect(writes).toBe(2);
		} finally {
			release.resolve();
			await engine.close?.();
		}
	});

	it("covers gate TDZ fix, signalCursor, registry wakeup, timeout deny, and abort", async () => {
		let now = 1_000;
		const store = memoryStore({ now: () => now });
		const engine = directEngine(store, { now: () => now });
		const s = asStreamId("gate-stream");
		await engine.events.createStream(s);

		let gateCalls = 0;
		let mode: "park-sig" | "park-reg" | "park-timeout-now" | "park-timeout-later" | "park-abort" = "park-sig";
		let allowOnSecond = true;

		engine.execution.registerHandler({
			name: "gate-h",
			version: 1,
			async run(ctx) {
				if (mode === "park-sig") {
					// Wait for a signal to already be queued BEFORE gate() runs (tests TDZ & signalCursor!)
					const pre = await ctx.waitForSignal(asStepKey("wait-ready"), "start");
					expect(pre.status).toBe("signaled");
					const d = await ctx.gate(asStepKey("g1"), async () => {
						gateCalls++;
						if (gateCalls === 1) return { decision: "park", signals: ["approve"] };
						return { decision: "allow" };
					});
					return d.decision;
				}
				if (mode === "park-reg") {
					const d = await ctx.gate(asStepKey("g-reg"), async () => {
						gateCalls++;
						if (gateCalls === 1) return { decision: "park", signals: ["never"] };
						return { decision: "allow" };
					});
					return d.decision;
				}
				if (mode === "park-timeout-now") {
					const d = await ctx.gate(asStepKey("g-to-now"), async () => ({
						decision: "park",
						signals: ["never"],
						until: now,
					}));
					return `${d.decision}:${d.decision === "deny" ? d.reason : ""}`;
				}
				if (mode === "park-timeout-later") {
					const d = await ctx.gate(asStepKey("g-to-later"), async () => {
						gateCalls++;
						if (gateCalls === 1) return { decision: "park", signals: ["never"], until: now + 15 };
						return allowOnSecond ? { decision: "allow" } : { decision: "park", signals: ["never"], until: now };
					});
					return d.decision;
				}
				const d = await ctx.gate(asStepKey("g-abort"), async () => ({
					decision: "park",
					signals: ["never"],
				}));
				return `${d.decision}:${d.decision === "deny" ? d.reason : ""}`;
			},
		});

		// 1. Pre-queued signal before gate() must NOT throw ReferenceError and must NOT spin-wake gate()!
		const r1 = asRunId("r-gate-sig");
		await engine.execution.startRun({
			streamId: s,
			runId: r1,
			requestId: asRequestId("req-g1"),
			handler: "gate-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		// Queue an old "approve" signal BEFORE gate() starts, then release "start".
		expect(await engine.execution.signal(r1, "approve", asRequestId("old-app"), { old: true })).toBe("delivered");
		expect(await engine.execution.signal(r1, "start", asRequestId("go"), {})).toBe("delivered");
		await new Promise((r) => setTimeout(r, 15));
		// Gate should still be parked at gateCalls === 1 because "old-app" predates the gate's cursor!
		expect(gateCalls).toBe(1);
		// Deliver a NEW signal after gate parked -> wakes cleanly!
		expect(await engine.execution.signal(r1, "approve", asRequestId("new-app"), { ok: true })).toBe("delivered");
		expect(await engine.execution.waitForRun(r1)).toEqual({ status: "completed", value: "allow" });
		expect(gateCalls).toBe(2);

		// 2. Registry change wakes parked gate (and also test signal arriving synchronously during fn before park!)
		mode = "park-reg";
		gateCalls = 0;
		const r2 = asRunId("r-gate-reg");
		await engine.execution.startRun({
			streamId: s,
			runId: r2,
			requestId: asRequestId("req-g2"),
			handler: "gate-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 10));
		await engine.execution.notifyRegistryChanged?.();
		expect(await engine.execution.waitForRun(r2)).toEqual({ status: "completed", value: "allow" });

		// 2b. Registry change & signal arriving DURING gate fn evaluation (hits synchronous finish branches!)
		engine.execution.registerHandler({
			name: "gate-sync-wake",
			version: 1,
			async run(ctx) {
				let c = 0;
				const d1 = await ctx.gate(asStepKey("g-sync-reg"), async () => {
					c++;
					if (c === 1) {
						await engine.execution.notifyRegistryChanged?.();
						return { decision: "park", signals: ["s"] };
					}
					return { decision: "allow" };
				});
				let c2 = 0;
				const d2 = await ctx.gate(asStepKey("g-sync-sig"), async () => {
					c2++;
					if (c2 === 1) {
						await engine.execution.signal(ctx.runId, "s", asRequestId("in-fn-sig"), {});
						return { decision: "park", signals: ["s"] };
					}
					return { decision: "allow" };
				});
				return `${d1.decision}:${d2.decision}`;
			},
		});
		const rSync = asRunId("r-sync-wake");
		await engine.execution.startRun({
			streamId: s,
			runId: rSync,
			requestId: asRequestId("req-sync"),
			handler: "gate-sync-wake",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect(await engine.execution.waitForRun(rSync)).toEqual({ status: "completed", value: "allow:allow" });

		// 3. Expired until -> deny("timeout")
		mode = "park-timeout-now";
		const r3 = asRunId("r-gate-to-now");
		await engine.execution.startRun({
			streamId: s,
			runId: r3,
			requestId: asRequestId("req-g3"),
			handler: "gate-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect(await engine.execution.waitForRun(r3)).toEqual({ status: "completed", value: "deny:timeout" });

		// 4. Future until timer wakes gate
		mode = "park-timeout-later";
		gateCalls = 0;
		allowOnSecond = true;
		const r4 = asRunId("r-gate-to-later");
		await engine.execution.startRun({
			streamId: s,
			runId: r4,
			requestId: asRequestId("req-g4"),
			handler: "gate-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect(await engine.execution.waitForRun(r4)).toEqual({ status: "completed", value: "allow" });

		// 5. Abort while parked -> deny with cancelReason
		mode = "park-abort";
		const r5 = asRunId("r-gate-abort");
		await engine.execution.startRun({
			streamId: s,
			runId: r5,
			requestId: asRequestId("req-g5"),
			handler: "gate-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 10));
		await engine.execution.cancel(r5, "conversation_aborted");
		expect(await engine.execution.waitForRun(r5)).toEqual({ status: "cancelled", reason: "conversation_aborted" });

		await engine.close?.();
	});

	it("prevents idle submit race, auto-starts stranded follow-ups, and handles submit/startRun edge cases", async () => {
		const baseStore = memoryStore();
		let delayGetStream = false;
		let failGetStream = false;
		const wrappedStore: EventStore = {
			...baseStore,
			async getStream(id) {
				if (delayGetStream) await new Promise((r) => setTimeout(r, 20));
				if (failGetStream) throw new Error("getStream boom");
				return baseStore.getStream(id);
			},
		};
		const engine = createDirectEngine(wrappedStore);
		const s = asStreamId("submit-race");
		await wrappedStore.createStream(s);

		let runsStarted = 0;
		let releaseFirst!: () => void;
		const firstGate = new Promise<void>((r) => {
			releaseFirst = r;
		});
		let secondRunDone!: () => void;
		const secondDone = new Promise<void>((r) => {
			secondRunDone = r;
		});

		engine.execution.registerHandler({
			name: "turn",
			version: 1,
			async run(ctx) {
				const myNum = ++runsStarted;
				if (myNum === 1) {
					await firstGate;
					// Drain only the first inbox item, leave second pending to verify auto follow-up!
					const items = await engine.execution.listInbox("stream", ctx.streamId, "pending");
					await ctx.step(asStepKey("deliver-1"), "safe", async () => "ok", {
						kind: "inbox",
						commit: () => [{ kind: "inbox.deliver", ids: [items[0]!.id] }],
					});
					return "first";
				}
				const items = await engine.execution.listInbox("stream", ctx.streamId, "pending");
				await ctx.step(asStepKey("deliver-2"), "safe", async () => "ok", {
					kind: "inbox",
					commit: () => [{ kind: "inbox.deliver", ids: items.map((i) => i.id) }],
				});
				secondRunDone();
				return "second";
			},
		});

		// Reject whenIdle
		expect(
			await engine.execution.submit({
				streamId: s,
				requestId: asRequestId("idle-rej"),
				kind: "input",
				whenIdle: "reject",
				payload: "x",
			}),
		).toEqual({ status: "rejected", reason: "idle" });

		// Missing handler throws BEFORE creating inbox item
		await expect(
			engine.execution.submit({
				streamId: s,
				requestId: asRequestId("no-h"),
				kind: "input",
				payload: "x",
				startHandler: { handler: "missing", input: {}, pinned: {} },
			}),
		).rejects.toThrow(/No handler registered/);
		expect(await engine.execution.listInbox("stream", s)).toHaveLength(0);

		// getStream failure releases foregroundWriter reservation cleanly!
		failGetStream = true;
		await expect(
			engine.execution.submit({
				streamId: s,
				requestId: asRequestId("gs-fail"),
				kind: "input",
				payload: "x",
				startHandler: { handler: "turn", input: {}, pinned: {} },
			}),
		).rejects.toThrow("getStream boom");
		failGetStream = false;

		// Two simultaneous submits to idle stream while getStream is slow -> only ONE starts!
		delayGetStream = true;
		const [a1, a2, a3] = await Promise.all([
			engine.execution.submit({
				streamId: s,
				requestId: asRequestId("race-1"),
				kind: "input",
				whenBusy: "steer",
				onAbort: "keep",
				afterFailedRun: "continue",
				notify: { runId: asRunId("n"), name: "done" },
				payload: { n: 1 },
				startHandler: { handler: "turn", input: {}, pinned: {}, abandonOnRestart: true, restartLimit: 2 },
			}),
			engine.execution.submit({
				streamId: s,
				requestId: asRequestId("race-2"),
				kind: "input",
				whenBusy: "reject",
				payload: { n: 2 },
			}),
			engine.execution.submit({
				streamId: s,
				requestId: asRequestId("race-3"),
				kind: "input",
				whenBusy: "followUp",
				onAbort: "withdraw",
				afterFailedRun: "keep",
				notify: { runId: asRunId("n"), name: "done" },
				payload: { n: 3 },
				startHandler: { handler: "turn", input: {}, pinned: {}, abandonOnRestart: false, restartLimit: 4 },
			}),
		]);
		delayGetStream = false;

		expect(a1.status).toBe("admitted");
		expect(a2).toEqual({ status: "rejected", reason: "busy" });
		expect(a3.status).toBe("admitted");

		// Transient busy rejection NOT cached: retrying race-2 while still busy rejects, and conflict checks work on a1!
		expect(
			await engine.execution.submit({
				streamId: s,
				requestId: asRequestId("race-1"),
				kind: "input",
				payload: { n: 1 },
			}),
		).toMatchObject({ status: "admitted", deduplicated: true });
		expect(
			await engine.execution.submit({
				streamId: s,
				requestId: asRequestId("race-1"),
				kind: "write",
				payload: { n: 1 },
			}),
		).toEqual({ status: "rejected", reason: "request_id_conflict" });
		expect(
			await engine.execution.submit({
				streamId: s,
				requestId: asRequestId("race-1"),
				kind: "input",
				payload: { n: 999 },
			}),
		).toEqual({ status: "rejected", reason: "request_id_conflict" });

		// Continue while busy -> rejected; another busy steer queues onto existing streamInbox list
		expect(
			await engine.execution.submit({
				streamId: s,
				requestId: asRequestId("cont-busy"),
				kind: "continue",
				payload: {},
			}),
		).toEqual({ status: "rejected", reason: "busy" });
		const steerWhileBusy = await engine.execution.submit({
			streamId: s,
			requestId: asRequestId("steer-busy"),
			kind: "input",
			whenBusy: "steer",
			payload: { n: 4 },
		});
		expect(steerWhileBusy.status).toBe("admitted");

		// Release run 1 -> run 2 automatically starts to drain stranded pending items!
		releaseFirst();
		await secondDone;
		expect(runsStarted).toBe(2);

		// Idle write without startHandler -> admitted without runId
		const w = await engine.execution.submit({
			streamId: asStreamId("write-only"),
			requestId: asRequestId("w1"),
			kind: "write",
			payload: "note",
		});
		expect(w.status).toBe("admitted");
		if (w.status === "admitted") expect(w.runId).toBeUndefined();

		// Follow-up when handler unregistered or getStream fails or engine closed
		const s2 = asStreamId("fu-edge");
		let rel2!: () => void;
		engine.execution.registerHandler({
			name: "h-temp",
			version: 1,
			async run() {
				await new Promise<void>((r) => {
					rel2 = r;
				});
				return "done";
			},
		});
		await engine.execution.submit({
			streamId: s2,
			requestId: asRequestId("f1"),
			kind: "input",
			payload: 1,
			startHandler: { handler: "h-temp", input: {}, pinned: {} },
		});
		await engine.execution.submit({
			streamId: s2,
			requestId: asRequestId("f2"),
			kind: "input",
			payload: 2,
			startHandler: { handler: "h-temp", input: {}, pinned: {} },
		});
		engine.execution.unregisterHandler?.("h-temp");
		rel2();
		await new Promise((r) => setTimeout(r, 10));

		// Follow-up when getStream fails during follow-up launch
		let rel3!: () => void;
		engine.execution.registerHandler({
			name: "h-fail-gs",
			version: 1,
			async run() {
				await new Promise<void>((r) => {
					rel3 = r;
				});
				return "ok";
			},
		});
		const s3 = asStreamId("fu-gs-fail");
		await engine.execution.submit({
			streamId: s3,
			requestId: asRequestId("fg1"),
			kind: "input",
			payload: 1,
			startHandler: { handler: "h-fail-gs", input: {}, pinned: {}, startSeq: 0 },
		});
		await engine.execution.submit({
			streamId: s3,
			requestId: asRequestId("fg2"),
			kind: "input",
			payload: 2,
			startHandler: { handler: "h-fail-gs", input: {}, pinned: {} },
		});
		failGetStream = true;
		rel3();
		await new Promise((r) => setTimeout(r, 15));
		failGetStream = false;

		// Follow-up when engine closes while getStream is awaiting
		let rel4!: () => void;
		engine.execution.registerHandler({
			name: "h-close-gs",
			version: 1,
			async run() {
				await new Promise<void>((r) => {
					rel4 = r;
				});
				return "ok";
			},
		});
		const s4 = asStreamId("fu-close-gs");
		await engine.execution.submit({
			streamId: s4,
			requestId: asRequestId("fc1"),
			kind: "input",
			payload: 1,
			startHandler: { handler: "h-close-gs", input: {}, pinned: {}, startSeq: 0 },
		});
		await engine.execution.submit({
			streamId: s4,
			requestId: asRequestId("fc2"),
			kind: "input",
			payload: 2,
			startHandler: { handler: "h-close-gs", input: {}, pinned: {} },
		});
		delayGetStream = true;
		rel4();
		await new Promise((r) => setTimeout(r, 5));
		await engine.close?.();
	});

	it("covers direct-engine remaining branches (canonical array, closed, failed/cancelled inbox policies, telemetry, once/gate/child aborts, in-flight admit, withdrawInbox)", async () => {
		const store = memoryStore();
		const telemetry = new InMemoryTelemetryContext();
		const engine = createDirectEngine(store, { telemetry });
		const s = asStreamId("direct-final");
		await store.createStream(s);

		// Concurrent identical submit exercises inFlightAdmits + canonicalJson array branch
		engine.execution.registerHandler({
			name: "quick",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("s1"), "safe", async () => "ok", { kind: "custom" });
				return "done";
			},
		});
		const [a1, a2] = await Promise.all([
			engine.execution.submit({
				streamId: s,
				requestId: asRequestId("race-1"),
				kind: "write",
				payload: { arr: [1, 2] },
			}),
			engine.execution.submit({
				streamId: s,
				requestId: asRequestId("race-1"),
				kind: "write",
				payload: { arr: [1, 2] },
			}),
		]);
		expect(a1.status).toBe("admitted");
		expect(a2.status).toBe("admitted");

		// withdrawInbox
		if (a1.status === "admitted") {
			await engine.execution.withdrawInbox!([a1.inboxId, asInboxId("nonexistent")]);
			const items = await engine.execution.listInbox("stream", s, "withdrawn");
			expect(items.some((i) => i.id === a1.inboxId)).toBe(true);
		}

		// afterFailedRun: "withdraw" & "continue" + onAbort: "keep"
		const sFail = asStreamId("direct-fail-policy");
		await store.createStream(sFail);
		let attemptCount = 0;
		let releaseFail!: () => void;
		const failGate = new Promise<void>((r) => {
			releaseFail = r;
		});
		engine.execution.registerHandler({
			name: "fail-then-ok",
			version: 1,
			async run() {
				attemptCount++;
				if (attemptCount === 1) {
					await failGate;
					throw new Error("boom");
				}
				return "recovered";
			},
		});
		const firstFail = await engine.execution.submit({
			streamId: sFail,
			requestId: asRequestId("f1"),
			kind: "input",
			payload: "1",
			startHandler: { handler: "fail-then-ok", input: {}, pinned: {} },
		});
		const wItem = await engine.execution.submit({
			streamId: sFail,
			requestId: asRequestId("f2"),
			kind: "input",
			afterFailedRun: "withdraw",
			payload: "2",
			startHandler: { handler: "fail-then-ok", input: {}, pinned: {} },
		});
		const cItem = await engine.execution.submit({
			streamId: sFail,
			requestId: asRequestId("f3"),
			kind: "input",
			afterFailedRun: "continue",
			payload: "3",
			startHandler: { handler: "fail-then-ok", input: {}, pinned: {} },
		});
		releaseFail();
		if (firstFail.status === "admitted" && firstFail.runId) {
			await engine.execution.waitForRun(firstFail.runId);
		}
		await new Promise((r) => setTimeout(r, 30));
		expect(attemptCount).toBeGreaterThanOrEqual(2);
		expect(wItem.status).toBe("admitted");
		expect(cItem.status).toBe("admitted");

		// Step invalid timeout, InvalidCommitEffectError, policy:"once" crash & cancel_unacknowledged, gate abort during fn, spawnChild abort branches
		let onceCrashRes: unknown;
		let onceCancelRes: unknown;
		let gateAbortRes: unknown;
		let childJoinAbortRes: unknown;
		engine.execution.registerHandler({
			name: "slow-child",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("sl"), 5_000);
				return "never";
			},
		});
		let releaseOnceCancel!: () => void;
		const onceCancelStarted = new Promise<void>((r) => {
			releaseOnceCancel = r;
		});
		engine.execution.registerHandler({
			name: "direct-edges",
			version: 1,
			async run(ctx) {
				await expect(
					ctx.step(asStepKey("bad-to"), "safe", async () => 1, { kind: "custom", timeoutMs: -1 }),
				).rejects.toThrow(RangeError);
				await expect(
					ctx.step(asStepKey("bad-eff"), { kind: "once" }, async () => 1, {
						kind: "custom",
						commit: () => [{ kind: "inbox.deliver", ids: [asInboxId("x")] }],
					}),
				).rejects.toThrow(InvalidCommitEffectError);
				onceCrashRes = await ctx.step(
					asStepKey("once-crash"),
					{ kind: "once" },
					async () => {
						throw new Error("side_effect_exploded");
					},
					{ kind: "custom" },
				);
				const ch = await ctx.spawnChild(asStepKey("ch1"), "slow-child", {});
				gateAbortRes = await ctx.gate(asStepKey("g-abort"), async () => {
					void engine.execution.cancel(ctx.runId, "run_cancelled");
					await new Promise((r) => setTimeout(r, 10));
					return { decision: "allow" };
				});
				childJoinAbortRes = await ch.join();
				await expect(ctx.spawnChild(asStepKey("ch-after-abort"), "slow-child", {})).rejects.toThrow("cancelled");
				return "ok";
			},
		});
		const rEdge = asRunId("r-direct-edges");
		await engine.execution.startRun({
			streamId: asStreamId("s-de"),
			runId: rEdge,
			requestId: asRequestId("rde"),
			handler: "direct-edges",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await engine.execution.waitForRun(rEdge);
		expect(onceCrashRes).toMatchObject({ status: "uncertain", reason: "crash" });
		expect(gateAbortRes).toMatchObject({ decision: "deny", reason: "run_cancelled" });
		expect(childJoinAbortRes).toMatchObject({ status: "cancelled" });

		// once step cancelled unacknowledged
		engine.execution.registerHandler({
			name: "once-cancel",
			version: 1,
			async run(ctx) {
				onceCancelRes = await ctx.step(
					asStepKey("oc"),
					{ kind: "once" },
					async () => {
						releaseOnceCancel();
						await new Promise((r) => setTimeout(r, 30));
						throw new Error("after_abort");
					},
					{ kind: "custom" },
				);
				return "ok";
			},
		});
		const rOc = asRunId("r-once-cancel");
		await engine.execution.startRun({
			streamId: asStreamId("s-oc"),
			runId: rOc,
			requestId: asRequestId("roc"),
			handler: "once-cancel",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await onceCancelStarted;
		await engine.execution.cancel(rOc, "run_cancelled");
		await engine.execution.waitForRun(rOc);
		expect(onceCancelRes).toMatchObject({ status: "uncertain", reason: "cancel_unacknowledged" });

		// spawnChild aborted while events.getStream is in flight
		let resumeGetStream!: () => void;
		const slowStore = {
			...store,
			async getStream(id: typeof s) {
				if (id === asStreamId("s-mid-abort")) {
					await new Promise<void>((r) => {
						resumeGetStream = r;
					});
				}
				return store.getStream(id);
			},
		};
		const eng2 = createDirectEngine(slowStore);
		let midAbortErr: unknown;
		eng2.execution.registerHandler({
			name: "mid-spawn",
			version: 1,
			async run(ctx) {
				try {
					await ctx.spawnChild(asStepKey("sc"), "quick", {}, { streamId: asStreamId("s-mid-abort") });
				} catch (e) {
					midAbortErr = e;
				}
				return "ok";
			},
		});
		eng2.execution.registerHandler({
			name: "quick",
			version: 1,
			async run() {
				return 1;
			},
		});
		const rMid = asRunId("r-mid-spawn");
		await eng2.execution.startRun({
			streamId: asStreamId("s-ms"),
			runId: rMid,
			requestId: asRequestId("rms"),
			handler: "mid-spawn",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 10));
		await eng2.execution.cancel(rMid, "run_cancelled");
		resumeGetStream();
		await eng2.execution.waitForRun(rMid);
		expect(String(midAbortErr)).toContain("cancelled");

		await eng2.close?.();
		await engine.close?.();
		await expect(engine.execution.notifyRegistryChanged!()).rejects.toThrow("EvuEngine is closed");

		// ENG-A1: submit() rollback preserves original error when shouldStart=false and rolls back busy-branch record CAS errors
		let failRecordCas = false;
		const casStore = memoryStore();
		const flakyCasStore = {
			...casStore,
			async compareAndSetRecord<T extends import("@evu/core/json").JsonValue>(
				ns: string,
				key: string,
				expectedVersion: number | null,
				value: T | null,
			) {
				if (failRecordCas) throw new Error("record_cas_boom");
				return casStore.compareAndSetRecord(ns, key, expectedVersion, value);
			},
		};
		const engCas = createDirectEngine(flakyCasStore);
		const sCasIdle = asStreamId("s-cas-idle");
		await flakyCasStore.createStream(sCasIdle);
		failRecordCas = true;
		await expect(
			engCas.execution.submit({
				streamId: sCasIdle,
				requestId: asRequestId("cas-idle-1"),
				kind: "write",
				payload: "w",
				record: { namespace: "sub", key: "k-idle", value: 1 },
			}),
		).rejects.toThrow("record_cas_boom");
		expect(await engCas.execution.listInbox("stream", sCasIdle)).toEqual([]);

		failRecordCas = false;
		let releaseBusy!: () => void;
		const busyGate = new Promise<void>((r) => {
			releaseBusy = r;
		});
		engCas.execution.registerHandler({
			name: "hold-busy",
			version: 1,
			async run() {
				await busyGate;
				return "ok";
			},
		});
		const sCasBusy = asStreamId("s-cas-busy");
		await flakyCasStore.createStream(sCasBusy);
		const firstAdmit = await engCas.execution.submit({
			streamId: sCasBusy,
			requestId: asRequestId("cas-busy-1"),
			kind: "input",
			payload: "first",
			startHandler: { handler: "hold-busy", input: {}, pinned: {} },
		});
		expect(firstAdmit.status).toBe("admitted");
		failRecordCas = true;
		await expect(
			engCas.execution.submit({
				streamId: sCasBusy,
				requestId: asRequestId("cas-busy-2"),
				kind: "input",
				payload: "second",
				startHandler: { handler: "hold-busy", input: {}, pinned: {} },
				record: { namespace: "sub", key: "k-busy", value: 2 },
			}),
		).rejects.toThrow("record_cas_boom");
		expect((await engCas.execution.listInbox("stream", sCasBusy)).map((i) => i.requestId)).toEqual([
			asRequestId("cas-busy-1"),
		]);
		releaseBusy();
		if (firstAdmit.status === "admitted" && firstAdmit.runId) {
			await engCas.execution.waitForRun(firstAdmit.runId);
		}

		// ENG-15: busy-path concurrent duplicate submits deduplicate via inFlightAdmits and schedule follow-up if active run finishes mid-CAS
		failRecordCas = false;
		let casCalls = 0;
		let releaseCas!: () => void;
		let casGate: Promise<void> | undefined;
		const origCas = flakyCasStore.compareAndSetRecord.bind(flakyCasStore);
		flakyCasStore.compareAndSetRecord = async (...args) => {
			casCalls++;
			if (casGate) await casGate;
			return origCas(...args);
		};

		let releaseBusy2!: () => void;
		const busyGate2 = new Promise<void>((r) => {
			releaseBusy2 = r;
		});
		let runCount = 0;
		engCas.execution.registerHandler({
			name: "hold-busy-2",
			version: 1,
			async run() {
				runCount++;
				if (runCount === 1) await busyGate2;
				return `run-${runCount}`;
			},
		});
		const sRace = asStreamId("s-cas-busy-race");
		await flakyCasStore.createStream(sRace);
		const initial = await engCas.execution.submit({
			streamId: sRace,
			requestId: asRequestId("race-init"),
			kind: "input",
			payload: "init",
			startHandler: { handler: "hold-busy-2", input: {}, pinned: {} },
		});
		expect(initial.status).toBe("admitted");

		casCalls = 0;
		casGate = new Promise<void>((r) => {
			releaseCas = r;
		});
		const pDup1 = engCas.execution.submit({
			streamId: sRace,
			requestId: asRequestId("race-dup"),
			kind: "input",
			whenBusy: "followUp",
			payload: "dup",
			startHandler: { handler: "hold-busy-2", input: {}, pinned: {} },
			record: { namespace: "sub", key: "k-busy-dup", value: 10 },
		});
		const pDup2 = engCas.execution.submit({
			streamId: sRace,
			requestId: asRequestId("race-dup"),
			kind: "input",
			whenBusy: "followUp",
			payload: "dup",
			startHandler: { handler: "hold-busy-2", input: {}, pinned: {} },
			record: { namespace: "sub", key: "k-busy-dup", value: 10 },
		});
		releaseBusy2();
		if (initial.status === "admitted" && initial.runId) {
			await engCas.execution.waitForRun(initial.runId);
		}
		releaseCas();
		casGate = undefined;
		const [dupRes1, dupRes2] = await Promise.all([pDup1, pDup2]);
		expect(casCalls).toBe(1);
		expect(dupRes1.status).toBe("admitted");
		expect(dupRes2).toMatchObject({ status: "admitted", deduplicated: true });

		// Busy submit without startHandler when active run finishes mid-CAS falls back to activeRunId
		let releaseBusy3!: () => void;
		const busyGate3 = new Promise<void>((r) => {
			releaseBusy3 = r;
		});
		engCas.execution.registerHandler({
			name: "hold-busy-3",
			version: 1,
			async run() {
				await busyGate3;
				return "done-3";
			},
		});
		const sRace2 = asStreamId("s-cas-busy-no-followup");
		await flakyCasStore.createStream(sRace2);
		const init3 = await engCas.execution.submit({
			streamId: sRace2,
			requestId: asRequestId("race-init-3"),
			kind: "input",
			payload: "init-3",
			startHandler: { handler: "hold-busy-3", input: {}, pinned: {} },
		});
		expect(init3.status).toBe("admitted");
		casGate = new Promise<void>((r) => {
			releaseCas = r;
		});
		const pWrite = engCas.execution.submit({
			streamId: sRace2,
			requestId: asRequestId("race-write-3"),
			kind: "write",
			whenBusy: "followUp",
			payload: "w3",
			record: { namespace: "sub", key: "k-busy-write-3", value: 11 },
		});
		releaseBusy3();
		if (init3.status === "admitted" && init3.runId) {
			await engCas.execution.waitForRun(init3.runId);
		}
		releaseCas();
		casGate = undefined;
		const writeRes = await pWrite;
		expect(writeRes).toMatchObject({
			status: "admitted",
			runId: init3.status === "admitted" ? init3.runId : undefined,
			deduplicated: false,
		});
		if (dupRes1.status === "admitted" && dupRes1.runId) {
			const followOutcome = await engCas.execution.waitForRun(dupRes1.runId);
			expect(followOutcome).toEqual({ status: "completed", value: "run-2" });
		}
		expect(runCount).toBe(2);
		await engCas.close?.();
	});
});
