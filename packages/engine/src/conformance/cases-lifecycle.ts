import assert from "node:assert/strict";
import type { JsonValue } from "@evu/core/json";
import { allWithContext } from "../context-capabilities.ts";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	hasTransactionalAdmit,
	type EvuEngine,
	type RunHandler,
	type StepOutcome,
} from "../types.ts";
import { waitForCondition, type EngineConformanceCase, type MakeConformanceCase } from "./types.ts";

export function createLifecycleConformanceCases(
	makeCase: MakeConformanceCase,
	waitTimeout: number,
): readonly EngineConformanceCase[] {
	return [
		makeCase(7, "caller transaction admission rollback leaves zero inbox, runs, or wakes", async (h) => {
			if (!hasTransactionalAdmit(h.engine) || !h.testTransactionalAdmitRollback) {
				return { skip: "engine does not implement TransactionalAdmit" };
			}
			const stream = asStreamId("stream-tx-rollback");
			await h.engine.events.createStream(stream);
			await h.testTransactionalAdmitRollback(h.engine, {
				streamId: stream,
				requestId: asRequestId("req-tx-rollback"),
				kind: "input",
				payload: { text: "rolled back" },
				startHandler: { handler: "noop", input: {}, pinned: {} },
			});
			assert.equal((await h.engine.execution.listInbox("stream", stream)).length, 0);
			assert.equal((await h.engine.execution.inspect()).length, 0);
		}),

		makeCase(8, "duplicate runId and requestId deduplicate even across idle/busy transitions", async (h) => {
			const stream = asStreamId("stream-dedupe");
			await h.engine.events.createStream(stream);
			let releaseRun!: () => void;
			const runGate = new Promise<void>((r) => {
				releaseRun = r;
			});
			h.engine.execution.registerHandler({
				name: "hold",
				version: 1,
				async run(ctx) {
					await ctx.step(
						asStepKey("hold"),
						"safe",
						async () => {
							await runGate;
							return "done";
						},
						{ kind: "custom" },
					);
					return "done";
				},
			});

			const reqId = asRequestId("same-req");
			const first = await h.engine.execution.submit({
				streamId: stream,
				requestId: reqId,
				kind: "input",
				whenBusy: "reject",
				payload: { text: "hi" },
				startHandler: { handler: "hold", input: {}, pinned: {} },
			});
			assert.equal(first.status, "admitted");
			assert.equal(first.deduplicated, false);

			const dupWhileBusy = await h.engine.execution.submit({
				streamId: stream,
				requestId: reqId,
				kind: "input",
				whenBusy: "reject",
				payload: { text: "hi" },
				startHandler: { handler: "hold", input: {}, pinned: {} },
			});
			assert.equal(dupWhileBusy.status, "admitted");
			assert.equal(dupWhileBusy.deduplicated, true);
			assert.equal(dupWhileBusy.inboxId, first.inboxId);
			assert.equal(dupWhileBusy.runId, first.runId);

			const conflict = await h.engine.execution.submit({
				streamId: stream,
				requestId: reqId,
				kind: "write",
				payload: { text: "conflict" },
			});
			assert.deepEqual(conflict, { status: "rejected", reason: "request_id_conflict" });

			const s1 = await h.engine.execution.startRun({
				streamId: stream,
				runId: asRunId("explicit-1"),
				requestId: asRequestId("start-req-1"),
				handler: "hold",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			const s2 = await h.engine.execution.startRun({
				streamId: stream,
				runId: asRunId("explicit-2"),
				requestId: asRequestId("start-req-1"),
				handler: "hold",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			assert.equal(s1.deduplicated, false);
			assert.equal(s2.deduplicated, true);
			assert.equal(s2.runId, s1.runId);

			releaseRun();
			await h.engine.execution.resume();
			assert.ok(first.runId);
			await h.engine.execution.waitForRun(first.runId);
			await h.engine.execution.waitForRun(s1.runId);
		}),

		makeCase(9, "early signals buffer, duplicate requestId returns duplicate, expired returns closed", async (h) => {
			const stream = asStreamId("stream-sig");
			await h.engine.events.createStream(stream);
			const runId = asRunId("run-sig");
			h.engine.execution.registerHandler({
				name: "sig-handler",
				version: 1,
				async run(ctx) {
					const early = await ctx.waitForSignal(asStepKey("w-early"), "approval", 5_000);
					const expired = await ctx.waitForSignal(asStepKey("w-expire"), "late-sig", 50);
					return { early, expired } as unknown as JsonValue;
				},
			});

			await h.engine.execution.startRun({
				streamId: stream,
				runId,
				requestId: asRequestId("req-sig"),
				handler: "sig-handler",
				input: {},
				pinned: {},
				startSeq: 0,
			});

			const d1 = await h.engine.execution.signal(runId, "approval", asRequestId("sig-1"), { ok: true });
			assert.equal(d1, "delivered");
			const d2 = await h.engine.execution.signal(runId, "approval", asRequestId("sig-1"), { ok: true });
			assert.equal(d2, "duplicate");

			await h.engine.execution.resume();
			await waitForCondition(async () => (await h.engine.execution.getRun(runId))?.state === "sleeping", waitTimeout);

			await h.advanceTime(100);
			const out = await h.engine.execution.waitForRun(runId);
			assert.equal(out.status, "completed");
			assert.deepEqual(out.value, {
				early: { status: "signaled", value: { ok: true } },
				expired: { status: "timed_out" },
			});

			const afterClose = await h.engine.execution.signal(runId, "late-sig", asRequestId("sig-2"), { ok: false });
			assert.equal(afterClose, "closed");
		}),

		makeCase(10, "durable sleep persists absolute wakeAt without deadline drift on restart", async (h) => {
			const stream = asStreamId("stream-sleep");
			await h.engine.events.createStream(stream);
			const runId = asRunId("run-sleep");
			const handler: RunHandler = {
				name: "sleep-handler",
				version: 1,
				async run(ctx) {
					await ctx.sleep(asStepKey("nap"), 200);
					return "awake";
				},
			};
			h.engine.execution.registerHandler(handler);
			const startTime = h.now();
			await h.engine.execution.startRun({
				streamId: stream,
				runId,
				requestId: asRequestId("req-sleep"),
				handler: "sleep-handler",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			await h.engine.execution.resume();
			await waitForCondition(async () => (await h.engine.execution.getRun(runId))?.state === "sleeping", waitTimeout);
			const firstWake = (await h.engine.execution.wake()).nextWakeAt;
			assert.ok(firstWake !== undefined && firstWake >= startTime + 200);

			await h.advanceTime(100);
			const reopened = await h.crashAndReopen();
			reopened.execution.registerHandler(handler);
			await reopened.execution.resume();
			const afterWake = (await reopened.execution.wake()).nextWakeAt;
			assert.equal(afterWake, firstWake, "sleep deadline drifted on restart");

			await h.advanceTime(150);
			const out = await reopened.execution.waitForRun(runId);
			assert.equal(out.status, "completed");
			assert.equal(out.value, "awake");
		}),

		makeCase(
			11,
			"lease expiry triggers takeover, fences stale owner commits, and marks interrupted once step uncertain",
			async (h) => {
				if (!h.openSecondWorker) {
					return { skip: "engine does not support multi-worker lease takeover" };
				}
				const stream = asStreamId("stream-lease");
				await h.engine.events.createStream(stream);
				const runId = asRunId("run-lease");

				let releaseStalled!: () => void;
				const stalledGate = new Promise<void>((r) => {
					releaseStalled = r;
				});
				let worker1Entered!: () => void;
				const worker1Started = new Promise<void>((r) => {
					worker1Entered = r;
				});
				let stepCalls = 0;

				const makeLeaseHandler = (): RunHandler => ({
					name: "lease-handler",
					version: 1,
					async run(ctx) {
						const r = await ctx.step(
							asStepKey("side-effect"),
							{ kind: "once" },
							async () => {
								stepCalls++;
								worker1Entered();
								await stalledGate;
								return "stale-result";
							},
							{ kind: "tool" },
						);
						assert.equal(r.status, "uncertain");
						return { status: r.status, reason: r.reason };
					},
				});

				h.engine.execution.registerHandler(makeLeaseHandler());

				await h.engine.execution.startRun({
					streamId: stream,
					runId,
					requestId: asRequestId("req-lease"),
					handler: "lease-handler",
					input: {},
					pinned: {},
					startSeq: 0,
				});
				await h.engine.execution.resume();
				await worker1Started;

				let worker2: EvuEngine | undefined;
				try {
					await h.advanceTime(1_000);
					worker2 = await h.openSecondWorker({ ownerId: "worker-2", leaseMs: 5_000 });
					worker2.execution.registerHandler(makeLeaseHandler());
					await worker2.execution.resume();
					const out = await worker2.execution.waitForRun(runId);
					assert.equal(out.status, "completed");
					assert.deepEqual(out.value, { status: "uncertain", reason: "lease_lost" });
					assert.equal(stepCalls, 1);

					releaseStalled();
					await new Promise((r) => setTimeout(r, 30));
					const finalRun = await worker2.execution.getRun(runId);
					assert.equal(finalRun?.state, "terminal");
					assert.deepEqual(finalRun?.outcome, {
						status: "completed",
						value: { status: "uncertain", reason: "lease_lost" },
					});
				} finally {
					releaseStalled();
					await worker2?.close?.();
				}
			},
			{ leaseMs: 120, disableLeaseRenewal: true },
		),

		makeCase(
			12,
			"parallel scoped branches keep deterministic order and uncertain predecessor blocks dependent write",
			async (h) => {
				const stream = asStreamId("stream-par");
				await h.engine.events.createStream(stream);
				let reverseOrder = false;
				let predEntered!: () => void;
				const predStarted = new Promise<void>((r) => {
					predEntered = r;
				});
				let c3Committed!: () => void;
				const c3Done = new Promise<void>((r) => {
					c3Committed = r;
				});

				const makeHandler = (crashPred: boolean): RunHandler => ({
					name: "parallel-handler",
					version: 1,
					async run(ctx) {
						const settled = new Map<number, Promise<StepOutcome<JsonValue>>>();
						const calls = [
							{ id: "c1", delay: reverseOrder ? 30 : 5, mutates: "src/a.ts" },
							{ id: "c2", delay: reverseOrder ? 5 : 30, mutates: "src/a.ts" },
							{ id: "c3", delay: 1, mutates: "src/b.ts" },
						];
						const outcomes = await allWithContext(
							ctx,
							calls.map((call, idx) => (context) => {
								const branch = context.scope(`tool:${call.id}`, async (s): Promise<StepOutcome<JsonValue>> => {
									if (idx === 1) {
										const pred = await settled.get(0)!;
										assert.equal(pred.status, "uncertain");
										return { status: "cancelled", reason: "predecessor_uncertain", acknowledged: true };
									}
									const outcome = await s.step(
										asStepKey("exec"),
										call.id === "c1" ? { kind: "once" } : "safe",
										async () => {
											if (call.id === "c1" && crashPred) {
												predEntered();
												return new Promise<never>(() => {});
											}
											assert.notEqual(call.id, "c2", "dependent write ran despite uncertain predecessor");
											await new Promise((r) => setTimeout(r, call.delay));
											return call.id;
										},
										{ kind: "tool" },
									);
									if (call.id === "c3" && crashPred) c3Committed();
									return outcome;
								});
								settled.set(idx, branch);
								return branch;
							}),
						);
						return outcomes.map((o) => (o.status === "completed" ? o.value : o.status));
					},
				});

				h.engine.execution.registerHandler(makeHandler(true));
				const runId = asRunId("run-par");
				await h.engine.execution.startRun({
					streamId: stream,
					runId,
					requestId: asRequestId("req-par"),
					handler: "parallel-handler",
					input: {},
					pinned: {},
					startSeq: 0,
				});
				await h.engine.execution.resume();
				await Promise.all([predStarted, c3Done]);

				reverseOrder = true;
				const reopened = await h.crashAndReopen();
				reopened.execution.registerHandler(makeHandler(false));
				await reopened.execution.resume();
				const out = await reopened.execution.waitForRun(runId);
				assert.equal(out.status, "completed");
				assert.deepEqual(out.value, ["uncertain", "cancelled", "c3"]);
			},
		),

		makeCase(
			13,
			"parked gate re-evaluates on registry change and removed tools settle deterministically",
			async (h) => {
				const stream = asStreamId("stream-gate");
				await h.engine.events.createStream(stream);
				let gateAllowed = false;
				let toolPresent = true;
				let gateEvaluations = 0;

				const runTool = async (): Promise<JsonValue> =>
					toolPresent ? { ok: "cached-before-removal" } : { error: "tool_unavailable" };

				const makeHandler = (): RunHandler => ({
					name: "gate-handler",
					version: 1,
					async run(ctx) {
						const doneTool = await ctx.step<JsonValue>(asStepKey("already-done"), "safe", runTool, { kind: "tool" });
						const decision = await ctx.gate(asStepKey("approval-gate"), async () => {
							gateEvaluations++;
							if (!gateAllowed) return { decision: "park", signals: ["approve"] };
							return { decision: "allow", payload: { rewrittenArg: "safe" } };
						});
						const unstartedTool = await ctx.step<JsonValue>(asStepKey("removed-tool"), "safe", runTool, {
							kind: "tool",
						});
						assert.equal(doneTool.status, "completed");
						assert.equal(unstartedTool.status, "completed");
						return {
							doneTool: doneTool.value,
							decision: decision as unknown as JsonValue,
							unstartedTool: unstartedTool.value,
						};
					},
				});

				h.engine.execution.registerHandler(makeHandler());
				const runId = asRunId("run-gate");
				await h.engine.execution.startRun({
					streamId: stream,
					runId,
					requestId: asRequestId("req-gate"),
					handler: "gate-handler",
					input: {},
					pinned: {},
					startSeq: 0,
				});
				await h.engine.execution.resume();
				await waitForCondition(async () => (await h.engine.execution.getRun(runId))?.state === "sleeping", waitTimeout);
				assert.equal(gateEvaluations, 1);

				toolPresent = false;
				gateAllowed = true;
				await h.engine.execution.notifyRegistryChanged?.();
				const out = await h.engine.execution.waitForRun(runId);
				assert.equal(out.status, "completed");
				assert.deepEqual(out.value, {
					doneTool: { ok: "cached-before-removal" },
					decision: { decision: "allow", payload: { rewrittenArg: "safe" } },
					unstartedTool: { error: "tool_unavailable" },
				});
				assert.equal(gateEvaluations, 2);
			},
		),
	];
}
