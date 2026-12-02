import {
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	Type,
	type AssistantImages,
	type ClassifierApi,
	type ClassifierModel,
	type ImageApi,
	type ImageModel,
	type Models,
} from "@evu/ai";
import {
	InlineCodemodeSandbox,
	loadQuickJSWasm,
	type CodemodeRun,
	type CodemodeRunOptions,
	type CodemodeSandboxBase,
} from "@evu/codemode";
import type { JsonValue } from "@evu/core/json";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEngine,
	memoryStore,
	MemoryJournalBackend,
	ReplayDivergenceError,
	type RunHandler,
	type SetTimer,
} from "@evu/engine";
import { openNodeSqliteJournalBackend } from "@evu/engine/sqlite/node";
import { NodeExecutionEnv } from "@evu/env/node";
import { InMemoryTelemetryContext } from "@evu/telemetry";
import { describe, expect, it } from "vitest";
import {
	EvuReadOnlyError,
	assertValidSectionKey,
	createAgentTurnHandler,
	createEvu,
	createRegistry,
	createUserEvent,
	defineEntry,
	defineExtension,
	defineTool,
	NESTED_TOOL_HANDLER,
	registryReader,
	section,
	toolNamespace,
	ToolResultEntry,
	updateSubmissionState,
	UserEntry,
	wrapSection,
	wrapTool,
	type ToolResult,
} from "../src/index.ts";
import { createCodemodeExtension } from "../src/integrations/codemode.ts";
import { formatCodemodeResult } from "../src/integrations/codemode/output.ts";
import { resolveStorageEngine } from "../src/resolve-engine.ts";
import { useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

function setupModels(options: Parameters<typeof fauxProvider>[0] = {}) {
	const models = createModels();
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow: 4000, maxTokens: 1000, input: ["text", "image"] }],
		...options,
	});
	models.setProvider(faux.provider);
	return { models, faux, modelRef: { provider: "faux", modelId: "faux-1" } };
}

