import { describe, expect, it } from "vitest";
import { createEngineConformance } from "../src/conformance/index.ts";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createBroadcastStreamSink,
	createEmptyMemoryState,
	createEngine,
	createMemoryStreamSink,
	createNoopStreamSink,
	JournalEngineImpl,
	MemoryJournalBackend,
	memoryEngine,
	memoryStore,
} from "../src/index.ts";

describe("@evu/engine conformance (memoryEngine)", () => {
	const cases = createEngineConformance({
		createHarness: async (opts) => {
			let clock = 1_000_000;
			const sharedState = createEmptyMemoryState();
			const opened: JournalEngineImpl[] = [];
			const openEngine = async (ownerId: string, leaseMs?: number, skipReopen = false) => {
				const backend = new MemoryJournalBackend({ now: () => clock }, sharedState);
				const eng = await createEngine(backend, {
					ownerId,
					leaseMs: leaseMs ?? opts?.leaseMs ?? 30_000,
					...(opts?.disableLeaseRenewal ? { leaseRenewMs: Number.POSITIVE_INFINITY } : {}),
					now: () => clock,
					skipReopen,
				});
				opened.push(eng);
				return eng;
			};
			let current = await openEngine("worker-1", opts?.leaseMs);
			return {
				get engine() {
					return current;
				},
				now: () => clock,
				advanceTime: async (ms: number) => {
					clock += ms;
					await current.execution.resume();
				},
				crashAndReopen: async () => {
					current.abortForCrashTest();
					current = await openEngine(`worker-reopen-${opened.length}`, opts?.leaseMs);
					return current;
				},
				openSecondWorker: async (workerOpts) =>
					openEngine(workerOpts?.ownerId ?? "worker-2", workerOpts?.leaseMs, true),
				cleanup: async () => {
					for (const eng of opened) await eng.close();
				},
			};
		},
	});

	for (const testCase of cases) {
		it(`case ${testCase.id}: ${testCase.name}`, async () => {
			const res = await testCase.run();
			if (testCase.id === 7) {
				expect(res.status).toBe("skipped");
			} else {
				expect(res.status).toBe("passed");
			}
		});
	}
});

describe("@evu/engine utilities", () => {
	it("supports standalone memoryStore, CAS records, StreamSink, middleware, and non-throwing suspend", async () => {
		const store = memoryStore();
		const s = asStreamId("s1");
		await store.createStream(s);
		const appended = await store.append(s, [{ type: "msg", payload: { hi: true }, schemaVersion: 1 }]);
		expect(appended.headSeq).toBe(1);
		const cas1 = await store.compareAndSetRecord("subs", "k1", null, { state: "queued" });
		expect(cas1).toEqual({ ok: true, version: 1 });
		const casBad = await store.compareAndSetRecord("subs", "k1", null, { state: "other" });
		expect(casBad).toEqual({ ok: false, currentVersion: 1 });
		const cas2 = await store.compareAndSetRecord("subs", "k1", 1, { state: "placed" });
		expect(cas2).toEqual({ ok: true, version: 2 });
		expect(await store.getRecord("subs", "k1")).toEqual({
			namespace: "subs",
			key: "k1",
			value: { state: "placed" },
			version: 2,
		});

		const noop = createNoopStreamSink();
		noop.emit(s, { type: "turn_done" });
		const memSink = createMemoryStreamSink();
		memSink.emit(s, { type: "text_delta", text: "hi" });
		expect(memSink.eventsFor(s)).toEqual([{ type: "text_delta", text: "hi" }]);
		memSink.clear();
		expect(memSink.events).toHaveLength(0);

		const broadcast = createBroadcastStreamSink();
		const received: string[] = [];
		const unsub = broadcast.subscribe(s, (e) => received.push(e.type));
		broadcast.emit(s, { type: "turn_done" });
		unsub();
		broadcast.emit(s, { type: "turn_done" });
		expect(received).toEqual(["turn_done"]);

		// Verify finally block does NOT run when run suspends on waitForSignal (Opus Q3 check!)
		let finallyRuns = 0;
		const wrappedSteps: string[] = [];
		const eng = await memoryEngine({
			middleware: [
				{
					wrapStep: async (next, meta, sig) => {
						wrappedSteps.push(meta.key);
						return next(sig);
					},
				},
			],
		});
		try {
			eng.execution.registerHandler({
				name: "suspend-clean",
				version: 1,
				async run(ctx) {
					try {
						const nowVal = await ctx.now(asStepKey("t"));
						const seed = await ctx.randomSeed(asStepKey("r"));
						const id = await ctx.uuid(asStepKey("u"));
						const sig = await ctx.waitForSignal(asStepKey("w"), "go");
						return { nowVal, seed, id, sig } as unknown as Record<string, never>;
					} finally {
						finallyRuns++;
					}
				},
			});
			const runId = asRunId("r-clean");
			await eng.execution.startRun({
				streamId: s,
				runId,
				requestId: asRequestId("req-clean"),
				handler: "suspend-clean",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			await eng.execution.resume();
			await new Promise((r) => setTimeout(r, 30));
			expect((await eng.execution.getRun(runId))?.state).toBe("sleeping");
			expect(finallyRuns).toBe(0);

			await eng.execution.signal(runId, "go", asRequestId("go-1"), "ok");
			const out = await eng.execution.waitForRun(runId);
			expect(out.status).toBe("completed");
			expect(finallyRuns).toBe(1);
			expect(wrappedSteps).toContain("t");
		} finally {
			await eng.close();
		}
	});
});
