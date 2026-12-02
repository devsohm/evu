import { describe, expect, it } from "vitest";
import { Type, fauxAssistantMessage, fauxToolCall, type AssistantMessageEvent } from "@evu/ai";
import {
	MemoryJournalBackend,
	asStepKey,
	asStreamId,
	createBroadcastStreamSink,
	createDirectEngine,
	createEngine,
	memoryEngine,
	memoryStore,
} from "@evu/engine";
import {
	AssistantEntry,
	createAgentTurnHandler,
	createEvu,
	createRegistry,
	createUserEvent,
	defineExtension,
	defineTool,
	type EvuReport,
	LIVE_PARTIAL_SNAPSHOT_KIND,
	submitToStream,
	type ToolResult,
} from "../src/index.ts";
import { setupModels, setupTurnModels } from "./helpers/fakes.ts";

describe("@evu/agent turn parking, signals, reconciliation, and lifecycle hooks", () => {
	const cleanupCases = [false, true].flatMap((durable) =>
		(["failed", "cancelled"] as const).map((status) => ({ durable, status })),
	);

	it.each(cleanupCases)(
		"bounds uncooperative afterRun cleanup of a $status turn (durable=$durable)",
		async ({ durable, status }) => {
			const engine = durable ? await memoryEngine() : createDirectEngine(memoryStore());
			const { models, faux, modelRef } = setupModels();
			const enteredYield = Promise.withResolvers<void>();
			const enteredCleanup = Promise.withResolvers<{ readonly status: string; readonly signal: AbortSignal }>();
			const releaseCleanup = Promise.withResolvers<void>();
			const reports: EvuReport[] = [];
			let subsequentHooks = 0;
			const registry = createRegistry([
				defineExtension({
					name: "after-run-deadline",
					generationHooks: [
						{
							async onYield(_input, _api, signal) {
								await new Promise<void>((_, reject) => {
									signal.addEventListener("abort", () => reject(signal.reason), { once: true });
									enteredYield.resolve();
								});
							},
							afterRun(input, _api, signal) {
								enteredCleanup.resolve({ status: input.status, signal });
								return releaseCleanup.promise;
							},
						},
						{
							afterRun() {
								subsequentHooks++;
							},
						},
					],
				}),
			]);
			try {
				engine.execution.registerHandler(
					createAgentTurnHandler({
						engine,
						models,
						registry,
						streamSink: createBroadcastStreamSink(),
						defaultConfig: { model: modelRef, maxRetries: 1 },
						now: Date.now,
						cancelTimeoutMs: 20,
						onReport: (report) => reports.push(report),
					}),
				);
				await engine.execution.resume();
				const streamId = asStreamId("turn:after-run-deadline");
				await engine.events.createStream(streamId);
				faux.setResponses([
					status === "failed"
						? fauxAssistantMessage("", { stopReason: "error", errorMessage: "fixture provider failure" })
						: fauxAssistantMessage("committed before cancellation"),
				]);
				const submission = await submitToStream(engine, streamId, "Run the fixture", {}, Date.now);
				const runId = submission.runId!;
				if (status === "cancelled") {
					await enteredYield.promise;
					await engine.execution.cancel(runId, "run_cancelled");
				}
				const cleanup = await enteredCleanup.promise;
				expect(cleanup.status).toBe(status);
				await expect.poll(() => cleanup.signal.aborted, { interval: 5 }).toBe(true);
				expect(cleanup.signal.reason).toMatchObject({ message: "afterRun timed out" });
				const deadline = AbortSignal.timeout(500);
				await expect(engine.execution.waitForRun(runId, deadline)).resolves.toMatchObject(
					status === "failed"
						? { status, error: { message: "fixture provider failure" } }
						: { status, reason: "run_cancelled" },
				);
				expect(reports).toContainEqual({ type: "hook_error", detail: "afterRun", error: cleanup.signal.reason });
				const answer = await engine.events.findLast(streamId, { types: [AssistantEntry.type] });
				expect(answer).toBeDefined();
				expect(await submission.wait(deadline)).toMatchObject(
					status === "failed"
						? { state: "unanswered", reason: "fixture provider failure" }
						: { state: "done", answerSeq: answer?.seq },
				);
				expect(await engine.events.getSnapshot(streamId, LIVE_PARTIAL_SNAPSHOT_KIND)).toMatchObject({
					value: { active: false, ...(status === "failed" ? { runFailure: "fixture provider failure" } : {}) },
				});
				releaseCleanup.resolve();
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(subsequentHooks).toBe(0);
			} finally {
				releaseCleanup.resolve();
				await engine.close?.();
			}
		},
	);

	it("covers multi-signal park, sleep park, max tool resumes, beforeRequest/beforeProviderRequest overrides, afterResponse terminate with toolCalls, afterTools/onYield tasks, and maxSteps", async () => {
		const { models, faux, modelRef, model2Ref } = setupTurnModels();
		const seenToolCounts: number[] = [];
		const taskRuns: string[] = [];
		let resumeLoopCount = 0;

		const ext = defineExtension({
			name: "park-and-hooks",
			handlers: [
				{
					name: "bg.task",
					version: 1,
					async run(_ctx, inp) {
						taskRuns.push(String(inp));
						return "ok";
					},
				},
			],
			generationHooks: [
				{
					beforeRequest(input, api) {
						if (input.step === 0) {
							void api.getAgentConfig();
							return {
								messages: input.messages,
								tools: [
									...input.tools,
									{ name: "synthetic_override", description: "overridden", parameters: Type.Object({}) },
								],
								model: model2Ref,
								thinkingLevel: "low",
								extraEvents: [createUserEvent("beforeReq note", 1, { displayOnly: true })],
							};
						}
						return undefined;
					},
					beforeProviderRequest(input) {
						seenToolCounts.push(input.tools.length);
						return {
							options: { temperature: 0 },
							messages: input.messages,
							tools: input.tools,
						};
					},
					afterTools(input) {
						if (input.step === 0) {
							return {
								extraEvents: [createUserEvent("afterTools note", 2, { displayOnly: true })],
								tasks: [{ handler: "bg.task", input: "from_after_tools", wait: true }],
							};
						}
						return undefined;
					},
					onYield(input) {
						if (input.step === 1) {
							return {
								action: "stop",
								tasks: [{ handler: "bg.task", input: "from_on_yield", isBackground: true }],
							};
						}
						return undefined;
					},
				},
			],
			tools: [
				defineTool({
					name: "multi_sig",
					description: "Parks on multiple signals",
					parameters: Type.Object({}),
					async execute(_args, _api, call): Promise<ToolResult> {
						if (!call.checkpoint) {
							return { park: { kind: "sleep", signals: ["sig_a", "sig_b"], checkpoint: { step: 1 } } };
						}
						const cp = call.checkpoint as { signalName?: string; signalValue?: unknown };
						return { output: [{ type: "text", text: `${cp.signalName}:${JSON.stringify(cp.signalValue)}` }] };
					},
				}),
				defineTool({
					name: "timed_sleep",
					description: "Parks until timestamp",
					parameters: Type.Object({}),
					async execute(_args, _api, call): Promise<ToolResult> {
						if (!call.checkpoint) {
							return { park: { kind: "sleep", until: Date.now() + 15, checkpoint: { slept: true } } };
						}
						return { output: [{ type: "text", text: "woke up" }] };
					},
				}),
				defineTool({
					name: "forever_park",
					description: "Hits MAX_TOOL_RESUMES",
					parameters: Type.Object({}),
					async execute(): Promise<ToolResult> {
						resumeLoopCount++;
						return { park: { kind: "sleep", until: 0, checkpoint: { n: resumeLoopCount } } };
					},
				}),
			],
		});

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("multi_sig", {}, { id: "ms" }),
					fauxToolCall("timed_sleep", {}, { id: "ts" }),
					fauxToolCall("forever_park", {}, { id: "fp" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("All parked tools settled!"),
		]);

		const evu = await createEvu({ models, model: modelRef, durable: true, extensions: [ext] });
		try {
			const conv = await evu.createConversation();
			const sub = await evu.submit(conv, "park test");
			await new Promise((r) => setTimeout(r, 60));
			const run = (await evu.inspect()).find((r) => r.streamId === conv)!;
			await evu.signal(run.runId, "sig_b", { chosen: "B" });
			const done = await sub.wait();
			expect({ state: done.state, reason: done.reason }).toEqual({ state: "done", reason: undefined });
			expect(seenToolCounts[0]).toBe(4);
			expect(taskRuns).toContain("from_after_tools");
			const view = await evu.view(conv);
			const trs = view.messages.filter((m) => m.role === "toolResult");
			expect(JSON.stringify(trs.find((m) => m.toolCallId === "ms"))).toContain("sig_b");
			expect(JSON.stringify(trs.find((m) => m.toolCallId === "ts"))).toContain("woke up");
			expect(trs.find((m) => m.toolCallId === "fp")?.isError).toBe(true);
		} finally {
			await evu.close();
		}

		const { models: m2, faux: f2 } = setupTurnModels();
		f2.setResponses([
			fauxAssistantMessage([fauxToolCall("noop", {}, { id: "term-tc" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("noop", {}, { id: "ms-1" })], { stopReason: "toolUse" }),
		]);
		let shouldTerminate = true;
		const evu2 = await createEvu({
			models: m2,
			model: modelRef,
			durable: true,
			config: { maxStepsPerTurn: 1 },
			extensions: [
				defineExtension({
					name: "term-ext",
					tools: [
						defineTool({
							name: "noop",
							description: "noop",
							parameters: Type.Object({}),
							async execute() {
								return { output: [{ type: "text", text: "ok" }] };
							},
						}),
					],
					generationHooks: [
						{
							afterResponse() {
								if (shouldTerminate) {
									shouldTerminate = false;
									return {
										terminate: "stopped_early",
										extraEvents: [createUserEvent("stop note", 1, { displayOnly: true })],
									};
								}
								return undefined;
							},
						},
					],
				}),
			],
		});
		try {
			const c1 = await evu2.createConversation();
			const s1 = await evu2.submit(c1, "stop me");
			await s1.wait();
			const v1 = await evu2.view(c1);
			const tr1 = v1.messages.find((m) => m.role === "toolResult");
			expect(tr1 && tr1.role === "toolResult" && tr1.toolCallId === "term-tc").toBe(true);

			// Second turn hits maxStepsPerTurn: 1
			const c2 = await evu2.createConversation();
			const s2 = await evu2.submit(c2, "hit max steps");
			expect(await s2.wait()).toMatchObject({ state: "unanswered", reason: "turn_limit" });
			const out2 = await evu2.engine.execution.waitForRun(s2.runId!);
			expect(out2).toMatchObject({ status: "failed", error: { message: "turn_limit" } });
			expect((await evu2.view(c2)).messages).toContainEqual(expect.objectContaining({ toolCallId: "ms-1" }));
		} finally {
			await evu2.close();
		}
	});

	it("covers hookApi methods, partial hooks, tool.reconcile, non-Error throws, park cancels/timeouts, background compaction, steer-yield, and direct run cancel", async () => {
		const { models, faux, modelRef } = setupModels({ contextWindow: 1000, maxTokens: 500 });
		let hookRan = false;
		let afterToolShouldThrow = false;
		let throwCount = 0;

		// Override models.streamSimple directly so the first call yields a live partial then throws out of streamSimple (testing retry + livePartial cleanup)
		const origStreamSimple = models.streamSimple.bind(models);
		let streamCalls = 0;
		models.streamSimple = ((model, context, options) => {
			streamCalls++;
			if (streamCalls === 1) {
				return {
					async *[Symbol.asyncIterator](): AsyncGenerator<AssistantMessageEvent> {
						yield { type: "text_delta", contentIndex: 0, delta: "hi", partial: fauxAssistantMessage("hi") };
						throw new Error("transient_stream_drop");
					},
					async result() {
						throw new Error("transient_stream_drop");
					},
				} as unknown as ReturnType<typeof origStreamSimple>;
			}
			return origStreamSimple(model, context, options);
		}) as typeof models.streamSimple;

		faux.setResponses([
			// Step 0: tool calls exercising normalizePathKey("/"), outputLimits defaults, ANSI clean short text,
			// beforeTool park with until + allow without payload + non-Error throw, afterTool throw,
			// toolApi.spawnChild/waitChildren, park single-sig timeout, park multi-sig timeout, tool.control boolean terminate
			fauxAssistantMessage(
				[
					fauxToolCall("norm_and_limits", { p: "/" }, { id: "nl1" }),
					fauxToolCall("direct_parent", {}, { id: "dp1" }),
					fauxToolCall("sig_timeout", {}, { id: "st1" }),
					fauxToolCall("multi_timeout", {}, { id: "mt1" }),
					fauxToolCall("throw_after", {}, { id: "ta1" }),
					fauxToolCall("child_waiter", {}, { id: "cw1" }),
				],
				{ stopReason: "toolUse" },
			),
			// Step 1: plain assistant with high usage triggering post-turn background compaction, + steer drained on yield!
			{
				...fauxAssistantMessage("first yield"),
				usage: {
					input: 600,
					output: 100,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 700,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
			fauxAssistantMessage("## Goal\nPost-turn background compaction summary."),
		]);

		const ext = defineExtension({
			name: "th-100",
			handlers: [
				{
					name: "quick.child",
					version: 1,
					async run() {
						return "child_ok";
					},
				},
			],
			generationHooks: [
				{}, // Partial empty hook object hits all !h.<method> continue guards
				{
					async beforeRequest(inp, api) {
						if (inp.step === 0 && !hookRan) {
							hookRan = true;
							await api.appendEvents([createUserEvent("hook-appended", 1, { displayOnly: true })]);
							const c = await api.spawnChild("quick.child", {});
							await c.join();
							const c2 = await api.spawnChild("quick.child", {}, { isBackground: true });
							await c2.cancel("run_cancelled");
							return { model: { provider: "faux", modelId: "unknown-kept" } };
						}
						return undefined;
					},
					beforeProviderRequest() {
						return undefined;
					},
					afterResponse() {
						return undefined;
					},
					afterTools() {
						return undefined;
					},
					onYield(inp) {
						if (inp.step === 1) {
							return {
								action: "stop",
								tasks: [{ handler: "quick.child", input: {}, wait: true }],
							};
						}
						return undefined;
					},
					afterRun() {
						throw new Error("afterRun_isolated");
					},
				},
			],
			toolHooks: [
				{}, // Partial empty tool hook hits !h.beforeTool and !h.afterTool
				{
					beforeTool(call) {
						if (call.name === "direct_child_bad_rew") return { decision: "allow", args: { n: "nope" } };
						if (call.name === "direct_child_str_hook") throw "str_hook_err";
						if (call.name === "norm_and_limits") return { decision: "allow" };
						return undefined;
					},
					afterTool(call) {
						if (call.name === "throw_after" && afterToolShouldThrow) {
							throw "after_tool_str_boom";
						}
						return undefined;
					},
				},
			],
			tools: [
				defineTool({
					name: "norm_and_limits",
					description: "Tests path / and default outputLimits + ANSI strip",
					parameters: Type.Object({ p: Type.String() }),
					prepareArguments: (a) => a,
					mutates: ({ p }) => [p],
					outputLimits: {},
					async execute() {
						return { output: [{ type: "text", text: "\x1b[32mclean\x1b[0m" }] };
					},
				}),
				defineTool({
					name: "direct_parent",
					description: "Exercises runToolDirect invalid rewrite, non-Error hook throw, non-Error exec throw",
					parameters: Type.Object({}),
					async execute(_a, api) {
						const r1 = await api.executeTool("direct_child_bad_rew", { n: 1 });
						const r2 = await api.executeTool("direct_child_str_hook", {});
						const r3 = await api.executeTool("direct_child_str_exec", {});
						return { output: [{ type: "text", text: `${r1.isError}:${r2.isError}:${r3.isError}` }] };
					},
				}),
				defineTool({
					name: "direct_child_bad_rew",
					description: "bad rew",
					parameters: Type.Object({ n: Type.Number() }),
					async execute() {
						return {};
					},
				}),
				defineTool({
					name: "direct_child_str_hook",
					description: "str hook",
					parameters: Type.Object({}),
					async execute() {
						return {};
					},
				}),
				defineTool({
					name: "direct_child_str_exec",
					description: "str exec",
					parameters: Type.Object({}),
					async execute() {
						throw "exec_str_err";
					},
				}),
				defineTool({
					name: "sig_timeout",
					description: "Single signal timeout",
					parameters: Type.Object({}),
					async execute(_a, _api, call): Promise<ToolResult> {
						if (!call.checkpoint) {
							return { park: { kind: "sleep", signals: ["never_sig"], until: Date.now() + 10, checkpoint: "scalar" } };
						}
						return { output: [{ type: "text", text: "sig_timed_out" }] };
					},
				}),
				defineTool({
					name: "multi_timeout",
					description: "Multi signal timeout",
					parameters: Type.Object({}),
					async execute(_a, _api, call): Promise<ToolResult> {
						if (!call.checkpoint) {
							return { park: { kind: "sleep", signals: ["s1", "s2"], until: Date.now() + 10, checkpoint: "scalar" } };
						}
						return { output: [{ type: "text", text: "multi_timed_out" }] };
					},
				}),
				defineTool({
					name: "throw_after",
					description: "afterTool throws",
					parameters: Type.Object({}),
					async execute() {
						afterToolShouldThrow = true;
						return { output: [{ type: "text", text: "ok" }] };
					},
				}),
				defineTool({
					name: "child_waiter",
					description: "Uses toolApi.spawnChild and waitChildren",
					parameters: Type.Object({}),
					async execute(_a, api) {
						const c1 = await api.spawnChild("quick.child", {});
						await c1.join();
						const c2 = await api.spawnChild("quick.child", {}, { isBackground: true });
						await c2.cancel("run_cancelled");
						await api.waitChildren([c1.runId]);
						return { output: [{ type: "text", text: "waited" }] };
					},
				}),
			],
		});

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: {
				maxRetries: 2,
				retryBaseMs: 1,
				livePartialThrottleMs: 0,
				compaction: { enabled: true, keepRecentTokens: 5, backgroundThresholdRatio: 0.5, blockingThresholdRatio: 0.95 },
			},
			extensions: [ext],
		});
		try {
			const conv = await evu.createConversation();
			const res = await evu.prompt(conv, "run everything");
			const st = await res.submission.status();
			expect({ state: st?.state, reason: st?.reason }).toEqual({ state: "done", reason: undefined });
			expect(res.text).toBe("first yield");
			const trs = res.view.messages.filter((m) => m.role === "toolResult");
			expect(JSON.stringify(trs.find((m) => m.toolCallId === "dp1"))).toContain("true:true:true");
			expect(trs.find((m) => m.toolCallId === "ta1")?.isError).toBe(true);
		} finally {
			await evu.close();
		}

		// Boolean terminate variants (afterResponse, afterTools, tool control), steer drained at yield, background threshold pre-step compaction,
		// stopped-aborted assistant message, model retry exhaustion, deferred poll failure, and direct run cancel with pending inbox items!
		const { models: m2, faux: f2 } = setupModels({ contextWindow: 100, maxTokens: 50 });
		f2.setResponses([
			fauxAssistantMessage("term bool afterResponse"),
			fauxAssistantMessage([fauxToolCall("t_bool", {}, { id: "tb1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxToolCall("t_after_bool", {}, { id: "tab1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("aborted reply", { stopReason: "aborted" }),
			fauxAssistantMessage("", { stopReason: "error" }),
		]);
		let mode: "afterResp" | "toolCtrl" | "afterTools" | "none" = "afterResp";
		const evu2 = await createEvu({
			models: m2,
			model: modelRef,
			durable: true,
			config: {
				maxRetries: 1,
				retryBaseMs: 1,
				compaction: { enabled: true, keepRecentTokens: 5, backgroundThresholdRatio: 0.2, blockingThresholdRatio: 0.99 },
			},
			extensions: [
				defineExtension({
					name: "bool-terms",
					generationHooks: [
						{
							afterResponse() {
								if (mode === "afterResp") return { terminate: true };
								return undefined;
							},
							afterTools() {
								if (mode === "afterTools") return { terminate: true };
								return undefined;
							},
							afterRun() {
								if (throwCount++ === 0) throw new Error("isolated_teardown");
							},
						},
					],
					tools: [
						defineTool({
							name: "t_bool",
							description: "bool ctrl",
							parameters: Type.Object({}),
							async execute() {
								return { control: { terminate: true, handoff: {} } };
							},
						}),
						defineTool({
							name: "t_after_bool",
							description: "afterTools bool",
							parameters: Type.Object({}),
							async execute() {
								return { output: [{ type: "text", text: "ok" }] };
							},
						}),
					],
				}),
			],
		});
		try {
			const c1 = await evu2.createConversation();
			// Background pre-step compaction triggered (est >= 20, < 99)
			await evu2.events.append(c1, [createUserEvent("x".repeat(120), 1), createUserEvent("y".repeat(120), 2)]);
			const s1 = await evu2.submit(c1, "afterResp bool");
			await s1.wait();
			expect((await evu2.engine.execution.waitForRun<{ terminatedBy?: string }>(s1.runId!)).status).toBe("completed");

			mode = "toolCtrl";
			const c2 = await evu2.createConversation();
			await (await evu2.submit(c2, "toolCtrl bool")).wait();

			mode = "afterTools";
			const c3 = await evu2.createConversation();
			await (await evu2.submit(c3, "afterTools bool")).wait();

			mode = "none";
			const c4 = await evu2.createConversation();
			expect((await (await evu2.submit(c4, "aborted msg")).wait()).state).toBe("unanswered");

			const c5 = await evu2.createConversation();
			expect((await (await evu2.submit(c5, "error no msg")).wait()).state).toBe("unanswered");
		} finally {
			await evu2.close();
		}

		// Tool park cancellations (single signal, multi signal, sleep until, wait children, managesOwnSteps abort, cancel throwing) + reconcile + direct run cancel
		const { models: m3, faux: f3 } = setupModels();
		let toolStarted!: () => void;
		const resetWait = () =>
			new Promise<void>((r) => {
				toolStarted = r;
			});

		const makeParkCancelExt = () =>
			defineExtension({
				name: "cancel-parks",
				handlers: [
					{
						name: "slow.child",
						version: 1,
						async run(ctx) {
							await ctx.waitForSignal(asStepKey("never"), "go");
							return true;
						},
					},
				],
				tools: [
					defineTool({
						name: "park_sig1",
						description: "p1",
						parameters: Type.Object({}),
						async cancel() {
							throw new Error("cancel_boom_isolated");
						},
						async execute() {
							toolStarted();
							return { park: { kind: "sleep", signals: ["never"] } };
						},
					}),
					defineTool({
						name: "park_sig2",
						description: "p2",
						parameters: Type.Object({}),
						async execute() {
							toolStarted();
							return { park: { kind: "sleep", signals: ["a", "b"] } };
						},
					}),
					defineTool({
						name: "park_until",
						description: "p3",
						parameters: Type.Object({}),
						async execute() {
							toolStarted();
							return { park: { kind: "sleep", until: Date.now() + 60_000 } };
						},
					}),
					defineTool({
						name: "park_wait",
						description: "p4",
						parameters: Type.Object({}),
						async execute(_a, api) {
							const ch = await api.spawnChild("slow.child", {});
							toolStarted();
							return { park: { kind: "wait", on: [ch.runId], policy: "allSettled" } };
						},
					}),
					defineTool({
						name: "own_cancel",
						description: "p5",
						parameters: Type.Object({}),
						managesOwnSteps: true,
						async execute(_a, _api, _c, signal) {
							toolStarted();
							await new Promise<void>((_, rej) =>
								signal.addEventListener("abort", () => rej(new Error("ab")), { once: true }),
							);
							return {};
						},
					}),
				],
			});

		const evu3 = await createEvu({ models: m3, model: modelRef, durable: true, extensions: [makeParkCancelExt()] });
		try {
			for (const toolName of ["park_sig1", "park_sig2", "park_until", "park_wait", "own_cancel"]) {
				const waited = resetWait();
				f3.setResponses([
					fauxAssistantMessage([fauxToolCall(toolName, {}, { id: `id_${toolName}` })], { stopReason: "toolUse" }),
				]);
				const c = await evu3.createConversation();
				const s = await evu3.submit(c, `run ${toolName}`);
				// Queue pending submissions on own_cancel (actively running) and cancel ONLY the run to exercise finally pending-withdraw!
				let queuedSub;
				if (toolName === "own_cancel") {
					queuedSub = await evu3.submit(c, "pending-withdraw", { whenBusy: "followUp", onAbort: "withdraw" });
					await evu3.submit(c, "pending-keep", { whenBusy: "followUp", onAbort: "keep" });
				}
				await waited;
				await new Promise((r) => setTimeout(r, 20));
				await evu3.engine.execution.cancel(s.runId!, "run_cancelled");
				expect((await s.wait()).state).toBe("unanswered");
				if (queuedSub) expect((await queuedSub.status())?.state).toBe("unanswered");
			}
		} finally {
			await evu3.close();
		}

		// Tool once+reconcile across crash + deferred poll failure + model retry exhaustion
		const backendR = new MemoryJournalBackend();
		const engineR1 = await createEngine(backendR);
		const { models: mR, faux: fR } = setupModels();
		let startedRec!: () => void;
		const waitRec = new Promise<void>((r) => {
			startedRec = r;
		});
		const makeRecExt = () =>
			defineExtension({
				name: "rec-ext",
				tools: [
					defineTool({
						name: "once_rec",
						description: "reconcilable",
						parameters: Type.Object({}),
						replay: "once",
						async reconcile() {
							return { status: "completed", value: { output: [{ type: "text", text: "reconciled!" }] } };
						},
						async execute(_a, _api, _c, signal) {
							startedRec();
							await new Promise<void>((_, rej) =>
								signal.addEventListener("abort", () => rej(new Error("crash")), { once: true }),
							);
							return {};
						},
					}),
				],
			});
		fR.setResponses([
			fauxAssistantMessage([fauxToolCall("once_rec", {}, { id: "rec1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Recovered via reconcile."),
		]);
		const evuR1 = await createEvu({ engine: engineR1, models: mR, model: modelRef, extensions: [makeRecExt()] });
		const convR = await evuR1.createConversation({ id: "conv-rec" });
		const subR = await evuR1.submit(convR, "run reconcile");
		await waitRec;
		engineR1.abortForCrashTest();
		await evuR1.close();

		const engineR2 = await createEngine(backendR);
		const evuR2 = await createEvu({ engine: engineR2, models: mR, model: modelRef, extensions: [makeRecExt()] });
		try {
			await evuR2.resume();
			await engineR2.execution.waitForRun(subR.runId!);
			expect(JSON.stringify((await evuR2.view(convR)).messages)).toContain("reconciled!");
		} finally {
			await evuR2.close();
			await engineR2.close();
		}

		// Deferred poll failure + model failure exhaustion
		const { models: mF, faux: fF } = setupModels({ deferred: { pendingFetches: 1, pollAfterMs: 1 } });
		mF.fetchDeferred = async () => {
			throw new Error("poll_exploded");
		};
		fF.setResponses([fauxAssistantMessage("never")]);
		const evuF = await createEvu({
			models: mF,
			model: modelRef,
			durable: true,
			config: { maxRetries: 1, streamOptions: { deferred: true } },
		});
		try {
			const cF = await evuF.createConversation();
			const sF = await evuF.submit(cF, "deferred fail");
			expect((await sF.wait()).state).toBe("unanswered");
		} finally {
			await evuF.close();
		}

		// Model stream always fails -> exhausts maxRetries and throws
		const { models: mFail } = setupModels();
		mFail.streamSimple = () => {
			throw new Error("always_down");
		};
		const evuFail = await createEvu({ models: mFail, model: modelRef, durable: true, config: { maxRetries: 1 } });
		try {
			const cFail = await evuFail.createConversation();
			expect((await (await evuFail.submit(cFail, "fail")).wait()).state).toBe("unanswered");
		} finally {
			await evuFail.close();
		}

		// Steer message queued while model is running -> drained at steer_yield!
		const { models: mS, faux: fS } = setupModels();
		let releaseS!: () => void;
		const waitS = new Promise<void>((r) => {
			releaseS = r;
		});
		fS.setResponses([
			async () => {
				await waitS;
				return fauxAssistantMessage("first");
			},
			fauxAssistantMessage("steered reply"),
		]);
		const evuS = await createEvu({ models: mS, model: modelRef, durable: true });
		try {
			const cS = await evuS.createConversation();
			const s1 = await evuS.submit(cS, "start");
			await new Promise((r) => setTimeout(r, 20));
			const sSteer = await evuS.submit(cS, "pivot now", { whenBusy: "steer" });
			releaseS();
			expect((await s1.wait()).state).toBe("done");
			expect((await sSteer.wait()).state).toBe("done");
		} finally {
			await evuS.close();
		}
	});

	it("appends direct onYield continuation after all hook extraEvents, enforces first-wins, ignores invalid payloads, and supports boolean continue", async () => {
		const { models: m1, faux: f1, modelRef } = setupModels();
		const seenUserContents: unknown[] = [];
		f1.setResponses([
			(ctx) => {
				seenUserContents.push(ctx.messages.filter((m) => m.role === "user").map((m) => m.content));
				return fauxAssistantMessage("draft-1");
			},
			(ctx) => {
				seenUserContents.push(ctx.messages.filter((m) => m.role === "user").map((m) => m.content));
				return fauxAssistantMessage("draft-2");
			},
			(ctx) => {
				seenUserContents.push(ctx.messages.filter((m) => m.role === "user").map((m) => m.content));
				return fauxAssistantMessage("final-hook-answer");
			},
		]);

		const evu1 = await createEvu({
			models: m1,
			model: modelRef,
			durable: true,
			extensions: [
				defineExtension({
					name: "yield-direct-continue",
					generationHooks: [
						{
							onYield(input) {
								if (input.step === 0) return { continue: "First hook follow-up" };
								if (input.step === 1) return { continue: true };
								return { continue: [] as unknown as string };
							},
						},
						{
							onYield(input) {
								if (input.step === 0) {
									return {
										extraEvents: [createUserEvent("hook-2-note", 1, { displayOnly: true, data: "hook-2-note" })],
										continue: "Second hook ignored",
									};
								}
								return undefined;
							},
						},
					],
				}),
			],
		});
		try {
			const conv = await evu1.createConversation();
			const res = await evu1.prompt(conv, "start direct");
			expect(res.text).toBe("final-hook-answer");
			expect(seenUserContents).toEqual([
				["start direct"],
				["start direct", "First hook follow-up"],
				["start direct", "First hook follow-up"],
			]);
			const items = await evu1.events.read(conv, { afterSeq: 0 });
			const noteIdx = items.findIndex((e) => JSON.stringify(e.payload).includes("hook-2-note"));
			const contIdx = items.findIndex((e) => JSON.stringify(e.payload).includes("First hook follow-up"));
			expect(noteIdx).toBeGreaterThan(-1);
			expect(contIdx).toBeGreaterThan(noteIdx);
		} finally {
			await evu1.close();
		}
	});

	it("appends onYield task continuations in creation order, skips extra steps for legacy continue flags, and replays idempotently after crash", async () => {
		const { models: m2, faux: f2, modelRef } = setupModels();
		const backend = new MemoryJournalBackend();
		const engine1 = await createEngine(backend);
		const blockPayload: import("@evu/core/json").JsonValue = [
			{ type: "text", text: "Task block review" },
			{ type: "image", data: "AQID", mimeType: "image/png" },
		];
		const taskSeen: unknown[] = [];
		f2.setResponses([
			() => fauxAssistantMessage("task-draft-1"),
			() => {
				engine1.abortForCrashTest();
				throw new Error("simulated_crash_after_yield_continue");
			},
			(ctx) => {
				taskSeen.push(ctx.messages.filter((m) => m.role === "user").map((m) => m.content));
				return fauxAssistantMessage("task-draft-2");
			},
			(ctx) => {
				taskSeen.push(ctx.messages.filter((m) => m.role === "user").map((m) => m.content));
				return fauxAssistantMessage("task-draft-3");
			},
			() => fauxAssistantMessage("task-final"),
		]);

		const makeTaskExt = () =>
			defineExtension({
				name: "yield-task-continue",
				handlers: [
					{
						name: "yield.review",
						version: 1,
						async run(_ctx, input: { readonly result: unknown }) {
							return input.result as import("@evu/core/json").JsonValue;
						},
					},
				],
				generationHooks: [
					{
						onYield(input) {
							if (input.step === 0) {
								return {
									tasks: [
										{ handler: "yield.review", input: { result: { continue: true } }, wait: true },
										{ handler: "yield.review", input: { result: { continue: blockPayload } }, wait: true },
										{ handler: "yield.review", input: { result: { continue: "Third task ignored" } }, wait: true },
									],
								};
							}
							if (input.step === 1) {
								return {
									tasks: [{ handler: "yield.review", input: { result: { action: "continue" } }, wait: true }],
								};
							}
							if (input.step === 2) {
								return {
									tasks: [{ handler: "yield.review", input: { result: { continue: true } }, wait: true }],
								};
							}
							return undefined;
						},
					},
				],
			});

		const evu1 = await createEvu({ engine: engine1, models: m2, model: modelRef, extensions: [makeTaskExt()] });
		const conv = await evu1.createConversation({ id: "conv-yield-replay" });
		const sub = await evu1.submit(conv, "start task");
		await expect(sub.wait()).rejects.toThrow();
		await evu1.close();

		const engine2 = await createEngine(backend);
		const evu2 = await createEvu({ engine: engine2, models: m2, model: modelRef, extensions: [makeTaskExt()] });
		try {
			await evu2.resume();
			const done = await engine2.execution.waitForRun(sub.runId!);
			expect(done.status).toBe("completed");
			const view = await evu2.view(conv);
			const userEntries = view.messages.filter((m) => m.role === "user");
			expect(userEntries).toHaveLength(2);
			expect(userEntries[1]?.content).toEqual(blockPayload);
			expect(taskSeen).toEqual([
				["start task", blockPayload],
				["start task", blockPayload],
			]);
			const journal = await backend.getJournal(sub.runId!);
			const keys = journal.map((r) => String(r.stepKey));
			expect(keys).toContain("step:0:on_yield_continue");
			expect(keys).not.toContain("step:1:on_yield_continue");
			expect(keys).not.toContain("step:2:on_yield_continue");
		} finally {
			await evu2.close();
			await engine2.close();
		}
	});

	it("validates onYield task continuation block shapes matching evu semantics", async () => {
		const cases: { readonly name: string; readonly value: unknown; readonly accepted: boolean }[] = [
			{ name: "empty array", value: [], accepted: false },
			{ name: "null block", value: [null], accepted: false },
			{ name: "non-string text block", value: [{ type: "text", text: 123 }], accepted: false },
			{ name: "incomplete image block", value: [{ type: "image", data: "AQID" }], accepted: false },
			{ name: "unknown block", value: [{ type: "video", data: "AQID", mimeType: "video/webm" }], accepted: false },
			{ name: "empty string", value: "", accepted: true },
		];
		for (const c of cases) {
			const { models: mc, faux: fc, modelRef } = setupModels();
			fc.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
			let called = 0;
			const evuC = await createEvu({
				models: mc,
				model: modelRef,
				durable: true,
				extensions: [
					defineExtension({
						name: `yield-validate-${c.name}`,
						handlers: [
							{
								name: "yield.val",
								version: 1,
								async run() {
									return { continue: c.value } as import("@evu/core/json").JsonValue;
								},
							},
						],
						generationHooks: [
							{
								onYield() {
									if (++called === 1) {
										return { tasks: [{ handler: "yield.val", input: {}, wait: true }] };
									}
									return undefined;
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evuC.createConversation();
				const res = await evuC.prompt(conv, `check ${c.name}`);
				const assistants = res.view.messages.filter((m) => m.role === "assistant");
				const users = res.view.messages.filter((m) => m.role === "user");
				expect(assistants).toHaveLength(c.accepted ? 2 : 1);
				expect(users).toHaveLength(c.accepted ? 2 : 1);
				if (c.accepted) expect(users[1]?.content).toBe(c.value);
			} finally {
				await evuC.close();
			}
		}
	});

	it("preserves committed answer on abort during onYield review and lets queued followUp discard onYield continuations", async () => {
		for (const mode of ["abort", "abortParked", "cancelRaw", "followUp"] as const) {
			const { models, faux, modelRef } = setupModels();
			faux.setResponses([fauxAssistantMessage("Committed draft answer"), fauxAssistantMessage("Follow-up answer")]);
			let reviewEntered!: () => void;
			const entered = new Promise<void>((r) => {
				reviewEntered = r;
			});
			let releaseReview!: () => void;
			const gate = new Promise<void>((r) => {
				releaseReview = r;
			});
			let yieldCalls = 0;

			const evu = await createEvu({
				models,
				model: modelRef,
				durable: true,
				extensions: [
					defineExtension({
						name: `yield-${mode}`,
						handlers: [
							{
								name: "yield.hold",
								version: 1,
								async run(ctx) {
									const res = await ctx.step(
										asStepKey("hold"),
										"safe",
										async (signal) => {
											reviewEntered();
											await Promise.race([
												gate,
												new Promise<void>((_, rej) => {
													signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
												}),
											]);
											return "released";
										},
										{ kind: "custom" },
									);
									if (res.status !== "completed") throw new Error("aborted");
									return { continue: "Discarded review" };
								},
							},
						],
						generationHooks: [
							{
								onYield() {
									if (++yieldCalls === 1) {
										return { tasks: [{ handler: "yield.hold", input: {}, wait: true }] };
									}
									return undefined;
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				const firstSub = await evu.submit(conv, "Original question");
				await entered;
				if (mode === "abortParked" || mode === "cancelRaw") {
					const deadline = Date.now() + 2000;
					while (Date.now() < deadline) {
						const run = await evu.engine.execution.getRun(firstSub.runId!);
						if (run?.state === "waiting") break;
						await new Promise((r) => setTimeout(r, 5));
					}
				}
				const followSub =
					mode === "followUp" ? await evu.submit(conv, "New question", { whenBusy: "followUp" }) : undefined;
				if (mode === "abort" || mode === "abortParked") {
					await evu.abort(conv);
				} else if (mode === "cancelRaw") {
					await evu.engine.execution.cancel(firstSub.runId!, "run_cancelled");
				}
				releaseReview();
				const settledFirst = await firstSub.wait();
				expect(settledFirst.state).toBe("done");
				expect(settledFirst.answerSeq).toBeGreaterThan(0);
				if (followSub) {
					const settledFollow = await followSub.wait();
					expect(settledFollow.state).toBe("done");
					const view = await evu.view(conv);
					expect(JSON.stringify(view.messages)).toContain("Follow-up answer");
					expect(JSON.stringify(view.messages)).not.toContain("Discarded review");
				}
			} finally {
				releaseReview();
				await evu.close();
			}
		}

		// A stale yield snapshot from a different runId must NOT falsely mark a later aborted parked turn as done
		const { models: mStale, faux: fStale, modelRef: rStale } = setupModels();
		fStale.setResponses([
			fauxAssistantMessage([fauxToolCall("park_tool", {}, { id: "c-stale" })], { stopReason: "toolUse" }),
		]);
		const evuStale = await createEvu({
			models: mStale,
			model: rStale,
			durable: true,
			extensions: [
				defineExtension({
					name: "stale-park",
					tools: [
						defineTool({
							name: "park_tool",
							description: "parks on a signal",
							parameters: Type.Object({}),
							async execute(): Promise<ToolResult> {
								return { park: { kind: "sleep", signals: ["never_arrives"], checkpoint: { waiting: true } } };
							},
						}),
					],
				}),
			],
		});
		try {
			const conv = await evuStale.createConversation();
			await evuStale.engine.events.putSnapshot(conv, "ark.yield_state", 0, {
				active: true,
				runId: "run:other-run",
				answerSeq: 99,
			});
			const sub = await evuStale.submit(conv, "Park on tool");
			const deadline = Date.now() + 2000;
			while (Date.now() < deadline) {
				const run = await evuStale.engine.execution.getRun(sub.runId!);
				if (run?.state === "sleeping") break;
				await new Promise((r) => setTimeout(r, 5));
			}
			expect((await evuStale.engine.execution.getRun(sub.runId!))?.state).toBe("sleeping");
			await evuStale.abort(conv);
			const settled = await sub.wait();
			expect(settled.state).toBe("unanswered");
		} finally {
			await evuStale.close();
		}

		// Direct onYield hook continuation is also discarded when a followUp is already queued
		const { models: md, faux: fd, modelRef: rd } = setupModels();
		let modelEntered!: () => void;
		const modelWait = new Promise<void>((r) => {
			modelEntered = r;
		});
		let releaseModel!: () => void;
		const modelGate = new Promise<void>((r) => {
			releaseModel = r;
		});
		fd.setResponses([
			async () => {
				modelEntered();
				await modelGate;
				return fauxAssistantMessage("First answer");
			},
			fauxAssistantMessage("Second answer"),
		]);
		let directYields = 0;
		const evuD = await createEvu({
			models: md,
			model: rd,
			durable: true,
			extensions: [
				defineExtension({
					name: "yield-direct-followup",
					generationHooks: [
						{
							onYield() {
								if (++directYields === 1) return { continue: "Discarded direct review" };
								return undefined;
							},
						},
					],
				}),
			],
		});
		try {
			const conv = await evuD.createConversation();
			const s1 = await evuD.submit(conv, "Q1");
			await modelWait;
			const s2 = await evuD.submit(conv, "Q2", { whenBusy: "followUp" });
			releaseModel();
			expect((await s1.wait()).state).toBe("done");
			expect((await s2.wait()).state).toBe("done");
			const view = await evuD.view(conv);
			expect(JSON.stringify(view.messages)).toContain("Second answer");
			expect(JSON.stringify(view.messages)).not.toContain("Discarded direct review");
		} finally {
			releaseModel();
			await evuD.close();
		}

		// Aborting inside a direct async onYield callback also preserves the committed answer (running-state path)
		const { models: mRun, faux: fRun, modelRef: rRun } = setupModels();
		fRun.setResponses([fauxAssistantMessage("Direct yield committed answer")]);
		let directEntered!: () => void;
		const directWait = new Promise<void>((r) => {
			directEntered = r;
		});
		const evuRun = await createEvu({
			models: mRun,
			model: rRun,
			durable: true,
			extensions: [
				defineExtension({
					name: "yield-direct-abort",
					generationHooks: [
						{
							async onYield(_input, _api, signal) {
								directEntered();
								await new Promise<void>((_, rej) => {
									signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
								});
								return undefined;
							},
						},
					],
				}),
			],
		});
		try {
			const conv = await evuRun.createConversation();
			const sub = await evuRun.submit(conv, "Wait in direct onYield");
			await directWait;
			await evuRun.abort(conv);
			const settled = await sub.wait();
			expect(settled.state).toBe("done");
			expect(settled.answerSeq).toBeGreaterThan(0);
		} finally {
			await evuRun.close();
		}

		// Returning both direct continue and tasks appends continuation and runs side task without preserving old yield state
		const { models: mBoth, faux: fBoth, modelRef: rBoth } = setupModels();
		fBoth.setResponses([fauxAssistantMessage("Initial"), fauxAssistantMessage("Revised")]);
		let sideRan = 0;
		let bothCalls = 0;
		const evuBoth = await createEvu({
			models: mBoth,
			model: rBoth,
			durable: true,
			extensions: [
				defineExtension({
					name: "yield-direct-and-task",
					handlers: [
						{
							name: "yield.side",
							version: 1,
							async run() {
								sideRan++;
								return "done";
							},
						},
					],
					generationHooks: [
						{
							onYield() {
								if (++bothCalls === 1) {
									return {
										continue: "Apply revision",
										tasks: [{ handler: "yield.side", input: {}, wait: true }],
									};
								}
								return undefined;
							},
						},
					],
				}),
			],
		});
		try {
			const conv = await evuBoth.createConversation();
			const res = await evuBoth.prompt(conv, "Draft");
			expect(res.text).toBe("Revised");
			expect(sideRan).toBe(1);
		} finally {
			await evuBoth.close();
		}
	});

	it("spawns and awaits afterRun tasks on completion and replays legacy after_run journal entries safely", async () => {
		const { models, faux, modelRef } = setupModels();
		faux.setResponses([fauxAssistantMessage("Completed answer")]);
		const afterTasksRan: string[] = [];

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [
				defineExtension({
					name: "after-run-tasks",
					handlers: [
						{
							name: "post.audit",
							version: 1,
							async run(_ctx, input: { readonly tag: string }) {
								afterTasksRan.push(input.tag);
								return "audited";
							},
						},
					],
					generationHooks: [
						{
							afterRun(input) {
								if (input.status === "completed") {
									return {
										tasks: [{ handler: "post.audit", input: { tag: "run-complete" }, wait: true }],
									};
								}
								return undefined;
							},
						},
					],
				}),
			],
		});
		try {
			const conv = await evu.createConversation();
			const res = await evu.prompt(conv, "Run post-audit");
			expect(res.text).toBe("Completed answer");
			expect(afterTasksRan).toEqual(["run-complete"]);
		} finally {
			await evu.close();
		}

		// Legacy replay safety: journaled after_run step with value `true` completes without error or spawning tasks
		const backend = new MemoryJournalBackend();
		const engine1 = await createEngine(backend);
		const { models: mLeg, faux: fLeg } = setupModels();
		fLeg.setResponses([fauxAssistantMessage("Legacy replay answer")]);
		let legacyTaskRan = false;
		const makeLegExt = () =>
			defineExtension({
				name: "legacy-after-run",
				handlers: [
					{
						name: "post.legacy",
						version: 1,
						async run() {
							legacyTaskRan = true;
							return "ok";
						},
					},
				],
				generationHooks: [
					{
						afterRun() {
							return { tasks: [{ handler: "post.legacy", input: {}, wait: true }] };
						},
					},
				],
			});
		const evuL = await createEvu({ engine: engine1, models: mLeg, model: modelRef, extensions: [makeLegExt()] });
		const convL = await evuL.createConversation({ id: "conv-legacy-after-run" });
		const subL = await evuL.submit(convL, "hello");
		await subL.wait();
		const journal = await backend.getJournal(subL.runId!);
		const afterRow = journal.find((r) => r.stepKey === "after_run");
		expect(afterRow).toBeDefined();
		expect(legacyTaskRan).toBe(true);
		// Simulate replaying a run whose after_run step was journaled as legacy `true` before crashing right after after_run
		const legState = backend.state;
		const legRun = legState.runs.get(subL.runId!)!;
		legState.runs.set(subL.runId!, {
			...legRun,
			state: "pending",
			outcome: undefined,
			patches: legRun.patches.filter((patch) => !patch.startsWith("ark:replay_checkpoint:")),
		});
		const runJournal = legState.journalByRun.get(subL.runId!)!;
		runJournal.set(asStepKey("after_run"), { ...afterRow!, value: true });
		for (const row of runJournal.values()) {
			if (row.scope === afterRow!.scope && row.ordinalInScope > afterRow!.ordinalInScope) {
				runJournal.delete(row.stepKey);
			}
		}
		await evuL.close();
		await engine1.close();

		legacyTaskRan = false;
		const engine2 = await createEngine(backend);
		const evuL2 = await createEvu({ engine: engine2, models: mLeg, model: modelRef, extensions: [makeLegExt()] });
		try {
			await evuL2.resume();
			const out = await engine2.execution.waitForRun(subL.runId!);
			expect(out.status).toBe("completed");
			expect(legacyTaskRan).toBe(false);
		} finally {
			await evuL2.close();
			await engine2.close();
		}

		// Aborting during an in-flight afterRun review task preserves the already-committed answer cleanly (and handles write-only afterRun tasks)
		const { models: mArCancel, faux: fArCancel, modelRef: rArCancel } = setupModels();
		fArCancel.setResponses([fauxAssistantMessage("Delivered before afterRun abort")]);
		let arEntered!: () => void;
		const arWait = new Promise<void>((r) => {
			arEntered = r;
		});
		let releaseAr!: () => void;
		const arGate = new Promise<void>((r) => {
			releaseAr = r;
		});
		const arReports: unknown[] = [];
		const evuAr = await createEvu({
			models: mArCancel,
			model: rArCancel,
			durable: true,
			onReport: (r) => arReports.push(r),
			extensions: [
				defineExtension({
					name: "after-run-cancel",
					handlers: [
						{
							name: "post.hold",
							version: 1,
							async run(ctx) {
								const res = await ctx.step(
									asStepKey("hold"),
									"safe",
									async (signal) => {
										arEntered();
										await Promise.race([
											arGate,
											new Promise<void>((_, rej) => {
												signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
											}),
										]);
										return "ok";
									},
									{ kind: "custom" },
								);
								if (res.status !== "completed") throw new Error("aborted");
								return "ok";
							},
						},
						{
							name: "post.noop",
							version: 1,
							async run() {
								return "noop";
							},
						},
					],
					generationHooks: [
						{
							afterRun(input) {
								if (input.status !== "completed") return undefined;
								if (!input.lastAssistant) {
									return { tasks: [{ handler: "post.noop", input: {}, wait: true }] };
								}
								return { tasks: [{ handler: "post.hold", input: {}, wait: true }] };
							},
						},
					],
				}),
			],
		});
		try {
			const conv = await evuAr.createConversation();
			// Empty fromInbox turn exercises afterRun returning tasks when lastAssistantSeq is undefined
			const emptyConv = await evuAr.createConversation();
			const emptyRun = await evuAr.engine.execution.startRun({
				streamId: emptyConv,
				runId: "run:after-run-no-assistant" as import("@evu/engine").RunId,
				requestId: "req:after-run-no-assistant" as import("@evu/engine").RequestId,
				handler: "ark.agent_turn",
				input: { streamId: emptyConv, fromInbox: true },
				pinned: { streamId: emptyConv },
				startSeq: 0,
			});
			expect((await evuAr.engine.execution.waitForRun(emptyRun.runId)).status).toBe("completed");
			const sub = await evuAr.submit(conv, "Answer then abort afterRun");
			await arWait;
			const deadline = Date.now() + 2000;
			while (Date.now() < deadline) {
				const run = await evuAr.engine.execution.getRun(sub.runId!);
				if (run?.state === "waiting") break;
				await new Promise((r) => setTimeout(r, 5));
			}
			await evuAr.abort(conv);
			releaseAr();
			const settled = await sub.wait();
			expect(settled.state).toBe("done");
			expect(settled.answerSeq).toBeGreaterThan(0);
			expect(arReports).toEqual([]);
		} finally {
			releaseAr();
			await evuAr.close();
		}
	});
});
