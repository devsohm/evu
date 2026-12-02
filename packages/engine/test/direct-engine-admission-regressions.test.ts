import { describe, expect, it } from "vitest";
import {
	asRequestId,
	asRunId,
	asStreamId,
	createDirectEngine,
	memoryStore,
	PreconditionFailedError,
	type EventStore,
	type SubmissionDraft,
} from "../src/index.ts";

describe("DirectEngine admission reservations", () => {
	it.each(["stream", "record"])("reserves a run ID during %s admission and preserves request replay", async (stage) => {
		const base = memoryStore();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const streamId = asStreamId(`reserved-${stage}`);
		const otherStreamId = asStreamId(`other-${stage}`);
		const runId = asRunId(`reserved-run-${stage}`);
		const events: EventStore = {
			...base,
			async getStream(id) {
				if (stage === "stream" && id === streamId) {
					entered.resolve();
					await release.promise;
				}
				return base.getStream(id);
			},
			async compareAndSetRecord(...args) {
				if (stage === "record") {
					entered.resolve();
					await release.promise;
				}
				return base.compareAndSetRecord(...args);
			},
		};
		const engine = createDirectEngine(events);
		let calls = 0;
		engine.execution.registerHandler({
			name: "reserved-handler",
			version: 1,
			async run(_ctx, input) {
				calls++;
				return input;
			},
		});
		const draft = {
			streamId,
			requestId: asRequestId(`submit-${stage}`),
			kind: "input",
			payload: "original",
			startHandler: { handler: "reserved-handler", runId, input: "original", pinned: null },
			...(stage === "record" ? { record: { namespace: "admission", key: stage, value: "original" } } : {}),
		} satisfies SubmissionDraft;
		const pending = engine.execution.submit(draft);
		try {
			await entered.promise;
			await expect(
				engine.execution.startRun({
					streamId: otherStreamId,
					runId,
					requestId: asRequestId("competing-start"),
					handler: "reserved-handler",
					input: "replacement",
					pinned: null,
					startSeq: 0,
				}),
			).rejects.toThrow(PreconditionFailedError);
			await expect(
				engine.execution.submit({
					streamId: otherStreamId,
					requestId: asRequestId("competing-submit"),
					kind: "input",
					payload: "replacement",
					startHandler: { handler: "reserved-handler", runId, input: "replacement", pinned: null },
				}),
			).rejects.toThrow(PreconditionFailedError);
			expect(await engine.execution.listInbox("stream", otherStreamId)).toEqual([]);
			const duplicate = engine.execution.submit(draft);
			release.resolve();
			const admitted = await pending;
			expect(admitted).toMatchObject({ status: "admitted", runId, deduplicated: false });
			expect(await duplicate).toEqual({ ...admitted, deduplicated: true });
			expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: "original" });
			expect(
				await engine.execution.startRun({
					streamId,
					runId,
					requestId: draft.requestId,
					handler: "reserved-handler",
					input: "original",
					pinned: null,
					startSeq: 0,
				}),
			).toEqual({ runId, deduplicated: true });
			expect(calls).toBe(1);
			expect((await engine.execution.inspect()).map((run) => run.streamId)).toEqual([streamId]);
		} finally {
			release.resolve();
			await pending.catch(() => {});
			await engine.close?.();
		}
	});

	it.each(["stream", "record"])("releases a run ID after failed %s admission", async (stage) => {
		const base = memoryStore();
		const failure = new Error(`failed ${stage}`);
		const events: EventStore = {
			...base,
			async getStream(id) {
				if (stage === "stream") throw failure;
				return base.getStream(id);
			},
			async compareAndSetRecord(...args) {
				if (stage === "record") throw failure;
				return base.compareAndSetRecord(...args);
			},
		};
		const engine = createDirectEngine(events);
		const runId = asRunId(`failed-${stage}`);
		const streamId = asStreamId(`failed-${stage}`);
		engine.execution.registerHandler({
			name: "retry-handler",
			version: 1,
			async run() {
				return "retry-completed";
			},
		});
		try {
			await expect(
				engine.execution.submit({
					streamId,
					requestId: asRequestId("failed-admit"),
					kind: "input",
					payload: null,
					startHandler: { handler: "retry-handler", runId, input: null, pinned: null },
					...(stage === "record" ? { record: { namespace: "admission", key: stage, value: null } } : {}),
				}),
			).rejects.toBe(failure);
			expect(await engine.execution.listInbox("stream", streamId)).toEqual([]);
			expect(
				await engine.execution.startRun({
					streamId,
					runId,
					requestId: asRequestId("retry-start"),
					handler: "retry-handler",
					input: null,
					pinned: null,
					startSeq: 0,
				}),
			).toEqual({ runId, deduplicated: false });
			expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: "retry-completed" });
		} finally {
			await engine.close?.();
		}
	});

	it("reserves the explicit ID of a follow-up while loading its stream", async () => {
		const base = memoryStore();
		const entered = Promise.withResolvers<void>();
		const releaseLookup = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const followUpStarted = Promise.withResolvers<void>();
		const streamId = asStreamId("follow-up-reservation");
		const firstRunId = asRunId("first-run");
		const followUpId = asRunId("follow-up-run");
		const engine = createDirectEngine({
			...base,
			async getStream(id) {
				entered.resolve();
				await releaseLookup.promise;
				return base.getStream(id);
			},
		});
		engine.execution.registerHandler({
			name: "first",
			version: 1,
			async run() {
				await releaseFirst.promise;
				return "first";
			},
		});
		engine.execution.registerHandler({
			name: "follow-up",
			version: 1,
			async run() {
				followUpStarted.resolve();
				return "follow-up";
			},
		});
		try {
			await engine.execution.startRun({
				streamId,
				runId: firstRunId,
				requestId: asRequestId("first-start"),
				handler: "first",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await engine.execution.submit({
				streamId,
				requestId: asRequestId("queued-follow-up"),
				kind: "input",
				payload: null,
				startHandler: { handler: "follow-up", runId: followUpId, input: null, pinned: null },
			});
			releaseFirst.resolve();
			await entered.promise;
			await expect(
				engine.execution.startRun({
					streamId: asStreamId("competing-follow-up"),
					runId: followUpId,
					requestId: asRequestId("competing-follow-up"),
					handler: "follow-up",
					input: null,
					pinned: null,
					startSeq: 0,
				}),
			).rejects.toThrow(PreconditionFailedError);
			releaseLookup.resolve();
			await followUpStarted.promise;
			expect(await engine.execution.waitForRun(followUpId)).toEqual({ status: "completed", value: "follow-up" });
			expect((await engine.execution.getRun(followUpId))?.streamId).toBe(streamId);
		} finally {
			releaseFirst.resolve();
			releaseLookup.resolve();
			await engine.close?.();
		}
	});

	it("does not launch a queued follow-up whose ID another stream is admitting", async () => {
		const base = memoryStore();
		const entered = Promise.withResolvers<void>();
		const releaseLookup = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const streamId = asStreamId("owner-admitting");
		const otherStreamId = asStreamId("queued-contender");
		const runId = asRunId("reserved-for-owner");
		const firstRunId = asRunId("queued-first");
		const calledStreams: string[] = [];
		const engine = createDirectEngine({
			...base,
			async getStream(id) {
				if (id === streamId) {
					entered.resolve();
					await releaseLookup.promise;
				}
				return base.getStream(id);
			},
		});
		engine.execution.registerHandler({
			name: "owner",
			version: 1,
			async run(ctx) {
				calledStreams.push(ctx.streamId);
				return "owner";
			},
		});
		engine.execution.registerHandler({
			name: "contender",
			version: 1,
			async run() {
				await releaseFirst.promise;
				return "contender";
			},
		});
		const pending = engine.execution.submit({
			streamId,
			requestId: asRequestId("owner-request"),
			kind: "input",
			payload: null,
			startHandler: { handler: "owner", runId, input: null, pinned: null },
		});
		try {
			await entered.promise;
			await engine.execution.startRun({
				streamId: otherStreamId,
				runId: firstRunId,
				requestId: asRequestId("contender-start"),
				handler: "contender",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await engine.execution.submit({
				streamId: otherStreamId,
				requestId: asRequestId("contender-follow-up"),
				kind: "input",
				payload: null,
				startHandler: { handler: "owner", runId, input: null, pinned: null },
			});
			releaseFirst.resolve();
			await engine.execution.waitForRun(firstRunId);
			releaseLookup.resolve();
			await pending;
			expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: "owner" });
			expect((await engine.execution.getRun(runId))?.streamId).toBe(streamId);
			expect(calledStreams).toEqual([streamId]);
		} finally {
			releaseFirst.resolve();
			releaseLookup.resolve();
			await pending.catch(() => {});
			await engine.close?.();
		}
	});

	it("transfers a failed admission's ID to a queued follow-up without releasing the new reservation", async () => {
		const base = memoryStore();
		const firstEntered = Promise.withResolvers<void>();
		const followUpEntered = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		const releaseFollowUp = Promise.withResolvers<void>();
		const started = Promise.withResolvers<void>();
		const failure = new Error("first admission failed");
		let reads = 0;
		const engine = createDirectEngine({
			...base,
			async getStream(id) {
				if (++reads === 1) {
					firstEntered.resolve();
					await releaseFirst.promise;
					throw failure;
				}
				followUpEntered.resolve();
				await releaseFollowUp.promise;
				return base.getStream(id);
			},
		});
		const streamId = asStreamId("failed-admission-follow-up");
		const runId = asRunId("reused-after-error");
		engine.execution.registerHandler({
			name: "retry-follow-up",
			version: 1,
			async run() {
				started.resolve();
				return "retried";
			},
		});
		const pending = engine.execution.submit({
			streamId,
			requestId: asRequestId("failed-first"),
			kind: "input",
			payload: null,
			startHandler: { handler: "retry-follow-up", runId, input: null, pinned: null },
		});
		try {
			await firstEntered.promise;
			await engine.execution.submit({
				streamId,
				requestId: asRequestId("queued-retry"),
				kind: "input",
				payload: null,
				startHandler: { handler: "retry-follow-up", runId, input: null, pinned: null },
			});
			releaseFirst.resolve();
			await expect(pending).rejects.toBe(failure);
			await followUpEntered.promise;
			await expect(
				engine.execution.startRun({
					streamId: asStreamId("other-follow-up"),
					runId,
					requestId: asRequestId("competing-retry"),
					handler: "retry-follow-up",
					input: null,
					pinned: null,
					startSeq: 0,
				}),
			).rejects.toThrow(PreconditionFailedError);
			releaseFollowUp.resolve();
			await started.promise;
			expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: "retried" });
		} finally {
			releaseFirst.resolve();
			releaseFollowUp.resolve();
			await pending.catch(() => {});
			await engine.close?.();
		}
	});

	it("rejects a signal payload before reserving its request ID or ordinal", async () => {
		const engine = createDirectEngine(memoryStore());
		const release = Promise.withResolvers<void>();
		const runId = asRunId("valid-signal-retry");
		const requestId = asRequestId("same-signal-request");
		engine.execution.registerHandler({
			name: "held",
			version: 1,
			async run() {
				await release.promise;
				return "done";
			},
		});
		try {
			await engine.execution.startRun({
				streamId: asStreamId("signal-retry"),
				runId,
				requestId: asRequestId("start-held"),
				handler: "held",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await expect(engine.execution.signal(runId, "go", requestId, Number.NaN)).rejects.toThrow(TypeError);
			expect(await engine.execution.signal(runId, "go", requestId, "valid")).toBe("delivered");
			expect(await engine.execution.listInbox("run", runId)).toMatchObject([
				{ id: "sig:1", requestId, ordinal: 1, payload: "valid", state: "pending" },
			]);
			release.resolve();
			await engine.execution.waitForRun(runId);
			expect(await engine.execution.signal(runId, "go", requestId, "valid")).toBe("duplicate");
			expect(await engine.execution.signal(runId, "other", requestId, "valid")).toBe("invalid");
			expect(await engine.execution.signal(runId, "go", asRequestId("terminal-request"), Number.NaN)).toBe("closed");
		} finally {
			release.resolve();
			await engine.close?.();
		}
	});
});
