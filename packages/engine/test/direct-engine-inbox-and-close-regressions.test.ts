import { describe, expect, it } from "vitest";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createDirectEngine,
	memoryStore,
	type InboxId,
	type SubmissionDraft,
} from "../src/index.ts";

describe("DirectEngine inbox eligibility", () => {
	for (const wait of ["single", "multiple"] as const) {
		it.each(["withdraw", "withdraw-effect", "deliver-effect"] as const)(
			`keeps settled signals out of ${wait} waits through %s`,
			async (settle) => {
				const engine = createDirectEngine(memoryStore());
				const held = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const runId = asRunId(`settled-${wait}-${settle}`);
				let ids: InboxId[] = [];
				engine.execution.registerHandler({
					name: "held",
					version: 1,
					async run(ctx) {
						await ctx.step(
							asStepKey("held"),
							"safe",
							async () => {
								held.resolve();
								await release.promise;
								return null;
							},
							{
								kind: "custom",
								commit: () =>
									settle === "withdraw"
										? []
										: settle === "withdraw-effect"
											? [{ kind: "inbox.withdraw", ids, reason: "unused" }]
											: [{ kind: "inbox.deliver", ids }],
							},
						);
						return wait === "single"
							? ctx.waitForSignal(asStepKey("consume"), "go", 0)
							: ctx.waitForSignals!(asStepKey("consume"), ["go", "other"], 0);
					},
				});
				try {
					await engine.execution.startRun({
						runId,
						streamId: asStreamId("settled-stream"),
						requestId: asRequestId("start"),
						handler: "held",
						input: null,
						pinned: null,
						startSeq: 0,
					});
					await held.promise;
					await engine.execution.signal(runId, "go", asRequestId("settled"), "settled");
					ids = (await engine.execution.listInbox("run", runId)).map((item) => item.id);
					if (settle === "withdraw") await engine.execution.withdrawInbox!(ids);
					const pendingName = wait === "single" ? "go" : "other";
					await engine.execution.signal(runId, pendingName, asRequestId("pending"), "pending");
					release.resolve();
					expect(await engine.execution.waitForRun(runId)).toEqual({
						status: "completed",
						value: { status: "signaled", ...(wait === "multiple" ? { name: "other" } : {}), value: "pending" },
					});
					expect(await engine.execution.listInbox("run", runId)).toMatchObject([
						{ requestId: "settled", state: settle === "deliver-effect" ? "delivered" : "withdrawn" },
						{ requestId: "pending", state: "delivered", deliveredStepKey: "consume" },
					]);
				} finally {
					release.resolve();
					await engine.close?.();
				}
			},
		);
	}

	it("parks after withdrawal and delivers the next pending signal to the registered waiter", async () => {
		const engine = createDirectEngine(memoryStore());
		const held = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const waiting = Promise.withResolvers<void>();
		const runId = asRunId("withdraw-then-park");
		engine.execution.registerHandler({
			name: "waiter",
			version: 1,
			async run(ctx) {
				await ctx.step(
					asStepKey("held"),
					"safe",
					async () => {
						held.resolve();
						await release.promise;
						return null;
					},
					{ kind: "custom" },
				);
				waiting.resolve();
				return ctx.waitForSignal(asStepKey("consume"), "go");
			},
		});
		try {
			await engine.execution.startRun({
				runId,
				streamId: asStreamId("park-stream"),
				requestId: asRequestId("start"),
				handler: "waiter",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await held.promise;
			await engine.execution.signal(runId, "go", asRequestId("withdrawn"), "withdrawn");
			await engine.execution.withdrawInbox!((await engine.execution.listInbox("run", runId)).map((item) => item.id));
			release.resolve();
			await waiting.promise;
			expect(await engine.execution.signal(runId, "go", asRequestId("pending"), "pending")).toBe("delivered");
			expect(await engine.execution.waitForRun(runId)).toEqual({
				status: "completed",
				value: { status: "signaled", value: "pending" },
			});
			expect((await engine.execution.listInbox("run", runId)).map((item) => item.state)).toEqual([
				"withdrawn",
				"delivered",
			]);
		} finally {
			release.resolve();
			await engine.close?.();
		}
	});

	it("does not reevaluate a gate for a withdrawn signal queued during its callback", async () => {
		const engine = createDirectEngine(memoryStore());
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const runId = asRunId("withdrawn-gate-signal");
		let evaluations = 0;
		engine.execution.registerHandler({
			name: "gate",
			version: 1,
			async run(ctx) {
				return ctx.gate(asStepKey("gate"), async () => {
					if (++evaluations > 1) return { decision: "allow" };
					entered.resolve();
					await release.promise;
					return { decision: "park", signals: ["go"] };
				});
			},
		});
		try {
			await engine.execution.startRun({
				runId,
				streamId: asStreamId("gate-stream"),
				requestId: asRequestId("start"),
				handler: "gate",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await entered.promise;
			await engine.execution.signal(runId, "go", asRequestId("withdrawn"), "withdrawn");
			await engine.execution.withdrawInbox!((await engine.execution.listInbox("run", runId)).map((item) => item.id));
			release.resolve();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(evaluations).toBe(1);
			await engine.execution.signal(runId, "go", asRequestId("pending"), "pending");
			expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: { decision: "allow" } });
			expect((await engine.execution.listInbox("run", runId))[0]?.state).toBe("withdrawn");
		} finally {
			release.resolve();
			await engine.close?.();
		}
	});
});

describe("DirectEngine close during record admission", () => {
	for (const start of [false, true]) {
		it.each(["new", "existing"] as const)(
			`rejects a %s record admission after close with startHandler=${start}`,
			async (ownership) => {
				const base = memoryStore();
				if (ownership === "existing") await base.compareAndSetRecord("admit", "record", null, "another-owner");
				const entered = Promise.withResolvers<void>();
				const release = Promise.withResolvers<void>();
				const engine = createDirectEngine({
					...base,
					async compareAndSetRecord(...args) {
						entered.resolve();
						await release.promise;
						return base.compareAndSetRecord(...args);
					},
				});
				let calls = 0;
				engine.execution.registerHandler({
					name: "admitted",
					version: 1,
					async run() {
						calls++;
						return "ran";
					},
				});
				const streamId = asStreamId("close-stream");
				const draft = {
					streamId,
					requestId: asRequestId("close-request"),
					kind: "input",
					payload: "pending",
					record: { namespace: "admit", key: "record", value: "new-owner" },
					...(start
						? {
								startHandler: {
									handler: "admitted",
									runId: asRunId("close-run"),
									input: null,
									pinned: null,
									startSeq: 0,
								},
							}
						: {}),
				} satisfies SubmissionDraft;
				const pending = engine.execution.submit(draft);
				const duplicate = engine.execution.submit(draft);
				try {
					await entered.promise;
					await engine.close?.();
					expect(await engine.execution.inspect()).toEqual([]);
					release.resolve();
					await expect(pending).rejects.toThrow("EvuEngine is closed");
					await expect(duplicate).rejects.toThrow("EvuEngine is closed");
					expect(calls).toBe(0);
					expect(await engine.execution.inspect()).toEqual([]);
					expect(await engine.execution.listInbox("stream", streamId)).toEqual([]);
					expect(await base.getRecord("admit", "record")).toMatchObject({
						version: 1,
						value: ownership === "new" ? "new-owner" : "another-owner",
					});
				} finally {
					release.resolve();
					await Promise.allSettled([pending, duplicate]);
					await engine.close?.();
				}
			},
		);
	}
});
