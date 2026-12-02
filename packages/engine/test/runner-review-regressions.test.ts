import { afterEach, expect, it } from "vitest";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEmptyMemoryState,
	createEngine,
	MemoryJournalBackend,
	type RunHandler,
	type RunId,
} from "../src/index.ts";

const engines: Awaited<ReturnType<typeof createEngine>>[] = [];
const streamId = asStreamId("runner-review");
const rootId = asRunId("root");
const waitKey = asStepKey("continue");

async function open(state = createEmptyMemoryState()) {
	const engine = await createEngine(new MemoryJournalBackend({}, state));
	engines.push(engine);
	return engine;
}

afterEach(async () => {
	await Promise.all(engines.splice(0).map((engine) => engine.close()));
});

async function start(engine: Awaited<ReturnType<typeof open>>, handler: string, runId = rootId) {
	await engine.execution.startRun({
		runId,
		streamId,
		requestId: asRequestId(runId),
		handler,
		input: null,
		pinned: null,
		startSeq: 0,
	});
	await engine.execution.resume();
}

async function wake(engine: Awaited<ReturnType<typeof open>>, runId: RunId) {
	expect(await engine.execution.signal(runId, "continue", asRequestId("continue"), null)).toBe("delivered");
}

it.each([
	{ scopeName: "configuration", skippedKey: "configuration/load" },
	{ scopeName: "", skippedKey: "load" },
])("faults when same-version replay omits $skippedKey", async ({ scopeName, skippedKey }) => {
	const state = createEmptyMemoryState();
	const original = await open(state);
	original.execution.registerHandler({
		name: "scope",
		version: 1,
		async run(ctx) {
			await ctx.scope(scopeName, (scope) =>
				scope.step(asStepKey("load"), "safe", async () => "loaded", { kind: "custom" }),
			);
			await ctx.scope("waiting", (scope) => scope.waitForSignal(waitKey, "continue"));
			return "done";
		},
	});
	await start(original, "scope");
	await expect.poll(async () => (await original.execution.getRun(rootId))?.state).toBe("sleeping");
	await original.close();

	const reopened = await open(state);
	reopened.execution.registerHandler({
		name: "scope",
		version: 1,
		async run(ctx) {
			await ctx.scope("", async () => {});
			await ctx.scope("waiting", (scope) => scope.waitForSignal(waitKey, "continue"));
			return "done";
		},
	});
	await wake(reopened, rootId);
	await expect(reopened.execution.waitForRun(rootId, AbortSignal.timeout(1_000))).rejects.toThrow(
		`Step "${skippedKey}"`,
	);
	expect((await reopened.execution.getRun(rootId))?.fault?.code).toBe("replay_divergence");
});

it.each([false, true])("preserves once history across a safe policy change (uncertain: %s)", async (uncertain) => {
	const state = createEmptyMemoryState();
	const original = await open(state);
	const work = asStepKey("work");
	original.execution.registerHandler({
		name: "policy",
		version: 1,
		async run(ctx) {
			await ctx.step(
				work,
				{ kind: "once" },
				async () => {
					if (uncertain) throw new Error("response lost");
					return "original";
				},
				{ kind: "custom" },
			);
			await ctx.waitForSignal(waitKey, "continue");
			return null;
		},
	});
	await start(original, "policy");
	await expect.poll(async () => (await original.execution.getRun(rootId))?.state).toBe("sleeping");
	await original.close();

	const reopened = await open(state);
	let safeCallbackCalls = 0;
	reopened.execution.registerHandler({
		name: "policy",
		version: 2,
		replayCompatibleWith: [1],
		async run(ctx) {
			const result = await ctx.step(
				work,
				"safe",
				async () => {
					safeCallbackCalls++;
					return "rerun";
				},
				{ kind: "custom" },
			);
			await ctx.waitForSignal(waitKey, "continue");
			return { status: result.status, value: result.status === "completed" ? result.value : null };
		},
	});
	await wake(reopened, rootId);
	const outcome = reopened.execution.waitForRun(rootId, AbortSignal.timeout(1_000));
	if (uncertain) {
		await expect(outcome).rejects.toThrow(/work.*once.*safe/);
		expect((await reopened.execution.getRun(rootId))?.fault?.code).toBe("replay_divergence");
		expect((await reopened.inspect.getJournal(rootId)).find((row) => row.stepKey === work)?.status).toBe("uncertain");
	} else {
		await expect(outcome).resolves.toMatchObject({
			status: "completed",
			value: { status: "completed", value: "original" },
		});
	}
	expect(safeCallbackCalls).toBe(0);
});

