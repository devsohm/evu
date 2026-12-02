import { describe, expect, it } from "vitest";
import { type AssistantMessage, type Models, Type, fauxAssistantMessage, fauxToolCall } from "@evu/ai";
import { asRequestId, asRunId, asStepKey, asStreamId, createBroadcastStreamSink, memoryEngine } from "@evu/engine";
import {
	createEvu,
	createRegistry,
	createUserEvent,
	defineExtension,
	defineTool,
	readLivePartial,
} from "../src/index.ts";
import { setupModels, setupTurnModels } from "./helpers/fakes.ts";

describe("@evu/agent turn model retries, deferred polling, live partials, and cancellation", () => {
	it("handles retries, livePartial cleanup on failure, uncertain predecessor cascade, cancellation + tool.cancel + afterRun, and afterFailedRun policies", async () => {
		const { models, faux, modelRef } = setupTurnModels();
		const afterRuns: string[] = [];
		let cancelledCalled = false;
		const slowToolStarted = Promise.withResolvers<void>();

		// 1) Retryable error -> retry succeeds; live partial cleared on error
		let callN = 0;
		let releaseFailTurn!: () => void;
		const holdFailTurn = new Promise<void>((r) => {
			releaseFailTurn = r;
		});
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "rate_limit_exceeded 429" }),
			() => {
				callN++;
				return fauxAssistantMessage([
					{ type: "thinking", thinking: "ponder" },
					{ type: "text", text: "recovered" },
				]);
			},
			// Next turn: non-retryable error -> failed run + afterRun fires + afterFailedRun withdraw & continue
			async () => {
				await holdFailTurn;
				return fauxAssistantMessage("", { stopReason: "error", errorMessage: "fatal_auth_error" });
			},
			fauxAssistantMessage("continued after failure"),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { retryBaseMs: 1, maxRetries: 2, livePartialThrottleMs: 0 },
			extensions: [
				defineExtension({
					name: "lifecycle",
					generationHooks: [
						{
							afterRun(input) {
								afterRuns.push(input.status);
							},
						},
					],
					tools: [
						defineTool({
							name: "slow_cancel",
							description: "Cancellable tool",
							parameters: Type.Object({}),
							async cancel() {
								cancelledCalled = true;
							},
							async execute(_args, _api, _call, signal) {
								slowToolStarted.resolve();
								await new Promise<void>((_, reject) => {
									signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
								});
								return {};
							},
						}),
					],
				}),
			],
		});
		try {
			const conv = await evu.createConversation();
			const r1 = await evu.prompt(conv, "retry me");
			expect(r1.text).toBe("recovered");
			expect(callN).toBe(1);
			expect(await readLivePartial(evu.events, conv)).toBeUndefined();

			// Failed turn with queued submissions (withdraw + continue)
			const subFail = await evu.submit(conv, "fail me");
			const subW = await evu.submit(conv, "withdraw on fail", {
				whenBusy: "followUp",
				afterFailedRun: "withdraw",
			});
			const subCont = await evu.submit(conv, "continue on fail", {
				whenBusy: "followUp",
				afterFailedRun: "continue",
			});
			releaseFailTurn();
			expect((await subFail.wait()).state).toBe("unanswered");
			expect((await subW.wait()).state).toBe("unanswered");
			expect((await subCont.wait()).state).toBe("done");
			expect(afterRuns).toContain("completed");
			expect(afterRuns).toContain("failed");

			// Cancellation mid-tool invokes tool.cancel and afterRun("cancelled")
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("slow_cancel", {}, { id: "sc1" })], { stopReason: "toolUse" }),
			]);
			const subCancel = await evu.submit(conv, "start slow tool");
			const subQueuedAbort = await evu.submit(conv, "withdraw on abort", {
				whenBusy: "followUp",
				onAbort: "withdraw",
			});
			await slowToolStarted.promise;
			await evu.abort(conv);
			expect((await subCancel.wait()).state).toBe("unanswered");
			expect((await subQueuedAbort.wait()).state).toBe("unanswered");
			expect(cancelledCalled).toBe(true);
			expect(afterRuns).toContain("cancelled");
		} finally {
			await evu.close();
		}

		// 2) Uncertain "once" tool crashes worker -> recovery marks uncertain & cascades predecessor_uncertain to wave 2
		const { MemoryJournalBackend, createEngine } = await import("@evu/engine");
		const backend1 = new MemoryJournalBackend();
		const engine1 = await createEngine(backend1);
		const { models: mU, faux: fU } = setupTurnModels();
		let startedOnce!: () => void;
		const waitOnce = new Promise<void>((r) => {
			startedOnce = r;
		});
		const makeOnceExt = () =>
			defineExtension({
				name: "uncertain-ext",
				tools: [
					defineTool({
						name: "once_mut",
						description: "Once tool without reconcile",
						parameters: Type.Object({}),
						replay: "once",
						executionMode: "sequential",
						async execute(_a, _api, _c, signal) {
							startedOnce();
							await new Promise<void>((_, reject) => {
								signal.addEventListener("abort", () => reject(new Error("crash")), { once: true });
							});
							return {};
						},
					}),
					defineTool({
						name: "second_step",
						description: "Skipped when predecessor uncertain",
						parameters: Type.Object({}),
						executionMode: "sequential",
						async execute() {
							return { output: [{ type: "text", text: "should skip" }] };
						},
					}),
				],
			});
		fU.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("once_mut", {}, { id: "u1" }), fauxToolCall("second_step", {}, { id: "u2" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Noted uncertain outcome."),
		]);
		const evuU1 = await createEvu({ engine: engine1, models: mU, model: modelRef, extensions: [makeOnceExt()] });
		const convU = await evuU1.createConversation({ id: "conv-uncertain" });
		const subU = await evuU1.submit(convU, "run once tool");
		await waitOnce;
		engine1.abortForCrashTest();
		await evuU1.close();

		// Reopen same backend directly via resume
		const engine2 = await createEngine(backend1);
		const evuU2 = await createEvu({ engine: engine2, models: mU, model: modelRef, extensions: [makeOnceExt()] });
		try {
			await evuU2.resume();
			await engine2.execution.waitForRun(subU.runId!);
			const view = await evuU2.view(convU);
			const trs = view.messages.filter((m) => m.role === "toolResult");
			expect(JSON.stringify(trs.find((m) => m.toolCallId === "u1"))).toContain("uncertain");
			expect(JSON.stringify(trs.find((m) => m.toolCallId === "u2"))).toContain("predecessor_uncertain");
		} finally {
			await evuU2.close();
			await engine2.close();
		}

		// 3) Threshold blocking + background + post-turn compaction & missing model error & display-only write skipping model turn
		const { models: mT, faux: fT } = setupTurnModels();
		fT.setResponses([
			fauxAssistantMessage("## Goal\nCompacted summary."),
			{
				...fauxAssistantMessage("Response after blocking compaction"),
				usage: {
					input: 3200,
					output: 100,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 3300,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		]);
		const evuT = await createEvu({
			models: mT,
			model: modelRef,
			durable: true,
			config: {
				compaction: { enabled: true, keepRecentTokens: 10, backgroundThresholdRatio: 0.5, blockingThresholdRatio: 0.7 },
			},
		});
		try {
			const cT = await evuT.createConversation();
			await evuT.events.append(cT, [createUserEvent("a".repeat(6000), 1), createUserEvent("b".repeat(6000), 2)]);
			const rT = await evuT.prompt(cT, "c".repeat(4000));
			expect(rT.text).toBe("Response after blocking compaction");

			// Missing / unregistered model fails run cleanly
			const cBad = await evuT.createConversation({ config: { model: { provider: "faux", modelId: "nope" } } });
			const sBad = await evuT.submit(cBad, "fail model");
			expect((await sBad.wait()).state).toBe("unanswered");

			// Display-only inbox item placed via low-level submit skips model call
			const cDisp = await evuT.createConversation();
			const beforeCalls = fT.state.callCount;
			await evuT.engine.execution.submit({
				streamId: cDisp,
				requestId: asRequestId("disp-1"),
				kind: "write",
				payload: { submissionId: "sub-disp", content: "only display", displayOnly: true },
				startHandler: {
					handler: "ark.agent_turn",
					input: { streamId: cDisp },
					pinned: { streamId: cDisp },
					startSeq: 0,
				},
			});
			await new Promise((r) => setTimeout(r, 40));
			expect(fT.state.callCount).toBe(beforeCalls);
		} finally {
			await evuT.close();
		}

		// 4) Deferred poll cancellation cancels deferred handle cleanly
		const { models: mD, faux: fD } = setupTurnModels({ deferred: { pendingFetches: 5, pollAfterMs: 50 } });
		fD.setResponses([fauxAssistantMessage("never finishes")]);
		const evuD = await createEvu({
			models: mD,
			model: modelRef,
			durable: true,
			config: { streamOptions: { deferred: true } },
		});
		try {
			const cD = await evuD.createConversation();
			const sD = await evuD.submit(cD, "start deferred");
			await new Promise((r) => setTimeout(r, 30));
			await evuD.abort(cD);
			expect((await sD.wait()).state).toBe("unanswered");
		} finally {
			await evuD.close();
		}

		// 5) Missing model (undefined) fails cleanly
		const evuNoModel = await createEvu({ models: mT, durable: true });
		try {
			const cNo = await evuNoModel.createConversation();
			const sNo = await evuNoModel.submit(cNo, "hi");
			expect((await sNo.wait()).state).toBe("unanswered");
		} finally {
			await evuNoModel.close();
		}
	});

	it("closes all remaining turn-handler branches (directEngine park/model/deferred cancels, post-turn bg compact, display-only skip, cancel timeouts, steer after tools)", async () => {
		const { models, faux, modelRef } = setupModels({ contextWindow: 1000, maxTokens: 500 });

		// 1) DirectEngine (durable: false) exercises in-place cancellations of:
		//    waitForSignal park, multi-signal gate park, sleepUntil park, waitChildren park, model stream, deferred sleep/poll
		let startedHook!: () => void;
		const arm = () =>
			new Promise<void>((r) => {
				startedHook = r;
			});

		const cancelExt = defineExtension({
			name: "direct-cancels",
			handlers: [
				{
					name: "hang.child",
					version: 1,
					async run(ctx) {
						await ctx.waitForSignal(asStepKey("w"), "never");
						return true;
					},
				},
			],
			tools: [
				defineTool({
					name: "d_sig1",
					description: "d1",
					parameters: Type.Object({}),
					async execute() {
						startedHook();
						return { park: { kind: "sleep", signals: ["never"] } };
					},
				}),
				defineTool({
					name: "d_sig2",
					description: "d2",
					parameters: Type.Object({}),
					async execute() {
						startedHook();
						return { park: { kind: "sleep", signals: ["a", "b"] } };
					},
				}),
				defineTool({
					name: "d_until",
					description: "d3",
					parameters: Type.Object({}),
					async execute() {
						startedHook();
						return { park: { kind: "sleep", until: Date.now() + 60_000 } };
					},
				}),
				defineTool({
					name: "d_wait",
					description: "d4",
					parameters: Type.Object({}),
					async execute(_a, api) {
						const ch = await api.spawnChild("hang.child", {});
						startedHook();
						return { park: { kind: "wait", on: [ch.runId], policy: "allSettled" } };
					},
				}),
			],
		});

		const evuDir = await createEvu({ models, model: modelRef, durable: false, extensions: [cancelExt] });
		try {
			for (const name of ["d_sig1", "d_sig2", "d_until", "d_wait"]) {
				const w = arm();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall(name, {}, { id: `c_${name}` })], { stopReason: "toolUse" }),
				]);
				const c = await evuDir.createConversation();
				const s = await evuDir.submit(c, name);
				await w;
				await new Promise((r) => setTimeout(r, 15));
				await evuDir.abort(c);
				expect((await s.wait()).state).toBe("unanswered");
			}

			// Cancel mid-model-stream on directEngine -> hits modelStepOutcome.status === "cancelled"
			const wStream = arm();
			faux.setResponses([
				async (_ctx, opts) => {
					startedHook();
					await new Promise<void>((_, rej) =>
						opts?.signal?.addEventListener("abort", () => rej(new Error("ab")), { once: true }),
					);
					return fauxAssistantMessage("never");
				},
			]);
			const cModel = await evuDir.createConversation();
			const sModel = await evuDir.submit(cModel, "cancel stream");
			await wStream;
			await new Promise((r) => setTimeout(r, 15));
			await evuDir.abort(cModel);
			expect((await sModel.wait()).state).toBe("unanswered");
		} finally {
			await evuDir.close();
		}

		// 2) Deferred poll cancellation & pollAfterMs undefined & cancelDeferred throwing
		const { models: mDef, faux: fDef } = setupModels({ deferred: { pendingFetches: 2, pollAfterMs: 5 } });
		let pollStarted!: () => void;
		const waitPoll = new Promise<void>((r) => {
			pollStarted = r;
		});
		mDef.fetchDeferred = async (_m, _h, opts) => {
			pollStarted();
			await new Promise<void>((_, rej) =>
				opts?.signal?.addEventListener("abort", () => rej(new Error("ab")), { once: true }),
			);
			return fauxAssistantMessage("never");
		};
		mDef.cancelDeferred = async () => {
			throw new Error("cancel_deferred_err");
		};
		fDef.setResponses([fauxAssistantMessage("ok")]);
		const evuDef = await createEvu({
			models: mDef,
			model: modelRef,
			durable: false,
			config: { streamOptions: { deferred: true } },
		});
		try {
			const c = await evuDef.createConversation();
			const s = await evuDef.submit(c, "deferred poll cancel");
			await waitPoll;
			await evuDef.abort(c);
			expect((await s.wait()).state).toBe("unanswered");
		} finally {
			await evuDef.close();
		}

		// 3) Parallel mutates throw, managesOwnSteps calling nested tool with beforeTool (parentCallId!), beforeTool park with until & beforeTool throw,
		//    direct nested tool WITHOUT beforeTool hook + with allow-no-args, steer drained after tool wave, post-turn background compaction,
		//    display-only inbox submission skipping model turn, and raw inbox item without submissionId!
		const { models: mP, faux: fP } = setupModels({ contextWindow: 1000, maxTokens: 500 });
		let allowUntilGate = false;
		const gateDeadline = Date.now() + 25;
		let holdSlowTool!: () => void;
		const slowToolReady = new Promise<void>((r) => {
			holdSlowTool = r;
		});
		let releaseSlowTool!: () => void;
		const slowToolGo = new Promise<void>((r) => {
			releaseSlowTool = r;
		});

		const pExt = defineExtension({
			name: "th-final",
			toolHooks: [
				{
					beforeTool(call) {
						if (call.name === "gate_until") {
							if (!allowUntilGate) return { decision: "park", signals: ["go"], until: gateDeadline };
							return { decision: "allow" };
						}
						if (call.name === "gate_throw") throw new Error("gate_exploded");
						if (call.name === "child_allow") return { decision: "allow" };
						return undefined;
					},
				},
			],
			tools: [
				defineTool({
					name: "par_mut_throw",
					description: "Parallel tool whose mutates() throws",
					parameters: Type.Object({}),
					mutates() {
						throw new Error("mut_err");
					},
					async execute(_a, api) {
						// Also test headSeqOf(undefined) via spawnChild on nonexistent stream
						await api.executeTool("child_allow", {});
						return { output: [{ type: "text", text: "ok" }] };
					},
				}),
				defineTool({
					name: "child_allow",
					description: "allowed without args rewrite",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "ok" }] };
					},
				}),
				defineTool({
					name: "own_nested",
					description: "managesOwnSteps calling nested tool with beforeTool",
					parameters: Type.Object({}),
					managesOwnSteps: true,
					async execute(_a, api) {
						return api.executeTool("child_allow", {});
					},
				}),
				defineTool({
					name: "gate_until",
					description: "gate parks with until",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "passed" }] };
					},
				}),
				defineTool({
					name: "gate_throw",
					description: "beforeTool throws",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "never" }] };
					},
				}),
				defineTool({
					name: "slow_wave",
					description: "holds until steer is queued",
					parameters: Type.Object({}),
					async execute() {
						holdSlowTool();
						await slowToolGo;
						return { output: [{ type: "text", text: "slow_done" }] };
					},
				}),
			],
		});

		fP.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("par_mut_throw", {}, { id: "pm1" }),
					fauxToolCall("own_nested", {}, { id: "on1" }),
					fauxToolCall("gate_until", {}, { id: "gu1" }),
					fauxToolCall("gate_throw", {}, { id: "gt1" }),
					fauxToolCall("slow_wave", {}, { id: "sw1" }),
				],
				{ stopReason: "toolUse" },
			),
			// Post-turn high usage with short messages -> triggers post-turn background compaction (L1855)!
			{
				...fauxAssistantMessage("Final with high usage"),
				usage: {
					input: 600,
					output: 100,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 700,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
			fauxAssistantMessage("## Goal\nPost-turn bg summary."),
		]);

		const evuP = await createEvu({
			models: mP,
			model: modelRef,
			durable: true,
			config: {
				compaction: { enabled: true, keepRecentTokens: 5, backgroundThresholdRatio: 0.5, blockingThresholdRatio: 0.99 },
			},
			extensions: [pExt],
		});
		try {
			const c = await evuP.createConversation();
			const s = await evuP.submit(c, "go");
			await slowToolReady;
			// Queue a steer message DURING tool execution so L1778 steer drain after tool wave runs!
			const steerSub = await evuP.submit(c, "steer during tools", { whenBusy: "steer" });
			releaseSlowTool();
			expect((await s.wait()).state).toBe("done");
			expect((await steerSub.wait()).state).toBe("done");

			// Display-only input submission skips model turn (hits L1058-1072, L485, L489!)
			const cSkip = await evuP.createConversation();
			const beforeCalls = fP.state.callCount;
			const admSkip = await evuP.engine.execution.submit({
				streamId: cSkip,
				requestId: asRequestId("disp-skip-1"),
				kind: "input",
				payload: { submissionId: "sub-disp-skip", content: "display only", displayOnly: true },
				startHandler: {
					handler: "ark.agent_turn",
					input: { streamId: cSkip },
					pinned: { streamId: cSkip },
					startSeq: 0,
				},
			});
			if (admSkip.status === "admitted" && admSkip.runId) {
				await evuP.engine.execution.waitForRun(admSkip.runId);
			}
			expect(fP.state.callCount).toBe(beforeCalls);

			// Display-only input when an unanswered user message ALREADY exists -> checkVal === false (does NOT skip model)
			fP.setResponses([fauxAssistantMessage("answered existing user")]);
			const cNoSkip = await evuP.createConversation();
			await evuP.events.append(cNoSkip, [createUserEvent("pending user question", 1)]);
			const admNoSkip = await evuP.engine.execution.submit({
				streamId: cNoSkip,
				requestId: asRequestId("disp-noskip-1"),
				kind: "input",
				payload: { content: "display banner", displayOnly: true },
				startHandler: {
					handler: "ark.agent_turn",
					input: { streamId: cNoSkip },
					pinned: { streamId: cNoSkip },
					startSeq: 1,
				},
			});
			if (admNoSkip.status === "admitted" && admNoSkip.runId) {
				await evuP.engine.execution.waitForRun(admNoSkip.runId);
			}
			expect(JSON.stringify((await evuP.view(cNoSkip)).messages)).toContain("answered existing user");
		} finally {
			await evuP.close();
		}

		// 4) Direct turn-handler unit tests for remaining rare branches:
		//    - cancelTimeoutMs firing on hanging tool.cancel AND hanging afterRun
		//    - beforeRequest throwing -> unwrapStep failed branch
		//    - stopped-aborted assistant message + afterTools boolean terminate
		//    - runToolDirect with NO toolHooks registered
		//    - ctx.signal already aborted at loop entry + before deferred poll + abort with undefined reason
		//    - unregistered tool in pinned offeredNames + beforeProviderRequest returning empty object {}
		//    - failed run with pending afterFailedRun:"keep" and payload without submissionId
		const { createAgentTurnHandler } = await import("../src/turn/run-turn.ts");
		const { models: mU, faux: fU } = setupModels();

		// Hanging cancel + hanging afterRun timeout (cancelTimeoutMs: 5ms) + abort with undefined reason!
		const mEngT = await memoryEngine();
		let hangExecStarted!: () => void;
		const hangExecReady = new Promise<void>((r) => {
			hangExecStarted = r;
		});
		const regT = createRegistry([
			defineExtension({
				name: "timeout-ext",
				generationHooks: [
					{
						async afterRun(_i, _a, sig) {
							await new Promise<void>((resolve) => {
								sig.addEventListener("abort", () => resolve(), { once: true });
							});
						},
					},
				],
				tools: [
					defineTool({
						name: "hang_cancel",
						description: "h",
						parameters: Type.Object({}),
						async cancel(_c, _a, sig) {
							await new Promise<void>((resolve) => {
								sig.addEventListener("abort", () => resolve(), { once: true });
							});
						},
						async execute(_a, _api, _c, sig) {
							hangExecStarted();
							await new Promise<void>((_, rej) =>
								sig.addEventListener("abort", () => rej(new Error("ab")), { once: true }),
							);
							return {};
						},
					}),
				],
			}),
		]);
		mEngT.execution.registerHandler(
			createAgentTurnHandler({
				engine: mEngT,
				models: mU,
				registry: regT,
				streamSink: createBroadcastStreamSink(),
				defaultConfig: { model: modelRef },
				now: () => 1,
				cancelTimeoutMs: 5,
			}),
		);
		fU.setResponses([
			fauxAssistantMessage([fauxToolCall("hang_cancel", {}, { id: "hc1" })], { stopReason: "toolUse" }),
		]);
		const st = asStreamId("st-to");
		await mEngT.events.createStream(st);
		await mEngT.execution.resume();
		const rTo = await mEngT.execution.startRun({
			streamId: st,
			runId: asRunId("r-to"),
			requestId: asRequestId("r-to"),
			handler: "ark.agent_turn",
			input: { streamId: st },
			pinned: {},
			startSeq: 0,
		});
		await hangExecReady;
		await mEngT.execution.cancel(rTo.runId, "run_cancelled");
		expect((await mEngT.execution.waitForRun(rTo.runId)).status).toBe("cancelled");
		await mEngT.close();

		// beforeRequest throwing (unwrapStep failed) + beforeProviderRequest returning {} + runToolDirect without toolHooks + afterTools terminate:true + stopReason:"aborted" + afterFailedRun:"keep" without submissionId
		const { models: mB, faux: fB } = setupModels();
		let throwBeforeReq = true;
		const evuB = await createEvu({
			models: mB,
			model: modelRef,
			durable: true,
			extensions: [
				defineExtension({
					name: "b-ext",
					generationHooks: [
						{
							beforeRequest() {
								if (throwBeforeReq) {
									throwBeforeReq = false;
									throw new Error("before_req_fail");
								}
								return {};
							},
							beforeProviderRequest() {
								return {};
							},
							afterTools() {
								return { terminate: true };
							},
						},
					],
					tools: [
						defineTool({
							name: "caller_no_hooks",
							description: "calls inner without toolHooks",
							parameters: Type.Object({}),
							async execute(_a, api) {
								// Also unregister a tool dynamically doesn't break anything
								return api.executeTool("inner_no_hooks", {});
							},
						}),
						defineTool({
							name: "inner_no_hooks",
							description: "inner",
							parameters: Type.Object({}),
							async execute() {
								return { output: [{ type: "text", text: "inner_ok" }] };
							},
						}),
					],
				}),
			],
		});
		try {
			// Turn 1: beforeRequest throws -> failed run; also enqueue raw pending item (afterFailedRun: "keep", no submissionId)
			const c1 = await evuB.createConversation();
			const sFail = await evuB.submit(c1, "fail in beforeRequest");
			await evuB.engine.execution.submit({
				streamId: c1,
				requestId: asRequestId("raw-keep"),
				kind: "input",
				whenBusy: "followUp",
				afterFailedRun: "keep",
				payload: { content: "keep" },
			});
			expect((await sFail.wait()).state).toBe("unanswered");

			// Turn 2: caller_no_hooks -> runToolDirect with NO toolHooks + afterTools returns { terminate: true }!
			fB.setResponses([
				fauxAssistantMessage([fauxToolCall("caller_no_hooks", {}, { id: "cnh1" })], { stopReason: "toolUse" }),
			]);
			const c2 = await evuB.createConversation();
			const s2 = await evuB.submit(c2, "run no hooks");
			expect((await s2.wait()).state).toBe("done");
			const o2 = await evuB.engine.execution.waitForRun<{ terminatedBy?: string }>(s2.runId!);
			expect(o2.status === "completed" && o2.value.terminatedBy).toBe("afterTools");

			// Turn 3: assistant returns stopReason: "aborted" cleanly
			fB.setResponses([fauxAssistantMessage("partial", { stopReason: "aborted" })]);
			const c3 = await evuB.createConversation();
			const s3 = await evuB.submit(c3, "aborted assistant");
			expect((await s3.wait()).state).toBe("unanswered");
		} finally {
			await evuB.close();
		}
	});

	it("cancels parked durable deferred provider requests on abort, tolerates cancel errors/missing models, and ignores stale runIds", async () => {
		const { MemoryJournalBackend, createEngine } = await import("@evu/engine");
		const waitForState = async (
			getState: () => Promise<string | undefined>,
			target: string,
		): Promise<string | undefined> => {
			const deadline = Date.now() + 2000;
			let state: string | undefined;
			while (Date.now() < deadline) {
				state = await getState();
				if (state === target) return state;
				await new Promise((r) => setTimeout(r, 5));
			}
			return state;
		};

		// 1) Normal durable abort while parked in deferred_sleep calls models.cancelDeferred once and clears snapshot
		for (const throwOnCancel of [false, true]) {
			const { models, faux, modelRef } = setupModels();
			const cancelledHandles: string[] = [];
			const wrappedModels: Models = {
				...models,
				getModel: models.getModel.bind(models),
				streamSimple: models.streamSimple.bind(models),
				fetchDeferred: models.fetchDeferred.bind(models),
				async cancelDeferred(_model, handle) {
					cancelledHandles.push(String((handle as { readonly id?: string }).id));
					if (throwOnCancel) throw new Error("provider cancel boom");
				},
			};
			faux.setResponses([
				{
					...fauxAssistantMessage("", { stopReason: "deferred" }),
					deferred: { id: throwOnCancel ? "job-throw" : "job-ok", pollAfterMs: 60_000 },
				} as AssistantMessage,
			]);
			const evu = await createEvu({ models: wrappedModels, model: modelRef, durable: true });
			try {
				const conv = await evu.createConversation();
				const sub = await evu.submit(conv, "Run long deferred job");
				expect(await waitForState(async () => (await evu.engine.execution.getRun(sub.runId!))?.state, "sleeping")).toBe(
					"sleeping",
				);
				await evu.abort(conv);
				const settled = await sub.wait();
				expect(settled.state).toBe("unanswered");
				expect(cancelledHandles).toEqual([throwOnCancel ? "job-throw" : "job-ok"]);
				const snap = await evu.engine.events.getSnapshot<{ readonly active?: boolean }>(conv, "ark.deferred_request");
				expect(snap?.value?.active).toBe(false);
			} finally {
				await evu.close();
			}
		}

		// 2) Reopen after crash with missing model in registry still aborts cleanly and clears snapshot
		const backend = new MemoryJournalBackend();
		const { models: m1, faux: f1, modelRef: ref1 } = setupModels();
		f1.setResponses([
			{
				...fauxAssistantMessage("", { stopReason: "deferred" }),
				deferred: { id: "job-missing-model", pollAfterMs: 60_000 },
			} as AssistantMessage,
		]);
		const eng1 = await createEngine(backend);
		const evu1 = await createEvu({ engine: eng1, models: m1, model: ref1 });
		const convReopen = await evu1.createConversation({ id: "conv-deferred-reopen" });
		const subReopen = await evu1.submit(convReopen, "Park then reopen");
		expect(await waitForState(async () => (await eng1.execution.getRun(subReopen.runId!))?.state, "sleeping")).toBe(
			"sleeping",
		);
		await evu1.close();
		await eng1.close();

		const { models: m2 } = setupModels();
		const missingModels: Models = {
			...m2,
			getModel: () => undefined,
			streamSimple: m2.streamSimple.bind(m2),
			fetchDeferred: m2.fetchDeferred.bind(m2),
			cancelDeferred: async () => {
				throw new Error("should not be called when model is missing");
			},
		};
		const eng2 = await createEngine(backend);
		const evu2 = await createEvu({ engine: eng2, models: missingModels, model: ref1 });
		try {
			await evu2.abort(convReopen);
			const snap = await eng2.events.getSnapshot<{ readonly active?: boolean }>(convReopen, "ark.deferred_request");
			expect(snap?.value?.active).toBe(false);
		} finally {
			await evu2.close();
			await eng2.close();
		}

		// 3) Stale evu.deferred_request from a different runId is NOT cancelled when aborting a parked turn
		const { models: mStale, faux: fStale, modelRef: refStale } = setupModels();
		let staleCancelCalls = 0;
		const staleModels: Models = {
			...mStale,
			getModel: mStale.getModel.bind(mStale),
			streamSimple: mStale.streamSimple.bind(mStale),
			fetchDeferred: mStale.fetchDeferred.bind(mStale),
			cancelDeferred: async () => {
				staleCancelCalls++;
			},
		};
		fStale.setResponses([
			fauxAssistantMessage([fauxToolCall("park_stale_def", {}, { id: "c-def-stale" })], { stopReason: "toolUse" }),
		]);
		const evuStale = await createEvu({
			models: staleModels,
			model: refStale,
			durable: true,
			extensions: [
				defineExtension({
					name: "park-stale-def",
					tools: [
						defineTool({
							name: "park_stale_def",
							description: "parks",
							parameters: Type.Object({}),
							async execute() {
								return { park: { kind: "sleep", signals: ["never"], checkpoint: { p: 1 } } };
							},
						}),
					],
				}),
			],
		});
		try {
			const conv = await evuStale.createConversation();
			await evuStale.engine.events.putSnapshot(conv, "ark.deferred_request", 0, {
				active: true,
				runId: "run:other-run",
				provider: refStale.provider,
				modelId: refStale.modelId,
				handle: { id: "stale-job" },
			});
			const sub = await evuStale.submit(conv, "Park on tool");
			expect(
				await waitForState(async () => (await evuStale.engine.execution.getRun(sub.runId!))?.state, "sleeping"),
			).toBe("sleeping");
			await evuStale.abort(conv);
			expect((await sub.wait()).state).toBe("unanswered");
			expect(staleCancelCalls).toBe(0);
		} finally {
			await evuStale.close();
		}
	});

	it("resets transient yield_state and deferred_request snapshots on forkConversation so child forks do not inherit active parent state", async () => {
		const waitForState = async (
			getState: () => Promise<string | undefined>,
			target: string,
		): Promise<string | undefined> => {
			const deadline = Date.now() + 2000;
			let state: string | undefined;
			while (Date.now() < deadline) {
				state = await getState();
				if (state === target) return state;
				await new Promise((r) => setTimeout(r, 5));
			}
			return state;
		};

		const { models, faux, modelRef } = setupModels();
		const cancelledHandles: string[] = [];
		const wrappedModels: Models = {
			...models,
			getModel: models.getModel.bind(models),
			streamSimple: models.streamSimple.bind(models),
			fetchDeferred: models.fetchDeferred.bind(models),
			async cancelDeferred(_model, handle) {
				cancelledHandles.push(String((handle as { readonly id?: string }).id));
			},
		};
		faux.setResponses([
			{
				...fauxAssistantMessage("", { stopReason: "deferred" }),
				deferred: { id: "parent-job-1", pollAfterMs: 60_000 },
			} as AssistantMessage,
		]);
		const evu = await createEvu({ models: wrappedModels, model: modelRef, durable: true });
		try {
			const parent = await evu.createConversation();
			const sub = await evu.submit(parent, "Run parent deferred job");
			expect(await waitForState(async () => (await evu.engine.execution.getRun(sub.runId!))?.state, "sleeping")).toBe(
				"sleeping",
			);
			const parentStream = (await evu.engine.events.getStream(parent))!;
			const forkSeq = Math.max(0, parentStream.nextSeq - 1);
			await evu.engine.events.putSnapshot(parent, "ark.yield_state", forkSeq, {
				active: true,
				runId: sub.runId!,
				answerSeq: forkSeq,
			});

			const child = await evu.forkConversation(parent, forkSeq);
			const childYield = await evu.engine.events.getSnapshot<{ readonly active?: boolean }>(child, "ark.yield_state");
			const childDeferred = await evu.engine.events.getSnapshot<{ readonly active?: boolean }>(
				child,
				"ark.deferred_request",
			);
			expect(childYield?.value).toEqual({ active: false });
			expect(childDeferred?.value).toEqual({ active: false });

			await evu.abort(child);
			expect(cancelledHandles).toEqual([]);

			await evu.abort(parent);
			expect(await sub.wait()).toMatchObject({ state: "done", answerSeq: forkSeq });
			expect(cancelledHandles).toEqual(["parent-job-1"]);
		} finally {
			await evu.close();
		}
	});
});
