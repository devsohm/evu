import { afterEach, describe, expect, it } from "vitest";
import {
	MemoryJournalBackend,
	acknowledgeCachedScope,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEmptyMemoryState,
	createDirectEngine,
	createEngine,
	type RunHandler,
	type StepContext,
} from "../src/index.ts";

const engines: Awaited<ReturnType<typeof createEngine>>[] = [];
const runId = asRunId("replay-completion");

afterEach(async () => {
	await Promise.all(engines.splice(0).map((engine) => engine.close()));
});

async function open(shared: ReturnType<typeof createEmptyMemoryState>, handler: RunHandler) {
	const engine = await createEngine(new MemoryJournalBackend({}, shared), { setTimer: () => () => {} });
	engines.push(engine);
	engine.execution.registerHandler(handler);
	return engine;
}

async function start(engine: Awaited<ReturnType<typeof createEngine>>, handler: string) {
	await engine.execution.startRun({
		streamId: asStreamId("replay-completion"),
		runId,
		requestId: asRequestId("start"),
		handler,
		input: null,
		pinned: null,
		startSeq: 0,
	});
	await engine.execution.resume();
}

async function park(shared: ReturnType<typeof createEmptyMemoryState>, handler: RunHandler) {
	const engine = await open(shared, handler);
	await start(engine, handler.name);
	await expect.poll(async () => (await engine.execution.getRun(runId))?.state).toBe("sleeping");
	await engine.close();
}

async function wake(engine: Awaited<ReturnType<typeof createEngine>>) {
	await engine.execution.signal(runId, "continue", asRequestId("continue"), null);
	await engine.execution.resume();
}