it.each(["parent first", "child first", "background", "any"])(
	"accounts for foreground drain dependencies (%s)",
	async (order) => {
		const engine = await open();
		const childRun = Promise.withResolvers<RunId>();
		const alternativeRun = Promise.withResolvers<RunId>();
		engine.execution.registerHandler({
			name: "alternative",
			version: 1,
			run: (ctx) => ctx.waitForSignal(waitKey, "continue"),
		});
		const child: RunHandler = {
			name: "child",
			version: 1,
			async run(ctx, alternativeId) {
				if (order === "parent first") await ctx.waitForSignal(waitKey, "continue");
				if (typeof alternativeId === "string") {
					await ctx.waitChildren(asStepKey("wait-for-parent"), [rootId, asRunId(alternativeId)], "any");
				} else {
					await ctx.waitChildren(asStepKey("wait-for-parent"), [rootId], "allSettled");
				}
				return "child-done";
			},
		};
		engine.execution.registerHandler(child);
		engine.execution.registerHandler({
			name: "parent",
			version: 1,
			async run(ctx) {
				const alternative =
					order === "any"
						? await ctx.spawnChild(asStepKey("alternative"), "alternative", null, { isBackground: true })
						: undefined;
				if (alternative) alternativeRun.resolve(alternative.runId);
				const child = await ctx.spawnChild(asStepKey("spawn"), "child", alternative?.runId ?? null, {
					isBackground: order === "background",
				});
				childRun.resolve(child.runId);
				if (order !== "parent first") await ctx.waitForSignal(waitKey, "continue");
				return "parent-done";
			},
		});
		await start(engine, "parent");
		const childId = await childRun.promise;
		if (order === "parent first") {
			await expect.poll(async () => (await engine.execution.getRun(rootId))?.state).toBe("completing");
			await wake(engine, childId);
		}
		if (order === "background" || order === "any") {
			await expect.poll(async () => (await engine.execution.getRun(childId))?.state).toBe("waiting");
			await wake(engine, order === "any" ? await alternativeRun.promise : rootId);
			await expect(engine.execution.waitForRun(childId, AbortSignal.timeout(1_000))).resolves.toEqual({
				status: "completed",
				value: "child-done",
			});
			if (order === "any") await wake(engine, rootId);
		} else {
			await expect(engine.execution.waitForRun(childId, AbortSignal.timeout(400))).resolves.toMatchObject({
				status: "failed",
				error: { code: "wait_cycle" },
			});
			if (order === "child first") await wake(engine, rootId);
		}
		await expect(engine.execution.waitForRun(rootId, AbortSignal.timeout(1_000))).resolves.toEqual({
			status: "completed",
			value: "parent-done",
		});
	},
);

it("keeps an ownership wait open when its parked any dependency has an independent alternative", async () => {
	const engine = await open();
	const children = Promise.withResolvers<{ alternative: RunId; bridge: RunId; dependent: RunId }>();
	engine.execution.registerHandler({
		name: "alternative",
		version: 1,
		run: (ctx) => ctx.waitForSignal(waitKey, "continue"),
	});
	engine.execution.registerHandler({
		name: "bridge",
		version: 1,
		async run(ctx, alternative) {
			const outcome = await ctx.waitChildren(asStepKey("either"), [rootId, asRunId(String(alternative))], "any");
			return outcome.status === "settled" ? (outcome.ended[0]?.runId ?? null) : null;
		},
	});
	engine.execution.registerHandler({
		name: "dependent",
		version: 1,
		async run(ctx, bridge) {
			await ctx.waitForSignal(waitKey, "continue");
			await ctx.waitChildren(asStepKey("bridge"), [asRunId(String(bridge))], "allSettled");
			return "dependent-done";
		},
	});
	engine.execution.registerHandler({
		name: "parent",
		version: 1,
		async run(ctx) {
			const alternative = await ctx.spawnChild(asStepKey("alternative"), "alternative", null, { isBackground: true });
			const bridge = await ctx.spawnChild(asStepKey("bridge"), "bridge", alternative.runId, { isBackground: true });
			const dependent = await ctx.spawnChild(asStepKey("dependent"), "dependent", bridge.runId);
			children.resolve({ alternative: alternative.runId, bridge: bridge.runId, dependent: dependent.runId });
			return "parent-done";
		},
	});
	await start(engine, "parent");
	const { alternative, bridge, dependent } = await children.promise;
	await expect.poll(async () => (await engine.execution.getRun(rootId))?.state).toBe("completing");
	await expect.poll(async () => (await engine.execution.getRun(bridge))?.state).toBe("waiting");
	await wake(engine, dependent);
	await expect.poll(async () => (await engine.execution.getRun(dependent))?.state).toBe("waiting");
	await wake(engine, alternative);
	await expect(engine.execution.waitForRun(bridge, AbortSignal.timeout(1_000))).resolves.toEqual({
		status: "completed",
		value: alternative,
	});
	await expect(engine.execution.waitForRun(dependent, AbortSignal.timeout(1_000))).resolves.toEqual({
		status: "completed",
		value: "dependent-done",
	});
	await expect(engine.execution.waitForRun(rootId, AbortSignal.timeout(1_000))).resolves.toEqual({
		status: "completed",
		value: "parent-done",
	});
});
