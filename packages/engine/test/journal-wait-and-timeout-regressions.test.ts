import { expect, it, vi } from "vitest";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEmptyMemoryState,
	createEngine,
	MemoryJournalBackend,
	ReplayDivergenceError,
	type StepContext,
} from "../src/index.ts";

const runId = asRunId("journal-wait-or-timeout");
const waitKey = asStepKey("reply");
const pauseKey = asStepKey("pause");

async function open(state = createEmptyMemoryState()) {
	return createEngine(new MemoryJournalBackend({ now: () => 1_000 }, state), {
		leaseRenewMs: Number.POSITIVE_INFINITY,
		setTimer: () => () => {},
	});
}

async function start(engine: Awaited<ReturnType<typeof open>>) {
	await engine.execution.startRun({
		runId,
		streamId: asStreamId("journal-wait-or-timeout"),
		requestId: asRequestId("start"),
		handler: "work",
		input: null,
		pinned: null,
		startSeq: 0,
	});
	await engine.execution.resume();
}

function wait(ctx: StepContext, single: boolean, timeoutMs?: number) {
	return single ? ctx.waitForSignal(waitKey, "answer", timeoutMs) : ctx.waitForSignals!(waitKey, ["answer"], timeoutMs);
}

it.each([
	{ original: "single", timedOut: false },
	{ original: "multi", timedOut: false },
	{ original: "single", timedOut: true },
])(
	"checks replaying a $original signal wait as the other form (timeout: $timedOut)",
	async ({ original, timedOut }) => {
		const state = createEmptyMemoryState();
		const before = await open(state);
		let after: Awaited<ReturnType<typeof open>> | undefined;
		const originalSingle = original === "single";
		try {
			before.execution.registerHandler({
				name: "work",
				version: 1,
				async run(ctx) {
					await wait(ctx, originalSingle, timedOut ? 0 : undefined);
					await ctx.waitForSignal(pauseKey, "resume");
					return null;
				},
			});
			await start(before);
			if (!timedOut) {
				expect(await before.execution.signal(runId, "answer", asRequestId("reply"), "hello")).toBe("delivered");
			}
			await expect
				.poll(async () => (await before.inspect.getJournal(runId)).find((row) => row.stepKey === pauseKey)?.status)
				.toBe("parked");
			await expect.poll(async () => (await before.execution.getRun(runId))?.state).toBe("sleeping");
			const journal = await before.inspect.getJournal(runId);
			await before.close();
			let receivedError: unknown;
			after = await open(state);
			after.execution.registerHandler({
				name: "work",
				version: 2,
				replayCompatibleWith: [1],
				async run(ctx) {
					try {
						const result = await wait(ctx, !originalSingle);
						await ctx.waitForSignal(pauseKey, "resume");
						return result;
					} catch (error) {
						receivedError = error;
						throw error;
					}
				},
			});
			expect(await after.execution.signal(runId, "resume", asRequestId("resume"), null)).toBe("delivered");
			const result = after.execution.waitForRun(runId, AbortSignal.timeout(1_000));
			if (timedOut) {
				await expect(result).resolves.toEqual({ status: "completed", value: { status: "timed_out" } });
			} else {
				await expect(result).rejects.toThrow(/reply/);
				expect(receivedError).toBeInstanceOf(ReplayDivergenceError);
				expect(receivedError).toMatchObject({ code: "replay_divergence", stepKey: waitKey });
				expect((await after.execution.getRun(runId))?.fault).toMatchObject({ code: "replay_divergence" });
			}
			expect((await after.inspect.getJournal(runId)).find((row) => row.stepKey === waitKey)).toEqual(
				journal.find((row) => row.stepKey === waitKey),
			);
		} finally {
			await before.close();
			await after?.close();
		}
	},
);

it.each(["times out", "finishes first"])(
	"honors a journal safe-step timeout after its first timer chunk (%s)",
	async (end) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const engine = await open();
		const entered = Promise.withResolvers<AbortSignal>();
		const released = Promise.withResolvers<string>();
		const maxNativeDelay = 2_147_483_647;
		try {
			engine.execution.registerHandler({
				name: "work",
				version: 1,
				async run(ctx) {
					const outcome = await ctx.step(
						asStepKey("slow"),
						"safe",
						(signal) => {
							signal.addEventListener("abort", () => released.reject(signal.reason), { once: true });
							entered.resolve(signal);
							return released.promise;
						},
						{ kind: "custom", timeoutMs: maxNativeDelay + 10_000 },
					);
					return outcome.status === "cancelled" ? { status: outcome.status, reason: outcome.reason } : outcome.status;
				},
			});
			await start(engine);
			const signal = await entered.promise;
			await vi.advanceTimersByTimeAsync(maxNativeDelay);
			expect(signal.aborted).toBe(false);
			expect(vi.getTimerCount()).toBe(1);
			if (end === "times out") {
				await vi.advanceTimersByTimeAsync(9_999);
				expect(signal.aborted).toBe(false);
				await vi.advanceTimersByTimeAsync(1);
				expect(signal.aborted).toBe(true);
				await expect(engine.execution.waitForRun(runId)).resolves.toEqual({
					status: "completed",
					value: { status: "cancelled", reason: "timeout" },
				});
			} else {
				released.resolve("done");
				await expect(engine.execution.waitForRun(runId)).resolves.toEqual({ status: "completed", value: "completed" });
			}
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			released.resolve("cleanup");
			await engine.close();
			vi.useRealTimers();
		}
	},
);
