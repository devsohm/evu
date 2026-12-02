import assert from "node:assert/strict";
import type { JsonValue } from "@evu/core/json";
import { InvalidCommitEffectError, NotAppliedError } from "../errors.ts";
import { asRequestId, asRunId, asStepKey, asStreamId, type RunHandler } from "../types.ts";
import { waitForCondition, type EngineConformanceCase, type MakeConformanceCase } from "./types.ts";

export function createStepConformanceCases(
	makeCase: MakeConformanceCase,
	waitTimeout: number,
): readonly EngineConformanceCase[] {
	return [
		makeCase(1, "single-writer serialization per stream with concurrent streams and child runs", async (h) => {
			const { engine } = h;
			const streamA = asStreamId("stream-a");
			const streamB = asStreamId("stream-b");
			await engine.events.createStream(streamA);
			await engine.events.createStream(streamB);

			let activeA = 0;
			let maxActiveA = 0;
			let activeTotal = 0;
			let maxActiveTotal = 0;
			let releaseFirstA!: () => void;
			const firstAGate = new Promise<void>((r) => {
				releaseFirstA = r;
			});
			let firstAStarted = false;
			let streamBStarted = false;

			engine.execution.registerHandler({
				name: "child-ok",
				version: 1,
				async run(_ctx, input) {
					return { echoed: input };
				},
			});

			engine.execution.registerHandler({
				name: "serial-test",
				version: 1,
				async run(ctx, input) {
					const label = (input as { label: string }).label;
					const out = await ctx.step(
						asStepKey("work"),
						"safe",
						async () => {
							activeTotal++;
							maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
							if (ctx.streamId === streamA) {
								activeA++;
								maxActiveA = Math.max(maxActiveA, activeA);
								if (label === "a1") {
									firstAStarted = true;
									await firstAGate;
								}
							} else {
								streamBStarted = true;
								await firstAGate;
							}
							await new Promise((r) => setTimeout(r, 15));
							if (ctx.streamId === streamA) activeA--;
							activeTotal--;
							return label;
						},
						{ kind: "custom" },
					);
					if (label === "a1") {
						const child = await ctx.spawnChild(asStepKey("child"), "child-ok", "hello-child");
						const joined = await child.join();
						assert.equal(joined.status, "completed");
					}
					return { label, stepStatus: out.status };
				},
			});

			const rA1 = asRunId("run-a1");
			const rA2 = asRunId("run-a2");
			const rB1 = asRunId("run-b1");
			await engine.execution.startRun({
				streamId: streamA,
				runId: rA1,
				requestId: asRequestId("req-a1"),
				handler: "serial-test",
				input: { label: "a1" },
				pinned: {},
				startSeq: 0,
			});
			await engine.execution.startRun({
				streamId: streamA,
				runId: rA2,
				requestId: asRequestId("req-a2"),
				handler: "serial-test",
				input: { label: "a2" },
				pinned: {},
				startSeq: 0,
			});
			await engine.execution.startRun({
				streamId: streamB,
				runId: rB1,
				requestId: asRequestId("req-b1"),
				handler: "serial-test",
				input: { label: "b1" },
				pinned: {},
				startSeq: 0,
			});

			try {
				await engine.execution.resume();
				await waitForCondition(async () => firstAStarted && streamBStarted, waitTimeout);
				assert.equal(maxActiveA, 1, "two foreground runs on streamA overlapped");
				assert.equal(maxActiveTotal, 2, "different streams did not execute concurrently");
			} finally {
				releaseFirstA();
			}

			const waitSignal = AbortSignal.timeout(waitTimeout);
			const [oA1, oA2, oB1] = await Promise.all([
				engine.execution.waitForRun(rA1, waitSignal),
				engine.execution.waitForRun(rA2, waitSignal),
				engine.execution.waitForRun(rB1, waitSignal),
			]);
			assert.equal(oA1.status, "completed");
			assert.equal(oA2.status, "completed");
			assert.equal(oB1.status, "completed");
			assert.equal(maxActiveA, 1);
		}),

		makeCase(2, "safe step memoization replays cached output across crash and reopen", async (h) => {
			const stream = asStreamId("stream-memo");
			await h.engine.events.createStream(stream);
			let step1Calls = 0;
			let step2Calls = 0;
			let sawReplayedFlag = false;
			let step2Entered!: () => void;
			const step2Started = new Promise<void>((r) => {
				step2Entered = r;
			});

			const makeHandler = (blockSecond: boolean): RunHandler => ({
				name: "memo-handler",
				version: 1,
				async run(ctx) {
					const s1 = await ctx.step(
						asStepKey("s1"),
						"safe",
						async () => {
							step1Calls++;
							return { computed: 42 };
						},
						{ kind: "custom" },
					);
					assert.equal(s1.status, "completed");
					if (s1.replayed) sawReplayedFlag = true;
					const s2 = await ctx.step(
						asStepKey("s2"),
						"safe",
						async () => {
							step2Calls++;
							if (blockSecond) {
								step2Entered();
								await new Promise(() => {});
							}
							return { sum: s1.value.computed + 1 };
						},
						{ kind: "custom" },
					);
					assert.equal(s2.status, "completed");
					return s2.value;
				},
			});

			h.engine.execution.registerHandler(makeHandler(true));
			const runId = asRunId("run-memo");
			await h.engine.execution.startRun({
				streamId: stream,
				runId,
				requestId: asRequestId("req-memo"),
				handler: "memo-handler",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			await h.engine.execution.resume();
			await step2Started;
			assert.equal(step1Calls, 1);

			const reopened = await h.crashAndReopen();
			reopened.execution.registerHandler(makeHandler(false));
			await new Promise((r) => setTimeout(r, 20));
			assert.equal(step2Calls, 1, "reopen must not execute before resume()");

			await reopened.execution.resume();
			const outcome = await reopened.execution.waitForRun(runId);
			assert.equal(outcome.status, "completed");
			assert.deepEqual(outcome.value, { sum: 43 });
			assert.equal(step1Calls, 1, "safe completed step re-executed on replay");
			assert.equal(step2Calls, 2, "interrupted safe step did not retry");
			assert.equal(sawReplayedFlag, true);
		}),

		makeCase(
			3,
			'honest "once" interruption settles durably as uncertain and stays stable across second crash',
			async (h) => {
				const stream = asStreamId("stream-once");
				await h.engine.events.createStream(stream);
				let sideEffectExecutions = 0;
				let enteredOnce!: () => void;
				const onceStarted = new Promise<void>((r) => {
					enteredOnce = r;
				});
				let enteredAfter!: () => void;
				const afterStarted = new Promise<void>((r) => {
					enteredAfter = r;
				});
				const observedStatuses: string[] = [];

				const makeHandler = (crashOn: "once" | "after" | "none"): RunHandler => ({
					name: "once-handler",
					version: 1,
					async run(ctx) {
						const out = await ctx.step(
							asStepKey("charge"),
							{ kind: "once" },
							async () => {
								sideEffectExecutions++;
								enteredOnce();
								return new Promise<never>(() => {});
							},
							{ kind: "tool" },
						);
						observedStatuses.push(out.status);
						const follow = await ctx.step(
							asStepKey("after"),
							"safe",
							async () => {
								if (crashOn === "after") {
									enteredAfter();
									await new Promise(() => {});
								}
								return { observed: out.status };
							},
							{ kind: "custom" },
						);
						assert.equal(follow.status, "completed");
						return { firstStatus: out.status, follow: follow.value };
					},
				});

				h.engine.execution.registerHandler(makeHandler("once"));
				const runId = asRunId("run-once");
				await h.engine.execution.startRun({
					streamId: stream,
					runId,
					requestId: asRequestId("req-once"),
					handler: "once-handler",
					input: {},
					pinned: {},
					startSeq: 0,
				});
				await h.engine.execution.resume();
				await onceStarted;
				assert.equal(sideEffectExecutions, 1);

				const reopened1 = await h.crashAndReopen();
				reopened1.execution.registerHandler(makeHandler("after"));
				await reopened1.execution.resume();
				await afterStarted;
				assert.equal(sideEffectExecutions, 1, '"once" step must never auto-retry');
				assert.deepEqual(observedStatuses, ["uncertain"]);

				const reopened2 = await h.crashAndReopen();
				reopened2.execution.registerHandler(makeHandler("none"));
				await reopened2.execution.resume();
				const finalOutcome = await reopened2.execution.waitForRun(runId);
				assert.equal(finalOutcome.status, "completed");
				assert.deepEqual(finalOutcome.value, { firstStatus: "uncertain", follow: { observed: "uncertain" } });
				assert.equal(sideEffectExecutions, 1);
				assert.deepEqual(observedStatuses, ["uncertain", "uncertain"]);
			},
		),

		makeCase(4, 'honest durableMarkers disclosure and "once" precondition effect guard', async (h) => {
			assert.equal(typeof h.engine.capabilities.durable, "boolean", "capabilities.durable must be explicitly declared");
			assert.ok(
				h.engine.capabilities.durableMarkers === "fsync" || h.engine.capabilities.durableMarkers === "os-cache",
				"capabilities.durableMarkers must be explicitly declared",
			);
			const stream = asStreamId("stream-once-guard");
			await h.engine.events.createStream(stream);
			h.engine.execution.registerHandler({
				name: "bad-once-effect",
				version: 1,
				async run(ctx) {
					return (await ctx.step(asStepKey("bad"), { kind: "once" }, async () => "ok", {
						kind: "tool",
						commit: () => [
							{
								kind: "append",
								streamId: stream,
								events: [{ type: "e", payload: 1, schemaVersion: 1 }],
								expectedHeadSeq: 0,
							},
						],
					})) as unknown as JsonValue;
				},
			});
			const runId = asRunId("run-once-guard");
			await h.engine.execution.startRun({
				streamId: stream,
				runId,
				requestId: asRequestId("req-once-guard"),
				handler: "bad-once-effect",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			await h.engine.execution.resume();
			const out = await h.engine.execution.waitForRun(runId);
			assert.equal(out.status, "failed");
			assert.equal(out.error.code, new InvalidCommitEffectError("x").code);
		}),

		makeCase(5, "distinct failed(notApplied), cancelled(acknowledged), and uncertain step outcomes", async (h) => {
			const stream = asStreamId("stream-outcomes");
			await h.engine.events.createStream(stream);
			h.engine.execution.registerHandler({
				name: "outcomes-handler",
				version: 1,
				async run(ctx) {
					const failed = await ctx.step(
						asStepKey("fail-not-applied"),
						{ kind: "once" },
						async () => {
							throw new NotAppliedError("validation rejected before send");
						},
						{ kind: "tool" },
					);
					const uncertain = await ctx.step(
						asStepKey("timeout-uncertain"),
						{ kind: "once" },
						(sig) =>
							new Promise<string>((_resolve, reject) => {
								sig.addEventListener("abort", () => reject(new Error("timed out")), { once: true });
							}),
						{ kind: "tool", timeoutMs: 25 },
					);
					const cancelled = await ctx.step(
						asStepKey("safe-timeout-cancel"),
						"safe",
						(sig) =>
							new Promise<string>((_resolve, reject) => {
								sig.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
							}),
						{ kind: "tool", timeoutMs: 25 },
					);
					assert.equal(failed.status, "failed");
					assert.equal(uncertain.status, "uncertain");
					assert.equal(cancelled.status, "cancelled");
					return {
						failedStatus: failed.status,
						failedNotApplied: failed.notApplied,
						uncertainStatus: uncertain.status,
						uncertainReason: uncertain.reason,
						cancelledStatus: cancelled.status,
						cancelledAck: cancelled.acknowledged,
					};
				},
			});
			const runId = asRunId("run-outcomes");
			await h.engine.execution.startRun({
				streamId: stream,
				runId,
				requestId: asRequestId("req-outcomes"),
				handler: "outcomes-handler",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			await h.engine.execution.resume();
			const out = await h.engine.execution.waitForRun(runId);
			assert.equal(out.status, "completed");
			assert.deepEqual(out.value, {
				failedStatus: "failed",
				failedNotApplied: true,
				uncertainStatus: "uncertain",
				uncertainReason: "timeout",
				cancelledStatus: "cancelled",
				cancelledAck: true,
			});
		}),

		makeCase(6, "atomic step plus CommitEffect with replay headSeq restoration and idempotent append", async (h) => {
			const stream = asStreamId("stream-atomic");
			await h.engine.events.createStream(stream);
			let enteredAfter!: () => void;
			const afterStarted = new Promise<void>((r) => {
				enteredAfter = r;
			});
			const seenHeadSeqs: (number | undefined)[] = [];

			const makeHandler = (blockAfter: boolean): RunHandler => ({
				name: "atomic-handler",
				version: 1,
				async run(ctx) {
					const s1 = await ctx.step(asStepKey("emit"), "safe", async () => ({ text: "hello" }), {
						kind: "model",
						commit: (v) => [
							{
								kind: "append",
								streamId: stream,
								events: [
									{ type: "assistant", payload: v, schemaVersion: 1 },
									{ type: "meta", payload: { ok: true }, schemaVersion: 1 },
								],
							},
						],
					});
					assert.equal(s1.status, "completed");
					seenHeadSeqs.push(s1.headSeq);
					const s2 = await ctx.step(
						asStepKey("finish"),
						"safe",
						async () => {
							if (blockAfter) {
								enteredAfter();
								await new Promise(() => {});
							}
							assert.ok(s1.headSeq !== undefined);
							return { cursor: s1.headSeq };
						},
						{ kind: "custom" },
					);
					assert.equal(s2.status, "completed");
					return s2.value;
				},
			});

			h.engine.execution.registerHandler(makeHandler(true));
			const runId = asRunId("run-atomic");
			await h.engine.execution.startRun({
				streamId: stream,
				runId,
				requestId: asRequestId("req-atomic"),
				handler: "atomic-handler",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			await h.engine.execution.resume();
			await afterStarted;

			const reopened = await h.crashAndReopen();
			reopened.execution.registerHandler(makeHandler(false));
			await reopened.execution.resume();
			const out = await reopened.execution.waitForRun(runId);
			assert.equal(out.status, "completed");
			assert.deepEqual(out.value, { cursor: 2 });
			assert.deepEqual(seenHeadSeqs, [2, 2], "replay must restore exact headSeq");

			const events = await reopened.events.read(stream);
			assert.equal(events.length, 2, "must not duplicate transcript events across replay");

			const dup = await reopened.events.append(
				stream,
				[
					{ type: "assistant", payload: { text: "hello" }, schemaVersion: 1 },
					{ type: "meta", payload: { ok: true }, schemaVersion: 1 },
				],
				{ idempotency: { runId, stepKey: asStepKey("emit"), effectIdx: 0 } },
			);
			assert.equal(dup.headSeq, 2);
			assert.equal((await reopened.events.read(stream)).length, 2);
		}),
	];
}
