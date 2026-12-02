import { describe, expect, it } from "vitest";
import { Type, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, type Models } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import {
	ExpectedHeadMismatchError,
	MemoryJournalBackend,
	PreconditionFailedError,
	asInboxId,
	asRequestId,
	asRunId,
	asStreamId,
	createBroadcastStreamSink,
	createEngine,
	memoryEngine,
	type EvuEngine,
} from "@evu/engine";
import {
	COMPACTION_HANDLER,
	ExtensionRegistry,
	createAgentTurnHandler,
	createEvu,
	createRegistry,
	createUserEvent,
	defineExtension,
	defineTool,
	type ToolResult,
} from "../src/index.ts";
import { setupModels, makeFakeStepCtx } from "./helpers/fakes.ts";

describe("@evu/agent turn checkpoints, multi-signal contention, and background compaction", () => {
	it("covers scalar park checkpoints, shared multi-signal contention, no-op sleep park, post-turn bg compaction, throwing section, model cancel, and direct ctx edge paths", async () => {
		const { models, faux, modelRef, model2Ref } = setupModels({ contextWindow: 1000, maxTokens: 500 });

		// 1) Post-turn background compaction via direct usage reporting + throwing prompt section + scalar checkpoints +
		//    no-op sleep park + concurrent multi-sig contention + afterResponse without terminate + afterResponse terminate with 0 toolCalls +
		//    ToolControl handoff {} + afterTools background task + onYield undefined + completed run with pending inbox item!
		const origStream = models.streamSimple.bind(models);
		let boostUsageNext = false;
		models.streamSimple = ((model, context, options) => {
			const st = origStream(model, context, options);
			if (!boostUsageNext) return st;
			boostUsageNext = false;
			const origRes = st.result.bind(st);
			st.result = async () => {
				const msg = await origRes();
				return {
					...msg,
					usage: {
						input: 600,
						output: 100,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 700,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
				};
			};
			return st;
		}) as typeof models.streamSimple;

		const ext = defineExtension({
			name: "precision-ext",
			handlers: [
				{
					name: "bg.t",
					version: 1,
					async run() {
						return 1;
					},
				},
			],
			sections: [
				{
					key: "flaky_sec",
					render() {
						throw new Error("section_err_reported");
					},
				},
			],
			generationHooks: [
				{
					afterResponse(inp) {
						if (inp.step === 0) return { extraEvents: [createUserEvent("ar-note", 1, { displayOnly: true })] };
						return undefined;
					},
					afterTools() {
						return { tasks: [{ handler: "bg.t", input: {}, isBackground: true }] };
					},
					onYield() {
						return undefined;
					},
				},
			],
			tools: [
				defineTool({
					name: "scalar_sig1",
					description: "s1",
					parameters: Type.Object({}),
					async execute(_a, _api, call): Promise<ToolResult> {
						if (!call.checkpoint) return { park: { kind: "sleep", signals: ["s1"], checkpoint: "raw" } };
						return { output: [{ type: "text", text: JSON.stringify(call.checkpoint) }] };
					},
				}),
				defineTool({
					name: "scalar_multi",
					description: "sm",
					parameters: Type.Object({}),
					async execute(_a, _api, call): Promise<ToolResult> {
						if (!call.checkpoint) return { park: { kind: "sleep", signals: ["shared", "other"], checkpoint: "raw" } };
						return { output: [{ type: "text", text: JSON.stringify(call.checkpoint) }] };
					},
				}),
				defineTool({
					name: "scalar_wait",
					description: "sw",
					parameters: Type.Object({}),
					async execute(_a, api, call): Promise<ToolResult> {
						if (!call.checkpoint) {
							const ch = await api.spawnChild("bg.t", {});
							return { park: { kind: "wait", on: [ch.runId], policy: "allSettled", checkpoint: "raw" } };
						}
						return { output: [{ type: "text", text: "waited_raw" }] };
					},
				}),
				defineTool({
					name: "noop_park",
					description: "np",
					parameters: Type.Object({}),
					async execute(_a, _api, call): Promise<ToolResult> {
						if (call.resumeCount === 0) return { park: { kind: "sleep", until: Date.now() + 2 } };
						return { output: [{ type: "text", text: "resumed" }], control: { handoff: {} } };
					},
				}),
			],
		});

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("scalar_sig1", {}, { id: "ss1" }),
					fauxToolCall("scalar_multi", {}, { id: "sm1" }),
					fauxToolCall("scalar_multi", {}, { id: "sm2" }),
					fauxToolCall("scalar_wait", {}, { id: "sw1" }),
					fauxToolCall("noop_park", {}, { id: "np1" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Post-turn bg compact trigger!"),
			fauxAssistantMessage("## Goal\nCompacted in background."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: {
				compaction: { enabled: true, keepRecentTokens: 5, backgroundThresholdRatio: 0.5, blockingThresholdRatio: 0.99 },
			},
			extensions: [ext],
		});
		try {
			const c = await evu.createConversation();
			const s = await evu.submit(c, "short");
			await new Promise((r) => setTimeout(r, 40));
			const run = (await evu.inspect()).find((r) => r.streamId === c && !r.isBackground)!;
			boostUsageNext = true;
			await evu.signal(run.runId, "s1", { v: 1 });
			// Send one "shared" signal for two concurrent scalar_multi tools so one wins and the other re-parks, then send "other" for the second.
			await evu.signal(run.runId, "shared", { v: 2 });
			await new Promise((r) => setTimeout(r, 25));
			await evu.signal(run.runId, "other", { v: 3 });
			expect((await s.wait()).state).toBe("done");
			await new Promise((r) => setTimeout(r, 30));

			// Display-only inbox item when last message is assistant with stopReason:"stop" (skips model)
			// AND when last message is assistant with stopReason:"toolUse" (does NOT skip model)
			const cStop = await evu.createConversation();
			await evu.events.append(cStop, [
				{
					type: "ark.assistant",
					schemaVersion: 1,
					payload: { data: { step: 0 }, model: [fauxAssistantMessage("done")] } as unknown as JsonValue,
				},
			]);
			const admStop = await evu.engine.execution.submit({
				streamId: cStop,
				requestId: asRequestId("disp-stop"),
				kind: "input",
				payload: { content: "d", displayOnly: true },
				startHandler: { handler: "ark.agent_turn", input: { streamId: cStop }, pinned: {}, startSeq: 1 },
			});
			if (admStop.status === "admitted" && admStop.runId) await evu.engine.execution.waitForRun(admStop.runId);

			faux.setResponses([fauxAssistantMessage("continued from toolUse")]);
			const cTu = await evu.createConversation();
			await evu.events.append(cTu, [
				{
					type: "ark.assistant",
					schemaVersion: 1,
					payload: {
						data: { step: 0 },
						model: [fauxAssistantMessage([fauxToolCall("noop_park", {}, { id: "x" })], { stopReason: "toolUse" })],
					} as unknown as JsonValue,
				},
			]);
			const admTu = await evu.engine.execution.submit({
				streamId: cTu,
				requestId: asRequestId("disp-tu"),
				kind: "input",
				payload: { content: "d", displayOnly: true },
				startHandler: { handler: "ark.agent_turn", input: { streamId: cTu }, pinned: {}, startSeq: 1 },
			});
			if (admTu.status === "admitted" && admTu.runId) await evu.engine.execution.waitForRun(admTu.runId);
		} finally {
			await evu.close();
		}

		// 2) afterResponse terminate:true with 0 toolCalls + completed run with pending inbox item (neither cancelled nor failed)
		const { models: mAr, faux: fAr } = setupModels();
		fAr.setResponses([fauxAssistantMessage("plain answer")]);
		const evuAr = await createEvu({
			models: mAr,
			model: modelRef,
			durable: true,
			extensions: [
				defineExtension({
					name: "ar-zero",
					generationHooks: [
						{
							async afterResponse(_inp, api) {
								// Enqueue a pending followUp item right before terminating so finally sees pending item on "completed" run!
								await evuAr.engine.execution.submit({
									streamId: api.streamId,
									requestId: asRequestId("pending-on-done"),
									kind: "input",
									whenBusy: "followUp",
									payload: { content: "later" },
								});
								return { terminate: true };
							},
						},
					],
				}),
			],
		});
		try {
			const c = await evuAr.createConversation();
			const s = await evuAr.submit(c, "terminate with 0 tools");
			expect((await s.wait()).state).toBe("done");
		} finally {
			await evuAr.close();
		}

		// 3) Direct createAgentTurnHandler unit test for rare race/cancellation branches:
		//    - headSeqOf(undefined), ctx.signal.aborted at loop start, unregistered tool in pinned offeredNames,
		//    - beforeRequest model unregistered on replay (?? requestModel), modelStepOutcome.status === "cancelled",
		//    - deferred loop ctx.signal.aborted + pollAfterMs undefined, failed/cancelled run with default-policy & no-subId pending inbox items,
		//    - afterRun when lastAssistant is undefined, throw ctx.signal.reason ?? new Error("Run cancelled") with undefined reason!
		const { createAgentTurnHandler } = await import("../src/turn/run-turn.ts");
		const mDirect = createModels();
		const fDirect = fauxProvider({
			provider: "faux",
			models: [{ id: "faux-1", contextWindow: 4000, maxTokens: 500, input: ["text"] }],
		});
		mDirect.setProvider(fDirect.provider);

		// Helper to invoke turn handler with controlled StepContext outcomes
		const runDirect = async (opts: {
			stepHandler: (key: string, fn: (sig: AbortSignal) => Promise<unknown>) => Promise<unknown>;
			signal?: AbortSignal;
			pendingOnExit?: readonly Record<string, unknown>[];
			registry?: ExtensionRegistry;
			modelsOverride?: typeof mDirect;
			streamMissing?: boolean;
		}) => {
			const eng = await memoryEngine();
			const sId = asStreamId("dir-s");
			if (!opts.streamMissing) await eng.events.createStream(sId);
			const wrappedEng: EvuEngine = {
				...eng,
				events: {
					...eng.events,
					getStream: async (id) => (opts.streamMissing ? undefined : eng.events.getStream(id)),
				},
				execution: {
					...eng.execution,
					listInbox: async () => (opts.pendingOnExit ?? []) as never,
				},
			};
			const handler = createAgentTurnHandler({
				engine: wrappedEng,
				models: opts.modelsOverride ?? mDirect,
				registry: opts.registry ?? createRegistry(),
				streamSink: createBroadcastStreamSink(),
				defaultConfig: { model: modelRef },
				now: () => 1,
			});
			const ac = new AbortController();
			const sig = opts.signal ?? ac.signal;
			const fakeCtx = {
				runId: asRunId("r-dir"),
				streamId: sId,
				startSeq: 0,
				pinned: {},
				signal: sig,
				uuid: async () => "u-1",
				now: async () => 1,
				sleep: async () => {},
				step: async (key: string, _p: unknown, fn: (s: AbortSignal) => Promise<unknown>) => opts.stepHandler(key, fn),
				spawnChild: async () => ({
					runId: asRunId("ch"),
					join: async () => ({ status: "completed", value: {} }),
					cancel: async () => {},
				}),
				all: async (fns: (() => Promise<unknown>)[]) => Promise.all(fns.map((f) => f())),
				scope: async (_n: string, fn: (c: unknown) => Promise<unknown>) => fn(fakeCtx),
			} as never;
			try {
				return await handler.run(fakeCtx, { streamId: sId });
			} finally {
				await eng.close();
			}
		};

		// Case A: ctx.signal already aborted at loop start + undefined reason + afterRun without lastAssistant + pending inbox with empty policy & no submissionId
		const acUndef = new AbortController();
		acUndef.abort();
		Object.defineProperty(acUndef.signal, "reason", { get: () => undefined });
		await expect(
			runDirect({
				signal: acUndef.signal,
				registry: createRegistry([defineExtension({ name: "ar", generationHooks: [{ afterRun() {} }] })]),
				pendingOnExit: [
					{
						id: asInboxId("ib-def-c"),
						targetKind: "stream",
						targetId: asStreamId("dir-s"),
						kind: "input",
						mode: "followUp",
						requestId: asRequestId("r"),
						payload: {},
						policy: {},
						state: "pending",
						ordinal: 1,
						createdAt: 1,
					},
				],
				stepHandler: async (key) => {
					if (key === "provider_session") return { status: "completed", value: "sess-1" };
					if (key === "turn:init")
						return { status: "completed", value: { maxSteps: 2, steeringMode: "all", followUpMode: "all" } };
					return {
						status: "completed",
						value: { effects: [], placedItems: [], count: 0, hasModelContent: false, timestamp: 1 },
					};
				},
			}),
		).rejects.toThrow("Run cancelled");

		// Case B: pinned offeredNames contains a removed tool + beforeRequest returns unknown model2Ref (not in mDirect -> ?? requestModel) +
		//         modelStepOutcome.status === "cancelled" (without ctx.signal.aborted -> returns output without lastAssistantSeq/lastAssistant!)
		const regBR = createRegistry([
			defineExtension({ name: "br", generationHooks: [{ beforeRequest: () => undefined }] }),
		]);
		await expect(
			runDirect({
				registry: regBR,
				stepHandler: async (key) => {
					if (key === "provider_session") return { status: "completed", value: "sess-1" };
					if (key === "turn:init")
						return { status: "completed", value: { maxSteps: 2, steeringMode: "all", followUpMode: "all" } };
					if (key.startsWith("inbox:"))
						return {
							status: "completed",
							value: { effects: [], placedItems: [], count: 0, hasModelContent: false, timestamp: 1 },
						};
					if (key === "step:0:prepare") {
						return {
							status: "completed",
							value: {
								modelRef,
								offeredNames: ["unregistered_tool"],
								thinkingLevel: "off",
								maxRetries: 1,
								retryBaseMs: 1,
								livePartialThrottleMs: 100,
								steeringMode: "all",
								followUpMode: "all",
								policy: {
									enabled: false,
									reserveTokens: 1,
									keepRecentTokens: 1,
									backgroundThresholdRatio: 0.7,
									blockingThresholdRatio: 0.9,
								},
								hasBeforeRequest: true,
								hasAfterResponse: false,
								hasAfterTools: false,
								hasOnYield: false,
								hasBeforeTool: false,
								hasAfterTool: false,
							},
						};
					}
					if (key === "step:0:before_request") {
						return {
							status: "completed",
							value: { messages: [], tools: [], toolsOverridden: false, model: model2Ref, thinkingLevel: "off" },
						};
					}
					if (key === "step:0:model:0") return { status: "cancelled", reason: "step_cancel", acknowledged: true };
					return { status: "completed", value: "none" };
				},
			}),
		).rejects.toThrow("Run cancelled");

		// Case C: deferred response with pollAfterMs undefined + ctx.signal aborts before poll (hits L1404-1412) + cancelDeferred throws!
		const acDef = new AbortController();
		let pollCount = 0;
		const mDefDirect = createModels();
		mDefDirect.setProvider(fDirect.provider);
		mDefDirect.cancelDeferred = async () => {
			throw new Error("cancel_def_boom");
		};
		await expect(
			runDirect({
				signal: acDef.signal,
				modelsOverride: mDefDirect,
				stepHandler: async (key) => {
					if (key === "provider_session") return { status: "completed", value: "sess-1" };
					if (key === "turn:init")
						return { status: "completed", value: { maxSteps: 2, steeringMode: "all", followUpMode: "all" } };
					if (key.startsWith("inbox:"))
						return {
							status: "completed",
							value: { effects: [], placedItems: [], count: 0, hasModelContent: false, timestamp: 1 },
						};
					if (key === "step:0:prepare") {
						return {
							status: "completed",
							value: {
								modelRef,
								offeredNames: [],
								thinkingLevel: "off",
								maxRetries: 1,
								retryBaseMs: 1,
								livePartialThrottleMs: 100,
								steeringMode: "all",
								followUpMode: "all",
								policy: {
									enabled: false,
									reserveTokens: 1,
									keepRecentTokens: 1,
									backgroundThresholdRatio: 0.7,
									blockingThresholdRatio: 0.9,
								},
								hasBeforeRequest: false,
								hasAfterResponse: false,
								hasAfterTools: false,
								hasOnYield: false,
								hasBeforeTool: false,
								hasAfterTool: false,
							},
						};
					}
					if (key === "step:0:model:0") {
						// Return deferred message without pollAfterMs; poll 0 returns deferred again and aborts signal before loop iteration 1!
						return {
							status: "completed",
							value: {
								...fauxAssistantMessage("", { stopReason: "deferred" }),
								deferred: { id: "d-1" },
							},
						};
					}
					if (key === "step:0:deferred_poll:0:0") {
						pollCount++;
						acDef.abort(new Error("aborted_between_polls"));
						return {
							status: "completed",
							value: {
								...fauxAssistantMessage("", { stopReason: "deferred" }),
								deferred: { id: "d-1" },
							},
						};
					}
					return { status: "completed", value: "none" };
				},
			}),
		).rejects.toThrow("aborted_between_polls");
		expect(pollCount).toBe(1);

		// Case D: failed run on missing stream (headSeqOf(undefined)!) with default afterFailedRun policy + withdraw without submissionId + continue
		await expect(
			runDirect({
				streamMissing: true,
				pendingOnExit: [
					{
						id: asInboxId("ib-def-f"),
						targetKind: "stream",
						targetId: asStreamId("dir-s"),
						kind: "input",
						mode: "followUp",
						requestId: asRequestId("r1"),
						payload: {},
						policy: {},
						state: "pending",
						ordinal: 1,
						createdAt: 1,
					},
					{
						id: asInboxId("ib-w-f"),
						targetKind: "stream",
						targetId: asStreamId("dir-s"),
						kind: "input",
						mode: "followUp",
						requestId: asRequestId("r2"),
						payload: {},
						policy: { afterFailedRun: "withdraw" },
						state: "pending",
						ordinal: 2,
						createdAt: 2,
					},
					{
						id: asInboxId("ib-c-f"),
						targetKind: "stream",
						targetId: asStreamId("dir-s"),
						kind: "input",
						mode: "followUp",
						requestId: asRequestId("r3"),
						payload: {},
						policy: { afterFailedRun: "continue" },
						state: "pending",
						ordinal: 3,
						createdAt: 3,
					},
				],
				stepHandler: async (key) => {
					if (key === "provider_session") return { status: "completed", value: "sess-1" };
					if (key === "turn:init")
						return { status: "failed", error: { name: "E", message: "init_failed" }, attempts: 1, notApplied: true };
					return { status: "completed", value: true };
				},
			}),
		).rejects.toThrow("init_failed");
	});

	it("covers run-turn remaining precision paths (undefined park checkpoint, multi-signal cancel/deadline, cross-turn bg compaction, blocking compaction fail/cancel, deferred sleep abort & retryable error, handoff CAS retry)", async () => {
		const { models, faux, modelRef } = setupModels(1000);
		const eng = await createEngine(new MemoryJournalBackend());
		try {
			const reg = createRegistry([
				defineExtension({
					name: "prec-reg",
					tools: [
						defineTool({
							name: "undef_park",
							description: "parks with undefined checkpoint",
							parameters: Type.Object({}),
							async execute(_a, _api, call): Promise<ToolResult> {
								if (call.resumeCount === 0) return { park: { kind: "sleep", signals: ["go"] } };
								return { output: [{ type: "text", text: JSON.stringify(call.checkpoint) }] };
							},
						}),
						defineTool({
							name: "multi_cancel",
							description: "multi signal cancel",
							parameters: Type.Object({}),
							async execute(_a, _api, call): Promise<ToolResult> {
								if (call.resumeCount === 0) return { park: { kind: "sleep", signals: ["m1", "m2"] } };
								return { output: [{ type: "text", text: "ok" }] };
							},
						}),
						defineTool({
							name: "multi_deadline",
							description: "multi signal timeout after race",
							parameters: Type.Object({}),
							async execute(_a, _api, call): Promise<ToolResult> {
								if (call.resumeCount === 0) return { park: { kind: "sleep", signals: ["m1", "m2"], until: 500 } };
								return { output: [{ type: "text", text: "deadline_resumed" }] };
							},
						}),
						defineTool({
							name: "handoff_t",
							description: "handoff reset",
							parameters: Type.Object({}),
							async execute(): Promise<ToolResult> {
								return { output: [{ type: "text", text: "ho" }], control: { handoff: "fresh" } };
							},
						}),
					],
				}),
			]);

			const makeHandler = (customModels: Models = models, customEngine: EvuEngine = eng, nowFn = () => 1000) =>
				createAgentTurnHandler({
					engine: customEngine,
					models: customModels,
					registry: reg,
					streamSink: createBroadcastStreamSink(),
					defaultConfig: { model: modelRef, maxRetries: 3, retryBaseMs: 1, thinkingLevel: "low" },
					now: nowFn,
				});

			// 1. undefined checkpoint merge + multi-signal cancel + multi-signal timedOut after park.until
			const s1 = asStreamId("s-park-prec");
			await eng.events.createStream(s1);
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("undef_park", {}, { id: "up1" }),
						fauxToolCall("multi_cancel", {}, { id: "mc1" }),
						fauxToolCall("multi_deadline", {}, { id: "md1" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("park done"),
			]);
			const out1 = await makeHandler().run(
				makeFakeStepCtx({
					gate: async (key) => {
						if (key.includes(":park:")) return { decision: "allow", payload: { signalName: "m1" } };
						return { decision: "allow", payload: {} };
					},
					waitForSignal: async (key, name) => {
						if (name === "go") return { status: "signaled", value: 7 };
						if (key.includes("s0:t1")) return { status: "cancelled", reason: "run_cancelled" };
						return { status: "timed_out" };
					},
				}),
				{ streamId: s1 },
			);
			expect((out1 as { steps: number }).steps).toBe(2);

			// Custom engine without HAS_JOURNAL_STEP returning patched() === false still respects deadline fallback
			const s1Legacy = asStreamId("s-park-prec-legacy");
			await eng.events.createStream(s1Legacy);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("multi_deadline", {}, { id: "md-leg" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("legacy park done"),
			]);
			const outLegacy = await makeHandler().run(
				makeFakeStepCtx({
					patched: () => false,
					gate: async (key) => {
						if (key.includes(":park:")) return { decision: "allow", payload: { signalName: "m1" } };
						return { decision: "allow", payload: {} };
					},
					waitForSignal: async () => ({ status: "timed_out" }),
				}),
				{ streamId: s1Legacy },
			);
			expect((outLegacy as { steps: number }).steps).toBe(2);

			// 2. Cross-turn active background compaction discovered via inspect() + blocking compaction failed & cancelled
			const s2 = asStreamId("s-bg-inspect");
			await eng.events.createStream(s2);
			await eng.events.append(s2, [
				createUserEvent("a ".repeat(200), 1),
				createUserEvent("b ".repeat(200), 2),
				createUserEvent("c ".repeat(200), 3),
			]);
			const bgInspectEng: EvuEngine = {
				...eng,
				execution: {
					...eng.execution,
					inspect: async () => [
						{
							runId: asRunId("existing-bg-compact"),
							streamId: s2,
							isBackground: true,
							handlerName: COMPACTION_HANDLER,
							handlerVersion: 1,
							state: "running",
							restartCount: 0,
							restartLimit: 3,
							createdAt: 1,
							updatedAt: 1,
						},
					],
					getRun: async () => undefined,
				},
			};
			await expect(
				makeHandler(models, bgInspectEng).run(
					makeFakeStepCtx({
						step: async (key) => {
							if (key === "step:0:compact_check") return { status: "completed", value: "blocking" };
							return undefined;
						},
						spawnChild: async () => ({
							runId: asRunId("blk-fail"),
							async join() {
								return { status: "failed", error: { name: "Error", message: "compact_boom" } };
							},
							async cancel() {},
						}),
					}),
					{ streamId: s2 },
				),
			).rejects.toThrow("Blocking compaction failed: compact_boom");

			await expect(
				makeHandler(models, bgInspectEng).run(
					makeFakeStepCtx({
						step: async (key) => {
							if (key === "step:0:compact_check") return { status: "completed", value: "blocking" };
							return undefined;
						},
						spawnChild: async () => ({
							runId: asRunId("blk-cancel"),
							async join() {
								return { status: "cancelled", reason: "run_cancelled" };
							},
							async cancel() {},
						}),
					}),
					{ streamId: s2 },
				),
			).rejects.toThrow("Run cancelled");

			// 3. Deferred sleep abort calls cancelDeferred + deferred retryable error retries inside poll loop
			const s3 = asStreamId("s-def-prec");
			await eng.events.createStream(s3);
			let cancelCalled = 0;
			let fetchCalls = 0;
			const defModels: Models = {
				...models,
				getModel: models.getModel.bind(models),
				streamSimple: models.streamSimple.bind(models),
				async fetchDeferred() {
					fetchCalls++;
					if (fetchCalls === 1) {
						return fauxAssistantMessage([], { stopReason: "error", errorMessage: "429 rate limit exceeded" });
					}
					return fauxAssistantMessage("deferred ok");
				},
				async cancelDeferred() {
					cancelCalled++;
				},
			};
			const acSleep = new AbortController();
			await expect(
				makeHandler(defModels).run(
					makeFakeStepCtx({
						signal: acSleep.signal,
						step: async (key) => {
							if (key === "step:0:model:0") {
								return {
									status: "completed",
									value: {
										...fauxAssistantMessage("", { stopReason: "deferred" }),
										deferred: { id: "d-sleep" },
									} as unknown as JsonValue,
								};
							}
							return undefined;
						},
						sleep: async () => {
							acSleep.abort(new Error("sleep_aborted"));
						},
					}),
					{ streamId: s3 },
				),
			).rejects.toThrow("sleep_aborted");
			expect(cancelCalled).toBe(1);

			const resDefRetry = await makeHandler(defModels).run(
				makeFakeStepCtx({
					step: async (key) => {
						if (key === "step:0:model:0") {
							return {
								status: "completed",
								value: {
									...fauxAssistantMessage("", { stopReason: "deferred" }),
									deferred: { id: "d-retry" },
								} as unknown as JsonValue,
							};
						}
						return undefined;
					},
				}),
				{ streamId: s3 },
			);
			expect(fetchCalls).toBe(2);
			expect((resDefRetry as { steps: number }).steps).toBe(1);

			// 4. Handoff CAS / ExpectedHeadMismatch retry -> succeeds on attempt 2; exhausts / rethrows non-contention
			const s4 = asStreamId("s-ho-retry");
			await eng.events.createStream(s4);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("handoff_t", {}, { id: "ho1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("after handoff"),
			]);
			let hoAttempts = 0;
			const outHo = await makeHandler().run(
				makeFakeStepCtx({
					step: async (key) => {
						if (key.startsWith("step:0:handoff")) {
							hoAttempts++;
							if (hoAttempts === 1) throw new PreconditionFailedError("cas_conflict");
							if (hoAttempts === 2) throw new ExpectedHeadMismatchError(s4, 1, 2);
						}
						return undefined;
					},
				}),
				{ streamId: s4 },
			);
			expect(hoAttempts).toBe(3);
			expect((outHo as { steps: number }).steps).toBe(2);

			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("handoff_t", {}, { id: "ho2" })], { stopReason: "toolUse" }),
			]);
			await expect(
				makeHandler().run(
					makeFakeStepCtx({
						step: async (key) => {
							if (key.startsWith("step:0:handoff")) throw new PreconditionFailedError("always_conflict");
							return undefined;
						},
					}),
					{ streamId: s4 },
				),
			).rejects.toThrow("always_conflict");

			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("handoff_t", {}, { id: "ho3" })], { stopReason: "toolUse" }),
			]);
			await expect(
				makeHandler().run(
					makeFakeStepCtx({
						step: async (key) => {
							if (key.startsWith("step:0:handoff")) throw new Error("handoff_fatal");
							return undefined;
						},
					}),
					{ streamId: s4 },
				),
			).rejects.toThrow("handoff_fatal");

			// 5. Wave commit throwing non-cancel error (not aborted) and throwing non-RUN_CANCELLED error while aborted
			const s5 = asStreamId("s-wave-err");
			await eng.events.createStream(s5);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("handoff_t", {}, { id: "we1" })], { stopReason: "toolUse" }),
			]);
			await expect(
				makeHandler().run(
					makeFakeStepCtx({
						step: async (key) => {
							if (key === "step:0:wave:0:commit") throw new Error("wave_commit_boom");
							return undefined;
						},
					}),
					{ streamId: s5 },
				),
			).rejects.toThrow("wave_commit_boom");

			const acWave = new AbortController();
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("handoff_t", {}, { id: "we2" })], { stopReason: "toolUse" }),
			]);
			await expect(
				makeHandler().run(
					makeFakeStepCtx({
						signal: acWave.signal,
						step: async (key) => {
							if (key === "step:0:wave:0:commit") {
								acWave.abort(new Error("aborted_at_commit"));
								throw new Error("aborted_at_commit");
							}
							return undefined;
						},
					}),
					{ streamId: s5 },
				),
			).rejects.toThrow("aborted_at_commit");
		} finally {
			await eng.close();
		}
	});
});
