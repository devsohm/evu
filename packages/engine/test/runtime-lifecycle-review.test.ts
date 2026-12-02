import { describe, expect, it } from "vitest";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createDirectEngine,
	createEngine,
	memoryEngine,
	MemoryJournalBackend,
	memoryStore,
	type RunId,
} from "../src/index.ts";

it.each([
	{ supportsAbortHook: false, legacyReason: false },
	{ supportsAbortHook: false, legacyReason: true },
	{ supportsAbortHook: true, legacyReason: false },
])(
	"handles completion after accepted cancellation ($supportsAbortHook, $legacyReason)",
	async ({ supportsAbortHook, legacyReason }) => {
		const backend = new MemoryJournalBackend();
		const getRun = backend.getRun.bind(backend);
		backend.getRun = async (id: RunId) => {
			const run = await getRun(id);
			return legacyReason && run?.cancelRequested ? { ...run, cancelReason: undefined } : run;
		};
		const engine = await createEngine(backend);
		const entered = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		const runId = asRunId("cancelled-during-run");
		try {
			engine.execution.registerHandler({
				name: "held",
				version: 1,
				supportsAbortHook,
				async run(ctx) {
					entered.resolve(ctx.signal);
					await release.promise;
					return "normal result";
				},
			});
			await engine.execution.startRun({
				streamId: asStreamId("stream"),
				runId,
				requestId: asRequestId("start"),
				handler: "held",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await engine.execution.resume();
			const signal = await entered.promise;
			await engine.execution.cancel(runId, "timeout");
			expect(signal.aborted).toBe(true);
			release.resolve();
			expect(await engine.execution.waitForRun(runId)).toEqual(
				supportsAbortHook
					? { status: "completed", value: "normal result" }
					: { status: "cancelled", reason: legacyReason ? "run_cancelled" : "timeout" },
			);
		} finally {
			release.resolve();
			await engine.close();
		}
	},
);

describe.each(["direct", "journal"] as const)("%s run lifecycle", (mode) => {
	it("distinguishes explicit null child input from inheriting the parent's pinned value", async () => {
		const engine = mode === "direct" ? createDirectEngine(memoryStore()) : await memoryEngine();
		const runId = asRunId("pinned-parent");
		try {
			engine.execution.registerHandler({ name: "child", version: 1, run: async (ctx) => ctx.pinned });
			engine.execution.registerHandler({
				name: "parent",
				version: 1,
				async run(ctx) {
					const inherited = await ctx.spawnChild(asStepKey("inherit"), "child", null);
					const explicit = await ctx.spawnChild(asStepKey("explicit"), "child", null, { pinned: null });
					const first = await inherited.join();
					const second = await explicit.join();
					if (first.status !== "completed" || second.status !== "completed") throw new Error("Child did not complete");
					return { inherited: first.value, explicit: second.value };
				},
			});
			await engine.execution.startRun({
				streamId: asStreamId("pinned"),
				runId,
				requestId: asRequestId("start"),
				handler: "parent",
				input: null,
				pinned: { parentValue: "inherited" },
				startSeq: 0,
			});
			await engine.execution.resume();
			expect(await engine.execution.waitForRun(runId)).toEqual({
				status: "completed",
				value: {
					inherited: { parentValue: "inherited" },
					explicit: null,
				},
			});
		} finally {
			await engine.close?.();
		}
	});

	it("reports a failed run when a thrown value cannot be printed", async () => {
		const engine = mode === "direct" ? createDirectEngine(memoryStore()) : await memoryEngine();
		const failure = Object.create(null);
		failure.message = "handler failed";
		failure.context = failure;
		const runId = asRunId("unprintable-error");
		try {
			engine.execution.registerHandler({
				name: "fails",
				version: 1,
				async run() {
					throw failure;
				},
			});
			await engine.execution.startRun({
				streamId: asStreamId("stream"),
				runId,
				requestId: asRequestId("start"),
				handler: "fails",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await engine.execution.resume();
			expect(await engine.execution.waitForRun(runId)).toMatchObject({
				status: "failed",
				error: { name: "Error", message: expect.any(String) },
			});
		} finally {
			await engine.close?.();
		}
	});
});

it("closes a direct signal wait at the deadline before its timer runs", async () => {
	let now = 100;
	const waiting = Promise.withResolvers<void>();
	const engine = createDirectEngine(memoryStore(), {
		now: () => now,
		setTimer() {
			waiting.resolve();
			return () => {};
		},
	});
	const runId = asRunId("direct-deadline");
	try {
		engine.execution.registerHandler({
			name: "wait",
			version: 1,
			async run(ctx) {
				return ctx.waitForSignal(asStepKey("wait"), "ready", 10);
			},
		});
		await engine.execution.startRun({
			streamId: asStreamId("stream"),
			runId,
			requestId: asRequestId("start"),
			handler: "wait",
			input: null,
			pinned: null,
			startSeq: 0,
		});
		await waiting.promise;
		now = 110;
		expect(await engine.execution.signal(runId, "ready", asRequestId("late"), "late")).toBe("closed");
		expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: { status: "timed_out" } });
	} finally {
		await engine.close?.();
	}
});

it("finishes wake notifications without arming a timer when a listener closes the journal engine", async () => {
	const now = () => 1000;
	const closed = Promise.withResolvers<void>();
	const timers = new Map<() => void, number>();
	const notices: (number | undefined)[] = [];
	const engine = await createEngine(new MemoryJournalBackend({ now }), {
		now,
		setTimer(callback, delay) {
			timers.set(callback, delay);
			return () => timers.delete(callback);
		},
	});
	engine.execution.onWake!((wakeAt) => {
		if (wakeAt === 1100) closed.resolve(engine.close());
	});
	engine.execution.onWake!((wakeAt) => notices.push(wakeAt));
	try {
		engine.execution.registerHandler({
			name: "sleep",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("sleep"), 100);
				return null;
			},
		});
		await engine.execution.startRun({
			streamId: asStreamId("stream"),
			runId: asRunId("close-on-wake"),
			requestId: asRequestId("start"),
			handler: "sleep",
			input: null,
			pinned: null,
			startSeq: 0,
		});
		await engine.execution.resume();
		await closed.promise;
		expect(notices).toContain(1100);
		expect([...timers.values()]).toEqual([]);
	} finally {
		await engine.close();
	}
});
