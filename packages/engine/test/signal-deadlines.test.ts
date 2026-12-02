import { setImmediate } from "node:timers/promises";
import { describe, expect, it } from "vitest";
import {
	MemoryJournalBackend,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEngine,
	type JournalEngineImpl,
} from "../src/index.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";

async function until(check: () => Promise<boolean>): Promise<void> {
	for (let turn = 0; turn < 500; turn++) {
		if (await check()) return;
		await setImmediate();
	}
	throw new Error("Engine did not reach the expected state");
}

const runId = asRunId("signal-deadline-run");

async function start(engine: JournalEngineImpl, state: "running" | "sleeping" = "sleeping"): Promise<void> {
	await engine.execution.startRun({
		streamId: asStreamId("signal-deadline-stream"),
		runId,
		requestId: asRequestId("start"),
		handler: "wait",
		input: {},
		pinned: {},
		startSeq: 0,
	});
	await engine.execution.resume();
	await until(async () => (await engine.execution.getRun(runId))?.state === state);
}

async function finish(engine: JournalEngineImpl) {
	await until(async () => {
		const state = (await engine.execution.getRun(runId))?.state;
		return state === "terminal" || state === "faulted";
	});
	return engine.execution.waitForRun(runId);
}

describe.each([
	{ name: "Memory", open: async (now: () => number) => new MemoryJournalBackend({ now }) },
	{ name: "Node SQLite", open: (now: () => number) => openNodeSqliteJournalBackend(":memory:", { now }) },
])("$name signal deadline receipts", ({ open }) => {
	it.each([
		{ timeoutMs: 100, receivedAt: 1099, value: { status: "signaled", value: "answer" } },
		{ timeoutMs: 100, receivedAt: 1100, value: { status: "timed_out" } },
		{ timeoutMs: 100, receivedAt: 1101, value: { status: "timed_out" } },
		{ timeoutMs: 0, receivedAt: 1000, value: { status: "signaled", value: "answer" } },
		{ timeoutMs: 0, receivedAt: 1001, value: { status: "timed_out" } },
	])(
		"uses arrival time $receivedAt during the first inbox read of a $timeoutMs ms wait",
		async ({ timeoutMs, receivedAt, value }) => {
			let clock = 1000;
			const backend = await open(() => clock);
			const lookupStarted = Promise.withResolvers<void>();
			const releaseLookup = Promise.withResolvers<void>();
			const listInbox = backend.listInbox.bind(backend);
			backend.listInbox = async (...args) => {
				lookupStarted.resolve();
				await releaseLookup.promise;
				return listInbox(...args);
			};
			const engine = await createEngine(backend, { now: () => clock, setTimer: () => () => {} });
			let invocations = 0;
			engine.execution.registerHandler({
				name: "wait",
				version: 1,
				async run(ctx) {
					invocations++;
					return ctx.waitForSignal(asStepKey("answer"), "answer", timeoutMs);
				},
			});
			try {
				await start(engine, "running");
				await lookupStarted.promise;
				clock = receivedAt;
				expect(await engine.execution.signal(runId, "answer", asRequestId("receive"), "answer")).toBe("delivered");
				releaseLookup.resolve();
				expect(await finish(engine)).toEqual({ status: "completed", value });
				expect(invocations).toBe(1);
				expect(await engine.inspect.getJournal(runId)).toMatchObject([{ startedAt: 1000, completedAt: receivedAt }]);
			} finally {
				releaseLookup.resolve();
				await engine.close();
			}
		},
	);

	it.each([
		{ receivedAt: 1099, value: { status: "signaled", value: "answer" }, deliveredStepKey: "answer" },
		{ receivedAt: 1100, value: { status: "timed_out" }, deliveredStepKey: undefined },
		{ receivedAt: 1101, value: { status: "timed_out" }, deliveredStepKey: undefined },
		{ receivedAt: 1099, value: { status: "cancelled", reason: "run_cancelled" }, deliveredStepKey: undefined },
	])(
		"uses receipt time $receivedAt when an empty inbox read crosses the deadline ($value.status)",
		async ({ receivedAt, value, deliveredStepKey }) => {
			let clock = 1000;
			const backend = await open(() => clock);
			const snapshotTaken = Promise.withResolvers<number>();
			const releaseLookup = Promise.withResolvers<void>();
			const listInbox = backend.listInbox.bind(backend);
			backend.listInbox = async (...args) => {
				const inbox = await listInbox(...args);
				snapshotTaken.resolve(inbox.length);
				await releaseLookup.promise;
				return inbox;
			};
			const engine = await createEngine(backend, { now: () => clock, setTimer: () => () => {} });
			engine.execution.registerHandler({
				name: "wait",
				version: 1,
				async run(ctx) {
					const answer = await ctx.waitForSignal(asStepKey("answer"), "answer", 100);
					await ctx.sleep(asStepKey("replay"), 100);
					return answer;
				},
			});
			try {
				await start(engine, "running");
				expect(await snapshotTaken.promise).toBe(0);
				clock = receivedAt;
				expect(await engine.execution.signal(runId, "answer", asRequestId("receive"), "answer")).toBe("delivered");
				clock = Math.max(clock, 1100);
				const cancelled = value.status === "cancelled";
				if (cancelled) await engine.execution.cancel(runId);
				releaseLookup.resolve();
				if (!cancelled) {
					await until(async () => (await engine.execution.getRun(runId))?.state === "sleeping");
					clock += 100;
					await engine.execution.resume();
				}
				expect(await finish(engine)).toEqual(cancelled ? value : { status: "completed", value });
				const receipts = await listInbox("run", runId);
				expect(receipts).toMatchObject([
					{
						requestId: "receive",
						signalReceivedAt: receivedAt,
						state: deliveredStepKey === undefined ? "pending" : "delivered",
					},
				]);
				expect(receipts[0]?.deliveredStepKey).toBe(deliveredStepKey);
			} finally {
				releaseLookup.resolve();
				await engine.close();
			}
		},
	);

	it.each([
		{ receivedAt: 1100, boundary: "at" },
		{ receivedAt: 1101, boundary: "after" },
	])("closes admission $boundary the deadline after the run has been claimed", async ({ receivedAt }) => {
		let clock = 1000;
		const backend = await open(() => clock);
		const engine = await createEngine(backend, { now: () => clock, setTimer: () => () => {} });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let invocations = 0;
		engine.execution.registerHandler({
			name: "wait",
			version: 1,
			async run(ctx) {
				if (++invocations === 2) {
					entered.resolve();
					await release.promise;
				}
				return ctx.waitForSignal(asStepKey("answer"), "answer", 100);
			},
		});
		try {
			await start(engine);
			clock = 1100;
			await until(async () => {
				await engine.execution.resume();
				return invocations === 2;
			});
			await entered.promise;
			const claimed = await engine.inspect.getRunRecord(runId);
			expect(claimed?.state).toBe("running");
			expect(claimed?.waitMeta).toBeUndefined();
			clock = receivedAt;
			const delivery = await engine.execution.signal(runId, "answer", asRequestId("late"), { text: "late" });
			release.resolve();
			const outcome = await finish(engine);
			expect({ delivery, outcome }).toEqual({
				delivery: "closed",
				outcome: { status: "completed", value: { status: "timed_out" } },
			});
			expect(await engine.execution.listInbox("run", runId)).toEqual([]);
		} finally {
			release.resolve();
			await engine.close();
		}
	});

	it("consumes a receipt admitted before the deadline when resumed after it", async () => {
		let clock = 1000;
		const backend = await open(() => clock);
		const engine = await createEngine(backend, { now: () => clock, setTimer: () => () => {} });
		engine.execution.registerHandler({
			name: "wait",
			version: 1,
			run: (ctx) => ctx.waitForSignal(asStepKey("answer"), "answer", 100),
		});
		try {
			await start(engine);
			clock = 1099;
			expect(await backend.deliverSignal(runId, "answer", asRequestId("early"), { text: "early" }, clock)).toBe(
				"delivered",
			);
			expect((await engine.execution.getRun(runId))?.state).toBe("pending");
			clock = 1200;
			expect(await engine.execution.signal(runId, "answer", asRequestId("late"), { text: "late" })).toBe("closed");
			await engine.execution.resume();
			expect(await finish(engine)).toEqual({
				status: "completed",
				value: { status: "signaled", value: { text: "early" } },
			});
			expect(
				(await engine.execution.listInbox("run", runId)).map(({ requestId, state, deliveredStepKey }) => ({
					requestId,
					state,
					deliveredStepKey,
				})),
			).toEqual([{ requestId: "early", state: "delivered", deliveredStepKey: "answer" }]);
		} finally {
			await engine.close();
		}
	});

	it.each([false, true])(
		"keeps a late receipt for the open parallel same-name wait (long first: %s)",
		async (longFirst) => {
			let clock = 1000;
			const backend = await open(() => clock);
			const engine = await createEngine(backend, { now: () => clock, setTimer: () => () => {} });
			engine.execution.registerHandler({
				name: "wait",
				version: 1,
				async run(ctx) {
					const short = () => ctx.waitForSignal(asStepKey("short"), "answer", 100);
					const long = () => ctx.waitForSignal(asStepKey("long"), "answer", 200);
					return [...(await ctx.all(longFirst ? [long, short] : [short, long]))];
				},
			});
			try {
				await start(engine);
				clock = 1150;
				expect(await engine.execution.signal(runId, "answer", asRequestId("open-peer"), { text: "for-long" })).toBe(
					"delivered",
				);
				await engine.execution.resume();
				await until(async () =>
					(await engine.inspect.getJournal(runId)).some(
						(entry) => entry.stepKey === "short" && entry.status === "completed",
					),
				);
				clock = 1200;
				await engine.execution.resume();
				const short = { status: "timed_out" };
				const long = { status: "signaled", value: { text: "for-long" } };
				expect(await finish(engine)).toEqual({ status: "completed", value: longFirst ? [long, short] : [short, long] });
				expect(
					(await engine.execution.listInbox("run", runId)).map(({ state, deliveredStepKey }) => ({
						state,
						deliveredStepKey,
					})),
				).toEqual([{ state: "delivered", deliveredStepKey: "long" }]);
			} finally {
				await engine.close();
			}
		},
	);

	it("opens a later same-name wait after an earlier wait times out", async () => {
		let clock = 1000;
		const backend = await open(() => clock);
		const engine = await createEngine(backend, { now: () => clock, setTimer: () => () => {} });
		engine.execution.registerHandler({
			name: "wait",
			version: 1,
			async run(ctx) {
				const first = await ctx.waitForSignal(asStepKey("first"), "answer", 100);
				const second = await ctx.waitForSignal(asStepKey("second"), "answer", 200);
				return { first, second };
			},
		});
		try {
			await start(engine);
			clock = 1100;
			await engine.execution.resume();
			await until(async () =>
				(await engine.inspect.getJournal(runId)).some(
					(entry) => entry.stepKey === "second" && entry.status === "parked",
				),
			);
			clock = 1150;
			expect(await engine.execution.signal(runId, "answer", asRequestId("second"), { text: "new-wait" })).toBe(
				"delivered",
			);
			expect(await finish(engine)).toEqual({
				status: "completed",
				value: { first: { status: "timed_out" }, second: { status: "signaled", value: { text: "new-wait" } } },
			});
			expect(
				(await engine.execution.listInbox("run", runId)).map(({ state, deliveredStepKey }) => ({
					state,
					deliveredStepKey,
				})),
			).toEqual([{ state: "delivered", deliveredStepKey: "second" }]);
		} finally {
			await engine.close();
		}
	});
});