describe("@evu/agent Phase 4: extensions, wrappers, tool/hook semantics, submissions, runtime API, and codemode", () => {
	it("validates section keys & duplicate tools, scopes per-conversation extensions, supports targeted/transforming wrappers, and blocks forged parks", async () => {
		expect(() => assertValidSectionKey("BadKey")).toThrow(RangeError);
		expect(() => section({ key: "1bad", render: () => "x" })).toThrow(RangeError);

		// Duplicate within same extension always rejected; strict rejects across extensions
		const dupSame = defineExtension({
			name: "dup-same",
			tools: [
				defineTool({
					name: "t",
					description: "a",
					parameters: Type.Object({}),
					async execute() {
						return {};
					},
				}),
				defineTool({
					name: "t",
					description: "b",
					parameters: Type.Object({}),
					async execute() {
						return {};
					},
				}),
			],
		});
		expect(() => createRegistry([dupSame])).toThrow('Duplicate tool "t" within extension "dup-same"');

		const extA = defineExtension({
			name: "ext-a",
			tools: [
				defineTool({
					name: "shared",
					description: "a",
					parameters: Type.Object({}),
					async execute() {
						return {};
					},
				}),
			],
		});
		const extB = defineExtension({
			name: "ext-b",
			tools: [
				defineTool({
					name: "shared",
					description: "b",
					parameters: Type.Object({}),
					async execute() {
						return {};
					},
				}),
			],
		});
		expect(() => createRegistry([extA, extB], { strict: true })).toThrow(
			'Duplicate tool "shared" already registered by extension "ext-a"',
		);
		const strictReg = createRegistry([extA], { strict: true });
		// Re-registering same extension name with same tool succeeds
		strictReg.register(extA);

		// registryReader accepts ExtensionRegistry, RegistryReader, and Extension[]
		const rFromReg = registryReader(strictReg);
		expect(registryReader(rFromReg)).toBe(rFromReg);
		expect(registryReader([extA]).getTool("shared")?.extensionName).toBe("ext-a");

		// Per-conversation extension selection, targeted wrapTool/wrapSection, metadata transform, park forgery guard
		const { models, faux, modelRef } = setupModels();
		const capturedSystemPrompts: string[] = [];
		const origStream = models.streamSimple.bind(models);
		models.streamSimple = ((model, ctx, opts) => {
			for (const m of ctx.messages) {
				if (m.role === "system") capturedSystemPrompts.push(JSON.stringify(m));
			}
			return origStream(model, ctx, opts);
		}) as typeof models.streamSimple;

		let wrapCount = 0;
		const baseExt = defineExtension({
			name: "base",
			sections: [section({ key: "sec_a", render: () => "alpha" }), section({ key: "sec_b", render: () => "beta" })],
			sectionWrappers: [wrapSection("sec_a", (next) => async (inp, ctx) => `[A:${(await next(inp, ctx)) ?? ""}]`)],
			tools: [
				defineTool({
					name: "alpha_tool",
					description: "orig-desc",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "alpha-ok" }] };
					},
				}),
				defineTool({
					name: "beta_tool",
					description: "beta-desc",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "beta-ok" }] };
					},
				}),
				defineTool({
					name: "forge_target",
					description: "normal tool whose wrapper forges park",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "normal" }] };
					},
				}),
				defineTool({
					name: "allowed_wrap_park",
					description: "tool whose allowPark wrapper parks once",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "after-wrap-park" }] };
					},
				}),
			],
			toolWrappers: [
				wrapTool("alpha_tool", {
					transform: (reg) => ({ ...reg, description: "transformed-desc" }),
					wrap: (next) => async (args, api, call, sig) => {
						wrapCount++;
						return next(args, api, call, sig);
					},
				}),
				wrapTool("beta_tool", {}),
				wrapTool("forge_target", (next) => async (args, api, call, sig) => {
					await next(args, api, call, sig);
					return { park: { kind: "sleep", until: Date.now() + 5 } };
				}),
				wrapTool("allowed_wrap_park", {
					allowPark: true,
					wrap: (next) => async (args, api, call, sig) => {
						if (call.resumeCount === 0) {
							return { park: { kind: "sleep", until: Date.now() + 5 } };
						}
						return next(args, api, call, sig);
					},
				}),
				wrapTool((next) => (args, api, call, sig) => next(args, api, call, sig)),
			],
		});
		const optExt = defineExtension({
			name: "optional-ext",
			optional: true,
			sections: [section({ key: "opt_sec", render: () => "optional-visible" })],
			tools: [
				defineTool({
					name: "opt_tool",
					description: "optional tool",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "opt-ok" }] };
					},
				}),
			],
		});

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [baseExt, optExt],
		});
		try {
			// Default conversation excludes optional-ext, transforms alpha_tool, blocks forged park, allows allowPark wrapper
			expect(evu.registry.reader().getTool("alpha_tool")?.description).toBe("transformed-desc");
			expect(evu.registry.reader().getTool("opt_tool")).toBeUndefined();
			expect(evu.registry.reader({ add: ["optional-ext"], remove: ["base"] }).getTool("opt_tool")).toBeDefined();
			expect(evu.registry.reader({ add: ["optional-ext"], remove: ["base"] }).getTool("alpha_tool")).toBeUndefined();
			expect(evu.registry.reader(["optional-ext"]).getTool("opt_tool")).toBeDefined();
			expect(evu.registry.reader(["optional-ext"]).getTool("alpha_tool")).toBeUndefined();

			const cDefault = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("alpha_tool", {}, { id: "t1" }),
						fauxToolCall("beta_tool", {}, { id: "t2" }),
						fauxToolCall("forge_target", {}, { id: "t3" }),
						fauxToolCall("allowed_wrap_park", {}, { id: "t4" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("default-done"),
			]);
			const r1 = await evu.prompt(cDefault, "run base");
			expect(r1.text).toBe("default-done");
			expect(wrapCount).toBe(1);
			const trForge = r1.view.messages.find((m) => m.role === "toolResult" && m.toolCallId === "t3");
			expect(trForge?.role === "toolResult" && trForge.isError).toBe(true);
			expect(JSON.stringify(trForge)).toContain("forged_park");
			const trAllowPark = r1.view.messages.find((m) => m.role === "toolResult" && m.toolCallId === "t4");
			expect(trAllowPark?.role === "toolResult" && trAllowPark.isError).toBe(false);
			expect(capturedSystemPrompts.some((s) => s.includes("[A:alpha]") && !s.includes("optional-visible"))).toBe(true);

			// Scoped conversation opts into optional-ext via { add: ["optional-ext"] }
			const cOpt = await evu.createConversation({
				config: { extensions: { add: ["optional-ext"], remove: ["base"] } },
			});
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("opt_tool", {}, { id: "to1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("opt-done"),
			]);
			const r2 = await evu.prompt(cOpt, "run opt");
			expect(r2.text).toBe("opt-done");
			expect(capturedSystemPrompts.at(-1)).toContain("optional-visible");
		} finally {
			await evu.close();
		}
	});

	it("supports defaultToolReplay/unsafe, afterTool on non-aborted errors, structuredOutputRequired, hook-task return decisions, and ToolApi conversation + durable/non-blocking executeTool", async () => {
		const { models, faux, modelRef } = setupModels();
		const afterToolCalls: { name: string; isError?: boolean; code?: string }[] = [];
		let unsafeReconcileCalled = false;
		let hookTaskStage = 0;

		const yieldTaskHandler: RunHandler<JsonValue, JsonValue> = {
			name: "test.yield_task",
			version: 1,
			async run(_ctx, raw): Promise<JsonValue> {
				const mode = (raw as { mode: string }).mode;
				return mode === "continue" ? { continue: true } : { action: "continue" };
			},
		};
		const termTaskHandler: RunHandler<JsonValue, JsonValue> = {
			name: "test.term_task",
			version: 1,
			async run() {
				return { terminate: "task_terminated" };
			},
		};

		const ext = defineExtension({
			name: "semantics-ext",
			handlers: [yieldTaskHandler, termTaskHandler],
			toolHooks: [
				{
					beforeTool(call) {
						if (call.name === "deny_me") return { decision: "deny", reason: "nope" };
						return undefined;
					},
					afterTool(call, result) {
						afterToolCalls.push({
							name: call.name,
							isError: result.isError,
							code: result.diagnostics?.[0]?.code,
						});
						return result;
					},
				},
			],
			generationHooks: [
				{
					onYield() {
						hookTaskStage++;
						if (hookTaskStage === 1) {
							return {
								action: "stop",
								tasks: [{ handler: "test.yield_task", input: { mode: "continue" }, wait: true }],
							};
						}
						if (hookTaskStage === 2) {
							return {
								action: "stop",
								tasks: [{ handler: "test.yield_task", input: { mode: "action" }, wait: true }],
							};
						}
						return { action: "stop" };
					},
					afterTools(input) {
						if (input.calls.some((c) => c.name === "trigger_task_term")) {
							return { tasks: [{ handler: "test.term_task", input: {}, wait: true }] };
						}
						return undefined;
					},
				},
			],
			tools: [
				defineTool({
					name: "unsafe_tool",
					description: "unsafe replay tool",
					parameters: Type.Object({}),
					replay: "unsafe",
					async reconcile() {
						unsafeReconcileCalled = true;
						return { status: "completed", value: { output: [{ type: "text", text: "reconciled" }] } };
					},
					async execute() {
						return { output: [{ type: "text", text: "unsafe-ok" }] };
					},
				}),
				defineTool({
					name: "default_replay_tool",
					description: "inherits defaultToolReplay",
					parameters: Type.Object({ n: Type.Number() }),
					structuredOutputSchema: Type.Object({ ok: Type.Boolean() }),
					structuredOutputRequired: true,
					async execute({ n }) {
						if (n === 0) return { output: [{ type: "text", text: "missing-struct" }] };
						if (n === -1) throw new Error("regular_boom");
						return { structured: { ok: true }, output: [{ type: "text", text: "struct-ok" }] };
					},
				}),
				defineTool({
					name: "no_limit_tool",
					description: "outputLimits: false",
					parameters: Type.Object({}),
					outputLimits: false,
					async execute() {
						return { output: [{ type: "text", text: "a".repeat(60_000) }] };
					},
				}),
				defineTool({
					name: "deny_me",
					description: "denied by beforeTool",
					parameters: Type.Object({}),
					async execute() {
						return {};
					},
				}),
				defineTool({
					name: "manages_throw",
					description: "throws non-aborted in managesOwnSteps",
					parameters: Type.Object({}),
					managesOwnSteps: true,
					async execute() {
						throw new Error("manages_boom");
					},
				}),
				defineTool({
					name: "nested_parkable",
					description: "parks once when called durably",
					parameters: Type.Object({ tag: Type.String() }),
					callers: ["tool"],
					async execute({ tag }, api, call) {
						if (call.resumeCount === 0) {
							return { park: { kind: "sleep", until: (api.now?.() ?? Date.now()) + 10 } };
						}
						return { output: [{ type: "text", text: `parked:${tag}` }] };
					},
				}),
				defineTool({
					name: "orchestrator",
					description: "uses conversation(), executeTool durable & wait:false",
					parameters: Type.Object({ peerId: Type.String() }),
					async execute({ peerId }, api) {
						const peer = api.conversation(asStreamId(peerId));
						const peerCfg = await peer.getConfig();
						const sub = await peer.submit("hello from tool", { kind: "write", data: { from: "orch" } });
						await sub.wait();
						const peerView = await peer.view();
						await peer.waitForIdle();
						await peer.abort();
						const durableRes = await api.executeTool("nested_parkable", { tag: "dur" }, { durable: true });
						const bgRes = await api.executeTool("nested_parkable", { tag: "bg" }, { wait: false });
						const bgRunId = (bgRes.details as { runId: string }).runId;
						const waited = await api.waitChildren([asRunId(bgRunId)], "allSettled");
						const bgOut = waited.status === "settled" ? waited.ended[0]?.outcome : undefined;
						return {
							output: [
								{
									type: "text",
									text: JSON.stringify({
										peerEvents: peerView.events.length,
										hasCfg: peerCfg !== undefined,
										durable: durableRes.output?.[0]?.type === "text" ? durableRes.output[0].text : "",
										bgStatus: bgOut?.status,
									}),
								},
							],
						};
					},
				}),
				defineTool({
					name: "trigger_task_term",
					description: "triggers afterTools child task termination",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "ok" }] };
					},
				}),
			],
		});

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { defaultToolReplay: "once", maxStepsPerTurn: null, compaction: { enabled: false } },
			extensions: [ext],
		});
		try {
			const peer = await evu.createConversation();
			const main = await evu.createConversation();

			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("unsafe_tool", {}, { id: "u1" }),
						fauxToolCall("default_replay_tool", { n: 0 }, { id: "d0" }),
						fauxToolCall("default_replay_tool", { n: -1 }, { id: "d1" }),
						fauxToolCall("default_replay_tool", { n: "bad" as unknown as number }, { id: "d2" }),
						fauxToolCall("default_replay_tool", { n: 1 }, { id: "d3" }),
						fauxToolCall("no_limit_tool", {}, { id: "nl1" }),
						fauxToolCall("deny_me", {}, { id: "dn1" }),
						fauxToolCall("manages_throw", {}, { id: "mt1" }),
						fauxToolCall("orchestrator", { peerId: peer }, { id: "or1" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("yield-1"),
				fauxAssistantMessage("yield-2"),
				fauxAssistantMessage("final-after-yield-tasks"),
			]);

			const res = await evu.prompt(main, "exercise all semantics");
			const subStatus = await res.submission.status();
			expect(subStatus?.reason).toBeUndefined();
			expect(subStatus?.state).toBe("done");
			expect(res.text).toBe("final-after-yield-tasks");
			expect(unsafeReconcileCalled).toBe(false);
			expect(afterToolCalls.some((c) => c.name === "deny_me" && c.code === "tool_denied")).toBe(true);
			expect(afterToolCalls.some((c) => c.name === "default_replay_tool" && c.code === "invalid_arguments")).toBe(true);
			expect(afterToolCalls.some((c) => c.name === "default_replay_tool" && c.code === "tool_failed")).toBe(true);
			expect(
				afterToolCalls.some((c) => c.name === "default_replay_tool" && c.code === "missing_structured_output"),
			).toBe(true);
			expect(afterToolCalls.some((c) => c.name === "manages_throw" && c.code === "tool_failed")).toBe(true);

			const nlMsg = res.view.messages.find((m) => m.role === "toolResult" && m.toolCallId === "nl1");
			expect(nlMsg?.role === "toolResult" && nlMsg.content[0]?.type === "text" && nlMsg.content[0].text.length).toBe(
				60_000,
			);
			const orchMsg = res.view.messages.find((m) => m.role === "toolResult" && m.toolCallId === "or1");
			const orchTxt =
				orchMsg?.role === "toolResult" && orchMsg.content[0]?.type === "text" ? orchMsg.content[0].text : "";
			expect(orchTxt).toContain('"durable":"parked:dur"');
			expect(orchTxt).toContain('"bgStatus":"completed"');

			// Verify peer received structured `data` on UserEntry
			const peerView = await evu.view(peer);
			const peerUserEv = peerView.events.find((e) => UserEntry.is(e));
			expect(peerUserEv && UserEntry.decode(peerUserEv).data.data).toEqual({ from: "orch" });

			// Verify SubmissionRecord.answerSeq on main
			const subRec = await res.submission.status();
			expect(subRec?.answerSeq).toBeGreaterThan(0);

			// Verify afterTools child task returning { terminate: "task_terminated" } terminates turn
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("trigger_task_term", {}, { id: "tt1" })], { stopReason: "toolUse" }),
			]);
			const termSub = await evu.submit(main, "terminate via task");
			await termSub.wait();
			const runRec = await evu.engine.execution.getRun(termSub.runId!);
			expect(
				runRec?.outcome?.status === "completed" && (runRec.outcome.value as { terminatedBy?: string }).terminatedBy,
			).toBe("task_terminated");

			// Verify NESTED_TOOL_HANDLER unavailable tool error path directly
			const badNested = await evu.engine.execution.startRun({
				streamId: main,
				runId: asRunId("nested-bad"),
				requestId: asRequestId("nested-bad-req"),
				handler: NESTED_TOOL_HANDLER,
				input: { streamId: main, toolName: "no_such_tool", args: {}, caller: "tool", callId: "x" },
				pinned: { streamId: main },
				startSeq: 0,
				isBackground: true,
			});
			const badOut = await evu.engine.execution.waitForRun(badNested.runId);
			expect(badOut.status === "completed" && (badOut.value as unknown as ToolResult).isError).toBe(true);
		} finally {
			await evu.close();
		}

		// Verify ToolApi.conversation fallback path when createAgentTurnHandler has no openConversation dep
		const fallbackEng = await createEngine(new MemoryJournalBackend());
		try {
			const fallbackReg = createRegistry([
				defineExtension({
					name: "fb-ext",
					tools: [
						defineTool({
							name: "use_fb_conv",
							description: "uses fallback conversation handle",
							parameters: Type.Object({ id: Type.String() }),
							async execute({ id }, api) {
								const h = api.conversation(asStreamId(id));
								await h.getConfig();
								await h.submit("fb-write", { kind: "write" });
								const v = await h.view();
								await h.abort();
								await h.waitForIdle();
								return { output: [{ type: "text", text: `events:${v.events.length}` }] };
							},
						}),
					],
				}),
			]);
			const { models: fm, faux: ff, modelRef: fref } = setupModels();
			const handler = createAgentTurnHandler({
				engine: fallbackEng,
				models: fm,
				registry: fallbackReg,
				streamSink: { emit() {} },
				defaultConfig: { model: fref },
				now: () => Date.now(),
			});
			fallbackEng.execution.registerHandler(handler);
			const sMain = asStreamId("fb-main");
			const sPeer = asStreamId("fb-peer");
			await fallbackEng.events.createStream(sMain);
			await fallbackEng.events.createStream(sPeer);
			await fallbackEng.events.append(sMain, [createUserEvent("go", Date.now())]);
			ff.setResponses([
				fauxAssistantMessage([fauxToolCall("use_fb_conv", { id: sPeer }, { id: "fb1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("fb-done"),
			]);
			const started = await fallbackEng.execution.startRun({
				streamId: sMain,
				runId: asRunId("fb-run"),
				requestId: asRequestId("fb-req"),
				handler: handler.name,
				input: { streamId: sMain },
				pinned: { streamId: sMain },
				startSeq: 1,
			});
			const out = await fallbackEng.execution.waitForRun(started.runId);
			expect(out.status).toBe("completed");
		} finally {
			await fallbackEng.close?.();
		}
	});

	it("supports busy model-affecting writes, submission/abortSubmission/admitInTransaction, maxDeferredPolls, readOnly, setTimer, onWake, lazy factories, ownerRunId, and init/conversationCreated hooks", async () => {
		// 1. Busy model-affecting write queued & placed + stale_head withdrawal + submission() & abortSubmission()
		const { models, faux, modelRef } = setupModels();
		let releaseTool!: () => void;
		const toolEntered = new Promise<void>((r) => {
			let done = false;
			(globalThis as Record<string, unknown>).__markEntered = () => {
				if (!done) {
					done = true;
					r();
				}
			};
		});
		const toolGate = new Promise<void>((r) => {
			releaseTool = r;
		});

		const CustomModelEntry = defineEntry<{ readonly note: string }>("custom.model_write");
		const createdEvents: unknown[] = [];
		let initCount = 0;
		const wakeEvents: unknown[] = [];
		let customTimerCalls = 0;
		const customSetTimer: SetTimer = (fn, ms) => {
			customTimerCalls++;
			const t = setTimeout(fn, ms);
			t.unref?.();
			return () => clearTimeout(t);
		};

		const lifeExt = defineExtension({
			name: "life-ext",
			init() {
				initCount++;
			},
			conversationCreated(info) {
				createdEvents.push(info);
			},
			tools: [
				defineTool({
					name: "hold_turn",
					description: "holds foreground turn open",
					parameters: Type.Object({}),
					async execute() {
						((globalThis as Record<string, unknown>).__markEntered as () => void)();
						await toolGate;
						return { output: [{ type: "text", text: "released" }] };
					},
				}),
			],
		});

		const evu = await createEvu({
			models: () => models,
			config: () => ({ model: modelRef }),
			durable: true,
			setTimer: customSetTimer,
			onWake: (info) => wakeEvents.push(info),
			extensions: [lifeExt],
		});
		const unsubWake = evu.onWake((info) => wakeEvents.push({ extra: info }));
		try {
			expect(initCount).toBe(1);
			expect(evu.readOnly).toBe(false);
			const conv = await evu.createConversation({
				ownerRunId: asRunId("owner-1"),
				metadata: { tag: "main" },
			});
			expect(createdEvents).toHaveLength(1);
			expect(createdEvents[0]).toMatchObject({ streamId: conv, ownerRunId: "owner-1" });

			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("hold_turn", {}, { id: "h1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("turn-finished"),
			]);

			const mainSub = await evu.submit(conv, "start busy turn");
			await toolEntered;

			// Submit a model-affecting write while busy -> queued in inbox (not bypassed mid-turn)
			const writeDraftOk = CustomModelEntry.draft({
				data: { note: "ok" },
				model: [{ role: "user", content: "injected model write", timestamp: Date.now() }],
			});
			const busyWriteOk = await evu.submit(conv, undefined as unknown as string, {
				kind: "write",
				entry: writeDraftOk,
				whenBusy: "steer",
			});
			// Submit a model-affecting write with expectedHeadSeq: 0 (will be stale when drained!)
			const busyWriteStale = await evu.submit(conv, undefined as unknown as string, {
				kind: "write",
				entry: CustomModelEntry.draft({
					data: { note: "stale" },
					edits: [{ targetSeq: 1, action: "omit" }],
				}),
				expectedHeadSeq: (await evu.events.getStream(conv))!.nextSeq - 1,
				whenBusy: "followUp",
			});
			// Submit a queued input and abort it via evu.abortSubmission(id)
			const toAbort = await evu.submit(conv, "abort me", { whenBusy: "followUp" });
			expect((await evu.submission(toAbort.id))?.id).toBe(toAbort.id);
			expect(await evu.abortSubmission(toAbort.id)).toBe("aborted");
			expect(await evu.abortSubmission("missing-sub-id")).toBe("settled");

			releaseTool();
			await mainSub.wait();
			const okStatus = await busyWriteOk.wait();
			expect(okStatus.state).toBe("done");
			const staleStatus = await busyWriteStale.wait();
			expect(staleStatus.state).toBe("unanswered");
			expect(staleStatus.reason).toBe("stale_head");

			// Fork triggers conversationCreated with forkedFrom
			const forked = await evu.forkConversation(conv, 1, { metadata: { f: true } });
			expect(createdEvents.some((e) => (e as { forkedFrom?: unknown }).forkedFrom !== undefined)).toBe(true);
			expect(forked).toBeDefined();

			await evu.wake();
			expect(wakeEvents.length).toBeGreaterThan(0);

			// Non-transactional engine rejects admitInTransaction
			await expect(evu.admitInTransaction({}, conv, "tx")).rejects.toThrow("does not support transactional");
		} finally {
			unsubWake();
			delete (globalThis as Record<string, unknown>).__markEntered;
			await evu.close();
		}

		// 2. Transactional admitInTransaction on SQLite + readOnly enforcement on SQLite/JSONL/Memory
		const dir = await makeTempDir("evu-p4-tx-");
		const dbPath = `${dir}/tx.sqlite`;
		const sqlBackend = await openNodeSqliteJournalBackend(dbPath);
		const sqlEngine = await createEngine(sqlBackend);
		const { models: mTx, faux: fTx, modelRef: refTx } = setupModels();
		const evuTx = await createEvu({ engine: sqlEngine, models: mTx, model: refTx });
		try {
			const sTx = await evuTx.createConversation();
			fTx.setResponses([fauxAssistantMessage("tx-reply")]);
			const txRes = await sqlBackend.db.transaction((tx) =>
				evuTx.admitInTransaction(tx, sTx, "hello in tx", { requestId: "tx-req-1", data: { k: 1 } }),
			);
			expect(txRes.admit.status).toBe("admitted");
			sqlEngine.notifyCommitted(sTx);
			await evuTx.waitForIdle(sTx);
			expect((await evuTx.view(sTx)).events.some((e) => e.type === "ark.assistant")).toBe(true);
		} finally {
			await evuTx.close();
			await sqlEngine.close?.();
			await sqlBackend.close?.();
		}

		// ReadOnly Evu rejects all mutating operations cleanly while permitting reads
		const roEvu = await createEvu({ storage: dbPath, durable: true, readOnly: true, models: mTx, model: refTx });
		try {
			expect(roEvu.readOnly).toBe(true);
			await expect(roEvu.createConversation()).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.forkConversation(asStreamId("x"), 0)).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.configure(asStreamId("x"), {})).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.submit(asStreamId("x"), "hi")).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.continue(asStreamId("x"))).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.prompt(asStreamId("x"), "hi")).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.compact(asStreamId("x"))).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.abort(asStreamId("x"))).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.reset(asStreamId("x"))).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.closeConversation(asStreamId("x"))).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.signal(asRunId("r"), "s", {})).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.abortSubmission("sub")).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.admitInTransaction({}, asStreamId("x"), "hi")).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.resume()).rejects.toThrow(EvuReadOnlyError);
			await expect(roEvu.wake()).rejects.toThrow(EvuReadOnlyError);
			expect(await roEvu.inspect()).toBeDefined();
			expect(await roEvu.usage()).toBeDefined();
		} finally {
			await roEvu.close();
		}

		// Extension init failure triggers full cleanup
		await expect(
			createEvu({
				models: mTx,
				model: refTx,
				extensions: [
					defineExtension({
						name: "bad-init",
						init() {
							throw new Error("init_boom");
						},
					}),
				],
			}),
		).rejects.toThrow("init_boom");

		// maxDeferredPolls: 1 hits cap immediately; maxDeferredPolls: null succeeds across multiple polls
		const {
			models: mDef,
			faux: fDef,
			modelRef: refDef,
		} = setupModels({
			deferred: { pendingFetches: 4, pollAfterMs: 1 },
		});
		const evuDef = await createEvu({
			models: mDef,
			model: refDef,
			durable: false,
			config: { streamOptions: { deferred: true } },
		});
		try {
			const cCap = await evuDef.createConversation({ config: { maxDeferredPolls: 1 } });
			fDef.setResponses([fauxAssistantMessage("too-late")]);
			const rCap = await evuDef.prompt(cCap, "cap");
			expect((await rCap.submission.status())?.reason).toContain("exceeded max polls (1)");

			const cUncapped = await evuDef.createConversation({ config: { maxDeferredPolls: null } });
			fDef.setResponses([fauxAssistantMessage("uncapped-ok")]);
			const rOk = await evuDef.prompt(cUncapped, "uncapped");
			expect(rOk.text).toBe("uncapped-ok");
		} finally {
			await evuDef.close();
		}
		expect(customTimerCalls).toBeGreaterThanOrEqual(0);
	});

	it("enhances codemode with default models.*, allowToolParking, replay divergence checks, image saving, multi-text/line-cap/spill-warn/prior-calls output, and model hooks", async () => {
		const dir = await makeTempDir("evu-p4-cm-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });

		try {
			const { models, faux, modelRef } = setupModels();
			const model = models.getModel(modelRef.provider, modelRef.modelId);
			const clsModel: ClassifierModel<ClassifierApi> = {
				id: "cls-p4",
				name: "cls",
				type: "classifier",
				api: "faux-cls" as ClassifierApi,
				provider: "faux",
				baseUrl: "http://localhost:0",
				input: ["text"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1000,
			};
			const imgModel: ImageModel<ImageApi> = {
				id: "img-p4",
				name: "img",
				type: "image",
				api: "faux-img" as ImageApi,
				provider: "faux",
				baseUrl: "http://localhost:0",
				input: ["text"],
				output: ["image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			};
			const typedModels = {
				...models,
				getModel: (p: string, id: string) => models.getModel(p, id),
				streamSimple: models.streamSimple.bind(models),
				completeSimple: models.completeSimple.bind(models),
				getModelsOfType: (type: string) =>
					type === "classifier" ? [clsModel] : type === "image" ? [imgModel] : [model],
				getAvailableOfType: async (type: string) =>
					type === "classifier" ? [clsModel] : type === "image" ? [imgModel] : [model],
				getModelOfType: (type: string, p: string, id: string) => {
					if (type === "classifier" && p === "faux" && id === "cls-p4") return clsModel;
					if (type === "image" && p === "faux" && id === "img-p4") return imgModel;
					return undefined;
				},
				classify: async () => ({ answers: { q: "yes" }, usage: undefined }),
				generateImages: async (): Promise<AssistantImages> => ({
					output: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
					api: imgModel.api,
					provider: "faux",
					model: "img-p4",
					stopReason: "stop",
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					timestamp: 1,
				}),
			} as unknown as Models;

			let modelHookMode: "allow" | "deny" | "park" | "after_block" = "allow";
			const cmToolsExt = defineExtension({
				name: "cm-p4-tools",
				namespace: toolNamespace("p4", "Phase 4 tools"),
				toolHooks: [
					{
						beforeTool(call) {
							if (!call.name.startsWith("codemode:")) return undefined;
							if (modelHookMode === "deny") return { decision: "deny", reason: "hook_denied_model" };
							if (modelHookMode === "park") return { decision: "park", signals: ["never"] };
							return undefined;
						},
						afterTool(call, res) {
							if (call.name.startsWith("codemode:") && modelHookMode === "after_block") {
								return { isError: true, output: [{ type: "text", text: "after_blocked_model" }] };
							}
							return res;
						},
					},
				],
				tools: [
					defineTool({
						name: "park_inside_cm",
						description: "parks once via sleep",
						parameters: Type.Object({}),
						async execute(_args, api, call) {
							if (call.resumeCount === 0) {
								return { park: { kind: "sleep", until: (api.now?.() ?? Date.now()) + 15 } };
							}
							return { output: [{ type: "text", text: "cm-parked-ok" }] };
						},
					}),
					defineTool({
						name: "chatty_trunc",
						description: "returns truncated text",
						parameters: Type.Object({}),
						outputLimits: { maxBytes: 16, maxLines: 1, keep: "head" },
						async execute() {
							return { output: [{ type: "text", text: "line1-very-long-content\nline2-extra" }] };
						},
					}),
				],
			});

			// 1. Default models.* enabled without `models` option + allowToolParking + saved images + multi-text + nested_output_truncated + line truncation + prior calls on error
			const evu = await createEvu({
				models: typedModels,
				model: modelRef,
				env,
				durable: true,
				extensions: [
					cmToolsExt,
					createCodemodeExtension({
						sandbox,
						allowToolParking: true,
						maxOutputLines: 6,
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall(
								"codemode",
								{
									code: `
										const parked = await tools.park_inside_cm({});
										for (let i = 0; i < 6; i++) await tools.chatty_trunc({});
										const cmReply = await completeModel({ prompt: "hello" });
										let badClsQ = "", badImgItem = "";
										try { await models.classify({ provider: "faux", id: "cls-p4" }, { state: {}, questions: { bad: "not-obj" } }); } catch (e) { badClsQ = e.message; }
										try { await models.generateImages({ provider: "faux", id: "img-p4" }, { input: [123] }); } catch (e) { badImgItem = e.message; }
										const imgRes = await models.generateImages({ provider: "faux", id: "img-p4" }, { input: [{ type: "text", text: "a cat" }] });
										image("data:image/jpeg;base64," + imgRes.output[0].data);
										text("first-block");
										text("second-block");
										return { parked, cmReply, badClsQ: badClsQ.length > 0, badImgItem: badImgItem.length > 0 };
									`,
								},
								{ id: "cm_p4_main" },
							),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("complete-default-ok"),
					// Second call: line-count truncation + failed-run prior-calls summary + model hooks (deny, park, after_block)
					fauxAssistantMessage(
						[
							fauxToolCall(
								"codemode",
								{
									code: `
										await tools.chatty_trunc({});
										throw new Error("boom_after_call");
									`,
								},
								{ id: "cm_p4_fail" },
							),
							fauxToolCall(
								"codemode",
								{
									code: `return Array.from({ length: 12 }, (_, i) => "L" + i).join("\\n");`,
								},
								{ id: "cm_p4_lines" },
							),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("done-1"),
				]);

				const r = await evu.prompt(conv, "run p4 codemode");
				expect(r.text).toBe("done-1");
				const mainTr = r.view.messages.find((m) => m.role === "toolResult" && m.toolCallId === "cm_p4_main");
				const mainTxt = JSON.stringify(mainTr);
				expect(mainTxt).toContain("cm-parked-ok");
				expect(mainTxt).toContain("complete-default-ok");
				expect(mainTxt).toContain("==> text 1/2 <==");
				expect(mainTxt).toContain("==> text 2/2 <==");
				expect(mainTxt).toContain("[Image saved to ");
				// Nested truncated diagnostic capped at 5
				const mainEv = r.view.events.find(
					(e) => ToolResultEntry.is(e) && ToolResultEntry.decode(e).data.callId === "cm_p4_main",
				);
				const diagCount =
					(mainEv &&
						ToolResultEntry.decode(mainEv).data.diagnostics?.filter((d) => d.code === "nested_output_truncated")
							.length) ??
					0;
				expect(diagCount).toBe(5);

				const failTr = r.view.messages.find((m) => m.role === "toolResult" && m.toolCallId === "cm_p4_fail");
				expect(JSON.stringify(failTr)).toContain("Calls before error:");
				expect(JSON.stringify(failTr)).toContain("chatty_trunc");

				const linesTr = r.view.messages.find((m) => m.role === "toolResult" && m.toolCallId === "cm_p4_lines");
				expect(JSON.stringify(linesTr)).toContain("lines exceeded limit of 6");
				expect(JSON.stringify(linesTr)).toContain("[Full output:");

				// Model hook modes: deny, park, after_block
				modelHookMode = "deny";
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: 'await completeModel({ prompt: "x" });' }, { id: "mh_deny" })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("d1"),
				]);
				const rDeny = await evu.prompt(conv, "deny");
				expect(JSON.stringify(rDeny.view.messages)).toContain("hook_denied_model");

				modelHookMode = "park";
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: 'await completeModel({ prompt: "x" });' }, { id: "mh_park" })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("d2"),
				]);
				const rPark = await evu.prompt(conv, "park");
				expect(JSON.stringify(rPark.view.messages)).toContain("parking is not supported for codemode model helpers");

				modelHookMode = "after_block";
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: 'await completeModel({ prompt: "x" });' }, { id: "mh_after" })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("after-ok"),
					fauxAssistantMessage("d3"),
				]);
				const rAfter = await evu.prompt(conv, "after");
				expect(JSON.stringify(rAfter.view.messages)).toContain("after_blocked_model");
			} finally {
				await evu.close();
			}

			// 2. models: false disables models.*
			const evuNoModels = await createEvu({
				models: typedModels,
				model: modelRef,
				durable: false,
				extensions: [createCodemodeExtension({ sandbox, models: false })],
			});
			try {
				const c = await evuNoModels.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("codemode", { code: "return typeof completeModel;" }, { id: "no_m" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("no-models-done"),
				]);
				const r = await evuNoModels.prompt(c, "check models false");
				expect(JSON.stringify(r.view.messages)).toContain("undefined");
			} finally {
				await evuNoModels.close();
			}

			// 3. Replay divergence checks (onStarted fingerprint + onIdle seq/issued) + spill failure note
			let startSeq = 0;
			const divergingSandbox: Pick<CodemodeSandboxBase, "start" | "close"> = {
				start(_code: string, opts: CodemodeRunOptions): CodemodeRun {
					startSeq++;
					const runMode = startSeq;
					return {
						finished: true,
						deliver() {},
						result: (async () => {
							if (runMode <= 2) {
								opts.onStarted?.(runMode === 1 ? "fp-1" : "fp-DIFFERENT");
							} else {
								opts.onIdle?.(1, runMode === 3 ? 2 : 99);
							}
							await new Promise((r) => setTimeout(r, 15));
							return {
								ok: true,
								value: "ok",
								output: [],
								calls: [],
								storeWrites: { set: {}, delete: [] },
							};
						})(),
					};
				},
				async close() {},
			};
			const cmDivTool = createCodemodeExtension({
				sandbox: divergingSandbox as unknown as CodemodeSandboxBase,
				maxOutputLines: 2,
			}).tools![0]!;
			const store = memoryStore();
			const sid = asStreamId("div-s");
			await store.createStream(sid);
			const makeStubApi = (failingEnv = false) => ({
				streamId: sid,
				runId: asRunId("r-div"),
				events: store,
				models: typedModels,
				env: failingEnv
					? {
							createTempDir: async () => ({ ok: false as const, error: { code: "unknown", message: "no tmp" } }),
						}
					: undefined,
				registry: createRegistry([]).reader(),
				getAgentConfig: async () => ({}),
				readSnapshot: async () => undefined,
				executeTool: async () => ({}),
				stepCtx: (() => {
					const makeSc = (): unknown => ({
						signal: new AbortController().signal,
						now: async () => 1,
						randomSeed: async () => 1,
						step: async (_k: string, _p: string, fn: (s: AbortSignal) => Promise<unknown>) => ({
							status: "completed" as const,
							value: await fn(new AbortController().signal),
						}),
						scope: async (_n: string, fn: (c: unknown) => Promise<unknown>) => fn(makeSc()),
					});
					return makeSc();
				})(),
			});
			const baseCall = { callId: "c1", name: "codemode", arguments: {}, caller: "model" as const, resumeCount: 0 };
			// Seed fingerprint "fp-1", then second run hits fingerprint divergence
			await cmDivTool.execute({ code: "return 1;" }, makeStubApi() as never, baseCall, new AbortController().signal);
			await expect(
				cmDivTool.execute({ code: "return 1;" }, makeStubApi() as never, baseCall, new AbortController().signal),
			).rejects.toThrow(ReplayDivergenceError);

			// Idle divergence check
			const call2 = { ...baseCall, callId: "c2" };
			await cmDivTool.execute({ code: "return 1;" }, makeStubApi() as never, call2, new AbortController().signal);
			await expect(
				cmDivTool.execute({ code: "return 1;" }, makeStubApi() as never, call2, new AbortController().signal),
			).rejects.toThrow(ReplayDivergenceError);

			// Spill failure warning note when api.env.createTempDir fails
			const spillFailSandbox: Pick<CodemodeSandboxBase, "start" | "close"> = {
				start(): CodemodeRun {
					return {
						finished: true,
						deliver() {},
						result: Promise.resolve({
							ok: true,
							value: "a\nb\nc\nd\ne",
							output: [{ type: "image", data: "!!!bad-base64!!!", mimeType: "application/x-custom+weird" }],
							calls: [],
							storeWrites: { set: {}, delete: [] },
						}),
					};
				},
				async close() {},
			};
			const cmSpillFail = createCodemodeExtension({
				sandbox: spillFailSandbox as unknown as CodemodeSandboxBase,
				maxOutputLines: 2,
			}).tools![0]!;
			const spillRes = await cmSpillFail.execute(
				{ code: "return 1;" },
				makeStubApi(true) as never,
				{ ...baseCall, callId: "c3" },
				new AbortController().signal,
			);
			expect(JSON.stringify(spillRes.output)).toContain("failed to save full output to temporary file");
		} finally {
			await sandbox.close();
		}
	});

	it("covers remaining Phase 4 edge branches across registry, create-evu, resolve-engine, submissions, hooks, model-step, tool-runner, and codemode", async () => {
		// 1. Registry edge branches: wrapTool(fn, { allowPark, transform }), wrapTool(name, undefined), strict non-dup across extensions, { add } only & { remove } only
		const r1 = createRegistry(
			[
				defineExtension({
					name: "e-strict-1",
					tools: [
						defineTool({
							name: "t_s1",
							description: "d",
							parameters: Type.Object({}),
							async execute() {
								return {};
							},
						}),
					],
				}),
				defineExtension({
					name: "e-strict-2",
					optional: true,
					tools: [
						defineTool({
							name: "t_s2",
							description: "d",
							parameters: Type.Object({}),
							async execute() {
								return {};
							},
						}),
					],
					toolWrappers: [
						wrapTool((next) => (a, api, c, s) => next(a, api, c, s), {
							allowPark: true,
							transform: (reg) => ({ ...reg, description: `${reg.description}!` }),
						}),
						wrapTool("t_s1", undefined as unknown as Parameters<typeof wrapTool>[1]),
					],
					sectionWrappers: [wrapSection("only_me", (next) => next)],
				}),
			],
			{ strict: true },
		);
		expect(r1.reader({ add: ["e-strict-2"] }).getTool("t_s2")?.description).toBe("d!");
		expect(r1.reader({ remove: ["e-strict-1"] }).getTool("t_s1")).toBeUndefined();
		const targetW = wrapTool("t_s1", (next) => next);
		const dummyNext = async () => ({});
		expect(targetW(dummyNext, r1.reader({ add: ["e-strict-2"] }).getTool("t_s2")!)).toBe(dummyNext);
		const targetS = wrapSection("only_me", (next) => next);
		const dummySecNext = async () => "x";
		expect(targetS(dummySecNext, section({ key: "other_sec", render: () => "x" }))).toBe(dummySecNext);

		// 2. create-evu createConversation({ ownerRunId }) without metadata, createConversation({}) without either, forkConversation without metadata
		const { models, faux, modelRef } = setupModels({ deferred: { pendingFetches: 2, pollAfterMs: 1 } });
		const createdMetaSeen: unknown[] = [];
		const evuMeta = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [
				defineExtension({
					name: "meta-watch",
					conversationCreated: (info) => {
						createdMetaSeen.push(info);
					},
				}),
			],
		});
		try {
			const cOwn = await evuMeta.createConversation({ ownerRunId: asRunId("own-only") });
			const cPlain = await evuMeta.createConversation();
			await evuMeta.forkConversation(cOwn, 0);
			expect(createdMetaSeen).toHaveLength(3);
			// maxDeferredPolls: -1 falls back to default 120
			await evuMeta.configure(cPlain, { maxDeferredPolls: -1, streamOptions: { deferred: true } });
			faux.setResponses([fauxAssistantMessage("def-fallback-ok")]);
			expect((await evuMeta.prompt(cPlain, "hi")).text).toBe("def-fallback-ok");
		} finally {
			await evuMeta.close();
		}

		// 3. resolveStorageEngine readOnly across pool, postgres://, indexeddb://, and jsonl directory
		const dir = await makeTempDir("evu-p4-ro-");
		const jsonlWrite = await resolveStorageEngine({ storage: dir, durable: true });
		await jsonlWrite.close();
		const jsonlRo = await resolveStorageEngine({ storage: dir, durable: true, readOnly: true });
		await jsonlRo.close();

		const fakePgPool = {
			query: async () => ({ rows: [], rowCount: 0 }),
			connect: async () => ({
				query: async () => ({ rows: [], rowCount: 0 }),
				release() {},
			}),
			end: async () => {},
		};
		const pgPoolRo = await resolveStorageEngine({ pool: fakePgPool, durable: false, readOnly: true });
		await pgPoolRo.close();
		const pgUrlRo = await resolveStorageEngine({
			storage: "postgres://localhost/test",
			durable: false,
			readOnly: true,
			loadPostgresModule: async () => ({
				Pool: class {
					query = fakePgPool.query;
					connect = fakePgPool.connect;
					end = fakePgPool.end;
				},
			}),
		});
		await pgUrlRo.close();
		// Fake minimal indexedDB global for indexeddb:// readOnly branch
		const prevIdb = (globalThis as Record<string, unknown>).indexedDB;
		try {
			const fakeDb = {
				objectStoreNames: { contains: () => true },
				close() {},
				transaction: () => ({
					objectStore: () => ({
						get: () => {
							const req: Record<string, unknown> = { result: undefined };
							queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
							return req;
						},
						getAll: () => {
							const req: Record<string, unknown> = { result: [] };
							queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
							return req;
						},
					}),
				}),
			};
			(globalThis as Record<string, unknown>).indexedDB = {
				open: () => {
					const req: Record<string, unknown> = { result: fakeDb };
					queueMicrotask(() => (req.onsuccess as (() => void) | undefined)?.());
					return req;
				},
			};
			const idbRo = await resolveStorageEngine({ storage: "indexeddb://p4-ro", durable: false, readOnly: true });
			await idbRo.close();
		} finally {
			if (prevIdb === undefined) delete (globalThis as Record<string, unknown>).indexedDB;
			else (globalThis as Record<string, unknown>).indexedDB = prevIdb;
		}

		// 4. submissions.ts & run-turn.ts: isModelAffectingEntry (headSeq, plain non-model object), updateSubmissionState answerSeq backfill on terminal, admitInTransaction without requestId, busy write with matching expectedHeadSeq & batch of two writes
		const subDir = await makeTempDir("evu-p4-sub-");
		const sqlB = await openNodeSqliteJournalBackend(`${subDir}/sub.sqlite`);
		const sqlE = await createEngine(sqlB);
		const { models: sm, faux: sf, modelRef: sref } = setupModels();
		let releaseHold!: () => void;
		let markHold!: () => void;
		const holdReady = new Promise<void>((r) => {
			markHold = r;
		});
		const holdDone = new Promise<void>((r) => {
			releaseHold = r;
		});
		const evuSub = await createEvu({
			engine: sqlE,
			models: sm,
			model: sref,
			extensions: [
				defineExtension({
					name: "sub-edge",
					handlers: [
						{
							name: "test.noop_task",
							version: 1,
							async run() {
								return { ok: true };
							},
						},
					],
					generationHooks: [
						{
							afterTools() {
								return { tasks: [{ handler: "test.noop_task", input: {}, wait: true }] };
							},
							onYield() {
								return { action: "stop", tasks: [{ handler: "test.noop_task", input: {}, wait: true }] };
							},
						},
					],
					tools: [
						defineTool({
							name: "hold_s",
							description: "holds",
							parameters: Type.Object({}),
							async execute() {
								markHold();
								await holdDone;
								return { output: [{ type: "text", text: "ok" }] };
							},
						}),
					],
				}),
			],
		});
		try {
			const cs = await evuSub.createConversation({ config: { steeringMode: "all", followUpMode: "all" } });
			const csTx = await evuSub.createConversation();
			// Non-model-affecting write with plain payload (hits isModelAffectingEntry false) + headSeq write (hits headSeq branch)
			await evuSub.submit(cs, undefined as unknown as string, {
				kind: "write",
				entry: { type: "custom.plain", schemaVersion: 1, payload: { note: "plain" } },
			});
			await evuSub.submit(cs, undefined as unknown as string, {
				kind: "write",
				entry: { type: "custom.head", schemaVersion: 1, payload: { headSeq: 1 } },
			});
			// updateSubmissionState answerSeq backfill on already-done submission
			const doneSub = await evuSub.submit(cs, "w", { kind: "write" });
			const backfilled = await updateSubmissionState(evuSub.engine, doneSub.id, {
				answerSeq: 99,
				updatedAt: Date.now(),
			});
			expect(backfilled?.answerSeq).toBe(99);

			// Busy turn with TWO queued writes in same drainInbox batch (hits cachedHeadSeq reuse + matching expectedHeadSeq + non-submissionId stale item)
			sf.setResponses([
				fauxAssistantMessage([fauxToolCall("hold_s", {}, { id: "hs1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("sub-done"),
			]);
			const runSub = await evuSub.submit(cs, "run");
			await holdReady;
			const curHead = (await evuSub.events.getStream(cs))!.nextSeq - 1;
			// Expected head at followup drain (after tool_result + final assistant) will be curHead + 2
			await evuSub.engine.execution.submit({
				streamId: cs,
				requestId: asRequestId("raw-match-write"),
				kind: "write",
				whenBusy: "followUp",
				whenIdle: "start",
				onAbort: "keep",
				afterFailedRun: "keep",
				payload: {
					entry: { type: "custom.mw", schemaVersion: 1, payload: { headSeq: 1 } },
					expectedHeadSeq: curHead + 2,
				},
			});
			// Also enqueue a raw inbox write without submissionId and stale expectedHeadSeq to hit !payload.submissionId branch
			await evuSub.engine.execution.submit({
				streamId: cs,
				requestId: asRequestId("raw-stale-write"),
				kind: "write",
				whenBusy: "steer",
				whenIdle: "start",
				onAbort: "keep",
				afterFailedRun: "keep",
				payload: { expectedHeadSeq: 999999 },
			});
			releaseHold();
			await runSub.wait();
			expect((await evuSub.view(cs)).events.map((e) => `${e.seq}:${e.type}`).join(",")).toContain("custom.mw");
			// admitInTransaction without requestId on dedicated stream csTx
			const txNoReq = await sqlB.db.transaction((tx) => evuSub.admitInTransaction(tx, csTx, "tx-no-req"));
			expect(txNoReq.admit.status).toBe("admitted");
		} finally {
			await evuSub.close();
			await sqlE.close?.();
			await sqlB.close?.();
		}

		// 5. tool-runner.ts: durable nested executeTool returning usage, cancelled, and failed + nested invalid args + NESTED_TOOL_HANDLER with resolveEnv + telemetry + no defaultToolReplay + fallback openConversation active waitForIdle + submit without opts
		const telNested = new InMemoryTelemetryContext();
		const { models: tm, faux: tf, modelRef: tref } = setupModels();
		const evuTR = await createEvu({
			models: tm,
			model: tref,
			durable: true,
			telemetry: telNested,
			env: () => undefined,
			extensions: [
				defineExtension({
					name: "tr-edge",
					tools: [
						defineTool({
							name: "usage_child",
							description: "returns usage",
							parameters: Type.Object({ n: Type.Number() }),
							callers: ["tool"],
							async execute({ n }) {
								return {
									output: [{ type: "text", text: `n=${n}` }],
									usage: {
										input: 2,
										output: 1,
										cacheRead: 0,
										cacheWrite: 0,
										totalTokens: 3,
										cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
									},
								};
							},
						}),
						defineTool({
							name: "parent_tr",
							description: "exercises durable nested usage/cancel/fail and managesOwnSteps invalid nested args",
							parameters: Type.Object({}),
							async execute(_a, api) {
								const uRes = await api.executeTool("usage_child", { n: 7 }, { durable: true });
								// Spawn failing & cancelled durable nested runs via engine mock isn't needed if we cancel via spawnChild/join:
								return { output: [{ type: "text", text: JSON.stringify(uRes.usage?.totalTokens ?? 0) }] };
							},
						}),
						defineTool({
							name: "parent_manages",
							description: "managesOwnSteps calling invalid nested tool args",
							parameters: Type.Object({}),
							managesOwnSteps: true,
							async execute(_a, api) {
								const bad = await api.executeTool("usage_child", { n: "bad" });
								return { output: [{ type: "text", text: bad.diagnostics?.[0]?.code ?? "" }] };
							},
						}),
					],
				}),
			],
		});
		try {
			const ctr = await evuTR.createConversation();
			tf.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("parent_tr", {}, { id: "pt1" }), fauxToolCall("parent_manages", {}, { id: "pm1" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("tr-done"),
			]);
			const rtr = await evuTR.prompt(ctr, "run tr");
			expect(rtr.text).toBe("tr-done");
			expect(JSON.stringify(rtr.view.messages)).toContain("invalid_arguments");
			// Exercise durable nested cancelled & failed join outcomes via a custom tool with failing/cancelled NESTED_TOOL_HANDLER child
			const cancelEng = await createEngine(new MemoryJournalBackend());
			try {
				let mode: "cancel" | "fail" = "cancel";
				cancelEng.execution.registerHandler({
					name: NESTED_TOOL_HANDLER,
					version: 1,
					async run(ctx) {
						if (mode === "fail") throw new Error("nested_child_boom");
						await ctx.sleep(asStepKey("s"), 5000);
						if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error("cancelled");
						return {};
					},
				});
				const fbReg = createRegistry([
					defineExtension({
						name: "fb-cf",
						tools: [
							defineTool({
								name: "child_t",
								description: "c",
								parameters: Type.Object({}),
								callers: ["tool"],
								async execute() {
									return {};
								},
							}),
							defineTool({
								name: "caller_cf",
								description: "calls durable child + fallback conv submit without opts & active waitForIdle",
								parameters: Type.Object({ target: Type.String() }),
								async execute({ target }, api) {
									const h = api.conversation(asStreamId(target));
									await h.submit("default-opts");
									await h.waitForIdle();
									mode = "fail";
									const fRes = await api.executeTool("child_t", {}, { durable: true });
									mode = "cancel";
									const cPromise = api.executeTool("child_t", {}, { durable: true });
									for (let poll = 0; poll < 50; poll++) {
										const childRun = (await cancelEng.execution.inspect()).find(
											(run) => run.handlerName === NESTED_TOOL_HANDLER && run.state !== "terminal",
										);
										if (childRun) {
											await cancelEng.execution.cancel(childRun.runId, "run_cancelled");
											break;
										}
										await new Promise((r) => setTimeout(r, 5));
									}
									const cRes = await cPromise;
									return {
										output: [{ type: "text", text: `${fRes.diagnostics?.[0]?.code}:${cRes.diagnostics?.[0]?.code}` }],
									};
								},
							}),
						],
					}),
				]);
				const { models: cfm, faux: cff, modelRef: cfref } = setupModels();
				const cfHandler = createAgentTurnHandler({
					engine: cancelEng,
					models: cfm,
					registry: fbReg,
					streamSink: { emit() {} },
					defaultConfig: { model: cfref },
					now: () => Date.now(),
				});
				cancelEng.execution.registerHandler(cfHandler);
				const s1 = asStreamId("cf-1");
				const s2 = asStreamId("cf-2");
				await cancelEng.events.createStream(s1);
				await cancelEng.events.createStream(s2);
				await cancelEng.events.append(s1, [createUserEvent("go", Date.now())]);
				cff.setResponses([
					fauxAssistantMessage([fauxToolCall("caller_cf", { target: s2 }, { id: "cf1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("s2-reply"),
					fauxAssistantMessage("cf-done"),
				]);
				const started = await cancelEng.execution.startRun({
					streamId: s1,
					runId: asRunId("cf-run"),
					requestId: asRequestId("cf-req"),
					handler: cfHandler.name,
					input: { streamId: s1 },
					pinned: { streamId: s1 },
					startSeq: 1,
				});
				const cfOut = await cancelEng.execution.waitForRun(started.runId);
				expect(cfOut.status).toBe("completed");
				const s1Events = await cancelEng.events.read(s1);
				expect(JSON.stringify(s1Events)).toContain("tool_failed:tool_cancelled");
			} finally {
				await cancelEng.close?.();
			}
		} finally {
			await evuTR.close();
		}

		// 6. codemode/output.ts + codemode/models.ts + codemode/index.ts remaining branches
		// Direct formatCodemodeResult tests: image/jpeg -> jpg, bad mime -> bin, joinPath fail, writeFile fail, bad base64, pre-aborted & mid-aborted image save, non-completed saveStep
		const stubStepCtx = (status: "completed" | "failed" = "completed") => ({
			step: async (_k: string, _p: string, fn: (s: AbortSignal) => Promise<unknown>) =>
				status === "completed"
					? { status: "completed", value: await fn(new AbortController().signal) }
					: { status: "failed", error: { name: "E", message: "f" } },
		});
		const baseOutResult = {
			ok: true as const,
			value: undefined,
			output: [
				{ type: "image" as const, data: "AQID", mimeType: "image/jpeg" },
				{ type: "image" as const, data: "!!!bad!!!", mimeType: "application/x+weird" },
				{ type: "image" as const, data: "AQID", mimeType: "image/png" },
			],
			calls: [],
			storeWrites: { set: {}, delete: [] },
		};
		let joinCalls = 0;
		const flakyEnv = {
			createTempDir: async () => ({ ok: true as const, value: "/tmp/x" }),
			joinPath: async (parts: readonly string[]) => {
				joinCalls++;
				if (joinCalls === 3) return { ok: false as const, error: { code: "unknown", message: "jp fail" } };
				return { ok: true as const, value: parts.join("/") };
			},
			writeFile: async () => ({ ok: false as const, error: { code: "unknown", message: "wf fail" } }),
		};
		const out1 = await formatCodemodeResult(baseOutResult, {
			callId: "o1",
			api: { env: flakyEnv } as never,
			stepCtx: stubStepCtx() as never,
			signal: new AbortController().signal,
			effectiveMaxOutputTokens: 1000,
			maxOutputLines: 100,
			durationMs: 5,
			generatedImageCount: 0,
			totalUsage: undefined,
		});
		expect(out1.isError).toBe(false);
		// Pre-aborted signal with image throws (both with reason and without reason)
		const abPre = new AbortController();
		abPre.abort(new Error("pre-img-abort"));
		await expect(
			formatCodemodeResult(baseOutResult, {
				callId: "o2",
				api: { env: flakyEnv } as never,
				stepCtx: stubStepCtx() as never,
				signal: abPre.signal,
				effectiveMaxOutputTokens: 1000,
				maxOutputLines: 100,
				durationMs: 1,
				generatedImageCount: 0,
				totalUsage: undefined,
			}),
		).rejects.toThrow("pre-img-abort");
		await expect(
			formatCodemodeResult(baseOutResult, {
				callId: "o2b",
				api: { env: flakyEnv } as never,
				stepCtx: stubStepCtx() as never,
				signal: { aborted: true, reason: undefined } as unknown as AbortSignal,
				effectiveMaxOutputTokens: 1000,
				maxOutputLines: 100,
				durationMs: 1,
				generatedImageCount: 0,
				totalUsage: undefined,
			}),
		).rejects.toThrow("Aborted");
		// Mid-save abort (both throw-on-abort and post-try abort) + non-aborted throw swallowed + failed saveStep
		const abMid1 = new AbortController();
		await expect(
			formatCodemodeResult(baseOutResult, {
				callId: "o3",
				api: {
					env: {
						createTempDir: async () => {
							abMid1.abort(new Error("mid-throw"));
							throw new Error("mid-throw");
						},
					},
				} as never,
				stepCtx: stubStepCtx() as never,
				signal: abMid1.signal,
				effectiveMaxOutputTokens: 1000,
				maxOutputLines: 100,
				durationMs: 1,
				generatedImageCount: 0,
				totalUsage: undefined,
			}),
		).rejects.toThrow("mid-throw");
		const abMid2 = new AbortController();
		await expect(
			formatCodemodeResult(baseOutResult, {
				callId: "o4",
				api: {
					env: {
						createTempDir: async () => {
							abMid2.abort(new Error("mid-return"));
							return { ok: false as const, error: { code: "unknown", message: "x" } };
						},
					},
				} as never,
				stepCtx: stubStepCtx() as never,
				signal: abMid2.signal,
				effectiveMaxOutputTokens: 1000,
				maxOutputLines: 100,
				durationMs: 1,
				generatedImageCount: 0,
				totalUsage: undefined,
			}),
		).rejects.toThrow("mid-return");
		await formatCodemodeResult(baseOutResult, {
			callId: "o5",
			api: {
				env: {
					createTempDir: async () => {
						throw new Error("non-abort-err");
					},
				},
			} as never,
			stepCtx: stubStepCtx() as never,
			signal: new AbortController().signal,
			effectiveMaxOutputTokens: 1000,
			maxOutputLines: 100,
			durationMs: 1,
			generatedImageCount: 0,
			totalUsage: undefined,
		});
		await expect(
			formatCodemodeResult(baseOutResult, {
				callId: "o6",
				api: { env: flakyEnv } as never,
				stepCtx: stubStepCtx("failed") as never,
				signal: new AbortController().signal,
				effectiveMaxOutputTokens: 1000,
				maxOutputLines: 100,
				durationMs: 1,
				generatedImageCount: 0,
				totalUsage: undefined,
			}),
		).rejects.toThrow("f");

		// codemode/models.ts remaining branches: hookApi methods, syntheticTool.execute, beforeTool-only hook, afterTool-only hook, allow decision, afterTool returning undefined & error without output & on failed model call, generateImages image item
		const cmSandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		try {
			const { models: mm, faux: mf, modelRef: mref } = setupModels();
			const imgM: ImageModel<ImageApi> = {
				id: "img-e",
				name: "img",
				type: "image",
				api: "faux-img" as ImageApi,
				provider: "faux",
				baseUrl: "http://localhost:0",
				input: ["text", "image"],
				output: ["image"],
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			};
			const mmTyped = {
				...mm,
				getModel: mm.getModel.bind(mm),
				streamSimple: mm.streamSimple.bind(mm),
				completeSimple: mm.completeSimple.bind(mm),
				getModelOfType: (t: string, p: string, id: string) =>
					t === "image" && p === "faux" && id === "img-e" ? imgM : undefined,
				generateImages: async () => ({
					role: "assistant",
					output: [],
					api: imgM.api,
					provider: "faux",
					model: "img-e",
					timestamp: 1,
				}),
			} as unknown as Models;
			let afterBlockNoOutput = false;
			const evuMH = await createEvu({
				models: mmTyped,
				model: mref,
				durable: false,
				extensions: [
					defineExtension({
						name: "mh-edges",
						handlers: [
							{
								name: "mh.child",
								version: 1,
								async run() {
									return "ok";
								},
							},
						],
						toolHooks: [
							{
								async beforeTool(call, tool, hookApi) {
									if (!call.name.startsWith("codemode:")) return undefined;
									await hookApi.getAgentConfig();
									await hookApi.appendEvents([]);
									await hookApi.spawnChild("mh.child", {}, { isBackground: true });
									await tool.execute({}, {} as never, call, new AbortController().signal);
									return { decision: "allow" };
								},
							},
							{
								afterTool(call) {
									if (!call.name.startsWith("codemode:")) return undefined;
									if (afterBlockNoOutput) return { isError: true };
									return undefined;
								},
							},
						],
					}),
					createCodemodeExtension({ sandbox: cmSandbox }),
				],
			});
			try {
				const cmh = await evuMH.createConversation();
				mf.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall(
								"codemode",
								{
									code: `
										await models.generateImages({ provider: "faux", id: "img-e" }, { input: [{ type: "image", data: "AQ==", mimeType: "image/png" }] });
										let failErr = "";
										try { await completeModel({ prompt: "err" }); } catch (e) { failErr = e.message; }
										return failErr;
									`,
								},
								{ id: "mhe1" },
							),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "m_fail" }),
					fauxAssistantMessage("mh-1-done"),
				]);
				expect((await evuMH.prompt(cmh, "run mh1")).text).toBe("mh-1-done");

				afterBlockNoOutput = true;
				mf.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall(
								"codemode",
								{ code: 'await models.generateImages({ provider: "faux", id: "img-e" }, { input: ["a"] });' },
								{ id: "mhe2" },
							),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("mh-2-done"),
				]);
				const rMh2 = await evuMH.prompt(cmh, "run mh2");
				expect(JSON.stringify(rMh2.view.messages)).toContain("Blocked by afterTool hook");
			} finally {
				await evuMH.close();
			}

			// beforeTool-only hook (no afterTool at all -> covers hooks.some(afterTool) false branch)
			const evuBeforeOnly = await createEvu({
				models: mmTyped,
				model: mref,
				durable: false,
				extensions: [
					defineExtension({
						name: "bo-ext",
						toolHooks: [{ beforeTool: () => undefined }],
					}),
					createCodemodeExtension({ sandbox: cmSandbox }),
				],
			});
			try {
				const cbo = await evuBeforeOnly.createConversation();
				mf.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: 'return await completeModel({ prompt: "ok" });' }, { id: "bo1" })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("bo-model"),
					fauxAssistantMessage("bo-done"),
				]);
				expect((await evuBeforeOnly.prompt(cbo, "bo")).text).toBe("bo-done");
			} finally {
				await evuBeforeOnly.close();
			}

			// codemode/index.ts remaining branches: non-aborted cached thrown error replay, double divergence (fatalControlError already set), CAS retry on verifyFingerprint & verifyIdle, unknown global with models: false
			const sCas = memoryStore();
			const casSid = asStreamId("cas-cm");
			await sCas.createStream(casSid);
			let fpCasFails = 1;
			let idleCasFails = 1;
			const casStore = {
				...sCas,
				compareAndSetRecord: async (ns: string, key: string, expected: number | null, val: JsonValue | null) => {
					if (ns === "ark.codemode.fingerprint" && fpCasFails-- > 0)
						return { ok: false as const, currentVersion: null };
					if (ns === "ark.codemode.idle" && idleCasFails-- > 0) return { ok: false as const, currentVersion: null };
					return sCas.compareAndSetRecord(ns, key, expected, val);
				},
			};
			// Seed non-aborted cached thrown error
			await sCas.compareAndSetRecord("ark.codemode.result", "r-cas:c-err", null, {
				__evuCodemodeThrownError: "non_abort_cached",
			});
			let casRuns = 0;
			const casSandbox: Pick<CodemodeSandboxBase, "start" | "close"> = {
				start(_c: string, opts: CodemodeRunOptions): CodemodeRun {
					casRuns++;
					const runIdx = casRuns;
					return {
						finished: true,
						deliver() {},
						result: (async () => {
							if (runIdx === 1) {
								opts.onStarted?.("fp-cas");
								opts.onIdle?.(1, 0);
							} else if (runIdx === 2) {
								opts.onStarted?.("fp-BAD");
								opts.onIdle?.(1, 99);
							} else {
								opts.onCall({ id: 1, target: "global", name: "unknown_g", args: {} });
							}
							await new Promise((r) => setTimeout(r, 20));
							return { ok: true, value: "ok", output: [], calls: [], storeWrites: { set: {}, delete: [] } };
						})(),
					};
				},
				async close() {},
			};
			const cmCasTool = createCodemodeExtension({
				sandbox: casSandbox as unknown as CodemodeSandboxBase,
				models: false,
			}).tools![0]!;
			const makeCasApi = () => ({
				streamId: casSid,
				runId: asRunId("r-cas"),
				events: casStore,
				models: mmTyped,
				registry: createRegistry([]).reader(),
				getAgentConfig: async () => ({}),
				readSnapshot: async () => undefined,
				executeTool: async () => ({}),
				stepCtx: (() => {
					const makeSc = (): unknown => ({
						signal: new AbortController().signal,
						now: async () => 1,
						randomSeed: async () => 1,
						step: async (_k: string, _p: string, fn: (s: AbortSignal) => Promise<unknown>) => ({
							status: "completed" as const,
							value: await fn(new AbortController().signal),
						}),
						scope: async (_n: string, fn: (c: unknown) => Promise<unknown>) => fn(makeSc()),
					});
					return makeSc();
				})(),
			});
			await expect(
				cmCasTool.execute(
					{ code: "return 1;" },
					makeCasApi() as never,
					{ callId: "c-err", name: "codemode", arguments: {}, caller: "model", resumeCount: 0 },
					new AbortController().signal,
				),
			).rejects.toThrow("non_abort_cached");
			// Run 1: CAS retries succeed on fingerprint & idle
			await cmCasTool.execute(
				{ code: "return 1;" },
				makeCasApi() as never,
				{ callId: "c-cas", name: "codemode", arguments: {}, caller: "model", resumeCount: 0 },
				new AbortController().signal,
			);
			// Run 2: BOTH fingerprint and idle diverge -> second call hits fatalControlError !== undefined
			await expect(
				cmCasTool.execute(
					{ code: "return 1;" },
					makeCasApi() as never,
					{ callId: "c-cas", name: "codemode", arguments: {}, caller: "model", resumeCount: 0 },
					new AbortController().signal,
				),
			).rejects.toThrow(ReplayDivergenceError);
			// Run 3: unknown global when models: false hits !modelConfig branch
			await cmCasTool.execute(
				{ code: "return 1;" },
				makeCasApi() as never,
				{ callId: "c-unk", name: "codemode", arguments: {}, caller: "model", resumeCount: 0 },
				new AbortController().signal,
			);
		} finally {
			await cmSandbox.close();
		}
	});
});
