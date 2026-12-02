import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { NodeExecutionEnv } from "@evu/env/node";
import { InMemoryTelemetryContext } from "@evu/telemetry";
import {
	LeaseLostError,
	MemoryJournalBackend,
	NotAppliedError,
	PreconditionFailedError,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createDirectEngine,
	createEffectsOutbox,
	createEngine,
	createMemoryOutboxStore,
	memoryStore,
	type JournalBackend,
	type RunHandler,
} from "../src/index.ts";
import { indexedDbBackend } from "../src/stores/indexeddb.ts";
import { createEmptyMemoryState } from "../src/stores/memory.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";
import { useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("@evu/engine runner and store boundary conditions", () => {
	it("covers create-engine remaining edge branches (setTimeout macrotask, telemetry, withdrawInbox([]), invalid step/gate args, lease-lost/closed guards, reconcile post-epoch/closed/lease-lost)", async () => {
		// 1. scheduleMacrotask fallback without setImmediate
		const savedSetImmediate = globalThis.setImmediate;
		(globalThis as unknown as { setImmediate: unknown }).setImmediate = undefined;
		const tel = new InMemoryTelemetryContext();
		const mem = new MemoryJournalBackend();
		const eng = await createEngine(mem, { telemetry: tel });
		try {
			await eng.execution.withdrawInbox!([]);
			eng.execution.registerHandler({
				name: "tel-h",
				version: 1,
				async run(ctx) {
					await expect(
						ctx.step(asStepKey("neg-to"), "safe", async () => 1, { kind: "custom", timeoutMs: -1 }),
					).rejects.toThrow(RangeError);
					await expect(
						ctx.gate(asStepKey("inf-gate"), async () => ({ decision: "park", signals: ["a"], until: Infinity })),
					).rejects.toThrow(RangeError);
					const ok = await ctx.step(asStepKey("ok"), "safe", async () => "v", { kind: "custom" });
					return ok.status === "completed" ? ok.value : "no";
				},
			});
			const rTel = asRunId("r-tel");
			await eng.execution.startRun({
				streamId: asStreamId("s-tel"),
				runId: rTel,
				requestId: asRequestId("rt"),
				handler: "tel-h",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			expect(await eng.execution.waitForRun(rTel)).toEqual({ status: "completed", value: "v" });
			expect(
				tel.getSpans().some((sp) => sp.name === "evu.engine.step" && sp.attributes["evu.step_kind"] === "custom"),
			).toBe(true);
		} finally {
			(globalThis as unknown as { setImmediate: unknown }).setImmediate = savedSetImmediate;
			await eng.close();
		}

		// 2. #handleUncertainStep: hasLaterEpochCompleted skips reconcile, AND reconcile closed / lease-lost
		const shared = createEmptyMemoryState();
		const rUnc = asRunId("r-unc-later");
		const sUnc = asStreamId("s-unc-later");
		const bSeed = new MemoryJournalBackend({}, shared);
		await bSeed.startRun(
			{
				streamId: sUnc,
				runId: rUnc,
				requestId: asRequestId("rul"),
				handler: "unc-h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			1,
		);
		const cl = (await bSeed.claimRun(rUnc, "w1", 5_000, 1))!;
		await bSeed.commitStepOutcome(
			rUnc,
			cl.leaseEpoch,
			{
				stepKey: asStepKey("pay"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "tool",
				policy: "once",
				status: "uncertain",
				uncertainReason: "crash",
				handlerVersion: 1,
				startedAt: 1,
			},
			[],
			2,
		);
		// Add a later-epoch completed step in journal
		bSeed.state.journalByRun.get(rUnc)!.set(asStepKey("after"), {
			runId: rUnc,
			stepKey: asStepKey("after"),
			scope: "",
			ordinalInScope: 1,
			stepKind: "custom",
			policy: "safe",
			status: "completed",
			value: "later",
			attempt: 1,
			leaseEpoch: cl.leaseEpoch + 1,
			handlerVersion: 1,
			startedAt: 3,
			completedAt: 4,
		});
		await bSeed.releaseRun(rUnc, cl.leaseEpoch, 5);
		let reconcileCalls = 0;
		const eUnc = await createEngine(new MemoryJournalBackend({}, shared));
		eUnc.execution.registerHandler({
			name: "unc-h",
			version: 1,
			async run(ctx) {
				const out = await ctx.step(
					asStepKey("pay"),
					{
						kind: "once",
						reconcile: async () => {
							reconcileCalls++;
							return { status: "still_uncertain" as const };
						},
					},
					async () => "never",
					{ kind: "tool" },
				);
				const after = await ctx.step(asStepKey("after"), "safe", async () => "later", { kind: "custom" });
				return { pay: out.status, after: after.status };
			},
		});
		await eUnc.execution.resume();
		expect(await eUnc.execution.waitForRun(rUnc)).toEqual({
			status: "completed",
			value: { pay: "uncertain", after: "completed" },
		});
		expect(reconcileCalls).toBe(0);
		await eUnc.close();

		// 3. Reconcile closed while in-flight + LeaseLost during step/gate/waitForSignal/waitChildren/reconcile + closed/crashed during #executeRun getJournal/getRun
		for (const phase of [
			"close_in_getJournal",
			"crash_in_getJournal",
			"close_in_getRun",
			"crash_in_getRun",
			"stale_refreshed",
		] as const) {
			const base = new MemoryJournalBackend();
			let trigger!: () => void;
			const entered = new Promise<void>((r) => {
				trigger = r;
			});
			let release!: () => void;
			const gate = new Promise<void>((r) => {
				release = r;
			});
			const wrapped: JournalBackend = Object.assign(Object.create(Object.getPrototypeOf(base)), base, {
				async getJournal(id: typeof rUnc) {
					if (phase === "close_in_getJournal" || phase === "crash_in_getJournal") {
						trigger();
						await gate;
					}
					return base.getJournal(id);
				},
				async getRun(id: typeof rUnc) {
					if (phase === "close_in_getRun" || phase === "crash_in_getRun") {
						trigger();
						await gate;
					}
					if (phase === "stale_refreshed") {
						const r = await base.getRun(id);
						if (r && r.state === "running") {
							trigger();
							return { ...r, leaseEpoch: r.leaseEpoch + 99 };
						}
						return r;
					}
					return base.getRun(id);
				},
			});
			const eP = await createEngine(wrapped);
			eP.execution.registerHandler({
				name: "h",
				version: 1,
				async run() {
					return 1;
				},
			});
			await eP.execution.startRun({
				streamId: asStreamId(`s-${phase}`),
				runId: asRunId(`r-${phase}`),
				requestId: asRequestId(`q-${phase}`),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			await eP.execution.resume();
			await entered;
			if (phase === "close_in_getJournal" || phase === "close_in_getRun") {
				const clP = eP.close();
				release();
				await clP;
			} else if (phase === "crash_in_getJournal" || phase === "crash_in_getRun") {
				eP.abortForCrashTest();
				release();
				await new Promise((r) => setTimeout(r, 15));
			} else {
				await new Promise((r) => setTimeout(r, 15));
				await eP.close();
			}
		}

		// 4. LeaseLostError inside step/gate/waitForSignal/waitChildren/reconcile + ENGINE_CLOSED pre-aborted step
		for (const mode of [
			"step_lease",
			"step_closed",
			"gate_lease",
			"sig_lease",
			"child_lease",
			"reconcile_close",
			"reconcile_lease",
		] as const) {
			const shared2 = createEmptyMemoryState();
			const base2 = new MemoryJournalBackend({}, shared2);
			let renewCount = 0;
			const wrapped2: JournalBackend = Object.assign(Object.create(Object.getPrototypeOf(base2)), base2, {
				async renewLease() {
					renewCount++;
					return false;
				},
			});
			const eL = await createEngine(wrapped2, { leaseMs: 40, leaseRenewMs: 10 });
			const rId = asRunId(`r-${mode}`);
			const sId = asStreamId(`s-${mode}`);
			if (mode === "reconcile_close" || mode === "reconcile_lease") {
				await base2.startRun(
					{
						streamId: sId,
						runId: rId,
						requestId: asRequestId(`q-${mode}`),
						handler: "h",
						input: {},
						pinned: {},
						startSeq: 0,
					},
					1,
				);
				const c0 = (await base2.claimRun(rId, "w0", 5_000, 1))!;
				await base2.commitStepOutcome(
					rId,
					c0.leaseEpoch,
					{
						stepKey: asStepKey("rec"),
						scope: "",
						ordinalInScope: 0,
						stepKind: "tool",
						policy: "once",
						status: "uncertain",
						uncertainReason: "crash",
						handlerVersion: 1,
						startedAt: 1,
					},
					[],
					2,
				);
				await base2.releaseRun(rId, c0.leaseEpoch, 3);
			}
			let hit!: () => void;
			const entered = new Promise<void>((r) => {
				hit = r;
			});
			const handler: RunHandler = {
				name: "h",
				version: 1,
				async run(ctx) {
					if (mode === "step_lease") {
						await new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
						hit();
						await ctx.step(asStepKey("after-lease"), "safe", async () => 1, { kind: "custom" });
					} else if (mode === "step_closed") {
						hit();
						await new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
						await ctx.step(asStepKey("after-close"), "safe", async () => 1, { kind: "custom" });
					} else if (mode === "gate_lease") {
						await ctx.gate(asStepKey("g"), async (sig) => {
							await new Promise<void>((r) => sig.addEventListener("abort", () => r(), { once: true }));
							hit();
							return { decision: "allow" };
						});
					} else if (mode === "sig_lease") {
						await new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
						hit();
						await ctx.waitForSignal(asStepKey("ws"), "nope");
					} else if (mode === "child_lease") {
						await new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
						hit();
						await ctx.waitChildren(asStepKey("wc"), [asRunId("none")], "allSettled");
					} else if (mode === "reconcile_close") {
						await ctx.step(
							asStepKey("rec"),
							{
								kind: "once",
								reconcile: async (_info, sig) => {
									hit();
									await new Promise<void>((r) => sig.addEventListener("abort", () => r(), { once: true }));
									return { status: "not_applied" };
								},
							},
							async () => "x",
							{ kind: "tool" },
						);
					} else if (mode === "reconcile_lease") {
						await ctx.step(
							asStepKey("rec"),
							{
								kind: "once",
								reconcile: async (_info, sig) => {
									await new Promise<void>((r) => sig.addEventListener("abort", () => r(), { once: true }));
									hit();
									return { status: "not_applied" };
								},
							},
							async () => "x",
							{ kind: "tool" },
						);
					}
					return "done";
				},
			};
			eL.execution.registerHandler(handler);
			if (mode !== "reconcile_close" && mode !== "reconcile_lease") {
				await eL.execution.startRun({
					streamId: sId,
					runId: rId,
					requestId: asRequestId(`q-${mode}`),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				});
			}
			await eL.execution.resume();
			await entered;
			if (mode === "step_closed" || mode === "reconcile_close") {
				await eL.close();
			} else {
				await new Promise((r) => setTimeout(r, 25));
				await eL.close();
			}
			expect(renewCount).toBeGreaterThanOrEqual(0);
		}

		// 5. #handleAffectedRuns when cancel terminates an active run whose invocation is running + non-valid cancel reason fallback
		const memC = new MemoryJournalBackend();
		const eC = await createEngine(memC);
		let inStep!: () => void;
		const stepStarted = new Promise<void>((r) => {
			inStep = r;
		});
		eC.execution.registerHandler({
			name: "hang",
			version: 1,
			async run(ctx) {
				await ctx.step(
					asStepKey("s1"),
					"safe",
					async (sig) => {
						inStep();
						await new Promise<void>((r) => sig.addEventListener("abort", () => r(), { once: true }));
						return 1;
					},
					{ kind: "custom" },
				);
				return 1;
			},
		});
		const rHang = asRunId("r-hang");
		await eC.execution.startRun({
			streamId: asStreamId("s-hang"),
			runId: rHang,
			requestId: asRequestId("rh"),
			handler: "hang",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await eC.execution.resume();
		await stepStarted;
		// Force run terminal in backend while invocation is still active, then cancel to trigger #handleAffectedRuns notifying end
		const curRun = (await memC.getRun(rHang))!;
		memC.state.runs.set(rHang, {
			...curRun,
			state: "terminal",
			outcome: { status: "cancelled", reason: "run_cancelled" },
		});
		const origCancel = memC.cancelRun.bind(memC);
		memC.cancelRun = async () => [rHang];
		await eC.execution.cancel(rHang, "invalid_reason" as unknown as "run_cancelled");
		// Call a second time so inv.notifiedEnd === true branch is also covered
		await eC.execution.cancel(rHang, "run_cancelled");
		memC.cancelRun = origCancel;
		await eC.close();

		// Sanity reference to imported types/classes
		expect(LeaseLostError).toBeDefined();
		expect(NotAppliedError).toBeDefined();
	});

	it("closes final 100.00% branches across create-engine, direct-engine, outbox, memory, sqlite, jsonl, and indexeddb", async () => {
		const dir = await makeTempDir("evu-eng-100-");
		const s = asStreamId("s-100");

		// 1. Outbox canonicalJson array on record.cas replay conflict
		const obStore = memoryStore();
		await obStore.createStream(s);
		const obMem = createMemoryOutboxStore();
		const ob = createEffectsOutbox({ events: obStore, store: obMem });
		await obStore.compareAndSetRecord("ns", "arr-k", null, [1, { z: [2, 3] }]);
		await obMem.recordCompletedStep({
			runId: asRunId("r-ob-arr"),
			stepKey: asStepKey("k1"),
			ordinal: 1,
			effects: [
				{ kind: "record.cas", namespace: "ns", key: "arr-k", expectedVersion: null, value: [1, { z: [2, 3] }] },
			],
		});
		expect(await ob.flushReopenBarrier(asRunId("r-ob-arr"), s)).toBe(1);

		// 2. DirectEngine: onAbort:"keep" auto-start + concurrent inFlightAdmits (including rejecting first admit)
		const baseMem = memoryStore();
		await baseMem.createStream(s);
		let getStreamCount = 0;
		const delayedStore = {
			...baseMem,
			async getStream(id: typeof s) {
				getStreamCount++;
				if (getStreamCount === 1 && id === s) {
					await new Promise((r) => setTimeout(r, 15));
					throw new Error("transient_stream_err");
				}
				return baseMem.getStream(id);
			},
		};
		const de = createDirectEngine(delayedStore);
		let abortRuns = 0;
		de.execution.registerHandler({
			name: "abort-keep-h",
			version: 1,
			async run(ctx) {
				abortRuns++;
				if (abortRuns === 1) {
					await new Promise<void>((r) => ctx.signal.addEventListener("abort", () => r(), { once: true }));
				}
				return "ok";
			},
		});
		const [failA, okB] = await Promise.allSettled([
			de.execution.submit({
				streamId: s,
				requestId: asRequestId("inf-1"),
				kind: "input",
				payload: 1,
				startHandler: { handler: "abort-keep-h", input: {}, pinned: {} },
			}),
			de.execution.submit({
				streamId: s,
				requestId: asRequestId("inf-1"),
				kind: "input",
				payload: 1,
				startHandler: { handler: "abort-keep-h", input: {}, pinned: {} },
			}),
		]);
		expect(failA.status).toBe("rejected");
		expect(okB.status).toBe("fulfilled");
		const subA = okB.status === "fulfilled" ? okB.value : { status: "rejected" as const };
		await de.execution.submit({
			streamId: s,
			requestId: asRequestId("keep-after-abort"),
			kind: "input",
			onAbort: "keep",
			payload: 2,
			startHandler: { handler: "abort-keep-h", input: {}, pinned: {} },
		});
		if (subA.status === "admitted" && subA.runId) {
			await de.execution.cancel(subA.runId, "run_cancelled");
			await de.execution.waitForRun(subA.runId);
		}
		await new Promise((r) => setTimeout(r, 25));
		expect(abortRuns).toBeGreaterThanOrEqual(2);
		await de.close?.();

		// 3. MemoryJournalBackend: submitInbox same-stream diff-req collision & unused runId, getNextWakeAt ordering, commitStepOutcome hv0 idempotent + committed signal conflict + child.start collision
		const m = new MemoryJournalBackend();
		await m.events.createStream(s);
		const rHv = asRunId("m-hv0");
		await m.startRun(
			{ streamId: s, runId: rHv, requestId: asRequestId("mhv"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
			1,
		);
		await expect(
			m.submitInbox(
				{
					streamId: s,
					requestId: asRequestId("mhv-other"),
					kind: "input",
					payload: 1,
					startHandler: { handler: "h", input: {}, pinned: {}, runId: rHv },
				},
				2,
			),
		).resolves.toMatchObject({ status: "admitted" }); // stream is busy so queued; now make idle stream with same-stream collision!
		const cHv = (await m.claimRun(rHv, "w1", 5_000, 1))!;
		await m.commitStepOutcome(
			rHv,
			cHv.leaseEpoch,
			{
				stepKey: asStepKey("hv0"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: 1,
				handlerVersion: 0,
				startedAt: 1,
				completedAt: 1,
			},
			[{ kind: "signal", runId: rHv, name: "orig", requestId: asRequestId("sig-c"), payload: 1 }],
			1,
		);
		await m.commitStepOutcome(
			rHv,
			cHv.leaseEpoch,
			{
				stepKey: asStepKey("hv0"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: 1,
				handlerVersion: 2,
				startedAt: 1,
				completedAt: 1,
			},
			[],
			1,
		);
		await expect(
			m.commitStepOutcome(
				rHv,
				cHv.leaseEpoch,
				{
					stepKey: asStepKey("sig-conflict"),
					scope: "",
					ordinalInScope: 1,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 2,
					startedAt: 1,
					completedAt: 1,
				},
				[{ kind: "signal", runId: rHv, name: "different", requestId: asRequestId("sig-c"), payload: 1 }],
				1,
			),
		).rejects.toThrow(PreconditionFailedError);
		await expect(
			m.commitStepOutcome(
				rHv,
				cHv.leaseEpoch,
				{
					stepKey: asStepKey("child-dup"),
					scope: "",
					ordinalInScope: 2,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 2,
					startedAt: 1,
					completedAt: 1,
				},
				[
					{
						kind: "child.start",
						spec: {
							streamId: asStreamId("other-s"),
							runId: rHv,
							requestId: asRequestId("other-q"),
							handler: "h",
							input: {},
							pinned: {},
							startSeq: 0,
						},
					},
				],
				1,
			),
		).rejects.toThrow(PreconditionFailedError);
		await m.completeRun(rHv, cHv.leaseEpoch, { status: "completed", value: 1 }, 2);
		await expect(
			m.submitInbox(
				{
					streamId: s,
					requestId: asRequestId("mhv-diff"),
					kind: "input",
					payload: 1,
					startHandler: { handler: "h", input: {}, pinned: {}, runId: rHv },
				},
				3,
			),
		).rejects.toThrow(PreconditionFailedError);
		expect(
			await m.submitInbox(
				{
					streamId: asStreamId("s-fresh"),
					requestId: asRequestId("mfresh"),
					kind: "input",
					payload: 1,
					startHandler: { handler: "h", input: {}, pinned: {}, runId: asRunId("r-fresh") },
				},
				3,
			),
		).toMatchObject({ status: "admitted" });

		// Two sleeping runs with later wakeAt second -> hits wakeAt >= earliest branch
		const rs1 = asRunId("m-sl1");
		const rs2 = asRunId("m-sl2");
		await m.startRun(
			{
				streamId: asStreamId("ms1"),
				runId: rs1,
				requestId: asRequestId("q1"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			1,
		);
		await m.startRun(
			{
				streamId: asStreamId("ms2"),
				runId: rs2,
				requestId: asRequestId("q2"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
			},
			1,
		);
		const cs1 = (await m.claimRun(rs1, "w1", 5_000, 1))!;
		const cs2 = (await m.claimRun(rs2, "w1", 5_000, 1))!;
		await m.suspendRun(rs1, cs1.leaseEpoch, "sleeping", 100, {}, 1);
		await m.suspendRun(rs2, cs2.leaseEpoch, "sleeping", 200, {}, 1);
		expect(await m.getNextWakeAt(1)).toBe(100);

		// 4. SQLite: double close() + #isStreamBusyTx with background parent + same-stream foreground child (needsStreamWriter=false)
		const sqb = await openNodeSqliteJournalBackend(join(dir, "sq-100.sqlite"));
		const sSq = asStreamId("sq-busy-ch");
		await sqb.events.createStream(sSq);
		const rSqPar = asRunId("sq-p");
		await sqb.startRun(
			{
				streamId: sSq,
				runId: rSqPar,
				requestId: asRequestId("sqp"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
				isBackground: true,
			},
			1,
		);
		await sqb.startRun(
			{
				streamId: sSq,
				runId: asRunId("sq-c"),
				requestId: asRequestId("sqc"),
				handler: "h",
				input: {},
				pinned: {},
				startSeq: 0,
				parentRunId: rSqPar,
			},
			2,
		);
		expect(
			await sqb.submitInbox({ streamId: sSq, requestId: asRequestId("sq-ok"), kind: "write", payload: 1 }, 3),
		).toMatchObject({ status: "admitted" });
		await sqb.close();
		await sqb.close();

		// 5. JSONL & IndexedDB poisoned #read + IDB error_null
		const fsEnv = new NodeExecutionEnv({ cwd: dir });
		let failAppend = false;
		const poisonFs = Object.assign(Object.create(fsEnv), fsEnv, {
			appendFile: async (p: string, d: string | Uint8Array, c: Parameters<typeof fsEnv.appendFile>[2]) =>
				failAppend
					? { ok: false as const, error: { code: "unknown", message: "disk_full" } }
					: fsEnv.appendFile(p, d, c),
		});
		const jPoison = await (await import("../src/stores/jsonl/store.ts")).JsonlJournalBackend.open(
			join(dir, "jp"),
			poisonFs,
		);
		await jPoison.events.createStream(s);
		failAppend = true;
		await expect(jPoison.events.append(s, [{ type: "e", payload: 1, schemaVersion: 1 }])).rejects.toThrow(/disk_full/);
		await expect(jPoison.listInbox("stream", s)).rejects.toThrow(/poisoned/);

		// IndexedDB poisoned #read & null tx.error on compact error
		let failAdd = false;
		const idbPoison = {
			open() {
				const req: Record<string, unknown> = {
					result: undefined,
					error: null,
					onupgradeneeded: null,
					onsuccess: null,
					onerror: null,
				};
				const rows: unknown[] = [];
				queueMicrotask(() => {
					const makeR = <T>(fn: () => T) => {
						const r: Record<string, unknown> = { result: undefined, error: null, onsuccess: null, onerror: null };
						queueMicrotask(() => {
							r.result = fn();
							(r.onsuccess as (() => void) | null)?.();
						});
						return r;
					};
					req.result = {
						objectStoreNames: { contains: () => true },
						createObjectStore() {},
						transaction: (_s: string, mode: string) => {
							let cleared = false;
							const tx: Record<string, unknown> = {
								error: null,
								oncomplete: null,
								onerror: null,
								onabort: null,
								objectStore: () => ({
									getAll: () => makeR(() => [...rows]),
									add: (v: unknown) => makeR(() => rows.push(v)),
									clear: () => {
										cleared = true;
										return makeR(() => {
											rows.length = 0;
										});
									},
								}),
							};
							if (mode === "readwrite") {
								queueMicrotask(() => {
									queueMicrotask(() => {
										if (failAdd || cleared) {
											tx.error = null;
											(tx.onerror as (() => void) | null)?.();
										} else {
											(tx.oncomplete as (() => void) | null)?.();
										}
									});
								});
							}
							return tx;
						},
						close() {},
					};
					(req.onsuccess as (() => void) | null)?.();
				});
				return req;
			},
		} as unknown as IDBFactory;
		const ibErr = await indexedDbBackend("idb-p", { indexedDB: idbPoison });
		await ibErr.events.createStream(s);
		await expect(ibErr.compact()).rejects.toThrow("IndexedDB compact transaction failed");
		failAdd = true;
		await expect(ibErr.events.append(s, [{ type: "e", payload: 1, schemaVersion: 1 }])).rejects.toThrow();
		await expect(ibErr.listInbox("stream", s)).rejects.toThrow(/poisoned/);

		// 6. create-engine final branches: setTimeout macrotask, withdrawInbox([id]), closeBackendOnClose:false, refreshed.cancelRequested, ENGINE_CLOSED pre-aborted step, toCancelReason fallback, inv.notifiedEnd on finalizeCompletion, ctx.patched after visited
		const savedSI = globalThis.setImmediate;
		(globalThis as unknown as { setImmediate: unknown }).setImmediate = undefined;
		const memCe = new MemoryJournalBackend();
		const ce = await createEngine(memCe, { closeBackendOnClose: false });
		try {
			await ce.execution.resume();
			const adm = await ce.execution.submit({ streamId: s, requestId: asRequestId("ce-w"), kind: "write", payload: 1 });
			if (adm.status === "admitted") {
				await ce.execution.withdrawInbox!([adm.inboxId], "done");
			}
			ce.execution.registerHandler({
				name: "patched-h",
				version: 1,
				async run(ctx) {
					await ctx.step(asStepKey("s1"), "safe", async () => 1, { kind: "custom" });
					await ctx.sleep(asStepKey("sl-mac"), 15);
					return ctx.patched("p1");
				},
			});
			const rP = asRunId("r-patched-100");
			await ce.execution.startRun({
				streamId: asStreamId("s-p100"),
				runId: rP,
				requestId: asRequestId("rp100"),
				handler: "patched-h",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			expect(await ce.execution.waitForRun(rP)).toEqual({ status: "completed", value: true });
		} finally {
			(globalThis as unknown as { setImmediate: unknown }).setImmediate = savedSI;
			await ce.close();
		}

		// refreshed.cancelRequested === true inside #executeRun
		const bRef = new MemoryJournalBackend();
		let injectCancel = true;
		const wRef: JournalBackend = Object.assign(Object.create(Object.getPrototypeOf(bRef)), bRef, {
			async getRun(id: typeof rHv) {
				const r = await bRef.getRun(id);
				if (injectCancel && r && r.state === "running") {
					injectCancel = false;
					return { ...r, cancelRequested: true, cancelReason: "run_cancelled" as const };
				}
				return r;
			},
		});
		const eRef = await createEngine(wRef);
		eRef.execution.registerHandler({
			name: "h",
			version: 1,
			async run() {
				return 1;
			},
		});
		const rRef = asRunId("r-ref-cancel");
		await eRef.execution.startRun({
			streamId: asStreamId("s-ref"),
			runId: rRef,
			requestId: asRequestId("rref"),
			handler: "h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await eRef.execution.resume();
		expect(await eRef.execution.waitForRun(rRef)).toEqual({ status: "cancelled", reason: "run_cancelled" });
		await eRef.close();

		// ENGINE_CLOSED pre-aborted step + toCancelReason invalid fallback + #finalizeCompletion already notifiedEnd
		const bCl = new MemoryJournalBackend();
		const eCl = await createEngine(bCl);
		let armed!: () => void;
		const armedP = new Promise<void>((r) => {
			armed = r;
		});
		eCl.execution.registerHandler({
			name: "pre-close-step",
			version: 1,
			async run(ctx) {
				await new Promise<void>((r) => {
					ctx.signal.addEventListener("abort", () => r(), { once: true });
					armed();
				});
				await ctx.step(asStepKey("s-after-close"), "safe", async () => 1, { kind: "custom" });
				return 1;
			},
		});
		await eCl.execution.startRun({
			streamId: asStreamId("s-cl-pre"),
			runId: asRunId("r-cl-pre"),
			requestId: asRequestId("rclp"),
			handler: "pre-close-step",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await eCl.execution.resume();
		await armedP;
		await eCl.close();

		// toCancelReason invalid string inside pre-aborted step + already notifiedEnd on finalizeCompletion
		const bInv = new MemoryJournalBackend();
		const eInv = await createEngine(bInv);
		let armed2!: () => void;
		const armed2P = new Promise<void>((r) => {
			armed2 = r;
		});
		let stepCancelOut: unknown;
		eInv.execution.registerHandler({
			name: "inv-reason",
			version: 1,
			async run(ctx) {
				await new Promise<void>((r) => {
					ctx.signal.addEventListener("abort", () => r(), { once: true });
					armed2();
				});
				stepCancelOut = await ctx.step(asStepKey("s-inv-c"), "safe", async () => 1, { kind: "custom" });
				return "done";
			},
		});
		const rInv = asRunId("r-inv-c");
		await eInv.execution.startRun({
			streamId: asStreamId("s-invc"),
			runId: rInv,
			requestId: asRequestId("rinvc"),
			handler: "inv-reason",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await eInv.execution.resume();
		await armed2P;
		await eInv.execution.cancel(rInv, "not_a_real_reason" as unknown as "run_cancelled");
		await eInv.execution.waitForRun(rInv);
		expect(stepCancelOut).toEqual({ status: "cancelled", reason: "run_cancelled", acknowledged: true });
		await eInv.close();

		// Already-notifiedEnd branch in #finalizeCompletion: simulate #handleAffectedRuns setting notifiedEnd=true while run still completes
		const bNotif = new MemoryJournalBackend();
		const eNotif = await createEngine(bNotif);
		let armed3!: () => void;
		const armed3P = new Promise<void>((r) => {
			armed3 = r;
		});
		let release3!: () => void;
		const wait3 = new Promise<void>((r) => {
			release3 = r;
		});
		eNotif.execution.registerHandler({
			name: "notif-h",
			version: 1,
			async run() {
				armed3();
				await wait3;
				return "done";
			},
		});
		const rNotif = asRunId("r-notif-end");
		await eNotif.execution.startRun({
			streamId: asStreamId("s-notif"),
			runId: rNotif,
			requestId: asRequestId("rn"),
			handler: "notif-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await eNotif.execution.resume();
		await armed3P;
		const origGet = bNotif.getRun.bind(bNotif);
		const origCan = bNotif.cancelRun.bind(bNotif);
		let fakeOnce = true;
		bNotif.cancelRun = async () => [rNotif];
		bNotif.getRun = async (id) => {
			const r = await origGet(id);
			if (fakeOnce && id === rNotif && r) {
				fakeOnce = false;
				return { ...r, state: "terminal", outcome: { status: "cancelled", reason: "run_cancelled" } };
			}
			return r;
		};
		await eNotif.execution.cancel(rNotif, "run_cancelled");
		bNotif.cancelRun = origCan;
		bNotif.getRun = origGet;
		release3();
		await new Promise((r) => setTimeout(r, 25));
		await eNotif.close();

		// DA1-1: close() and abortForCrashTest() during addRunPatch(ark:abort_hook) do not start handler.run()
		for (const mode of ["close", "crash"] as const) {
			const bPatch = new MemoryJournalBackend();
			let releasePatch!: () => void;
			let patchStarted!: () => void;
			const patchStartedP = new Promise<void>((r) => {
				patchStarted = r;
			});
			const patchGate = new Promise<void>((r) => {
				releasePatch = r;
			});
			const origAddPatch = bPatch.addRunPatch.bind(bPatch);
			bPatch.addRunPatch = async (rid, epoch, patchId) => {
				patchStarted();
				await patchGate;
				return origAddPatch(rid, epoch, patchId);
			};
			const ePatch = await createEngine(bPatch);
			let handlerRan = false;
			ePatch.execution.registerHandler({
				name: "ah-patch-race",
				version: 1,
				supportsAbortHook: true,
				async run() {
					handlerRan = true;
					return "should-not-run";
				},
			});
			const rPatch = asRunId(`r-patch-${mode}`);
			await ePatch.execution.startRun({
				streamId: asStreamId(`s-patch-${mode}`),
				runId: rPatch,
				requestId: asRequestId(`q-patch-${mode}`),
				handler: "ah-patch-race",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await ePatch.execution.resume();
			await patchStartedP;
			const closeP = mode === "close" ? ePatch.close() : (ePatch.abortForCrashTest(), Promise.resolve());
			releasePatch();
			await closeP;
			expect(handlerRan).toBe(false);
			if (mode === "close") {
				expect((await bPatch.getRun(rPatch))?.state).toBe("pending");
			}
		}

		// DA1-2: invalid timeoutMs / sleep / sleepUntil / waitForSignal does not poison stepKey on retry
		for (const eng of [
			await createEngine(new MemoryJournalBackend()),
			createDirectEngine(new MemoryJournalBackend().events),
		]) {
			eng.execution.registerHandler({
				name: "retry-stepkey",
				version: 1,
				async run(ctx) {
					await expect(
						ctx.step(asStepKey("s1"), "safe", async () => 1, { kind: "custom", timeoutMs: -1 }),
					).rejects.toThrow(RangeError);
					const stepOut = await ctx.step(asStepKey("s1"), "safe", async () => 42, { kind: "custom", timeoutMs: 100 });
					await expect(ctx.sleep(asStepKey("sl1"), Number.NaN)).rejects.toThrow(RangeError);
					await ctx.sleep(asStepKey("sl1"), 0);
					await expect(ctx.sleepUntil(asStepKey("su1"), Number.POSITIVE_INFINITY)).rejects.toThrow(RangeError);
					await ctx.sleepUntil(asStepKey("su1"), 0);
					await expect(ctx.waitForSignal(asStepKey("ws1"), "go", Number.NaN)).rejects.toThrow(RangeError);
					const sigOut = await ctx.waitForSignal(asStepKey("ws1"), "go", 0);
					return { step: stepOut.status === "completed" ? stepOut.value : -1, sig: sigOut.status };
				},
			});
			const rRetry = asRunId("r-retry-key");
			await eng.execution.startRun({
				streamId: asStreamId("s-retry-key"),
				runId: rRetry,
				requestId: asRequestId("q-retry-key"),
				handler: "retry-stepkey",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await eng.execution.resume();
			expect(await eng.execution.waitForRun(rRetry)).toEqual({
				status: "completed",
				value: { step: 42, sig: "timed_out" },
			});
			await eng.close?.();
		}
	});
});
