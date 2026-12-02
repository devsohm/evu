import { afterEach, describe, expect, it } from "vitest";
import {
	MemoryJournalBackend,
	acknowledgeCachedScope,
	allWithContext,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEmptyMemoryState,
	createDirectEngine,
	createEngine,
	type RunHandler,
} from "../src/index.ts";
import { ActiveInvocation, type JournalStepHost } from "../src/runner/invocation.ts";
import { createJournalStepContext } from "../src/runner/step-context.ts";

const engines: Awaited<ReturnType<typeof createEngine>>[] = [];

afterEach(async () => {
	await Promise.all(engines.splice(0).map((engine) => engine.close()));
});

describe("runner dependency ownership", () => {
	it.each([true, false])(
		"handles nested frame ownership without async-local storage (portable: %s)",
		async (portable) => {
			const backend = new MemoryJournalBackend();
			const runId = asRunId("portable-all");
			await backend.startRun(
				{
					runId,
					streamId: asStreamId("portable-all"),
					requestId: asRequestId("start"),
					handler: "portable-all",
					input: null,
					pinned: null,
					startSeq: 0,
				},
				1000,
			);
			const run = (await backend.claimRun(runId, "worker", 100, 1000))!;
			const inv = new ActiveInvocation(
				run,
				{ name: "portable-all", version: 1, run: async () => null },
				[],
				() => false,
				() => {},
				null,
			);
			const host: JournalStepHost = {
				backend,
				middleware: {},
				now: () => 1000,
				currentTime: async () => 1000,
				isCrashed: () => false,
				getLocalRegistryVersion: () => 0,
				flushPendingPatches: async () => {},
				afterStepCommitted: () => {},
				cancelRunFrom: async () => {},
				trackStepTimer: (timer) => () => clearTimeout(timer),
				getActiveWaitTargets: () => [],
			};
			const ctx = createJournalStepContext(host, inv, "");
			const parallel: typeof allWithContext = portable
				? allWithContext
				: (context, branches) => context.all(branches.map((branch) => () => branch(context)));
			const innerStarted = Promise.withResolvers<void>();
			const innerEnded = Promise.withResolvers<void>();
			const result = parallel(ctx, [
				async (branch) => {
					await innerStarted.promise;
					await branch.scope("outer", (scoped) => scoped.sleep(asStepKey("sleep"), 10));
				},
				async (branch) => {
					try {
						await parallel(branch, [
							async (nested) => {
								innerStarted.resolve();
								await nested.scope("inner", (scoped) => scoped.sleep(asStepKey("sleep"), 60_000));
							},
							async () => {
								await new Promise<void>((resolve) => setImmediate(resolve));
								throw new Error("caught inner failure");
							},
						]);
					} catch {}
					innerEnded.resolve();
				},
			]);
			void result.catch(() => {});
			try {
				if (portable) {
					await innerEnded.promise;
					expect(inv.blockedWaits.map((wait) => wait.stepKey)).toEqual(["outer/sleep"]);
					expect([...inv.patches].some((patch) => patch.includes("outer/sleep"))).toBe(false);
				} else {
					await expect(result).rejects.toThrow(/allWithContext\(ctx, branches\).*supplied branch context/);
				}
			} finally {
				inv.finished = true;
			}
		},
	);

	it("runs context-aware branches on engines without the optional capability", async () => {
		const engine = createDirectEngine(new MemoryJournalBackend().events);
		engine.execution.registerHandler({
			name: "portable-direct",
			version: 1,
			async run(ctx) {
				const values = await allWithContext(ctx, [
					(branch) => branch.scope("a", (scoped) => scoped.now(asStepKey("now"))),
					async (branch) => {
						const result = await allWithContext(branch, [async () => 2, async () => 3]);
						return result[0]! + result[1]!;
					},
				]);
				return [...values];
			},
		});
		try {
			const runId = asRunId("portable-direct");
			await engine.execution.startRun({
				runId,
				streamId: asStreamId("portable-direct"),
				requestId: asRequestId("start"),
				handler: "portable-direct",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			expect(await engine.execution.waitForRun(runId)).toMatchObject({
				status: "completed",
				value: [expect.any(Number), 5],
			});
		} finally {
			await engine.close?.();
		}
	});

	it("does not reuse a child dependency retired by an authoritative scope cache", async () => {
		const shared = createEmptyMemoryState();
		const records = new MemoryJournalBackend({}, shared).events;
		const owner = asRunId("cached-owner");
		const dependent = asRunId("dependent");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const handlers: RunHandler[] = [
			{
				name: "owner",
				version: 1,
				async run(ctx) {
					const result = await records.getRecord("library", "terminal-result");
					if (result) {
						acknowledgeCachedScope(ctx, "library");
						await ctx.step(
							asStepKey("independent"),
							"safe",
							async () => {
								entered.resolve();
								await release.promise;
								return null;
							},
							{ kind: "custom" },
						);
						return result.value;
					}
					await ctx.scope("library", (scoped) =>
						scoped.all<unknown>([
							() => scoped.waitChildren(asStepKey("join"), [dependent], "allSettled"),
							() => scoped.waitForSignal(asStepKey("ready"), "ready"),
						]),
					);
					return "fresh";
				},
			},
			{
				name: "dependent",
				version: 1,
				async run(ctx) {
					await ctx.waitForSignal(asStepKey("go"), "go");
					return (await ctx.waitChildren(asStepKey("join-owner"), [owner], "allSettled")).status;
				},
			},
		];
		const open = async () => {
			const engine = await createEngine(new MemoryJournalBackend({}, shared), { setTimer: () => () => {} });
			engines.push(engine);
			for (const handler of handlers) engine.execution.registerHandler(handler);
			return engine;
		};
		const original = await open();
		for (const [runId, handler] of [
			[dependent, "dependent"],
			[owner, "owner"],
		] as const) {
			await original.execution.startRun({
				runId,
				streamId: asStreamId(runId),
				requestId: asRequestId("start"),
				handler,
				input: null,
				pinned: null,
				startSeq: 0,
			});
		}
		await original.execution.resume();
		await expect.poll(async () => (await original.execution.getRun(owner))?.state).toBe("waiting");
		await expect.poll(async () => (await original.execution.getRun(dependent))?.state).toBe("sleeping");
		await original.close();
		await records.compareAndSetRecord("library", "terminal-result", null, "cached");
		const reopened = await open();
		try {
			await reopened.execution.signal(owner, "ready", asRequestId("ready"), null);
			await reopened.execution.resume();
			await entered.promise;
			await reopened.execution.signal(dependent, "go", asRequestId("go"), null);
			await reopened.execution.resume();
			await expect.poll(async () => (await reopened.execution.getRun(dependent))?.state).toMatch(/waiting|terminal/);
			release.resolve();
			expect(await reopened.execution.waitForRun(owner)).toEqual({ status: "completed", value: "cached" });
			expect(await reopened.execution.waitForRun(dependent)).toEqual({
				status: "completed",
				value: "settled",
			});
			expect((await reopened.inspect.getJournal(dependent)).find((row) => row.stepKey === "join-owner")?.value).toEqual(
				{
					status: "settled",
					ended: [{ runId: owner, outcome: { status: "completed", value: "cached" } }],
				},
			);
		} finally {
			release.resolve();
		}
	});

	it("publishes a revisited child dependency for the current lease before another worker checks it", async () => {
		const backend = new MemoryJournalBackend();
		const owner = asRunId("replayed-owner");
		const dependent = asRunId("replayed-dependent");
		for (const runId of [owner, dependent]) {
			await backend.startRun(
				{
					runId,
					streamId: asStreamId(runId),
					requestId: asRequestId("start"),
					handler: "wait",
					input: null,
					pinned: null,
					startSeq: 0,
				},
				1000,
			);
		}
		const first = (await backend.claimRun(owner, "original", 100, 1000))!;
		await backend.commitStepOutcome(
			owner,
			first.leaseEpoch,
			{
				stepKey: asStepKey("join"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "wait",
				policy: "safe",
				status: "parked",
				park: { runIds: [dependent], policy: "allSettled" },
				handlerVersion: 1,
				startedAt: 1000,
			},
			[],
			1000,
		);
		const contexts = await Promise.all(
			[owner, dependent].map(async (runId) => {
				const run = (await backend.claimRun(runId, "worker", 100, 1100))!;
				const inv = new ActiveInvocation(
					run,
					{ name: "wait", version: 1, run: async () => null },
					await backend.getJournal(runId),
					() => false,
					() => {},
					null,
				);
				const host: JournalStepHost = {
					backend,
					middleware: {},
					now: () => 1100,
					currentTime: async () => 1100,
					isCrashed: () => false,
					getLocalRegistryVersion: () => 0,
					flushPendingPatches: async () => {},
					afterStepCommitted: () => {},
					cancelRunFrom: async () => {},
					trackStepTimer: (timer) => () => clearTimeout(timer),
					getActiveWaitTargets: () => [],
				};
				return { ctx: createJournalStepContext(host, inv, ""), inv };
			}),
		);
		const [a, b] = contexts;
		void a!.ctx.waitChildren(asStepKey("join"), [dependent], "allSettled");
		await expect.poll(() => a!.inv.blockedWaits.length).toBe(1);
		expect((await backend.getJournal(owner))[0]?.leaseEpoch).toBe(a!.inv.run.leaseEpoch);
		await expect(b!.ctx.waitChildren(asStepKey("join"), [owner], "allSettled")).rejects.toMatchObject({
			code: "wait_cycle",
		});
	});
});
