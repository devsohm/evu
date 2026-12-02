import type { JsonValue } from "@evu/core/json";
import { describe, expect, it, vi } from "vitest";
import {
	DuplicateStepKeyError,
	NotAppliedError,
	PreconditionFailedError,
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createCheckpointingStreamSink,
	createDirectEngine,
	createEffectsOutbox,
	createMemoryOutboxStore,
	createMemoryStreamSink,
	directEngine,
	memoryStore,
	type CommitEffect,
	type EventStore,
	type RunOutcome,
	type StreamId,
} from "../src/index.ts";
import { indexedDbBackend } from "../src/stores/indexeddb.ts";

describe("@evu/engine directEngine step execution and ExternalEffectsOutbox", () => {
	it("covers step outcomes, effects, middleware isolation, children, signals, sleep, and cancellation", async () => {
		const store = memoryStore();
		const appendedNotified: { streamId: StreamId; count: number }[] = [];
		const engine = directEngine(store, {
			middleware: [
				{
					wrapStep: (next, _meta, signal) => next(signal),
					onRunStart() {
						throw new Error("start hook boom");
					},
					onRunEnd() {
						throw new Error("end hook boom");
					},
				},
			],
			onEventsAppended(streamId, evs) {
				appendedNotified.push({ streamId, count: evs.length });
			},
		});
		const s = asStreamId("eff-s");
		const sOther = asStreamId("eff-other");
		await store.createStream(s);
		await store.createStream(sOther);

		// Child handlers
		engine.execution.registerHandler({
			name: "child-ok",
			version: 1,
			async run(_ctx, input) {
				return input;
			},
		});
		engine.execution.registerHandler({
			name: "child-slow",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("sl"), 5_000);
				return "late";
			},
		});
		engine.execution.registerHandler({
			name: "child-fail",
			version: 1,
			async run() {
				throw new Error("child boom");
			},
		});

		// Main effects + step + context primitives handler
		engine.execution.registerHandler({
			name: "full-run",
			version: 1,
			async run(ctx) {
				expect(ctx.patched("p1")).toBe(true);
				expect(typeof (await ctx.now(asStepKey("n")))).toBe("number");
				expect(typeof (await ctx.randomSeed(asStepKey("r")))).toBe("number");
				expect(typeof (await ctx.uuid(asStepKey("u")))).toBe("string");

				// Sleep edge cases
				await expect(ctx.sleep(asStepKey("s-nan"), Number.NaN)).rejects.toThrow(RangeError);
				await expect(ctx.sleepUntil(asStepKey("su-inf"), Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
				await ctx.sleep(asStepKey("s-zero"), 0);
				await ctx.sleep(asStepKey("s-short"), 5);
				await ctx.sleepUntil(asStepKey("su-short"), Date.now() + 5);

				// Duplicate step key throws DuplicateStepKeyError
				await ctx.step(asStepKey("dup"), "safe", async () => 1, { kind: "custom" });
				await expect(ctx.step(asStepKey("dup"), "safe", async () => 2, { kind: "custom" })).rejects.toThrow(
					DuplicateStepKeyError,
				);

				// Safe timeout -> cancelled (timeout); Once timeout -> uncertain
				const safeTo = await ctx.step(
					asStepKey("safe-to"),
					"safe",
					() => new Promise<string>((_res, rej) => setTimeout(() => rej(new Error("late")), 200)),
					{ kind: "tool", timeoutMs: 10 },
				);
				expect(safeTo).toEqual({ status: "cancelled", reason: "timeout", acknowledged: true });

				const onceTo = await ctx.step(
					asStepKey("once-to"),
					{ kind: "once" },
					(sig) =>
						new Promise<string>((_res, rej) => {
							sig.addEventListener("abort", () => rej(sig.reason));
						}),
					{ kind: "tool", timeoutMs: 10 },
				);
				expect(onceTo.status).toBe("uncertain");

				// Effects: append (own + foreign + empty), snapshot (explicit & default), record.cas, inbox.deliver, inbox.withdraw, signal, child.start
				const adm1 = await engine.execution.submit({
					streamId: asStreamId("ib-s"),
					requestId: asRequestId("ib-1"),
					kind: "write",
					payload: "a",
				});
				const adm2 = await engine.execution.submit({
					streamId: asStreamId("ib-s"),
					requestId: asRequestId("ib-2"),
					kind: "write",
					payload: "b",
				});
				const ib1 = adm1.status === "admitted" ? adm1.inboxId : asInboxId("x");
				const ib2 = adm2.status === "admitted" ? adm2.inboxId : asInboxId("y");

				const effOut = await ctx.step(asStepKey("effects"), "safe", async () => "ok", {
					kind: "custom",
					commit: (): readonly CommitEffect[] => [
						{ kind: "append", streamId: s, events: [{ type: "e", payload: 1, schemaVersion: 1 }], expectedHeadSeq: 0 },
						{ kind: "append", streamId: sOther, events: [{ type: "e", payload: 2, schemaVersion: 1 }] },
						{ kind: "append", streamId: s, events: [] },
						{ kind: "snapshot", streamId: s, snapshotKind: "k", value: { v: 1 } },
						{ kind: "snapshot", streamId: asStreamId("new-snap"), snapshotKind: "k", value: { v: 0 } },
						{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: { ok: true } },
						{ kind: "inbox.deliver", ids: [ib1] },
						{ kind: "inbox.withdraw", ids: [ib2, asInboxId("missing")], reason: "test" },
						{ kind: "signal", runId: ctx.runId, name: "self-sig", requestId: asRequestId("ss-1"), payload: "hi" },
						{
							kind: "child.start",
							spec: {
								streamId: s,
								runId: asRunId("c-via-eff"),
								requestId: asRequestId("c-eff-req"),
								handler: "child-ok",
								input: "eff-child",
								pinned: {},
								startSeq: 0,
								parentRunId: ctx.runId,
							},
						},
					],
				});
				expect(effOut.status).toBe("completed");

				// Effect failure branches: CAS conflict, non-pending inbox, invalid signal throw PreconditionFailedError (matching durable engine)
				await expect(
					ctx.step(asStepKey("cas-fail"), "safe", async () => "x", {
						kind: "custom",
						commit: () => [{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: 1 }],
					}),
				).rejects.toThrow(PreconditionFailedError);

				await expect(
					ctx.step(asStepKey("ib-fail"), "safe", async () => "x", {
						kind: "custom",
						commit: () => [{ kind: "inbox.deliver", ids: [ib1] }],
					}),
				).rejects.toThrow(PreconditionFailedError);

				await expect(
					ctx.step(asStepKey("sig-fail"), "safe", async () => "x", {
						kind: "custom",
						commit: () => [{ kind: "signal", runId: ctx.runId, name: "", requestId: asRequestId("bad"), payload: 1 }],
					}),
				).rejects.toThrow(PreconditionFailedError);

				// Signal waits: finite check, pre-queued, mid-wait delivery, timeout
				await expect(ctx.waitForSignal(asStepKey("ws-nan"), "x", Number.NaN)).rejects.toThrow(RangeError);
				expect(await ctx.waitForSignal(asStepKey("ws-pre"), "self-sig")).toEqual({ status: "signaled", value: "hi" });
				expect(await ctx.waitForSignal(asStepKey("ws-to"), "none", 10)).toEqual({ status: "timed_out" });
				setTimeout(() => {
					void engine.execution.signal(ctx.runId, "late-sig", asRequestId("ls-1"), { ok: 1 });
				}, 10);
				expect(await ctx.waitForSignal(asStepKey("ws-late"), "late-sig", 500)).toEqual({
					status: "signaled",
					value: { ok: 1 },
				});

				// Nested scope + all + spawnChild + waitChildren (empty, any, failFast, allSettled, missing)
				const scopedRes = await ctx.scope("outer", (sc1) =>
					sc1.scope("inner", async (sc2) => {
						const [a, b] = await sc2.all([
							async () =>
								(await sc2.spawnChild(asStepKey("c1"), "child-ok", "a", { streamId: asStreamId("c-str") })).join(),
							async () =>
								(await sc2.spawnChild(asStepKey("c2"), "child-ok", "b", { startSeq: 0, pinned: { p: 1 } })).join(),
						]);
						return [a.status, b.status];
					}),
				);
				expect(scopedRes).toEqual(["completed", "completed"]);

				expect(await ctx.waitChildren(asStepKey("wc-empty"), [], "allSettled")).toEqual({
					status: "settled",
					ended: [],
				});
				const cFast = await ctx.spawnChild(asStepKey("cf"), "child-ok", "fast");
				const cSlow = await ctx.spawnChild(asStepKey("cs"), "child-slow", "slow");
				const anyRes = await ctx.waitChildren(asStepKey("wc-any"), [cFast.runId, cSlow.runId], "any");
				expect(anyRes.status).toBe("settled");
				await cSlow.cancel("timeout");

				const cFail = await ctx.spawnChild(asStepKey("cfail"), "child-fail", "bad");
				const cSlow2 = await ctx.spawnChild(asStepKey("cs2"), "child-slow", "slow2");
				const ffRes = await ctx.waitChildren(asStepKey("wc-ff"), [cFail.runId, cSlow2.runId], "failFast");
				expect(ffRes.status).toBe("settled");

				const cOkFf = await ctx.spawnChild(asStepKey("cok-ff"), "child-ok", "good");
				const ffOk = await ctx.waitChildren(asStepKey("wc-ff-ok"), [cOkFf.runId], "failFast");
				expect(ffOk.status).toBe("settled");

				const missRes = await ctx.waitChildren(asStepKey("wc-miss"), [asRunId("no-such-child")], "allSettled");
				expect(missRes.status).toBe("settled");

				// Leave a live foreground child + background child on exit to exercise finally child cleanup!
				await ctx.spawnChild(asStepKey("c-orphan-fg"), "child-slow", {});
				await ctx.spawnChild(asStepKey("c-orphan-bg"), "child-slow", {}, { isBackground: true });

				return "all-done";
			},
		});

		const runId = asRunId("full-1");
		const started = await engine.execution.startRun({
			streamId: s,
			runId,
			requestId: asRequestId("req-full"),
			handler: "full-run",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect(started.deduplicated).toBe(false);
		expect(
			await engine.execution.startRun({
				streamId: s,
				runId,
				requestId: asRequestId("req-full"),
				handler: "full-run",
				input: {},
				pinned: {},
				startSeq: 0,
			}),
		).toEqual({ runId, deduplicated: true });
		await expect(
			engine.execution.startRun({
				streamId: s,
				runId,
				requestId: asRequestId("req-other"),
				handler: "full-run",
				input: {},
				pinned: {},
				startSeq: 0,
			}),
		).rejects.toThrow(PreconditionFailedError);

		expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: "all-done" });
		expect(appendedNotified.length).toBeGreaterThan(0);

		// Signal edge cases
		expect(await engine.execution.signal(runId, "", asRequestId("x"), 1)).toBe("invalid");
		expect(await engine.execution.signal(asRunId("missing"), "sig", asRequestId("x"), 1)).toBe("not_found");
		expect(await engine.execution.signal(runId, "self-sig", asRequestId("ss-1"), 1)).toBe("duplicate");
		expect(await engine.execution.signal(runId, "other-name", asRequestId("ss-1"), 1)).toBe("invalid");
		expect(await engine.execution.signal(runId, "after-end", asRequestId("ae-1"), 1)).toBe("closed");

		// listInbox run & stream, inspect, getRun, resume, wake
		expect((await engine.execution.listInbox("run", runId)).length).toBeGreaterThan(0);
		expect((await engine.execution.listInbox("run", runId, "delivered")).length).toBeGreaterThan(0);
		expect(await engine.execution.listInbox("run", asRunId("no-inbox"))).toEqual([]);
		expect(await engine.execution.listInbox("stream", asStreamId("no-inbox"))).toEqual([]);
		expect((await engine.execution.inspect()).length).toBeGreaterThan(0);
		expect((await engine.execution.getRun(runId))?.state).toBe("terminal");
		await engine.execution.resume();
		expect((await engine.execution.wake()).active).toBeGreaterThanOrEqual(0);

		// waitForRun unknown & abort signals
		await expect(engine.execution.waitForRun(asRunId("nope"))).rejects.toThrow(/Unknown runId/);

		// Cancel & abort branches (pre-aborted step, mid-step abort, waitForSignal pre/mid abort, waitChildren pre/mid abort, cancelStream, waitForRun abort)
		let enteredAbortable!: () => void;
		const abortableReady = new Promise<void>((r) => {
			enteredAbortable = r;
		});
		engine.execution.registerHandler({
			name: "abort-cases",
			version: 1,
			async run(ctx) {
				const c = await ctx.spawnChild(asStepKey("c"), "child-slow", {});
				await ctx.spawnChild(asStepKey("c-bg-keep"), "child-slow", {}, { isBackground: true });
				enteredAbortable();
				const wc = await ctx.waitChildren(asStepKey("wc"), [c.runId], "allSettled");
				expect(wc.status).toBe("cancelled");
				const sPre = await ctx.step(asStepKey("s-after"), "safe", async () => 1, { kind: "custom" });
				expect(sPre.status).toBe("cancelled");
				const wPre = await ctx.waitForSignal(asStepKey("ws-after"), "x");
				expect(wPre.status).toBe("cancelled");
				const wcPre = await ctx.waitChildren(asStepKey("wc-after"), [c.runId], "allSettled");
				expect(wcPre.status).toBe("cancelled");
				return "returned-while-aborted";
			},
		});
		const rAb = asRunId("r-abort-cases");
		await engine.execution.startRun({
			streamId: asStreamId("ab-s"),
			runId: rAb,
			requestId: asRequestId("req-ab"),
			handler: "abort-cases",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await abortableReady;
		const preAborted = new AbortController();
		preAborted.abort(new Error("pre"));
		await expect(engine.execution.waitForRun(rAb, preAborted.signal)).rejects.toThrow("pre");

		const midAbort = new AbortController();
		const waitP = engine.execution.waitForRun(rAb, midAbort.signal);
		midAbort.abort(new Error("mid"));
		await expect(waitP).rejects.toThrow("mid");

		await engine.execution.cancel(rAb);
		expect(await engine.execution.waitForRun(rAb)).toEqual({ status: "cancelled", reason: "run_cancelled" });
		await engine.execution.cancel(rAb); // already terminal no-op

		// Mid-step abort, mid-waitForSignal abort, mid-sleep abort, and cancelStream with inbox withdraw + background
		engine.execution.registerHandler({
			name: "mid-abort-step",
			version: 1,
			async run(ctx) {
				const stepOut = await ctx.step(
					asStepKey("mid"),
					"safe",
					(sig) =>
						new Promise<string>((_res, rej) => {
							sig.addEventListener("abort", () => rej(sig.reason));
						}),
					{ kind: "tool" },
				);
				expect(stepOut.status).toBe("cancelled");
				throw new Error("after abort");
			},
		});
		engine.execution.registerHandler({
			name: "mid-abort-sig",
			version: 1,
			async run(ctx) {
				return (await ctx.waitForSignal(asStepKey("ms"), "never")).status;
			},
		});
		const sCancel = asStreamId("cancel-stream-s");
		const rStep = asRunId("r-mid-step");
		const rSig = asRunId("r-mid-sig");
		const rBg = asRunId("r-bg");
		await engine.execution.startRun({
			streamId: sCancel,
			runId: rStep,
			requestId: asRequestId("cs-1"),
			handler: "mid-abort-step",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await engine.execution.startRun({
			streamId: sCancel,
			runId: rSig,
			requestId: asRequestId("cs-2"),
			handler: "mid-abort-sig",
			input: {},
			pinned: {},
			startSeq: 0,
			parentRunId: rStep,
		});
		await engine.execution.startRun({
			streamId: sCancel,
			runId: rBg,
			requestId: asRequestId("cs-3"),
			handler: "child-slow",
			input: {},
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await engine.execution.submit({
			streamId: sCancel,
			requestId: asRequestId("ib-w1"),
			kind: "input",
			onAbort: "withdraw",
			payload: "drop",
		});
		await engine.execution.submit({
			streamId: sCancel,
			requestId: asRequestId("ib-k1"),
			kind: "input",
			onAbort: "keep",
			payload: "keep",
		});
		await new Promise((r) => setTimeout(r, 10));
		await engine.execution.cancelStream?.(sCancel);
		expect(await engine.execution.waitForRun(rStep)).toEqual({ status: "cancelled", reason: "conversation_aborted" });
		expect(await engine.execution.waitForRun(rSig)).toEqual({ status: "cancelled", reason: "conversation_aborted" });
		// Background run still alive until cancelled with background: true
		expect((await engine.execution.getRun(rBg))?.state).toBe("running");
		await engine.execution.cancelStream?.(sCancel, "timeout", { background: true });
		expect(await engine.execution.waitForRun(rBg)).toEqual({ status: "cancelled", reason: "timeout" });

		// Missing handler on startRun
		await expect(
			engine.execution.startRun({
				streamId: s,
				runId: asRunId("bad-h"),
				requestId: asRequestId("bh"),
				handler: "does-not-exist",
				input: {},
				pinned: {},
				startSeq: 0,
			}),
		).rejects.toThrow(/No handler registered/);

		// Handler normal failure (non-aborted)
		const rFail = asRunId("r-norm-fail");
		await engine.execution.startRun({
			streamId: s,
			runId: rFail,
			requestId: asRequestId("rf"),
			handler: "child-fail",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		expect((await engine.execution.waitForRun(rFail)).status).toBe("failed");

		// waitForRun with non-aborted signal resolving normally
		const okAc = new AbortController();
		const rOk = asRunId("r-ok-sig");
		await engine.execution.startRun({
			streamId: s,
			runId: rOk,
			requestId: asRequestId("rok"),
			handler: "child-ok",
			input: "val",
			pinned: {},
			startSeq: 0,
		});
		expect(await engine.execution.waitForRun(rOk, okAc.signal)).toEqual({ status: "completed", value: "val" });

		// waitForRun with AbortSignal that has undefined reason fallback
		const rHold = asRunId("r-hold-undef");
		await engine.execution.startRun({
			streamId: s,
			runId: rHold,
			requestId: asRequestId("rh-u"),
			handler: "child-slow",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		const fakeSig = {
			aborted: true,
			reason: undefined,
			addEventListener() {},
			removeEventListener() {},
		} as unknown as AbortSignal;
		await expect(engine.execution.waitForRun(rHold, fakeSig)).rejects.toThrow("Aborted");

		let triggerAbort!: () => void;
		const fakeSig2 = {
			aborted: false,
			reason: undefined,
			addEventListener(_ev: string, fn: () => void) {
				triggerAbort = fn;
			},
			removeEventListener() {},
		} as unknown as AbortSignal;
		const wp2 = engine.execution.waitForRun(rHold, fakeSig2);
		triggerAbort();
		await expect(wp2).rejects.toThrow("Aborted");

		await engine.close?.();
	});

	it("covers remaining directEngine branches (shared signal waiters, busy write, idle continue, follow-up options, no-callback append, cascadeBackground)", async () => {
		const store = memoryStore();
		const engine = directEngine(store); // no onEventsAppended
		const s = asStreamId("rem-s");
		await store.createStream(s);

		// cancelStream on stream with no inbox
		await engine.execution.cancelStream?.(asStreamId("empty-stream-no-inbox"));

		engine.execution.registerHandler({
			name: "child-bg",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("bg-sl"), 5_000);
				return "done";
			},
		});
		engine.execution.registerHandler({
			name: "rem-h",
			version: 1,
			async run(ctx) {
				// append without onEventsAppended + child.start with different parentRunId
				await ctx.step(asStepKey("app"), "safe", async () => "ok", {
					kind: "custom",
					commit: () => [
						{ kind: "append", streamId: s, events: [{ type: "x", payload: 1, schemaVersion: 1 }] },
						{
							kind: "child.start",
							spec: {
								streamId: asStreamId("indep-s"),
								runId: asRunId("indep-child"),
								requestId: asRequestId("indep-req"),
								handler: "child-bg",
								input: {},
								pinned: {},
								startSeq: 0,
							},
						},
					],
				});
				// Two concurrent waitForSignal & two concurrent gate parks on the SAME signal name
				let g1 = 0;
				let g2 = 0;
				const [r1, r2, gd1, gd2] = await ctx.all<unknown>([
					() => ctx.waitForSignal(asStepKey("ws1"), "shared", 20),
					() => ctx.waitForSignal(asStepKey("ws2"), "shared", 20),
					() =>
						ctx.gate(asStepKey("gt1"), async () => {
							g1++;
							return g1 === 1 ? { decision: "park", signals: ["shared"] } : { decision: "allow" };
						}),
					() =>
						ctx.gate(asStepKey("gt2"), async () => {
							g2++;
							return g2 === 1 ? { decision: "park", signals: ["shared"] } : { decision: "allow" };
						}),
				]);
				const bg = await ctx.spawnChild(asStepKey("bg"), "child-bg", {}, { isBackground: true });
				await engine.execution.cancel(ctx.runId, "timeout", { cascadeBackground: true });
				return { r1, r2, gd1, gd2, bg: bg.runId } as never;
			},
		});

		// Idle continue with startHandler (exercises kind === "continue" branch)
		const admCont = await engine.execution.submit({
			streamId: s,
			requestId: asRequestId("cont-idle"),
			kind: "continue",
			payload: {},
			startHandler: { handler: "rem-h", input: {}, pinned: {} },
		});
		expect(admCont.status).toBe("admitted");
		const runId = admCont.status === "admitted" ? admCont.runId! : asRunId("x");

		// Busy write (kind !== "input") + busy input without startHandler
		const bw = await engine.execution.submit({
			streamId: s,
			requestId: asRequestId("busy-w"),
			kind: "write",
			payload: "w",
		});
		expect(bw.status).toBe("admitted");

		// Deliver single "shared" signal so first waiter consumes and second sees empty queue!
		await new Promise((r) => setTimeout(r, 5));
		await engine.execution.signal(runId, "shared", asRequestId("sh-1"), { v: 1 });
		expect((await engine.execution.waitForRun(runId)).status).toBe("cancelled");

		// Follow-up on a stream that does NOT exist in EventStore + explicit abandonOnRestart/restartLimit/startSeq
		let relA!: () => void;
		let ranB!: () => void;
		const bDone = new Promise<void>((r) => {
			ranB = r;
		});
		let c = 0;
		engine.execution.registerHandler({
			name: "fu-opts",
			version: 1,
			async run() {
				if (++c === 1) {
					await new Promise<void>((r) => {
						relA = r;
					});
					return "a";
				}
				ranB();
				return "b";
			},
		});
		const uncreatedStream = asStreamId("no-stream-in-store");
		await engine.execution.submit({
			streamId: uncreatedStream,
			requestId: asRequestId("uo-1"),
			kind: "input",
			payload: 1,
			startHandler: { handler: "fu-opts", input: {}, pinned: {} },
		});
		await engine.execution.submit({
			streamId: uncreatedStream,
			requestId: asRequestId("uo-2"),
			kind: "input",
			payload: 2,
			startHandler: { handler: "fu-opts", input: {}, pinned: {} },
		});
		relA();
		await bDone;

		await engine.close?.();
	});

	it("applies effects idempotently across crash-before-mark and double flushReopenBarrier", async () => {
		const events = memoryStore();
		const s1 = asStreamId("outbox-1");
		const s2 = asStreamId("outbox-2");
		await events.createStream(s1);
		await events.createStream(s2);

		const engine = directEngine(events);
		engine.execution.registerHandler({
			name: "child-h",
			version: 1,
			async run() {
				return "child-ok";
			},
		});
		engine.execution.registerHandler({
			name: "sig-h",
			version: 1,
			async run(ctx) {
				return (await ctx.waitForSignal(asStepKey("w"), "go")).status;
			},
		});
		const sigRun = asRunId("outbox-sig-target");
		await engine.execution.startRun({
			streamId: s2,
			runId: sigRun,
			requestId: asRequestId("os-req"),
			handler: "sig-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});

		const inboxApplied: string[] = [];
		const appendedRanges: { streamId: StreamId; firstSeq: number; lastSeq: number }[] = [];
		const outboxStore = createMemoryOutboxStore();
		const outbox = createEffectsOutbox({
			events,
			store: outboxStore,
			execution: engine.execution,
			async applyInboxEffect(eff) {
				inboxApplied.push(`${eff.kind}:${eff.ids.join(",")}`);
			},
			onEventsAppended(streamId, range) {
				appendedRanges.push({ streamId, firstSeq: range.firstSeq, lastSeq: range.lastSeq });
			},
		});

		const runId = asRunId("ext-run-1");
		// Empty flush barrier on unseen run returns 0
		expect(await outbox.flushReopenBarrier(runId, s1)).toBe(0);
		await outboxStore.markStepApplied(runId, asStepKey("none"));

		// Step 1 recorded + applied normally
		const res1 = await outbox.recordAndApply(runId, s1, asStepKey("s1"), 1, [
			{
				kind: "append",
				streamId: s1,
				events: [{ type: "msg", payload: "hello", schemaVersion: 1 }],
				expectedHeadSeq: 0,
			},
			{ kind: "append", streamId: s1, events: [] },
			{ kind: "append", streamId: s2, events: [{ type: "msg", payload: "side", schemaVersion: 1 }] },
			{ kind: "snapshot", streamId: s1, snapshotKind: "state", value: { step: 1 } },
			{ kind: "snapshot", streamId: asStreamId("missing-snap-stream"), snapshotKind: "state", value: { step: 0 } },
			{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: { a: 1 } },
			{ kind: "inbox.deliver", ids: [asInboxId("ib-1")] },
			{ kind: "inbox.withdraw", ids: [asInboxId("ib-2")], reason: "done" },
			{ kind: "signal", runId: sigRun, name: "go", requestId: asRequestId("go-1"), payload: { ok: true } },
			{
				kind: "child.start",
				spec: {
					streamId: s2,
					runId: asRunId("ext-child-1"),
					requestId: asRequestId("ec-1"),
					handler: "child-h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
			},
		]);
		expect(res1.headSeq).toBe(1);
		expect(res1.appendRanges).toHaveLength(2);
		expect(inboxApplied).toEqual(["inbox.deliver:ib-1", "inbox.withdraw:ib-2"]);
		expect(appendedRanges).toHaveLength(2);
		expect(await engine.execution.waitForRun(sigRun)).toEqual({ status: "completed", value: "signaled" });

		// Simulate crash AFTER step effects landed in EventStore BEFORE markStepApplied!
		await outboxStore.recordCompletedStep({
			runId,
			stepKey: asStepKey("s2b"),
			ordinal: 2,
			effects: [{ kind: "append", streamId: s1, events: [{ type: "msg", payload: "b", schemaVersion: 1 }] }],
		});
		await outboxStore.recordCompletedStep({
			runId,
			stepKey: asStepKey("s2a"),
			ordinal: 2,
			effects: [{ kind: "append", streamId: s1, events: [{ type: "msg", payload: "a", schemaVersion: 1 }] }],
		});
		await outboxStore.recordCompletedStep({
			runId,
			stepKey: asStepKey("s2c"),
			ordinal: 2,
			effects: [],
		});
		// Duplicate recordCompletedStep is ignored cleanly
		await outboxStore.recordCompletedStep({
			runId,
			stepKey: asStepKey("s2a"),
			ordinal: 2,
			effects: [],
		});
		// Apply s2a once before crash (not marked applied yet)
		await outbox.applyEffects(runId, s1, asStepKey("s2a"), [
			{ kind: "append", streamId: s1, events: [{ type: "msg", payload: "a", schemaVersion: 1 }] },
		]);
		// Flush reopen barrier replays s2a (idempotent: zero duplicates!) and applies s2b + s2c!
		expect(await outbox.flushReopenBarrier(runId, s1)).toBe(3);
		expect(await outbox.flushReopenBarrier(runId, s1)).toBe(0);
		const evs = await events.read(s1);
		expect(evs.map((e) => e.payload)).toEqual(["hello", "a", "b"]);

		// Error cases & default store/no-execution outbox
		const bareOutbox = createEffectsOutbox({ events });
		const foreignRes = await bareOutbox.recordAndApply(runId, s1, asStepKey("foreign-only"), 3, [
			{ kind: "append", streamId: s2, events: [{ type: "msg", payload: "f", schemaVersion: 1 }] },
			{ kind: "snapshot", streamId: s2, snapshotKind: "s", seq: 1, value: "v" },
		]);
		expect(foreignRes.headSeq).toBe(2);
		// CAS failure throws PreconditionFailedError
		await expect(
			bareOutbox.applyEffects(runId, s1, asStepKey("bad-cas"), [
				{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: 2 },
			]),
		).rejects.toThrow(PreconditionFailedError);
		// Signal / child.start without execution throw PreconditionFailedError
		await expect(
			bareOutbox.applyEffects(runId, s1, asStepKey("no-exec-sig"), [
				{ kind: "signal", runId: sigRun, name: "x", requestId: asRequestId("x"), payload: 1 },
			]),
		).rejects.toThrow(PreconditionFailedError);
		await expect(
			bareOutbox.applyEffects(runId, s1, asStepKey("no-exec-child"), [
				{
					kind: "child.start",
					spec: {
						streamId: s1,
						runId: asRunId("c"),
						requestId: asRequestId("r"),
						handler: "h",
						input: {},
						pinned: {},
						startSeq: 0,
					},
				},
			]),
		).rejects.toThrow(PreconditionFailedError);
		// Invalid signal throws PreconditionFailedError
		await expect(
			outbox.applyEffects(runId, s1, asStepKey("inv-sig"), [
				{ kind: "signal", runId: sigRun, name: "", requestId: asRequestId("x"), payload: 1 },
			]),
		).rejects.toThrow(PreconditionFailedError);

		// Reopen barrier treats already-applied record.cas (insert, update, delete) as idempotent, while rejecting real conflicts
		const casRun = asRunId("r-cas-replay");
		const casStore = createMemoryOutboxStore();
		const casOutbox = createEffectsOutbox({ events, store: casStore });
		const casInsert: readonly CommitEffect[] = [
			{ kind: "record.cas", namespace: "replay-ns", key: "k1", expectedVersion: null, value: { v: 1 } },
		];
		await casStore.recordCompletedStep({ runId: casRun, stepKey: asStepKey("cas-1"), ordinal: 1, effects: casInsert });
		await casOutbox.applyEffects(casRun, s1, asStepKey("cas-1"), casInsert);
		expect(await casOutbox.flushReopenBarrier(casRun, s1)).toBe(1);

		const casUpdate: readonly CommitEffect[] = [
			{ kind: "record.cas", namespace: "replay-ns", key: "k1", expectedVersion: 1, value: { v: 2 } },
		];
		await casStore.recordCompletedStep({ runId: casRun, stepKey: asStepKey("cas-2"), ordinal: 2, effects: casUpdate });
		await casOutbox.applyEffects(casRun, s1, asStepKey("cas-2"), casUpdate);
		expect(await casOutbox.flushReopenBarrier(casRun, s1)).toBe(1);

		const casDelete: readonly CommitEffect[] = [
			{ kind: "record.cas", namespace: "replay-ns", key: "k1", expectedVersion: 2, value: null },
		];
		await casStore.recordCompletedStep({ runId: casRun, stepKey: asStepKey("cas-3"), ordinal: 3, effects: casDelete });
		await casOutbox.applyEffects(casRun, s1, asStepKey("cas-3"), casDelete);
		expect(await casOutbox.flushReopenBarrier(casRun, s1)).toBe(1);

		// Genuine CAS mismatch during replay still throws PreconditionFailedError
		await casStore.recordCompletedStep({
			runId: casRun,
			stepKey: asStepKey("cas-bad"),
			ordinal: 4,
			effects: [{ kind: "record.cas", namespace: "replay-ns", key: "k1", expectedVersion: 99, value: { v: 99 } }],
		});
		await expect(casOutbox.flushReopenBarrier(casRun, s1)).rejects.toThrow(PreconditionFailedError);

		await engine.close?.();
	});

	it("covers DirectEngine failFast all-completed/parent-cancel, outbox non-retryable rollback, streamSink drop fence, and IndexedDB closed-in-queue guard", async () => {
		// 1. DirectEngine: failFast all-completed + failFast parent cancel + once step throwing NotAppliedError -> failed
		const store = memoryStore();
		const s = asStreamId("s-de-reg");
		await store.createStream(s);
		const de = createDirectEngine(store);
		de.execution.registerHandler({
			name: "ok.c",
			version: 1,
			async run() {
				return "ok";
			},
		});
		de.execution.registerHandler({
			name: "slow.c",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("sl"), 5000);
				return "slow";
			},
		});
		de.execution.registerHandler({
			name: "ff.ok",
			version: 1,
			async run(ctx) {
				const errOut = await ctx.step(
					asStepKey("safe-err"),
					"safe",
					async () => {
						throw new Error("safe_boom");
					},
					{ kind: "custom" },
				);
				expect(errOut.status).toBe("failed");
				const sigPair = await ctx.all([
					() => ctx.waitForSignal(asStepKey("sig-short"), "shared-sig", 5),
					() => ctx.waitForSignal(asStepKey("sig-long"), "shared-sig", 25),
				]);
				expect(sigPair[0].status).toBe("timed_out");
				const c1 = await ctx.spawnChild(asStepKey("c1"), "ok.c", 1);
				const c2 = await ctx.spawnChild(asStepKey("c2"), "ok.c", 2);
				const w = await ctx.waitChildren(asStepKey("w"), [c1.runId, c2.runId], "failFast");
				return w.status === "settled" ? w.ended.length : -1;
			},
		});
		de.execution.registerHandler({
			name: "ff.cancel",
			version: 1,
			async run(ctx) {
				const c1 = await ctx.spawnChild(asStepKey("c1"), "slow.c", 1);
				const c2 = await ctx.spawnChild(asStepKey("c2"), "slow.c", 2);
				const w = await ctx.waitChildren(asStepKey("w"), [c1.runId, c2.runId], "failFast");
				return w.status;
			},
		});
		const rFfOk = asRunId("r-ff-ok");
		await de.execution.startRun({
			streamId: s,
			runId: rFfOk,
			requestId: asRequestId("ffok"),
			handler: "ff.ok",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		expect(await de.execution.waitForRun(rFfOk)).toEqual({ status: "completed", value: 2 });

		const rFfCancel = asRunId("r-ff-cancel");
		await de.execution.startRun({
			streamId: s,
			runId: rFfCancel,
			requestId: asRequestId("ffcan"),
			handler: "ff.cancel",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 15));
		await de.execution.cancel(rFfCancel, "run_cancelled");
		const ffCancelOut: RunOutcome = await de.execution.waitForRun(rFfCancel);
		expect(ffCancelOut.status).toBe("cancelled");
		await de.close?.();

		// 2. Outbox non-retryable PreconditionFailedError cleans up pending step so flushReopenBarrier stays unblocked
		const obEvents = memoryStore();
		await obEvents.createStream(s);
		const ob = createEffectsOutbox({ events: obEvents });
		await expect(
			ob.recordAndApply(asRunId("r-ob"), s, asStepKey("bad-cas"), 0, [
				{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: 99, value: 1 },
			]),
		).rejects.toThrow(PreconditionFailedError);
		expect(await ob.flushReopenBarrier(asRunId("r-ob"), s)).toBe(0);
		// Retryable error leaves pending step intact
		const failingEvents = {
			...obEvents,
			append: async () => {
				throw new Error("transient_network");
			},
		};
		const ob2 = createEffectsOutbox({ events: failingEvents });
		await expect(
			ob2.recordAndApply(asRunId("r-ob2"), s, asStepKey("net-fail"), 0, [
				{ kind: "append", streamId: s, events: [{ type: "e", schemaVersion: 1, payload: 1 }] },
			]),
		).rejects.toThrow("transient_network");
		expect((await ob2.store.listPendingSteps(asRunId("r-ob2"))).length).toBe(1);
		// removePendingStep on already-applied step is a no-op
		await ob2.store.markStepApplied(asRunId("r-ob2"), asStepKey("net-fail"));
		await ob2.store.removePendingStep?.(asRunId("r-ob2"), asStepKey("net-fail"));

		// 3. StreamSink drop() fences an already-queued flush
		let releaseGetStream!: () => void;
		const slowGet = new Promise<void>((r) => {
			releaseGetStream = r;
		});
		let putSnapCalls = 0;
		const fencedEvents = {
			...obEvents,
			async getStream(id: ReturnType<typeof asStreamId>) {
				await slowGet;
				return obEvents.getStream(id);
			},
			async putSnapshot(id: ReturnType<typeof asStreamId>, kind: string, seq: number, val: unknown) {
				putSnapCalls++;
				return obEvents.putSnapshot(id, kind, seq, val as never);
			},
		};
		const sink = createCheckpointingStreamSink(createMemoryStreamSink(), fencedEvents, { flushIntervalMs: 1000 });
		sink.emit(s, { type: "text_delta", text: "stale" });
		const flushP1 = sink.flush(s);
		sink.emit(s, { type: "text_delta", text: "stale2" });
		const flushP2 = sink.flush(s);
		sink.drop(s);
		releaseGetStream();
		await Promise.all([flushP1, flushP2]);
		expect(putSnapCalls).toBe(0);
		await sink.close();

		// 4. IndexedDB queued write after onversionchange rejects cleanly without mutating
		const origIdb = globalThis.indexedDB;
		let triggerVersionChange: (() => void) | undefined;
		let releaseFirstAdd!: () => void;
		const firstAddEntered = new Promise<void>((r) => {
			releaseFirstAdd = r;
		});
		let finishFirstTx!: () => void;
		const holdFirstTx = new Promise<void>((r) => {
			finishFirstTx = r;
		});
		let writeCount = 0;
		(globalThis as unknown as { indexedDB: unknown }).indexedDB = {
			open() {
				const req: Record<string, unknown> = { result: undefined, onupgradeneeded: null, onsuccess: null };
				queueMicrotask(() => {
					const db: Record<string, unknown> = {
						objectStoreNames: { contains: () => true },
						createObjectStore() {},
						onversionchange: null,
						transaction: (_st: string, mode?: string) => {
							const tx: Record<string, unknown> = {
								oncomplete: null,
								objectStore: () => ({
									getAll: () => {
										const r: Record<string, unknown> = { result: [], onsuccess: null };
										queueMicrotask(() => (r.onsuccess as (() => void) | null)?.());
										return r;
									},
									add: () => {
										writeCount++;
										if (writeCount === 1) {
											releaseFirstAdd();
											void holdFirstTx.then(() => (tx.oncomplete as (() => void) | null)?.());
										}
										return {};
									},
								}),
							};
							if (mode === "readwrite" && writeCount > 0) {
								queueMicrotask(() => (tx.oncomplete as (() => void) | null)?.());
							}
							return tx;
						},
						close() {},
					};
					triggerVersionChange = () => (db.onversionchange as (() => void) | null)?.();
					req.result = db;
					(req.onsuccess as (() => void) | null)?.();
				});
				return req;
			},
		};
		try {
			const idb = await indexedDbBackend("reg-idb");
			const p1 = idb.events.createStream(asStreamId("s-idb-1"));
			await firstAddEntered;
			const p2 = idb.events.createStream(asStreamId("s-idb-2"));
			triggerVersionChange?.();
			finishFirstTx();
			await p1;
			await expect(p2).rejects.toThrow("IndexedDbJournalBackend is closed");
		} finally {
			(globalThis as unknown as { indexedDB: unknown }).indexedDB = origIdb;
		}
	});

	it("enforces DirectEngine background isolation, runId collision guards, once reconcile/NotAppliedError, duplicate stepKeys, expired signals, snapshot seq tracking, and outbox undefined stripping", async () => {
		const store = memoryStore();
		const s = asStreamId("s-de-wave2");
		await store.createStream(s);
		const de = createDirectEngine(store);

		// EN-4 & EN-5: background completion must not evict foreground writer; submit rejects duplicate runId; queued follow-up skips colliding runId
		let releaseFg!: () => void;
		const fgHold = new Promise<void>((r) => {
			releaseFg = r;
		});
		let fgStarted!: () => void;
		const fgReady = new Promise<void>((r) => {
			fgStarted = r;
		});
		de.execution.registerHandler({
			name: "fg.hold",
			version: 1,
			async run() {
				fgStarted();
				await fgHold;
				return "fg-done";
			},
		});
		de.execution.registerHandler({
			name: "bg.fast",
			version: 1,
			async run() {
				return "bg-done";
			},
		});
		const rFg = asRunId("r-de-fg");
		const rBg = asRunId("r-de-bg");
		await de.execution.startRun({
			streamId: s,
			runId: rFg,
			requestId: asRequestId("fg1"),
			handler: "fg.hold",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		await fgReady;
		await de.execution.startRun({
			streamId: s,
			runId: rBg,
			requestId: asRequestId("bg1"),
			handler: "bg.fast",
			input: 1,
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		expect(await de.execution.waitForRun(rBg)).toEqual({ status: "completed", value: "bg-done" });
		// Stream must still be busy while fg holds writer
		expect(
			await de.execution.submit({
				streamId: s,
				requestId: asRequestId("busy-check"),
				kind: "input",
				whenBusy: "reject",
				payload: "blocked",
			}),
		).toEqual({ status: "rejected", reason: "busy" });
		// Queue a follow-up whose startHandler.runId collides with rFg
		await de.execution.submit({
			streamId: s,
			requestId: asRequestId("queued-collide"),
			kind: "input",
			whenBusy: "followUp",
			payload: "dup-follow",
			startHandler: { handler: "bg.fast", runId: rFg, input: 1, pinned: {} },
		});
		releaseFg();
		expect(await de.execution.waitForRun(rFg)).toEqual({ status: "completed", value: "fg-done" });
		await new Promise((r) => setTimeout(r, 15));
		// Idle submit with duplicate explicit runId rejects before mutating inbox
		const beforeInbox = (await de.execution.listInbox("stream", s)).length;
		await expect(
			de.execution.submit({
				streamId: s,
				requestId: asRequestId("dup-idle-runid"),
				kind: "input",
				payload: "x",
				startHandler: { handler: "bg.fast", runId: rFg, input: 1, pinned: {} },
			}),
		).rejects.toThrow(PreconditionFailedError);
		expect((await de.execution.listInbox("stream", s)).length).toBe(beforeInbox);

		// EN-6, EN-8, EN-11: DirectEngine once reconcile + NotAppliedError + snapshot seq after append + duplicate stepKey + expired signal -> closed
		de.execution.registerHandler({
			name: "de.once.suite",
			version: 1,
			async run(ctx) {
				const na = await ctx.step(
					asStepKey("once-na"),
					{ kind: "once" },
					async () => {
						throw new NotAppliedError("never happened");
					},
					{ kind: "custom" },
				);
				expect(na.status).toBe("failed");

				const recWithEffects = await ctx.step<string>(
					asStepKey("once-rec-eff"),
					{
						kind: "once",
						reconcile: async () => ({ status: "completed" as const, value: "reconciled-v" }),
					},
					async () => {
						throw new Error("ambiguous");
					},
					{
						kind: "custom",
						commit: (v) => [
							{ kind: "append", streamId: s, events: [{ type: "ev", schemaVersion: 1, payload: v }] },
							{ kind: "snapshot", streamId: s, snapshotKind: "snap_after_append", value: { v } },
						],
					},
				);
				expect(recWithEffects.status).toBe("completed");

				const recNoCommit = await ctx.step<string>(
					asStepKey("once-rec-plain"),
					{
						kind: "once",
						reconcile: async () => ({ status: "completed" as const, value: "plain-v" }),
					},
					async () => {
						throw new Error("ambiguous2");
					},
					{ kind: "custom" },
				);
				expect(recNoCommit.status).toBe("completed");

				const recNotApplied = await ctx.step<string>(
					asStepKey("once-rec-na"),
					{
						kind: "once",
						reconcile: async () => ({ status: "not_applied" as const }),
					},
					async () => {
						throw new Error("ambiguous3");
					},
					{ kind: "custom" },
				);
				expect(recNotApplied.status).toBe("failed");

				const recUncertain = await ctx.step<string>(
					asStepKey("once-rec-unc"),
					{
						kind: "once",
						reconcile: async () => ({ status: "still_uncertain" as const }),
					},
					async () => {
						throw new Error("ambiguous4");
					},
					{ kind: "custom" },
				);
				expect(recUncertain.status).toBe("uncertain");

				const recThrows = await ctx.step<string>(
					asStepKey("once-rec-throw"),
					{
						kind: "once",
						reconcile: async () => {
							throw new Error("reconcile-boom");
						},
					},
					async () => {
						throw new Error("ambiguous5");
					},
					{ kind: "custom" },
				);
				expect(recThrows.status).toBe("uncertain");

				const sigOut = await ctx.waitForSignal(asStepKey("exp-sig"), "expired-chan", 5);
				expect(sigOut.status).toBe("timed_out");
				const lateDelivery = await de.execution.signal(ctx.runId, "expired-chan", asRequestId("late-sig"), 1);
				expect(lateDelivery).toBe("closed");

				// R2-EN-5: gate parking on expired-chan then unparking via timeout removes empty signalWaiters set,
				// and active waiter on expired-chan clears expiredSignals on delivery
				let gateParks = 0;
				const g1 = await ctx.gate(asStepKey("exp-gate-timeout"), async () => {
					gateParks++;
					if (gateParks === 1) return { decision: "park", signals: ["expired-chan"], until: Date.now() + 10 };
					return { decision: "allow" };
				});
				expect(g1.decision).toBe("allow");
				expect(await de.execution.signal(ctx.runId, "expired-chan", asRequestId("still-closed"), 1)).toBe("closed");

				let g2Parks = 0;
				const g2 = await ctx.gate(asStepKey("exp-gate-deliver"), async () => {
					g2Parks++;
					if (g2Parks === 1) {
						setTimeout(() => {
							void de.execution.signal(ctx.runId, "expired-chan", asRequestId("reopen-sig"), 42);
						}, 5);
						return { decision: "park", signals: ["expired-chan"] };
					}
					return { decision: "allow" };
				});
				expect(g2.decision).toBe("allow");

				// R2-EN-4a: DirectEngine reconcile commit effect errors propagate instead of being swallowed as uncertain
				await expect(
					ctx.step<string>(
						asStepKey("once-rec-bad-eff"),
						{
							kind: "once",
							reconcile: async () => ({ status: "completed" as const, value: "v" }),
						},
						async () => {
							throw new Error("ambiguous-bad-eff");
						},
						{
							kind: "custom",
							commit: () => [{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: 1 }],
						},
					),
				).rejects.toThrow(/cannot attach record\.cas/);

				await expect(ctx.step(asStepKey("once-na"), "safe", async () => "dup", { kind: "custom" })).rejects.toThrow(
					DuplicateStepKeyError,
				);

				return "all-ok";
			},
		});
		const rOnce = asRunId("r-de-once-suite");
		await de.execution.startRun({
			streamId: s,
			runId: rOnce,
			requestId: asRequestId("ros"),
			handler: "de.once.suite",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		expect(await de.execution.waitForRun(rOnce)).toEqual({ status: "completed", value: "all-ok" });
		const snap = await store.getSnapshot(s, "snap_after_append");
		expect(snap?.seq).toBe(1);

		// R3-EN-6: DirectEngine sets completing while draining foreground children and rejects signals on completing/cancelled runs
		let releaseChildDrain!: () => void;
		const childDrainGate = new Promise<void>((r) => {
			releaseChildDrain = r;
		});
		let childEntered!: () => void;
		const childEnteredP = new Promise<void>((r) => {
			childEntered = r;
		});
		de.execution.registerHandler({
			name: "de.drain.child",
			version: 1,
			async run() {
				childEntered();
				await childDrainGate;
				return "child-done";
			},
		});
		de.execution.registerHandler({
			name: "de.drain.parent",
			version: 1,
			async run(ctx) {
				await ctx.spawnChild(asStepKey("spawn"), "de.drain.child", 1, {
					streamId: asStreamId("s-de-drain-c"),
					isBackground: false,
				});
				await childEnteredP;
				return "parent-done";
			},
		});
		await store.createStream(asStreamId("s-de-drain-p"));
		await store.createStream(asStreamId("s-de-drain-c"));
		const rDrain = asRunId("r-de-drain");
		await de.execution.startRun({
			streamId: asStreamId("s-de-drain-p"),
			runId: rDrain,
			requestId: asRequestId("rdrain"),
			handler: "de.drain.parent",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		await childEnteredP;
		await new Promise((r) => setTimeout(r, 15));
		expect((await de.execution.getRun(rDrain))?.state).toBe("completing");
		expect(await de.execution.signal(rDrain, "late", asRequestId("ds1"), 1)).toBe("closed");
		releaseChildDrain();
		await de.execution.waitForRun(rDrain);

		let releaseCancRun!: () => void;
		const cancRunGate = new Promise<void>((r) => {
			releaseCancRun = r;
		});
		let cancEntered!: () => void;
		const cancEnteredP = new Promise<void>((r) => {
			cancEntered = r;
		});
		de.execution.registerHandler({
			name: "de.canc.sig",
			version: 1,
			async run() {
				cancEntered();
				await cancRunGate;
				return "ok";
			},
		});
		const rCancDe = asRunId("r-de-canc-sig");
		await de.execution.startRun({
			streamId: asStreamId("s-de-drain-p"),
			runId: rCancDe,
			requestId: asRequestId("rcancde"),
			handler: "de.canc.sig",
			input: 1,
			pinned: {},
			startSeq: 0,
		});
		await cancEnteredP;
		await de.execution.cancel(rCancDe, "run_cancelled");
		expect(await de.execution.signal(rCancDe, "late", asRequestId("ds2"), 1)).toBe("closed");
		releaseCancRun();
		await de.execution.waitForRun(rCancDe);

		await de.close?.();

		// EN-9: outbox canonicalJson strips undefined properties identically to effects.ts
		const obEvents = memoryStore();
		await obEvents.createStream(s);
		const ob = createEffectsOutbox({ events: obEvents });
		await ob.recordAndApply(asRunId("r-undef"), s, asStepKey("u1"), 0, [
			{
				kind: "append",
				streamId: s,
				events: [{ type: "u", schemaVersion: 1, payload: { a: 1, b: undefined } as unknown as JsonValue }],
			},
		]);
		expect(await ob.flushReopenBarrier(asRunId("r-undef"), s)).toBe(0);
	});

	it("handles synchronous DirectEngine setTimer and submit rollback follow-ups", async () => {
		let now = 1000;
		const syncEngine = directEngine(memoryStore(), {
			now: () => now,
			setTimer: (cb, ms) => {
				now += ms;
				cb();
				return () => {};
			},
		});
		syncEngine.execution.registerHandler({
			name: "sync-sleep",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("s1"), 250);
				await ctx.sleepUntil(asStepKey("s2"), now + 100);
				return now;
			},
		});
		const rSync = asRunId("r-sync-sleep");
		await syncEngine.execution.startRun({
			streamId: asStreamId("s-sync-sleep"),
			runId: rSync,
			requestId: asRequestId("q-sync-sleep"),
			handler: "sync-sleep",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		expect(await syncEngine.execution.waitForRun(rSync)).toEqual({ status: "completed", value: 1350 });
		await syncEngine.close?.();

		const baseStore = memoryStore();
		let failNextGetStream = false;
		let releaseGetStream!: () => void;
		let getStreamPaused!: () => void;
		let pauseGetStream = false;
		let releaseCas!: () => void;
		let casPaused!: () => void;
		let pauseCas = false;
		const wrappedStore: EventStore = {
			...baseStore,
			async getStream(id) {
				if (pauseGetStream) {
					pauseGetStream = false;
					getStreamPaused();
					await new Promise<void>((r) => {
						releaseGetStream = r;
					});
				}
				if (failNextGetStream) {
					failNextGetStream = false;
					throw new Error("getStream boom");
				}
				return baseStore.getStream(id);
			},
			async compareAndSetRecord(ns, key, expected, value) {
				if (pauseCas) {
					pauseCas = false;
					casPaused();
					await new Promise<void>((r) => {
						releaseCas = r;
					});
				}
				return baseStore.compareAndSetRecord(ns, key, expected, value);
			},
		};
		const raceEng = directEngine(wrappedStore);
		raceEng.execution.registerHandler({
			name: "follow-up-h",
			version: 1,
			async run(_ctx, input) {
				return input;
			},
		});
		const sRace1 = asStreamId("s-race-1");
		const paused1 = new Promise<void>((r) => {
			getStreamPaused = r;
		});
		pauseGetStream = true;
		failNextGetStream = true;
		const idleP1 = raceEng.execution.submit({
			streamId: sRace1,
			requestId: asRequestId("idle-1"),
			kind: "input",
			whenBusy: "followUp",
			whenIdle: "start",
			payload: "first",
			startHandler: { handler: "follow-up-h", input: "first", pinned: {} },
		});
		await paused1;
		const busyRes1 = await raceEng.execution.submit({
			streamId: sRace1,
			requestId: asRequestId("busy-1"),
			kind: "input",
			whenBusy: "followUp",
			whenIdle: "start",
			payload: "second",
			startHandler: { handler: "follow-up-h", input: "second", pinned: {}, runId: asRunId("r-followup-1") },
		});
		expect(busyRes1.status).toBe("admitted");
		releaseGetStream();
		await expect(idleP1).rejects.toThrow("getStream boom");
		await vi.waitFor(async () => {
			expect(await raceEng.execution.getRun(asRunId("r-followup-1"))).toBeDefined();
		});
		expect(await raceEng.execution.waitForRun(asRunId("r-followup-1"))).toEqual({
			status: "completed",
			value: "second",
		});

		const sRace2 = asStreamId("s-race-2");
		const paused2 = new Promise<void>((r) => {
			getStreamPaused = r;
		});
		const casP = new Promise<void>((r) => {
			casPaused = r;
		});
		pauseGetStream = true;
		failNextGetStream = true;
		const idleP2 = raceEng.execution.submit({
			streamId: sRace2,
			requestId: asRequestId("idle-2"),
			kind: "input",
			whenBusy: "followUp",
			whenIdle: "start",
			payload: "first",
			startHandler: { handler: "follow-up-h", input: "first", pinned: {} },
		});
		await paused2;
		pauseCas = true;
		const busyP2 = raceEng.execution.submit({
			streamId: sRace2,
			requestId: asRequestId("busy-2"),
			kind: "write",
			whenBusy: "followUp",
			whenIdle: "start",
			payload: "write-only",
			record: { namespace: "sub", key: "k2", value: { ok: true } },
		});
		await casP;
		releaseGetStream();
		await expect(idleP2).rejects.toThrow("getStream boom");
		releaseCas();
		const busyRes2 = await busyP2;
		expect(busyRes2.status).toBe("admitted");
		if (busyRes2.status === "admitted") {
			expect(busyRes2.runId).toBeUndefined();
		}
		await raceEng.close?.();

		// Pass 13: scheduleTimer preserves inner chunk cancel handle on sync chunk fire and enforces one-shot fire
		let timerCalls = 0;
		let outerCancelled = false;
		let innerCancelled = false;
		let doubleFireCb: (() => void) | undefined;
		const timerEng = directEngine(memoryStore(), {
			setTimer(cb, _ms) {
				timerCalls++;
				if (timerCalls === 1) {
					cb();
					return () => {
						outerCancelled = true;
					};
				}
				if (timerCalls === 2) {
					return () => {
						innerCancelled = true;
					};
				}
				doubleFireCb = cb;
				return () => {};
			},
		});
		timerEng.execution.registerHandler({
			name: "chunked-sleep",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("long"), 2_147_483_647 + 500);
				return "done";
			},
		});
		let signalWaitRuns = 0;
		timerEng.execution.registerHandler({
			name: "double-fire-wait",
			version: 1,
			async run(ctx) {
				signalWaitRuns++;
				const out = await ctx.waitForSignal(asStepKey("w"), "sig", 100);
				return out.status;
			},
		});
		const chunkRun = await timerEng.execution.startRun({
			runId: asRunId("r-chunked-sleep"),
			streamId: asStreamId("s-chunked-sleep"),
			requestId: asRequestId("req-chunked-sleep"),
			startSeq: 0,
			handler: "chunked-sleep",
			input: null,
			pinned: {},
		});
		await timerEng.execution.cancel(chunkRun.runId, "run_cancelled");
		await timerEng.execution.waitForRun(chunkRun.runId);
		expect(outerCancelled).toBe(false);
		expect(innerCancelled).toBe(true);

		const sigRun = await timerEng.execution.startRun({
			runId: asRunId("r-double-fire"),
			streamId: asStreamId("s-double-fire"),
			requestId: asRequestId("req-double-fire"),
			startSeq: 0,
			handler: "double-fire-wait",
			input: null,
			pinned: {},
		});
		await vi.waitFor(() => expect(doubleFireCb).toBeDefined());
		doubleFireCb!();
		doubleFireCb!();
		expect(await timerEng.execution.waitForRun(sigRun.runId)).toEqual({
			status: "completed",
			value: "timed_out",
		});
		expect(signalWaitRuns).toBe(1);
		await timerEng.close?.();
	});
});