describe("same-version replay completion", () => {
	it("rejects empty cached scope names and supports contexts without the capability", async () => {
		const direct = createDirectEngine(new MemoryJournalBackend().events);
		direct.execution.registerHandler({
			name: "cache-scope-boundary",
			version: 1,
			async run(ctx) {
				expect(() => acknowledgeCachedScope(ctx, "")).toThrow(/Cached scope name must not be empty/);
				expect(() => acknowledgeCachedScope(ctx, "library")).not.toThrow();
				return "done";
			},
		});
		try {
			await direct.execution.startRun({
				streamId: asStreamId("cache-scope-boundary"),
				runId,
				requestId: asRequestId("start"),
				handler: "cache-scope-boundary",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			expect(await direct.execution.waitForRun(runId)).toEqual({ status: "completed", value: "done" });
		} finally {
			await direct.close?.();
		}
	});

	it.each([
		{ scope: "", replayPrefix: true, omitScope: false },
		{ scope: "", replayPrefix: false, omitScope: false },
		{ scope: "work", replayPrefix: true, omitScope: false },
		{ scope: "work", replayPrefix: false, omitScope: false },
		{ scope: "work", replayPrefix: false, omitScope: true },
	])(
		"faults on an unvisited tail in scope '$scope' (prefix: $replayPrefix, omitted: $omitScope)",
		async ({ scope, replayPrefix, omitScope }) => {
			const shared = createEmptyMemoryState();
			const inScope = <T>(ctx: StepContext, fn: (scoped: StepContext) => Promise<T>) =>
				scope === "" ? fn(ctx) : ctx.scope(scope, fn);
			await park(shared, {
				name: "tail",
				version: 1,
				run: (ctx) =>
					inScope(ctx, async (scoped) => {
						await scoped.step(asStepKey("a"), "safe", async () => 1, { kind: "custom" });
						await scoped.step(asStepKey("b"), "safe", async () => 2, { kind: "custom" });
						return scoped.waitForSignal(asStepKey("park"), "continue");
					}),
			});
			const engine = await open(shared, {
				name: "tail",
				version: 1,
				async run(ctx) {
					if (omitScope) return "shortened";
					return inScope(ctx, async (scoped) => {
						if (replayPrefix) await scoped.step(asStepKey("a"), "safe", async () => 99, { kind: "custom" });
						return "shortened";
					});
				},
			});
			await wake(engine);
			await expect(engine.execution.waitForRun(runId)).rejects.toThrow(/faulted/);
			expect((await engine.inspect.getRunRecord(runId))?.fault).toMatchObject({ code: "replay_divergence" });
			expect((await engine.inspect.getJournal(runId)).filter((row) => row.status === "parked")).toHaveLength(1);
		},
	);

	it.each(["", "nested"])("keeps cached work in scope '%s' without rerunning its effects", async (scope) => {
		const shared = createEmptyMemoryState();
		let effects = 0;
		const handler: RunHandler = {
			name: "cached",
			version: 1,
			async run(ctx) {
				const outer = await ctx.step(
					asStepKey("outer"),
					"safe",
					async () => {
						const work = (scoped: StepContext) =>
							scoped.step(asStepKey("inner"), "safe", async () => ++effects, { kind: "custom" });
						const inner = await (scope === "" ? work(ctx) : ctx.scope(scope, work));
						return inner.status === "completed" ? inner.value : null;
					},
					{ kind: "custom" },
				);
				await ctx.scope("waiting", (scoped) => scoped.waitForSignal(asStepKey("park"), "continue"));
				return outer.status === "completed" ? outer.value : null;
			},
		};
		await park(shared, handler);
		const engine = await open(shared, handler);
		await wake(engine);
		expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: 1 });
		expect(effects).toBe(1);
	});

	it("lets a version migration retire historical steps", async () => {
		const shared = createEmptyMemoryState();
		await park(shared, {
			name: "migrated",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("a"), "safe", async () => 1, { kind: "custom" });
				await ctx.step(asStepKey("b"), "safe", async () => 2, { kind: "custom" });
				return ctx.waitForSignal(asStepKey("park"), "continue");
			},
		});
		const engine = await open(shared, {
			name: "migrated",
			version: 2,
			migrate: () => null,
			async run(ctx) {
				const a = await ctx.step(asStepKey("a"), "safe", async () => 99, { kind: "custom" });
				return a.status === "completed" ? a.value : null;
			},
		});
		await wake(engine);
		expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: 1 });
	});

	it("keeps completed named work behind a self-managed result cache", async () => {
		const shared = createEmptyMemoryState();
		const cache = new MemoryJournalBackend({}, shared).events;
		let effects = 0;
		const handler: RunHandler = {
			name: "library-cache",
			version: 1,
			async run(ctx) {
				const value = await ctx.scope("library", async (scoped) => {
					const cached = await cache.getRecord("library", "result");
					if (cached) return cached.value;
					const out = await scoped.step(asStepKey("inner"), "safe", async () => ++effects, { kind: "custom" });
					const result = out.status === "completed" ? out.value : null;
					await cache.compareAndSetRecord("library", "result", null, result);
					return result;
				});
				await ctx.waitForSignal(asStepKey("park"), "continue");
				return value;
			},
		};
		await park(shared, handler);
		const engine = await open(shared, handler);
		await wake(engine);
		expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: 1 });
		expect(effects).toBe(1);
	});

	it.each([false, true])("accepts an authoritative scoped cache without hiding siblings (%s)", async (sibling) => {
		const shared = createEmptyMemoryState();
		const cache = new MemoryJournalBackend({}, shared).events;
		const handler: RunHandler = {
			name: "authoritative-cache",
			version: 1,
			async run(ctx) {
				const cached = await cache.getRecord("library", "result");
				if (cached) {
					acknowledgeCachedScope(ctx, "library");
					return cached.value;
				}
				await ctx.all([
					async () => {
						await ctx.scope("library", (scoped) => scoped.waitForSignal(asStepKey("park"), "continue"));
					},
					async () => {
						if (sibling) await ctx.scope("library-other", (scoped) => scoped.sleep(asStepKey("park"), 60_000));
					},
				]);
				return null;
			},
		};
		await park(shared, handler);
		await cache.compareAndSetRecord("library", "result", null, "cached");
		const engine = await open(shared, handler);
		await wake(engine);
		if (sibling) {
			await expect(engine.execution.waitForRun(runId)).rejects.toThrow(/library-other\/park/);
		} else {
			expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: "cached" });
		}
	});

	it("keeps cancelled parallel waits inside a cached outer step", async () => {
		const shared = createEmptyMemoryState();
		let calls = 0;
		const handler: RunHandler = {
			name: "cached-abandoned",
			version: 1,
			async run(ctx) {
				await ctx.step(
					asStepKey("outer"),
					"safe",
					async () => {
						calls++;
						try {
							await ctx.all([
								() => ctx.scope("abandoned", (scoped) => scoped.sleep(asStepKey("sleep"), 60_000)),
								async () => {
									await new Promise<void>((resolve) => setImmediate(resolve));
									throw new Error("cancel parallel wait");
								},
							]);
						} catch {}
						return null;
					},
					{ kind: "custom" },
				);
				await ctx.waitForSignal(asStepKey("park"), "continue");
				return "done";
			},
		};
		await park(shared, handler);
		const engine = await open(shared, handler);
		await wake(engine);
		expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: "done" });
		expect(calls).toBe(1);
		expect((await engine.inspect.getJournal(runId)).find((row) => row.stepKey === "abandoned/sleep")?.status).toBe(
			"parked",
		);
	});

	it("faults on a completed step omitted after a suspension checkpoint", async () => {
		const shared = createEmptyMemoryState();
		await park(shared, {
			name: "completed-tail",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("a"), "safe", async () => 1, { kind: "custom" });
				await ctx.step(asStepKey("b"), "safe", async () => 2, { kind: "custom" });
				return ctx.scope("waiting", (scoped) => scoped.waitForSignal(asStepKey("park"), "continue"));
			},
		});
		const engine = await open(shared, {
			name: "completed-tail",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("a"), "safe", async () => 99, { kind: "custom" });
				return ctx.scope("waiting", (scoped) => scoped.waitForSignal(asStepKey("park"), "continue"));
			},
		});
		await wake(engine);
		await expect(engine.execution.waitForRun(runId)).rejects.toThrow(/Step "b"/);
	});

	it.each([false, true])(
		"revisits completed root work after a crash before suspension (omit tail: %s)",
		async (omit) => {
			const shared = createEmptyMemoryState();
			const committed = Promise.withResolvers<void>();
			const finish = Promise.withResolvers<string>();
			const name = "crash-after-root-commit";
			let calls = 0;
			const execute = (ctx: StepContext, key: string) =>
				ctx.step(asStepKey(key), "safe", async () => ++calls, { kind: "custom" });
			const original = await open(shared, {
				name,
				version: 1,
				async run(ctx) {
					await execute(ctx, "a");
					await execute(ctx, "b");
					committed.resolve();
					return finish.promise;
				},
			});
			await start(original, name);
			await committed.promise;
			expect(await original.inspect.getRunRecord(runId)).toMatchObject({ state: "running", patches: [] });
			expect((await original.inspect.getJournal(runId)).map((row) => [row.stepKey, row.status])).toEqual([
				["a", "completed"],
				["b", "completed"],
			]);
			original.abortForCrashTest();
			finish.resolve("crashed");
			await original.close();

			const reopened = await open(shared, {
				name,
				version: 1,
				async run(ctx) {
					await execute(ctx, "a");
					if (!omit) await execute(ctx, "b");
					return "replayed";
				},
			});
			await reopened.execution.resume();
			if (omit) {
				await expect(reopened.execution.waitForRun(runId)).rejects.toThrow(/Step "b"/);
			} else {
				expect(await reopened.execution.waitForRun(runId)).toEqual({ status: "completed", value: "replayed" });
			}
			expect(calls).toBe(2);
		},
	);

	it("allows abort hooks to return before historical work", async () => {
		const shared = createEmptyMemoryState();
		const handler: RunHandler = {
			name: "abort-hook",
			version: 1,
			supportsAbortHook: true,
			async run(ctx) {
				if (ctx.signal.aborted) return "cleaned";
				await ctx.step(asStepKey("a"), "safe", async () => 1, { kind: "custom" });
				return ctx.waitForSignal(asStepKey("park"), "continue");
			},
		};
		await park(shared, handler);
		const engine = await open(shared, handler);
		await engine.execution.cancel(runId);
		await engine.execution.resume();
		expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: "cleaned" });
	});

	it("accepts follow-up work after successive suspension checkpoints", async () => {
		const shared = createEmptyMemoryState();
		const calls = [0, 0, 0];
		const handler: RunHandler = {
			name: "follow-up",
			version: 1,
			async run(ctx) {
				for (const [index, name] of ["a", "b", "c"].entries()) {
					await ctx.step(asStepKey(name), "safe", async () => ++calls[index]!, { kind: "custom" });
					if (name !== "c") await ctx.waitForSignal(asStepKey(`after-${name}`), name);
				}
				return "done";
			},
		};
		await park(shared, handler);
		const second = await open(shared, handler);
		await second.execution.signal(runId, "a", asRequestId("a"), null);
		await second.execution.resume();
		await expect
			.poll(async () => (await second.inspect.getJournal(runId)).find((row) => row.stepKey === "after-b")?.status)
			.toBe("parked");
		await expect.poll(async () => (await second.execution.getRun(runId))?.state).toBe("sleeping");
		await second.close();
		const third = await open(shared, handler);
		await third.execution.signal(runId, "b", asRequestId("b"), null);
		await third.execution.resume();
		expect(await third.execution.waitForRun(runId)).toEqual({ status: "completed", value: "done" });
		expect(calls).toEqual([1, 1, 1]);
	});
});
