import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createDirectEngine,
	MemoryJournalBackend,
	type EventStore,
	type JournalBackend,
	type ReconcileResult,
	type SignalWaitOutcome,
	type StepOutcome,
} from "../src/index.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";

it("ends abandoned signal waits when a run completes and leaves its background child active", async () => {
	const timers = new Map<number, number>();
	let nextTimer = 0;
	const timeout = 3_600_000;
	const childTimeout = 2 * timeout;
	const engine = createDirectEngine(new MemoryJournalBackend().events, {
		now: () => 1000,
		setTimer(_callback, delay) {
			const id = ++nextTimer;
			timers.set(id, delay);
			return () => {
				timers.delete(id);
			};
		},
	});
	const runId = asRunId("parent");
	let sibling: SignalWaitOutcome | undefined;
	engine.execution.registerHandler({
		name: "background",
		version: 1,
		async run(ctx) {
			return ctx.waitForSignal(asStepKey("child"), "finish", childTimeout);
		},
	});
	engine.execution.registerHandler({
		name: "parent",
		version: 1,
		async run(ctx) {
			await ctx.spawnChild(asStepKey("background"), "background", null, { isBackground: true });
			try {
				await ctx.all([
					async () => {
						sibling = await ctx.waitForSignal(asStepKey("orphan"), "orphan", timeout);
					},
					async () => {
						throw new Error("branch failed");
					},
				]);
			} catch {}
			return "finished";
		},
	});
	try {
		await engine.execution.startRun({
			runId,
			streamId: asStreamId("parent"),
			requestId: asRequestId("start"),
			handler: "parent",
			input: null,
			pinned: null,
			startSeq: 0,
		});
		expect(await engine.execution.waitForRun(runId, AbortSignal.timeout(2000))).toEqual({
			status: "completed",
			value: "finished",
		});
		expect([...timers.values()]).toEqual([childTimeout]);
		const child = (await engine.execution.inspect()).find((run) => run.parentRunId === runId);
		if (!child) throw new Error("Missing background child");
		expect(await engine.execution.signal(child.runId, "finish", asRequestId("finish"), "ok")).toBe("delivered");
		expect(await engine.execution.waitForRun(child.runId, AbortSignal.timeout(2000))).toEqual({
			status: "completed",
			value: { status: "signaled", value: "ok" },
		});
	} finally {
		await engine.close?.();
	}
	expect(sibling).toEqual({ status: "cancelled", reason: "run_cancelled" });
	expect(timers.size).toBe(0);
});

for (const backend of ["memory", "sqlite"] as const)
	describe(`DirectEngine terminal context with ${backend}`, () => {
		it.each(["new-step", "step-result", "reconcile"] as const)(
			"rejects %s from an orphan sibling after handler completion",
			async (phase) => {
				const directory = await mkdtemp(join(tmpdir(), "evu-direct-terminal-"));
				const store: JournalBackend =
					backend === "memory"
						? new MemoryJournalBackend()
						: await openNodeSqliteJournalBackend(join(directory, "engine.db"));
				const engine = createDirectEngine(store.events);
				const entered = Promise.withResolvers<void>(),
					release = Promise.withResolvers<void>(),
					ended = Promise.withResolvers<void>();
				const streamId = asStreamId("terminal-effects"),
					runId = asRunId("terminal-effects");
				let branch: StepOutcome<null> | undefined,
					failure: unknown,
					commits = 0,
					reconciles = 0;
				await store.events.createStream(streamId);
				engine.execution.registerHandler({
					name: "orphan",
					version: 1,
					async run(ctx) {
						try {
							await ctx.all([
								async () => {
									await entered.promise;
									throw new Error("caught branch failure");
								},
								async () => {
									try {
										if (phase === "new-step") {
											entered.resolve();
											await release.promise;
										}
										branch = await ctx.step(
											asStepKey("late"),
											phase === "reconcile"
												? {
														kind: "once",
														reconcile: async (): Promise<ReconcileResult<null>> => {
															reconciles++;
															return { status: "completed", value: null };
														},
													}
												: "safe",
											async () => {
												if (phase !== "new-step") {
													entered.resolve();
													await release.promise;
												}
												if (phase === "reconcile") throw new Error("interrupted effect");
												return null;
											},
											{
												kind: "custom",
												commit: () => {
													commits++;
													return [
														{ kind: "append", streamId, events: [{ type: "late", payload: null, schemaVersion: 1 }] },
													];
												},
											},
										);
									} catch (error) {
										failure = error;
									} finally {
										ended.resolve();
									}
								},
							]);
						} catch {}
						await ctx.step(asStepKey("continued"), "safe", async () => null, { kind: "custom" });
						return null;
					},
				});
				try {
					await engine.execution.startRun({
						runId,
						streamId,
						requestId: asRequestId("start"),
						handler: "orphan",
						input: null,
						pinned: null,
						startSeq: 0,
					});
					expect(await engine.execution.waitForRun(runId, AbortSignal.timeout(2000))).toEqual({
						status: "completed",
						value: null,
					});
					release.resolve();
					await ended.promise;
					expect(failure).toBeInstanceOf(Error);
					expect(branch).toBeUndefined();
					expect(commits).toBe(0);
					expect(reconciles).toBe(0);
					expect(await store.events.read(streamId)).toEqual([]);
				} finally {
					release.resolve();
					await engine.close?.();
					await store.close?.();
					await rm(directory, { recursive: true, force: true });
				}
			},
		);

		it("allows an effect admitted before terminal publication to settle afterward", async () => {
			const directory = await mkdtemp(join(tmpdir(), "evu-direct-admitted-"));
			const store: JournalBackend =
				backend === "memory"
					? new MemoryJournalBackend()
					: await openNodeSqliteJournalBackend(join(directory, "engine.db"));
			const entered = Promise.withResolvers<void>(),
				release = Promise.withResolvers<void>(),
				ended = Promise.withResolvers<void>();
			const events: EventStore = {
				...store.events,
				async append(...args) {
					const result = await store.events.append(...args);
					entered.resolve();
					await release.promise;
					return result;
				},
			};
			const engine = createDirectEngine(events),
				streamId = asStreamId("admitted-effects"),
				runId = asRunId("admitted-effects");
			let branch: StepOutcome<null> | undefined;
			await store.events.createStream(streamId);
			engine.execution.registerHandler({
				name: "admitted",
				version: 1,
				async run(ctx) {
					try {
						await ctx.all([
							async () => {
								await entered.promise;
								throw new Error("caught branch failure");
							},
							async () => {
								try {
									branch = await ctx.step(asStepKey("admitted"), "safe", async () => null, {
										kind: "custom",
										commit: () => [
											{ kind: "append", streamId, events: [{ type: "admitted", payload: null, schemaVersion: 1 }] },
										],
									});
								} finally {
									ended.resolve();
								}
							},
						]);
					} catch {}
					return null;
				},
			});
			try {
				await engine.execution.startRun({
					runId,
					streamId,
					requestId: asRequestId("start"),
					handler: "admitted",
					input: null,
					pinned: null,
					startSeq: 0,
				});
				expect(await engine.execution.waitForRun(runId, AbortSignal.timeout(2000))).toEqual({
					status: "completed",
					value: null,
				});
				expect(await store.events.read(streamId)).toHaveLength(1);
				release.resolve();
				await ended.promise;
				expect(branch?.status).toBe("completed");
				expect(await store.events.read(streamId)).toHaveLength(1);
			} finally {
				release.resolve();
				await engine.close?.();
				await store.close?.();
				await rm(directory, { recursive: true, force: true });
			}
		});
	});
