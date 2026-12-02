import assert from "node:assert/strict";
import type { JsonValue } from "@evu/core/json";
import { asRequestId, asRunId, asStepKey, asStreamId, type EvuEngine, type RunHandler } from "../types.ts";
import { waitForCondition, type EngineConformanceCase, type MakeConformanceCase } from "./types.ts";

export function createEvolutionConformanceCases(
	makeCase: MakeConformanceCase,
	waitTimeout: number,
): readonly EngineConformanceCase[] {
	return [
		makeCase(14, "fork reads combine exact parent prefix with child events and lineage asOf snapshots", async (h) => {
			if (h.engine.capabilities.supportsForks === false) {
				return { skip: "engine does not support stream forks" };
			}
			const parent = asStreamId("stream-parent");
			const child = asStreamId("stream-child");
			await h.engine.events.putSnapshot(parent, "hydrated", 7, { v: "restored" });
			assert.equal((await h.engine.events.getStream(parent))?.nextSeq, 1);
			assert.deepEqual(await h.engine.events.read(parent), []);
			assert.deepEqual(await h.engine.events.getSnapshot(parent, "hydrated"), { seq: 7, value: { v: "restored" } });
			assert.equal(await h.engine.events.getSnapshot(parent, "hydrated", 6), undefined);
			for (const seq of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
				await assert.rejects(h.engine.events.putSnapshot(parent, "invalid", seq, null), RangeError);
			}
			await h.engine.events.append(parent, [
				{ type: "m", payload: "p1", schemaVersion: 1 },
				{ type: "m", payload: "p2", schemaVersion: 1 },
			]);
			await h.engine.events.putSnapshot(parent, "store", 2, { v: "at-fork" });

			await h.engine.events.createStream(child, { fork: { parentId: parent, forkSeq: 2 } });
			assert.equal(await h.engine.events.getSnapshot(child, "hydrated"), undefined);

			await h.engine.events.append(parent, [{ type: "m", payload: "p3-after-fork", schemaVersion: 1 }]);
			await h.engine.events.putSnapshot(parent, "store", 3, { v: "parent-after-fork" });

			const appended = await h.engine.events.append(child, [{ type: "m", payload: "c3", schemaVersion: 1 }]);
			assert.equal(appended.firstSeq, 3);
			assert.equal(appended.lastSeq, 3);

			const childEvents = await h.engine.events.read(child);
			assert.deepEqual(
				childEvents.map((e) => [e.seq, e.payload]),
				[
					[1, "p1"],
					[2, "p2"],
					[3, "c3"],
				],
			);

			const snap = await h.engine.events.getSnapshot(child, "store");
			assert.deepEqual(snap, { seq: 2, value: { v: "at-fork" } });

			const parentSnap = await h.engine.events.getSnapshot(parent, "store");
			assert.deepEqual(parentSnap, { seq: 3, value: { v: "parent-after-fork" } });
		}),

		makeCase(
			15,
			"child compaction, inbox onAbort withdraw vs keep, abandonOnRestart, and restartLimit survive restart",
			async (h) => {
				const stream = asStreamId("stream-policy");
				await h.engine.events.createStream(stream);

				await h.engine.execution.submit({
					streamId: stream,
					requestId: asRequestId("i-withdraw"),
					kind: "input",
					onAbort: "withdraw",
					payload: "drop-me",
				});
				await h.engine.execution.submit({
					streamId: stream,
					requestId: asRequestId("i-keep"),
					kind: "input",
					onAbort: "keep",
					payload: "keep-me",
				});
				await h.engine.execution.cancelStream?.(stream, "conversation_aborted");
				const pendingAfterAbort = await h.engine.execution.listInbox("stream", stream, "pending");
				assert.deepEqual(
					pendingAfterAbort.map((i) => i.payload),
					["keep-me"],
				);

				let enteredAbandon!: () => void;
				const abandonStarted = new Promise<void>((r) => {
					enteredAbandon = r;
				});
				let enteredLimit!: () => void;
				const limitStarted = new Promise<void>((r) => {
					enteredLimit = r;
				});

				const registerAll = (eng: EvuEngine) => {
					eng.execution.registerHandler({
						name: "compact-child",
						version: 1,
						async run(ctx) {
							const res = await ctx.step(asStepKey("sum"), "safe", async () => "summary", {
								kind: "custom",
								commit: () => [
									{ kind: "snapshot", streamId: stream, snapshotKind: "compaction", seq: 0, value: "summary" },
								],
							});
							assert.equal(res.status, "completed");
							return res.value;
						},
					});
					eng.execution.registerHandler({
						name: "abandon-me",
						version: 1,
						run: (ctx) =>
							ctx.step(
								asStepKey("hang"),
								"safe",
								() => {
									enteredAbandon();
									return new Promise<never>(() => {});
								},
								{ kind: "custom" },
							) as Promise<JsonValue>,
					});
					eng.execution.registerHandler({
						name: "limit-me",
						version: 1,
						run: (ctx) =>
							ctx.step(
								asStepKey("hang"),
								"safe",
								() => {
									enteredLimit();
									return new Promise<never>(() => {});
								},
								{ kind: "custom" },
							) as Promise<JsonValue>,
					});
				};

				registerAll(h.engine);
				const sAbandon = asStreamId("stream-abandon");
				const sLimit = asStreamId("stream-limit");
				await h.engine.events.createStream(sAbandon);
				await h.engine.events.createStream(sLimit);
				const rAbandon = asRunId("r-abandon");
				const rLimit = asRunId("r-limit");
				const rCompact = asRunId("r-compact");
				await h.engine.execution.startRun({
					streamId: sAbandon,
					runId: rAbandon,
					requestId: asRequestId("req-abandon"),
					handler: "abandon-me",
					input: {},
					pinned: {},
					startSeq: 0,
					abandonOnRestart: true,
				});
				await h.engine.execution.startRun({
					streamId: sLimit,
					runId: rLimit,
					requestId: asRequestId("req-limit"),
					handler: "limit-me",
					input: {},
					pinned: {},
					startSeq: 0,
					restartLimit: 1,
				});
				await h.engine.execution.startRun({
					streamId: stream,
					runId: rCompact,
					requestId: asRequestId("req-compact"),
					handler: "compact-child",
					input: {},
					pinned: {},
					startSeq: 0,
					isBackground: true,
				});
				await h.engine.execution.resume();
				await Promise.all([abandonStarted, limitStarted, h.engine.execution.waitForRun(rCompact)]);

				const reopened1 = await h.crashAndReopen();
				assert.deepEqual(
					(await reopened1.execution.listInbox("stream", stream, "pending")).map((i) => i.payload),
					["keep-me"],
				);
				const abAfter = await reopened1.execution.getRun(rAbandon);
				assert.equal(abAfter?.state, "terminal");
				assert.equal(abAfter?.outcome?.status, "cancelled");

				const limitStarted2 = new Promise<void>((r) => {
					enteredLimit = r;
				});
				registerAll(reopened1);
				await reopened1.execution.resume();
				await limitStarted2;

				const reopened2 = await h.crashAndReopen();
				const limAfter = await reopened2.execution.getRun(rLimit);
				assert.equal(limAfter?.state, "terminal");
				assert.equal(limAfter?.outcome?.status, "failed");
				assert.equal(limAfter.outcome.error.code, "restart_limit");
			},
		),

		makeCase(16, "replay divergence moves run to non-terminal faulted without consuming restartLimit", async (h) => {
			if (h.engine.capabilities.supportsReplayDivergence === false) {
				return { skip: "engine does not support replay divergence detection" };
			}
			const stream = asStreamId("stream-div");
			await h.engine.events.createStream(stream);
			let step2Entered!: () => void;
			const step2Started = new Promise<void>((r) => {
				step2Entered = r;
			});

			const stepA = async () => "A";
			const v1Handler: RunHandler = {
				name: "div-handler",
				version: 1,
				async run(ctx) {
					await ctx.step(asStepKey("a"), "safe", stepA, { kind: "model" });
					return ctx.step(
						asStepKey("b"),
						"safe",
						() => {
							step2Entered();
							return new Promise<never>(() => {});
						},
						{ kind: "tool" },
					) as Promise<JsonValue>;
				},
			};

			h.engine.execution.registerHandler(v1Handler);
			const runId = asRunId("run-div");
			await h.engine.execution.startRun({
				streamId: stream,
				runId,
				requestId: asRequestId("req-div"),
				handler: "div-handler",
				input: {},
				pinned: {},
				startSeq: 0,
				restartLimit: 5,
			});
			await h.engine.execution.resume();
			await step2Started;

			const reopened1 = await h.crashAndReopen();
			const beforeFault = await reopened1.execution.getRun(runId);
			assert.ok(beforeFault);
			const restartCountBeforeFault = beforeFault.restartCount;
			reopened1.execution.registerHandler({
				name: "div-handler",
				version: 2,
				run: v1Handler.run,
			});
			await reopened1.execution.resume();
			await waitForCondition(async () => (await reopened1.execution.getRun(runId))?.state === "faulted", waitTimeout);
			const faulted1 = await reopened1.execution.getRun(runId);
			assert.equal(faulted1?.state, "faulted");
			assert.equal(faulted1?.restartCount, restartCountBeforeFault, "faulting must not consume restartLimit");

			reopened1.execution.registerHandler({
				name: "div-handler",
				version: 1,
				run: (ctx) => ctx.step(asStepKey("a"), "safe", stepA, { kind: "tool" }) as Promise<JsonValue>,
			});
			await reopened1.execution.resolveFault?.(runId, "retry");
			await waitForCondition(async () => (await reopened1.execution.getRun(runId))?.state === "faulted", waitTimeout);

			reopened1.execution.registerHandler({
				name: "div-handler",
				version: 1,
				run: (ctx) =>
					ctx.step(asStepKey("inserted-unpatched"), "safe", stepA, { kind: "custom" }) as Promise<JsonValue>,
			});
			await reopened1.execution.resolveFault?.(runId, "retry");
			await waitForCondition(async () => (await reopened1.execution.getRun(runId))?.state === "faulted", waitTimeout);

			reopened1.execution.registerHandler({
				name: "div-handler",
				version: 2,
				replayCompatibleWith: [1],
				async run(ctx) {
					const a = await ctx.step(asStepKey("a"), "safe", stepA, { kind: "model" });
					const b = await ctx.step(asStepKey("b"), "safe", async () => "B", { kind: "tool" });
					assert.equal(a.status, "completed");
					assert.equal(b.status, "completed");
					return { a: a.value, b: b.value };
				},
			});
			await reopened1.execution.resolveFault?.(runId, "retry");
			const out = await reopened1.execution.waitForRun(runId);
			assert.equal(out.status, "completed");
			assert.deepEqual(out.value, { a: "A", b: "B" });
		}),

		makeCase(
			17,
			"benign code evolution with appended steps and ctx.patched does not fault existing runs",
			async (h) => {
				const stream = asStreamId("stream-evolve");
				await h.engine.events.createStream(stream);
				let step2Entered!: () => void;
				const step2Started = new Promise<void>((r) => {
					step2Entered = r;
				});

				h.engine.execution.registerHandler({
					name: "evolve-handler",
					version: 1,
					async run(ctx) {
						await ctx.step(asStepKey("s1"), "safe", async () => "one", { kind: "custom" });
						return ctx.step(
							asStepKey("s2"),
							"safe",
							() => {
								step2Entered();
								return new Promise<never>(() => {});
							},
							{ kind: "custom" },
						) as Promise<JsonValue>;
					},
				});
				const oldRunId = asRunId("run-old");
				await h.engine.execution.startRun({
					streamId: stream,
					runId: oldRunId,
					requestId: asRequestId("req-old"),
					handler: "evolve-handler",
					input: {},
					pinned: {},
					startSeq: 0,
				});
				await h.engine.execution.resume();
				await step2Started;

				const reopened = await h.crashAndReopen();
				const evolvedHandler: RunHandler = {
					name: "evolve-handler",
					version: 1,
					async run(ctx) {
						let patchedRan = false;
						if (ctx.patched("p1")) {
							const p = await ctx.step(asStepKey("p1-step"), "safe", async () => "patched", { kind: "custom" });
							patchedRan = p.status === "completed";
						}
						await ctx.step(asStepKey("s1"), "safe", async () => "one", { kind: "custom" });
						await ctx.step(asStepKey("s2"), "safe", async () => "two", { kind: "custom" });
						const s3 = await ctx.step(asStepKey("s3"), "safe", async () => "three", { kind: "custom" });
						assert.equal(s3.status, "completed");
						return { patchedRan, s3: s3.value };
					},
				};
				reopened.execution.registerHandler(evolvedHandler);
				await reopened.execution.resume();
				const oldOut = await reopened.execution.waitForRun(oldRunId);
				assert.equal(oldOut.status, "completed");
				assert.deepEqual(oldOut.value, { patchedRan: false, s3: "three" });

				const newRunId = asRunId("run-new");
				await reopened.execution.startRun({
					streamId: stream,
					runId: newRunId,
					requestId: asRequestId("req-new"),
					handler: "evolve-handler",
					input: {},
					pinned: {},
					startSeq: 0,
				});
				const newOut = await reopened.execution.waitForRun(newRunId);
				assert.equal(newOut.status, "completed");
				assert.deepEqual(newOut.value, { patchedRan: true, s3: "three" });
			},
		),
	];
}
