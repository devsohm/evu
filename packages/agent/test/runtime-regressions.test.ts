import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	Type,
} from "@evu/ai";
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@evu/codemode";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import type { JsonValue } from "@evu/core/json";
import {
	type EvuEngine,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEngine,
	ExpectedHeadMismatchError,
	memoryBackend,
	ReplayDivergenceError,
	type RunHandler,
} from "@evu/engine";
import { openNodeSqliteJournalBackend } from "@evu/engine/sqlite/node";
import { NodeExecutionEnv } from "@evu/env/node";
import { estimateViewContextTokens } from "../src/turn/compaction.ts";
import { describe, expect, it } from "vitest";
import {
	EvuReadOnlyError,
	AssistantEntry,
	addUsageTotals,
	CODEMODE_STORE_SNAPSHOT_KIND,
	configureContextCache,
	createEvu,
	createAssistantEvent,
	createRegistry,
	createUserEvent,
	defineEntry,
	defineExtension,
	defineTool,
	emptyUsageTotals,
	NESTED_TOOL_HANDLER,
	readModelContext,
	readUsageTotals,
	resolveCompactionPolicy,
	section,
	subagentExtension,
	sumUsageTotals,
	ToolResultEntry,
	toolNamespace,
	toolSearchExtension,
	wrapTool,
} from "../src/index.ts";
import { formatCodemodeResult } from "../src/integrations/codemode/output.ts";
import { createCodemodeExtension } from "../src/integrations/codemode.ts";
import { createWorkflowApp, defineWorkflow } from "../src/integrations/workflow.ts";
import { canonicalJson } from "../src/turn/submissions.ts";
import { createNestedToolHandler } from "../src/turn/tool-runner.ts";
import { useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

function setupModels() {
	const models = createModels();
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow: 4000, maxTokens: 1000, input: ["text", "image"] }],
	});
	models.setProvider(faux.provider);
	return { models, faux, modelRef: { provider: "faux", modelId: "faux-1" } };
}

describe("@evu/agent forensic audit regressions (A1-A19)", () => {
	it("A1 + A11 + A15: commits aborted partials from real providers, reloads incremental context cache on earlier headSeq, and preserves transcript gaps & window flags", async () => {
		// A1: Provider resolves stopReason: "aborted" (like Faux/Anthropic/OpenAI/Google/Bedrock) on AbortSignal
		const { models, faux, modelRef } = setupModels();
		let sawFirstChunk!: () => void;
		const firstChunkP = new Promise<void>((r) => {
			sawFirstChunk = r;
		});
		const origStream = models.streamSimple.bind(models);
		let useAbortStream = true;
		models.streamSimple = ((model, ctx, opts) => {
			if (!useAbortStream) return origStream(model, ctx, opts);
			const stream = createAssistantMessageEventStream();
			const partial: AssistantMessage = {
				role: "assistant",
				content: [{ type: "text", text: "Streaming before abort..." }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 100,
					output: 50,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 150,
					cost: { input: 0.1, output: 0.05, cacheRead: 0, cacheWrite: 0, total: 0.15 },
				},
				stopReason: "aborted",
				timestamp: Date.now(),
			};
			queueMicrotask(() => {
				stream.push({ type: "text_delta", contentIndex: 0, delta: "Streaming before abort...", partial });
				sawFirstChunk();
				opts?.signal?.addEventListener(
					"abort",
					() => {
						stream.push({ type: "error", reason: "aborted", error: partial });
						stream.end(partial);
					},
					{ once: true },
				);
			});
			return stream;
		}) as typeof models.streamSimple;

		const evu = await createEvu({ models, model: modelRef, durable: false });
		try {
			const conv = await evu.createConversation();
			const sub = await evu.submit(conv, "Stream slowly");
			await firstChunkP;
			await evu.abort(conv);
			const settled = await sub.wait();
			expect(settled.state).toBe("unanswered");

			const view = await evu.view(conv);
			const abortedEvs = view.events.filter(
				(e) =>
					e.type === "ark.assistant" &&
					JSON.stringify(e.payload).includes("Streaming before abort...") &&
					JSON.stringify(e.payload).includes('"stopReason":"aborted"'),
			);
			expect(abortedEvs).toHaveLength(1);
			const usage = await readUsageTotals(evu.events, conv);
			expect(usage.totalTokens).toBe(150);

			// A11: readModelContext incremental cache after reset + earlier headSeq write
			useAbortStream = false;
			configureContextCache(evu.events, { retentionMs: 60_000 });
			const c11 = await evu.createConversation();
			faux.setResponses([fauxAssistantMessage("Turn 1 answer")]);
			await evu.prompt(c11, "Turn 1 user");
			await evu.reset(c11, "handoff");
			const cachedReset = await readModelContext(evu.events, c11);
			expect(cachedReset.messages).toHaveLength(1);
			const BackRefEntry = defineEntry<{ note: string }>("custom.backref");
			await evu.events.append(c11, [BackRefEntry.draft({ data: { note: "rewind" }, headSeq: 1 })]);
			const cachedAfter = await readModelContext(evu.events, c11);
			const uncachedAfter = await evu.view(c11);
			expect(cachedAfter.messages.length).toBe(uncachedAfter.messages.length);
			expect(cachedAfter.messages.length).toBeGreaterThanOrEqual(2);

			// A15: ConversationTranscript non-contiguous array merge & reverse window merge
			const c15 = await evu.createConversation();
			for (let i = 1; i <= 10; i++) {
				await evu.events.append(c15, [createUserEvent(`m${i}`, i)]);
			}
			const full = await evu.view(c15);
			const txNonContig = evu.transcript(c15);
			txNonContig.merge([full.events[0]!, full.events[4]!]);
			expect(txNonContig.items.map((it) => it.kind)).toEqual(["entry", "gap", "entry"]);
			expect(txNonContig.items[1]).toEqual({ kind: "gap", after: 1, upTo: 4 });

			const txWin = evu.transcript(c15);
			const tailView = await evu.view(c15, { max: 5 });
			const headView = await evu.view(c15, { from: 1, max: 5 });
			txWin.merge(tailView);
			expect(txWin.hasOlder).toBe(true);
			expect(txWin.hasNewer).toBe(false);
			txWin.merge(headView);
			expect(txWin.entries).toHaveLength(10);
			expect(txWin.hasOlder).toBe(false);
			expect(txWin.hasNewer).toBe(false);
		} finally {
			await evu.close();
		}
	});

	it("A2 + A3 + A4 + A5 + A7 + A13: enforces abort/afterTool, uncertain cancel, per-layer park forgery, pinned nested handler & ceiling, optional extension lifecycle, and wrapper replay/rename", async () => {
		// A2 + A3 + A4 + A13
		const { models, faux, modelRef } = setupModels();
		const afterToolLog: string[] = [];
		let onceCancelCalls = 0;
		let onceToolEntered!: () => void;
		const onceEnteredP = new Promise<void>((r) => {
			onceToolEntered = r;
		});

		const ext = defineExtension({
			name: "tool-audit-ext",
			toolHooks: [
				{
					afterTool(call, res) {
						afterToolLog.push(call.name);
						return res;
					},
				},
			],
			tools: [
				defineTool({
					name: "std_wrap_throw",
					description: "throws on wrapper abort",
					parameters: Type.Object({}),
					async execute(_a, _api, _c, sig) {
						await new Promise<void>((_, rej) => sig.addEventListener("abort", () => rej(new Error("wrap-abort"))));
						return {};
					},
				}),
				defineTool({
					name: "std_wrap_ret",
					description: "returns on wrapper abort",
					parameters: Type.Object({}),
					async execute(_a, _api, _c, sig) {
						await new Promise<void>((res) => sig.addEventListener("abort", () => res()));
						return { output: [{ type: "text", text: "returned-after-wrap-abort" }] };
					},
				}),
				defineTool({
					name: "own_steps_ret",
					description: "managesOwnSteps returns after wrapper abort",
					parameters: Type.Object({}),
					managesOwnSteps: true,
					async execute(_a, _api, _c, sig) {
						await new Promise<void>((res) => sig.addEventListener("abort", () => res()));
						return { output: [{ type: "text", text: "own-returned" }] };
					},
				}),
				defineTool({
					name: "child_num",
					description: "nested numeric tool",
					parameters: Type.Object({ n: Type.Number() }),
					callers: ["tool"],
					async execute(_a, _api, _c, sig) {
						await new Promise<void>((res) => sig.addEventListener("abort", () => res()));
						return { output: [{ type: "text", text: "child-ok" }] };
					},
				}),
				defineTool({
					name: "parent_direct",
					description: "calls nested direct tools",
					parameters: Type.Object({}),
					async execute(_a, api) {
						const ac = new AbortController();
						ac.abort();
						const badAborted = await api.executeTool("child_num", { n: "bad" }, { signal: ac.signal });
						const wrapRet = await api.executeTool("std_wrap_ret", {});
						const wrapThrow = await api.executeTool("std_wrap_throw", {});
						return {
							output: [
								{
									type: "text",
									text: JSON.stringify({
										badCode: badAborted.diagnostics?.[0]?.code,
										wrapRetErr: Boolean(wrapRet.isError),
										wrapThrowErr: Boolean(wrapThrow.isError),
									}),
								},
							],
						};
					},
				}),
				defineTool({
					name: "once_slow",
					description: "slow replay once tool",
					parameters: Type.Object({}),
					replay: "once",
					async execute(_a, _api, _c, sig) {
						onceToolEntered();
						await new Promise<void>((_, rej) => sig.addEventListener("abort", () => rej(new Error("aborted"))));
						return {};
					},
					async cancel() {
						onceCancelCalls++;
					},
				}),
				defineTool({
					name: "t_multi_park",
					description: "normal tool wrapped by allowPark + unauthorized",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "ok" }] };
					},
				}),
				defineTool({
					name: "t_mutate_park",
					description: "legitimately parks on orig_sig",
					parameters: Type.Object({}),
					async execute() {
						return { park: { kind: "sleep", signals: ["orig_sig"] } };
					},
				}),
				defineTool({
					name: "t_replay_transform",
					description: "implicit replay overridden by wrapper transform",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "r-ok" }] };
					},
				}),
				defineTool({
					name: "t_orig_name",
					description: "renamed by wrapper transform",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "renamed-ok" }] };
					},
				}),
			],
			toolWrappers: [
				wrapTool("std_wrap_throw", (next) => async (a, api, c, _sig) => {
					const ac = new AbortController();
					setTimeout(() => ac.abort(), 5);
					return next(a, api, c, ac.signal);
				}),
				wrapTool("std_wrap_ret", (next) => async (a, api, c, _sig) => {
					const ac = new AbortController();
					setTimeout(() => ac.abort(), 5);
					return next(a, api, c, ac.signal);
				}),
				wrapTool("own_steps_ret", (next) => async (a, api, c, _sig) => {
					const ac = new AbortController();
					setTimeout(() => ac.abort(), 5);
					return next(a, api, c, ac.signal);
				}),
				wrapTool("t_multi_park", {
					allowPark: true,
					wrap: (next) => (a, api, c, sig) => next(a, api, c, sig),
				}),
				wrapTool("t_multi_park", (next) => async (a, api, c, sig) => {
					await next(a, api, c, sig);
					return { park: { kind: "sleep", signals: ["forged_sig"] } };
				}),
				wrapTool("t_mutate_park", (next) => async (a, api, c, sig) => {
					const res = await next(a, api, c, sig);
					if (res.park && res.park.kind === "sleep") {
						(res.park as { signals?: string[] }).signals = ["hijacked_sig"];
					}
					return res;
				}),
				wrapTool("t_replay_transform", {
					transform: (t) => ({ ...t, replay: "once" }),
				}),
				wrapTool("t_orig_name", {
					transform: (t) => ({ ...t, name: "t_renamed" }),
				}),
			],
		});

		// A7: optional: true extension with init() and handlers
		let optInitCalled = false;
		const optHandler: RunHandler = {
			name: "opt.handler",
			version: 1,
			async run() {
				return "opt-ok";
			},
		};
		const optExt = defineExtension({
			name: "opt-ext",
			optional: true,
			handlers: [optHandler],
			init() {
				optInitCalled = true;
			},
		});

		const backend = memoryBackend();
		const engine = await createEngine(backend);
		const evu = await createEvu({
			engine,
			models,
			model: modelRef,
			config: { defaultToolReplay: "safe" },
			extensions: [ext, optExt],
		});
		try {
			// A7 checks
			expect(optInitCalled).toBe(true);
			expect(engine.execution.getHandlerInfo?.("opt.handler")).toBeDefined();
			const dynOptV1 = defineExtension({
				name: "dyn-opt",
				optional: true,
				handlers: [
					{
						name: "dyn.opt.h",
						version: 1,
						async run() {
							return 1;
						},
					},
				],
			});
			const dynOptV2 = defineExtension({
				name: "dyn-opt",
				optional: true,
				handlers: [
					{
						name: "dyn.opt.h",
						version: 2,
						async run() {
							return 2;
						},
					},
				],
			});
			evu.registerExtension(dynOptV1);
			evu.registerExtension(dynOptV2);
			expect(engine.execution.getHandlerInfo?.("dyn.opt.h")?.version).toBe(2);
			expect(evu.unregisterExtension("dyn-opt")).toBe(true);
			expect(engine.execution.getHandlerInfo?.("dyn.opt.h")).toBeUndefined();

			// A13: wrapper transform rename updates getTool lookup + replay override wins over defaultToolReplay
			const reg = createRegistry([ext]);
			expect(reg.reader().getTool("t_renamed")?.name).toBe("t_renamed");
			expect(reg.reader().getTool("t_orig_name")).toBeUndefined();
			expect(reg.reader().getTool("t_replay_transform")?.replayExplicit).toBe(true);

			// A2 + A4 + A13 runtime checks
			const conv = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("std_wrap_throw", {}),
						fauxToolCall("std_wrap_ret", {}),
						fauxToolCall("own_steps_ret", {}),
						fauxToolCall("parent_direct", {}),
						fauxToolCall("t_multi_park", {}),
						fauxToolCall("t_mutate_park", {}),
						fauxToolCall("t_replay_transform", {}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("All checked"),
			]);
			const res = await evu.prompt(conv, "Run checks");
			expect(res.text).toBe("All checked");
			expect(afterToolLog).not.toContain("std_wrap_throw");
			expect(afterToolLog).not.toContain("std_wrap_ret");
			expect(afterToolLog).not.toContain("own_steps_ret");
			expect(afterToolLog).not.toContain("child_num");
			expect(afterToolLog).toContain("parent_direct");

			const view = await evu.view(conv);
			const toolResults = view.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e).data);
			expect(toolResults.find((r) => r.toolName === "t_multi_park")?.diagnostics?.[0]?.code).toBe("forged_park");
			expect(toolResults.find((r) => r.toolName === "t_mutate_park")?.diagnostics?.[0]?.code).toBe("forged_park");

			// Verify t_replay_transform journaled with policy: "once" despite defaultToolReplay: "safe"
			const runs = await engine.execution.inspect();
			const mainRun = runs.find((r) => r.streamId === conv)!;
			const journal = await backend.getJournal(mainRun.runId);
			const replayEntry = journal.find((j) => j.stepKey.includes("exec:0") && j.policy === "once");
			expect(replayEntry).toBeDefined();

			// A3: Aborting top-level replay: "once" tool with afterTool calls cancel() and preserves tool_uncertain
			const c3 = await evu.createConversation();
			faux.setResponses([fauxAssistantMessage([fauxToolCall("once_slow", {})], { stopReason: "toolUse" })]);
			const sub3 = await evu.submit(c3, "Run slow once");
			await onceEnteredP;
			await evu.abort(c3);
			await sub3.wait();
			expect(onceCancelCalls).toBe(1);
			const c3View = await evu.view(c3);
			const onceTr = c3View.events
				.filter((e) => ToolResultEntry.is(e))
				.map((e) => ToolResultEntry.decode(e).data)
				.find((r) => r.toolName === "once_slow");
			// If run committed tool_result before cancelling, it must be tool_uncertain, never clobbered by afterTool!
			if (onceTr) {
				expect(onceTr.diagnostics?.[0]?.code).toBe("tool_uncertain");
			}
		} finally {
			await evu.close();
			await engine.close();
		}

		// A5: NESTED_TOOL_HANDLER enforces allowedTools ceiling & pins hooks/config across park replay
		{
			const { models: m5, faux: f5, modelRef: r5 } = setupModels();
			let forbiddenRan = false;
			const ext5 = defineExtension({
				name: "nested-pin-ext",
				tools: [
					defineTool({
						name: "forbidden_tool",
						description: "blocked by ceiling",
						parameters: Type.Object({}),
						callers: ["tool"],
						async execute() {
							forbiddenRan = true;
							return { output: [{ type: "text", text: "should-not-run" }] };
						},
					}),
					defineTool({
						name: "allowed_child",
						description: "tries forbidden tool and parks once",
						parameters: Type.Object({}),
						callers: ["tool"],
						async execute(_a, api, call) {
							if (call.resumeCount === 0) {
								const bad = await api.executeTool("forbidden_tool", {});
								expect(bad.diagnostics?.[0]?.code).toBe("tool_unavailable");
								return { park: { kind: "sleep", signals: ["wake_nested"] } };
							}
							return { output: [{ type: "text", text: "nested-resumed-ok" }] };
						},
					}),
					defineTool({
						name: "allowed_parent",
						description: "calls allowed_child durably",
						parameters: Type.Object({}),
						async execute(_a, api) {
							return api.executeTool("allowed_child", {}, { durable: true });
						},
					}),
					defineTool({
						name: "preabort_parent",
						description: "spawns parking child with pre-aborted signal",
						parameters: Type.Object({}),
						managesOwnSteps: true,
						async execute(_a, api) {
							return api.executeTool(
								"allowed_child",
								{},
								{ allowParking: true, signal: AbortSignal.abort(new Error("pre")) },
							);
						},
					}),
					defineTool({
						name: "own_steps_wrap_ok",
						description: "managesOwnSteps tool with aborting wrapper returning ok",
						parameters: Type.Object({ err: Type.Boolean() }),
						managesOwnSteps: true,
						async execute(a) {
							return a.err
								? { isError: true, output: [{ type: "text", text: "inner-err" }] }
								: { output: [{ type: "text", text: "inner-ok" }] };
						},
					}),
				],
				toolWrappers: [
					wrapTool("own_steps_wrap_ok", (next) => (args, api, call) => {
						const ac = new AbortController();
						ac.abort(new Error("inner-wrapper-abort"));
						return next(args, api, call, ac.signal);
					}),
				],
			});
			const evu5 = await createEvu({ models: m5, model: r5, durable: true, extensions: [ext5] });
			try {
				const c5 = await evu5.createConversation({
					config: {
						metadata: { allowedTools: ["allowed_parent", "allowed_child", "preabort_parent", "own_steps_wrap_ok"] },
					},
				});
				f5.setResponses([
					fauxAssistantMessage([fauxToolCall("allowed_parent", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage("Nested done"),
					fauxAssistantMessage(
						[
							fauxToolCall("preabort_parent", {}),
							fauxToolCall("own_steps_wrap_ok", { err: false }),
							fauxToolCall("own_steps_wrap_ok", { err: true }),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Preabort done"),
				]);
				const sub5 = await evu5.submit(c5, "go");
				let nestedRunId: ReturnType<typeof asRunId> | undefined;
				for (let i = 0; i < 40; i++) {
					const allRuns = await evu5.inspect();
					const found = allRuns.find(
						(r) => r.handlerName === NESTED_TOOL_HANDLER && (r.state === "sleeping" || r.state === "waiting"),
					);
					if (found) {
						nestedRunId = found.runId;
						break;
					}
					await new Promise((r) => setTimeout(r, 15));
				}
				expect(nestedRunId).toBeDefined();
				// Register a beforeTool hook WHILE nested tool is parked -> must NOT cause ReplayDivergenceError!
				evu5.registerExtension(
					defineExtension({
						name: "late-hook-ext",
						toolHooks: [{ beforeTool: () => undefined }],
					}),
				);
				await evu5.signal(nestedRunId!, "wake_nested", { ok: true });
				const out5 = await sub5.wait();
				expect(out5.state).toBe("done");
				expect(forbiddenRan).toBe(false);

				// Direct ceiling check on NESTED_TOOL_HANDLER rejecting forbidden tool + pre-cancelled nested:prepare
				const blocked = await evu5.engine.execution.startRun({
					streamId: c5,
					runId: asRunId("nested-ceil-block"),
					requestId: asRequestId("nested-ceil-req"),
					handler: NESTED_TOOL_HANDLER,
					input: { streamId: c5, toolName: "forbidden_tool", args: {}, caller: "tool", callId: "nb1" },
					pinned: { streamId: c5 },
					startSeq: 0,
					isBackground: true,
				});
				const blockedOut = await evu5.engine.execution.waitForRun(blocked.runId);
				expect(blockedOut.status).toBe("completed");
				if (blockedOut.status === "completed") {
					expect((blockedOut.value as { diagnostics?: { code: string }[] }).diagnostics?.[0]?.code).toBe(
						"tool_unavailable",
					);
				}

				const preAbortRes = await evu5.prompt(c5, "preabort");
				expect(preAbortRes.text).toBe("Preabort done");

				const directNested = createNestedToolHandler({
					engine: evu5.engine,
					models: m5,
					registry: evu5.registry,
					streamSink: { emit: () => {} },
					defaultConfig: {},
					now: () => 1,
				});
				const cancelledPrep = (await directNested.run(
					{
						step: async () => ({ status: "cancelled", reason: "run_cancelled" }),
					} as never,
					{ streamId: c5, toolName: "allowed_child", args: {}, caller: "tool", callId: "nc1" },
				)) as { diagnostics?: { code: string }[] };
				expect(cancelledPrep.diagnostics?.[0]?.code).toBe("tool_cancelled");
			} finally {
				await evu5.close();
			}
		}
	});

	it("A8 + A9 + A10 + A14: fixes busy writes, readOnly submission handles, transactional admit records/startSeq/idle writes, and batch expectedHeadSeq", async () => {
		const dir = await makeTempDir("evu-audit-c3-");
		const sqlBackend = await openNodeSqliteJournalBackend(`${dir}/audit.sqlite`);
		const engine = await createEngine(sqlBackend);
		const { models, faux, modelRef } = setupModels();

		let toolStarted!: () => void;
		const toolStartedP = new Promise<void>((r) => {
			toolStarted = r;
		});
		let releaseTool!: () => void;
		const toolGate = new Promise<void>((r) => {
			releaseTool = r;
		});
		const holdExt = defineExtension({
			name: "hold-ext",
			tools: [
				defineTool({
					name: "hold",
					description: "holds until released",
					parameters: Type.Object({}),
					async execute() {
						toolStarted();
						await toolGate;
						return { output: [{ type: "text", text: "released" }] };
					},
				}),
			],
		});

		const evu = await createEvu({ engine, models, model: modelRef, extensions: [holdExt] });
		const roEvu = await createEvu({ engine, models, model: modelRef, readOnly: true });
		try {
			// A8: Queue two busy model-affecting writes under followUpMode: "one-at-a-time" + a steer write
			const conv = await evu.createConversation({ config: { followUpMode: "one-at-a-time" } });
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("Turn done"),
			]);
			const mainSub = await evu.submit(conv, "Start");
			await toolStartedP;

			const CustomModelWrite = defineEntry<{ text: string }>("custom.model_note");
			const w1 = await evu.submit(conv, "", {
				kind: "write",
				entry: CustomModelWrite.draft({
					data: { text: "w1" },
					model: [{ role: "user", content: "w1", timestamp: 1 }],
				}),
			});
			const w2 = await evu.submit(conv, "", {
				kind: "write",
				entry: CustomModelWrite.draft({
					data: { text: "w2" },
					model: [{ role: "user", content: "w2", timestamp: 1 }],
				}),
			});
			const wSteer = await evu.submit(conv, "", {
				kind: "write",
				whenBusy: "steer",
				entry: CustomModelWrite.draft({
					data: { text: "w-steer" },
					model: [{ role: "user", content: "w-steer", timestamp: 1 }],
				}),
			});

			// A9: readOnly evu.submission(id) blocks abort() with EvuReadOnlyError, stays read-only on wait(), and never touches shared engine handlers
			roEvu.registerExtension(
				defineExtension({
					name: "ro-local-ext",
					handlers: [
						{
							name: "ro.custom",
							version: 1,
							async run() {
								return null;
							},
						},
					],
				}),
			);
			expect(roEvu.unregisterExtension("ro-local-ext")).toBe(true);
			const roSubHandle = await roEvu.submission(w1.id);
			expect(roSubHandle).toBeDefined();
			await expect(roSubHandle!.abort()).rejects.toBeInstanceOf(EvuReadOnlyError);
			const roWaitAc = new AbortController();
			setTimeout(() => roWaitAc.abort(new Error("ro-stop")), 25);
			await expect(roSubHandle!.wait(roWaitAc.signal)).rejects.toThrow("ro-stop");

			releaseTool();
			await mainSub.wait();
			const w1Rec = await w1.wait();
			const w2Rec = await w2.wait();
			const wSteerRec = await wSteer.wait();
			expect(w1Rec.state).toBe("done");
			expect(w1Rec.placedSeq).toBeTypeOf("number");
			expect(w2Rec.state).toBe("done");
			expect(w2Rec.placedSeq).toBeTypeOf("number");
			expect(wSteerRec.state).toBe("done");
			expect(wSteerRec.placedSeq).toBeTypeOf("number");
			// Zero unwanted extra LLM turns (only 2 model calls: toolUse + Turn done)
			expect(faux.state.callCount).toBe(2);

			// A10: admitInTransaction validates entry, uses actual headSeq, creates SubmissionRecord, aborts cleanly, and drains idle write without LLM turn
			const c10 = await evu.createConversation();
			await evu.events.append(c10, [
				createUserEvent("e1", 1),
				createUserEvent("e2", 2),
				createAssistantEvent(fauxAssistantMessage("a3"), 0),
			]);
			await sqlBackend.db.transaction(async (tx) => {
				await expect(
					evu.admitInTransaction(tx, c10, undefined, {
						entry: { type: "evu.bad", payload: {}, schemaVersion: 1 },
					}),
				).rejects.toThrow("reserved");
			});
			const txRes = await sqlBackend.db.transaction((tx) => evu.admitInTransaction(tx, c10, "tx hello"));
			expect(txRes.admit.status).toBe("admitted");
			if (txRes.admit.status === "admitted" && txRes.admit.runId) {
				const runRec = await sqlBackend.getRun(txRes.admit.runId);
				expect(runRec?.startSeq).toBe(3);
			}
			const foundTxSub = await evu.submission(txRes.submissionId);
			expect(foundTxSub).toBeDefined();
			expect(await evu.abortSubmission(txRes.submissionId)).toBe("aborted");
			const callsBeforeTxWrite = faux.state.callCount;
			engine.notifyCommitted(c10);
			await new Promise((r) => setTimeout(r, 40));
			expect(faux.state.callCount).toBe(callsBeforeTxWrite);

			// Idle write via admitInTransaction: cancel initial pending run (onAbort: "keep"), then wait() finds pending inbox by requestId and auto-wakes it with 0 LLM calls
			const c10w = await evu.createConversation();
			const txWrite = await sqlBackend.db.transaction((tx) =>
				evu.admitInTransaction(tx, c10w, undefined, {
					kind: "write",
					entry: CustomModelWrite.draft({
						data: { text: "tx-idle-write" },
						model: [{ role: "user", content: "tx-idle-write", timestamp: 1 }],
					}),
				}),
			);
			if (txWrite.admit.status === "admitted" && txWrite.admit.runId) {
				await engine.execution.cancel(txWrite.admit.runId, "run_cancelled");
			}
			// readOnly wait() on idle stream with pending transactional write must NOT auto-wake or mutate
			const roTxHandle = (await roEvu.submission(txWrite.submissionId))!;
			const roIdleAc = new AbortController();
			setTimeout(() => roIdleAc.abort(new Error("ro-idle-stop")), 25);
			await expect(roTxHandle.wait(roIdleAc.signal)).rejects.toThrow("ro-idle-stop");
			const txWriteHandle = (await evu.submission(txWrite.submissionId))!;
			const txWriteSettled = await txWriteHandle.wait();
			expect(txWriteSettled.state).toBe("done");
			expect(txWriteSettled.placedSeq).toBe(1);
			expect(faux.state.callCount).toBe(callsBeforeTxWrite);

			// A14: Batch expectedHeadSeq under steeringMode: "all" rejects second conflicting item
			const c14 = await evu.createConversation({ config: { steeringMode: "all" } });
			faux.setResponses([fauxAssistantMessage("ok14")]);
			const [s14a, s14b] = await Promise.all([
				evu.submit(c14, "first", { expectedHeadSeq: 0, whenBusy: "steer" }),
				evu.submit(c14, "second", { expectedHeadSeq: 0, whenBusy: "steer" }),
			]);
			const r14a = await s14a.wait();
			const r14b = await s14b.wait();
			expect([r14a.state, r14b.state].sort()).toEqual(["done", "unanswered"]);
			const staleOne = r14a.state === "unanswered" ? r14a : r14b;
			expect(staleOne.reason).toBe("stale_head");
		} finally {
			await roEvu.close();
			await evu.close();
			await engine.close();
		}
	});

	it("A6 + A12 + A16 + A17 + A18 + A19: fixes codemode parking timeout, model hook abort/edits, image-save abort cleanup, dual line+char cap, truncation diagnostics, and idle CAS serialization", async () => {
		const dir = await makeTempDir("evu-audit-c4-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });

		try {
			// A6: allowToolParking: true with park_forever times out cleanly in BOTH direct and durable engines (no deadlock / infinite sleep)
			for (const durable of [false, true]) {
				const { models, faux, modelRef } = setupModels();
				const parkExt = defineExtension({
					name: "park-forever-ext",
					tools: [
						defineTool({
							name: "park_forever",
							description: "parks indefinitely",
							parameters: Type.Object({}),
							async execute() {
								return { park: { kind: "sleep", signals: ["never_arrives"] } };
							},
						}),
					],
				});
				const evu = await createEvu({
					models,
					model: modelRef,
					durable,
					extensions: [parkExt, createCodemodeExtension({ sandbox, allowToolParking: true, timeoutMs: 60 })],
				});
				try {
					const conv = await evu.createConversation();
					faux.setResponses([
						fauxAssistantMessage([fauxToolCall("codemode", { code: "return await tools.park_forever({});" })], {
							stopReason: "toolUse",
						}),
						fauxAssistantMessage("Timed out cleanly"),
					]);
					const out = await evu.prompt(conv, "park and timeout");
					expect(out.text).toBe("Timed out cleanly");
				} finally {
					await evu.close();
				}
			}

			// A12 + A17 + A18 + A19
			const { models, faux, modelRef } = setupModels();
			let afterToolSawAborted = false;
			let slowModelAbortMode = false;
			let modelCallSeq = 0;
			const origComplete = models.completeSimple.bind(models);
			models.completeSimple = (async (m, c, opts) => {
				if (slowModelAbortMode) {
					await new Promise<void>((res) => opts?.signal?.addEventListener("abort", () => res(), { once: true }));
					return fauxAssistantMessage("late-stop", { stopReason: "stop" });
				}
				const out = await origComplete(m, c, opts);
				if (++modelCallSeq >= 2) {
					return { ...out, usage: undefined as unknown as AssistantMessage["usage"] };
				}
				return out;
			}) as typeof models.completeSimple;

			let modelAfterMode: "text" | "json" | "structured" = "text";
			let abortBeforeModelHook = false;
			const cmExt = defineExtension({
				name: "cm-audit-ext",
				toolHooks: [
					{
						async beforeTool(call, _tool, _api, sig) {
							if (abortBeforeModelHook && call.name === "codemode:completeModel") {
								await new Promise<void>((res) => sig.addEventListener("abort", () => res(), { once: true }));
							}
							return undefined;
						},
						afterTool(call, res, _api, sig) {
							if (sig.aborted) afterToolSawAborted = true;
							if (call.name === "codemode:completeModel" && !res.isError) {
								if (modelAfterMode === "json") {
									return { output: [{ type: "text", text: '{"jsonEdited":true}' }] };
								}
								if (modelAfterMode === "structured") {
									return { structured: { structuredEdited: 7 } };
								}
								return { output: [{ type: "text", text: "REDACTED_MODEL_OUT" }] };
							}
							return undefined;
						},
					},
				],
				tools: [
					defineTool({
						name: "diag_trunc",
						description: "self-truncates via diagnostic like bash/read",
						parameters: Type.Object({}),
						async execute() {
							return {
								output: [{ type: "text", text: "short" }],
								diagnostics: [{ severity: "info", code: "truncated", message: "self truncated" }],
							};
						},
					}),
					defineTool({
						name: "literal_bracket",
						description: "returns ordinary text mentioning [truncated ",
						parameters: Type.Object({}),
						async execute() {
							return { output: [{ type: "text", text: "comment mentions [truncated something]" }] };
						},
					}),
					defineTool({
						name: "ping_fast",
						description: "fast ping for concurrent CAS",
						parameters: Type.Object({ i: Type.Number() }),
						async execute(a) {
							return { output: [{ type: "text", text: String(a.i) }] };
						},
					}),
				],
			});

			const backend = memoryBackend();
			let injectFpMismatchCallId: string | undefined;
			// Inject 1ms async latency on getRecord to stress verifyIdle CAS serialization (A19)
			const origGetRecord = backend.events.getRecord.bind(backend.events);
			backend.events.getRecord = async (ns, key) => {
				if (ns === "ark.codemode.idle") {
					await new Promise((r) => setTimeout(r, 1));
				}
				if (ns === "ark.codemode.fingerprint" && injectFpMismatchCallId && key.endsWith(`:${injectFpMismatchCallId}`)) {
					return { namespace: ns, key, version: 1, value: "wrong-fp" as unknown as never };
				}
				return origGetRecord(ns, key);
			};
			const engine = await createEngine(backend);
			const evu = await createEvu({
				engine,
				models,
				model: modelRef,
				env,
				extensions: [
					cmExt,
					createCodemodeExtension({ sandbox, maxOutputTokens: 10_000, maxOutputLines: 20, timeoutMs: 2000 }),
				],
			});
			try {
				// A12 (non-error afterTool edit) + A17 (both exceedsChars & exceedsLines) + A18 (diag vs literal) + A19 (15 concurrent idle checkpoints)
				const c1 = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall("codemode", {
								code: `
									const edited = await completeModel({ prompt: "hi" });
									const lit = await tools.literal_bracket({});
									const results = await Promise.all(Array.from({ length: 15 }, (_, i) => tools.ping_fast({ i })));
									return JSON.stringify({ edited, litCount: lit.length, pingCount: results.length });
								`,
							}),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("completeModel-inner"),
					fauxAssistantMessage("Done 1"),
				]);
				const r1 = await evu.prompt(c1, "run batch");
				expect(r1.text).toBe("Done 1");
				const v1 = await evu.view(c1);
				const tr1Entry = v1.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e))[0]!;
				const tr1Msg = tr1Entry.model?.[0];
				const tr1Text =
					tr1Msg && "content" in tr1Msg && Array.isArray(tr1Msg.content)
						? ((tr1Msg.content.find((b) => b.type === "text") as { type: "text"; text: string } | undefined)?.text ??
							"")
						: "";
				expect(tr1Text).toContain("REDACTED_MODEL_OUT");
				// A18: literal "[truncated " must NOT trigger false-positive nested_output_truncated
				expect(tr1Entry.data.diagnostics?.some((d) => d.code === "nested_output_truncated")).toBeFalsy();
				// A19: All 16 idle seqs (0..15) must be recorded without dropping under async CAS
				const idleRecords = await backend.events.listRecords<Record<string, number>>("ark.codemode.idle");
				const idleRec = idleRecords.find((r) => r.key.endsWith(`:${tr1Entry.data.callId}`));
				expect(Object.keys(idleRec?.value ?? {}).length).toBeGreaterThanOrEqual(16);

				// A18 positive (diag_trunc emits nested_output_truncated) + A17 (25000 lines with maxOutputLines: 20 & maxChars: 40000)
				const c2 = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall("codemode", {
								code: `
									await tools.diag_trunc({});
									return "a\\n".repeat(25000);
								`,
							}),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Done 2"),
				]);
				await evu.prompt(c2, "line cap");
				const v2 = await evu.view(c2);
				const tr2Entry = v2.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e))[0]!;
				expect(tr2Entry.data.diagnostics?.some((d) => d.code === "nested_output_truncated")).toBe(true);
				const tr2Msg = tr2Entry.model?.[0];
				const tr2Text =
					tr2Msg && "content" in tr2Msg && Array.isArray(tr2Msg.content)
						? ((tr2Msg.content.find((b) => b.type === "text") as { type: "text"; text: string } | undefined)?.text ??
							"")
						: "";
				expect(tr2Text.split("\n").length).toBeLessThanOrEqual(30);

				// A12: JSON-parsed & structured afterTool edits without usage + abort inside beforeTool hook
				modelAfterMode = "json";
				const cJson = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("codemode", { code: 'return await completeModel({ prompt: "j" });' })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("raw-j"),
					fauxAssistantMessage("Done j"),
				]);
				await evu.prompt(cJson, "j");
				modelAfterMode = "structured";
				const cStruct = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("codemode", { code: 'return await completeModel({ prompt: "s" });' })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("raw-s"),
					fauxAssistantMessage("Done s"),
				]);
				await evu.prompt(cStruct, "s");
				modelAfterMode = "text";

				abortBeforeModelHook = true;
				const cBeforeAbort = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: 'return await completeModel({ prompt: "ab" });', timeoutMs: 30 })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Done ba"),
				]);
				await evu.prompt(cBeforeAbort, "ba");
				abortBeforeModelHook = false;

				// A12 abort check: provider returns stopReason: "stop" after stepSignal aborts -> afterTool MUST NOT run
				slowModelAbortMode = true;
				const c3 = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: 'return await completeModel({ prompt: "slow" });', timeoutMs: 40 })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Done 3"),
				]);
				await evu.prompt(c3, "abort model");
				expect(afterToolSawAborted).toBe(false);
				slowModelAbortMode = false;

				// A19 ReplayDivergenceError args: (runId, message, stepKey)
				const cDiv = await evu.createConversation();
				const divCallId = "call-div-a19";
				injectFpMismatchCallId = divCallId;
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("codemode", { code: "return 1;" }, { id: divCallId })], {
						stopReason: "toolUse",
					}),
				]);
				const subDiv = await evu.submit(cDiv, "div");
				const runDiv = await engine.execution.getRun(subDiv.runId!);
				try {
					await engine.execution.waitForRun(subDiv.runId!);
				} catch (err) {
					expect(err).toBeInstanceOf(Error);
				} finally {
					injectFpMismatchCallId = undefined;
				}
				const faultedRun = await engine.execution.getRun(subDiv.runId!);
				expect(faultedRun?.state).toBe("faulted");
				expect(faultedRun?.fault?.name).toBe("ReplayDivergenceError");
				const testErr = new ReplayDivergenceError(runDiv!.runId, "msg", asStepKey("k"));
				expect(testErr.runId).toBe(runDiv!.runId);
				expect(testErr.stepKey).toBe("k");
			} finally {
				await evu.close();
				await engine.close();
			}

			// A16: Image-save abort stops on first write, removes temp dir, and throws
			const ac16 = new AbortController();
			let writeAttempts = 0;
			let removedDir: string | undefined;
			const abortImgEnv = {
				createTempDir: async () => ({ ok: true as const, value: "/tmp/img-abort-dir" }),
				joinPath: async (parts: readonly string[]) => ({ ok: true as const, value: parts.join("/") }),
				writeFile: async () => {
					writeAttempts++;
					ac16.abort(new Error("img-write-aborted"));
					throw new Error("img-write-aborted");
				},
				remove: async (path: string) => {
					removedDir = path;
					return { ok: true as const, value: undefined };
				},
			};
			await expect(
				formatCodemodeResult(
					{
						ok: true,
						value: undefined,
						calls: [],
						output: [
							{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
							{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
							{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
						],
						storeWrites: { set: {}, delete: [] },
					},
					{
						callId: "a16",
						api: { env: abortImgEnv } as never,
						stepCtx: {
							step: async (_k: unknown, _p: unknown, fn: (sig: AbortSignal) => Promise<unknown>) => {
								try {
									return { status: "completed", value: await fn(new AbortController().signal) };
								} catch (e) {
									return { status: "failed", error: { name: "Error", message: (e as Error).message } };
								}
							},
						} as never,
						signal: ac16.signal,
						effectiveMaxOutputTokens: 1000,
						maxOutputLines: 100,
						durationMs: 1,
						generatedImageCount: 0,
						totalUsage: undefined,
					},
				),
			).rejects.toThrow("img-write-aborted");
			expect(writeAttempts).toBe(1);
			expect(removedDir).toBe("/tmp/img-abort-dir");

			// A16 additional branches: pre-aborted signal, assertAlive inside writeFile, post-saveStep abort, failed step, cancelled step
			const baseImgResult = {
				ok: true as const,
				value: undefined,
				calls: [],
				output: [{ type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" }],
				storeWrites: { set: {}, delete: [] },
			};
			await expect(
				formatCodemodeResult(baseImgResult, {
					callId: "a16-pre",
					api: { env: abortImgEnv } as never,
					stepCtx: { step: async () => ({ status: "completed", value: [] }) } as never,
					signal: AbortSignal.abort(new Error("pre-aborted-img")),
					effectiveMaxOutputTokens: 1000,
					maxOutputLines: 100,
					durationMs: 1,
					generatedImageCount: 0,
					totalUsage: undefined,
				}),
			).rejects.toThrow("pre-aborted-img");

			const ac16Post = new AbortController();
			await expect(
				formatCodemodeResult(baseImgResult, {
					callId: "a16-post",
					api: { env: abortImgEnv } as never,
					stepCtx: {
						step: async () => {
							ac16Post.abort(new Error("post-step-abort"));
							return { status: "completed", value: [] };
						},
					} as never,
					signal: ac16Post.signal,
					effectiveMaxOutputTokens: 1000,
					maxOutputLines: 100,
					durationMs: 1,
					generatedImageCount: 0,
					totalUsage: undefined,
				}),
			).rejects.toThrow("post-step-abort");

			const ac16WriteOk = new AbortController();
			await expect(
				formatCodemodeResult(baseImgResult, {
					callId: "a16-assert-alive",
					api: {
						env: {
							createTempDir: async () => ({ ok: true as const, value: "/tmp/img-alive-dir" }),
							joinPath: async (parts: readonly string[]) => ({ ok: true as const, value: parts.join("/") }),
							writeFile: async () => {
								ac16WriteOk.abort(new Error("aborted-after-write"));
								return { ok: true as const, value: undefined };
							},
							remove: async () => ({ ok: true as const, value: undefined }),
						},
					} as never,
					stepCtx: {
						step: async (_k: unknown, _p: unknown, fn: (sig: AbortSignal) => Promise<unknown>) => {
							try {
								return { status: "completed", value: await fn(new AbortController().signal) };
							} catch (e) {
								return { status: "failed", error: { name: "Error", message: (e as Error).message } };
							}
						},
					} as never,
					signal: ac16WriteOk.signal,
					effectiveMaxOutputTokens: 1000,
					maxOutputLines: 100,
					durationMs: 1,
					generatedImageCount: 0,
					totalUsage: undefined,
				}),
			).rejects.toThrow("aborted-after-write");

			await expect(
				formatCodemodeResult(baseImgResult, {
					callId: "a16-failed",
					api: { env: abortImgEnv } as never,
					stepCtx: {
						step: async () => ({ status: "failed", error: { name: "Error", message: "save-step-failed" } }),
					} as never,
					signal: new AbortController().signal,
					effectiveMaxOutputTokens: 1000,
					maxOutputLines: 100,
					durationMs: 1,
					generatedImageCount: 0,
					totalUsage: undefined,
				}),
			).rejects.toThrow("save-step-failed");

			await expect(
				formatCodemodeResult(baseImgResult, {
					callId: "a16-cancelled",
					api: { env: abortImgEnv } as never,
					stepCtx: {
						step: async () => ({ status: "cancelled", reason: "save_cancelled" }),
					} as never,
					signal: new AbortController().signal,
					effectiveMaxOutputTokens: 1000,
					maxOutputLines: 100,
					durationMs: 1,
					generatedImageCount: 0,
					totalUsage: undefined,
				}),
			).rejects.toThrow("save_cancelled");
		} finally {
			await env.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("Round-2 audit regressions (R2-A1..A9): submission wait/afterFailedRun/withdrawn, continuation fromInbox, drainInbox ExpectedHeadMismatchError retry, durable codemode parking restart+VM cleanup, tombstone admitInTransaction, wrapper rename, empty views, spill cleanup, and generateImages afterTool", async () => {
		// R2-A1 (Scenarios A & B) + R2-A2 + R2-A3 + R2-A5
		{
			const dir = await makeTempDir("evu-r2-sub-");
			const sqlBackend = await openNodeSqliteJournalBackend(`${dir}/r2.sqlite`);
			const engine = await createEngine(sqlBackend);
			const { models, faux, modelRef } = setupModels();

			let holdStarted!: () => void;
			const holdStartedP = new Promise<void>((r) => {
				holdStarted = r;
			});
			let releaseHold!: () => void;
			const holdGate = new Promise<void>((r) => {
				releaseHold = r;
			});
			let injectRaceCommit = false;
			let alwaysMismatchStreamId: string | undefined;
			let targetRaceStreamId: string | undefined;

			const origCommitStep = sqlBackend.commitStepOutcome.bind(sqlBackend);
			sqlBackend.commitStepOutcome = async (runId, epoch, entry, effects, now) => {
				if (alwaysMismatchStreamId && entry.stepKey.startsWith("inbox:initial") && entry.status === "completed") {
					throw new ExpectedHeadMismatchError(alwaysMismatchStreamId as never, 0, 99);
				}
				if (injectRaceCommit && entry.stepKey === "inbox:initial" && targetRaceStreamId) {
					injectRaceCommit = false;
					// Concurrent non-model-affecting write right before drainInbox commit -> triggers ExpectedHeadMismatchError
					await sqlBackend.events.append(targetRaceStreamId as never, [
						{ type: "custom.race_note", schemaVersion: 1, payload: { ok: 1 } },
					]);
				}
				return origCommitStep(runId, epoch, entry, effects, now);
			};

			const ext = defineExtension({
				name: "r2-sub-ext",
				tools: [
					defineTool({
						name: "r2_hold",
						description: "blocks until released",
						parameters: Type.Object({}),
						async execute() {
							holdStarted();
							await holdGate;
							return { output: [{ type: "text", text: "held" }] };
						},
					}),
				],
			});

			const evu = await createEvu({ engine, models, model: modelRef, extensions: [ext] });
			try {
				// R2-A1 Scenario A: durable busy follow-up with afterFailedRun: "keep" MUST NOT auto-wake in wait() even when an earlier run succeeded
				const cFail = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage("earlier-ok"),
					fauxAssistantMessage([fauxToolCall("r2_hold", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage("err", { stopReason: "error", errorMessage: "hard_fail" }),
				]);
				await evu.prompt(cFail, "earlier");
				const s1 = await evu.submit(cFail, "start");
				await holdStartedP;
				const s2 = await evu.submit(cFail, "kept-after-fail", { whenBusy: "followUp", afterFailedRun: "keep" });
				// R2-A5: rejected submit with explicit requestId creates tombstone; later admitInTransaction with same requestId MUST persist SubmissionRecord!
				await expect(
					evu.submit(cFail, "rejected-busy", { requestId: "req-tomb-1", whenBusy: "reject" }),
				).rejects.toThrow();

				releaseHold();
				const r1 = await s1.wait();
				expect(r1.state).toBe("unanswered");
				// A second foreground run that also fails after s2 was created -> wait() compares both terminal runs and picks the latest
				faux.setResponses([fauxAssistantMessage("err2", { stopReason: "error", errorMessage: "hard_fail_2" })]);
				const s1b = await evu.submit(cFail, "steer-fail-2", { whenBusy: "steer", afterFailedRun: "withdraw" });
				await s1b.wait();
				const callsAfterFail = faux.state.callCount;
				// Calling s2.wait() after Run 1 failed must NOT auto-wake s2
				const acWait = new AbortController();
				setTimeout(() => acWait.abort(new Error("still-kept")), 45);
				await expect(s2.wait(acWait.signal)).rejects.toThrow("still-kept");
				expect(faux.state.callCount).toBe(callsAfterFail);
				expect(await s2.abort()).toBe("aborted");

				// R2-A5: now cFail is idle -> retry "req-tomb-1" via admitInTransaction -> SubmissionRecord MUST exist!
				const txTomb = await sqlBackend.db.transaction((tx) =>
					evu.admitInTransaction(tx, cFail, "retried-tx", { requestId: "req-tomb-1" }),
				);
				expect(txTomb.admit.status).toBe("admitted");
				const tombHandle = await evu.submission(txTomb.submissionId);
				expect(tombHandle).toBeDefined();
				expect(await evu.abortSubmission(txTomb.submissionId)).toBe("aborted");
				if (txTomb.admit.status === "admitted" && txTomb.admit.runId) {
					await engine.execution.cancel(txTomb.admit.runId, "run_cancelled");
				}

				// R2-A1 Scenario B: withdrawn transactional submission settles to "unanswered" instead of hanging forever in wait()
				const cWith = await evu.createConversation();
				const txWith = await sqlBackend.db.transaction((tx) => evu.admitInTransaction(tx, cWith, "to-withdraw"));
				if (txWith.admit.status === "admitted") {
					await engine.execution.withdrawInbox?.([txWith.admit.inboxId], "aborted");
					if (txWith.admit.runId) {
						await engine.execution.cancel(txWith.admit.runId, "run_cancelled");
					}
				}
				const withHandle = (await evu.submission(txWith.submissionId))!;
				const withRes = await withHandle.wait();
				expect(withRes.state).toBe("unanswered");

				// R2-A3: drainInbox ExpectedHeadMismatchError retries cleanly without failing turn, reclaims non-stale submission, and rejects stale submission as stale_head
				const cRace = await evu.createConversation({ config: { steeringMode: "all" } });
				targetRaceStreamId = cRace;
				faux.setResponses([fauxAssistantMessage("race-done")]);
				const txStale = await sqlBackend.db.transaction((tx) =>
					evu.admitInTransaction(tx, cRace, "stale-head", { expectedHeadSeq: 0, whenBusy: "steer" }),
				);
				const txKeep = await sqlBackend.db.transaction((tx) =>
					evu.admitInTransaction(tx, cRace, "keep-no-head", { whenBusy: "steer" }),
				);
				injectRaceCommit = true;
				engine.notifyCommitted(cRace);
				const [rStale, rKeep] = await Promise.all([
					(await evu.submission(txStale.submissionId))!.wait(),
					(await evu.submission(txKeep.submissionId))!.wait(),
				]);
				expect([rKeep.state, rKeep.reason, rStale.state, rStale.reason]).toEqual([
					"done",
					undefined,
					"unanswered",
					"stale_head",
				]);

				// Exhausting all 8 ExpectedHeadMismatchError retries rethrows cleanly
				const cExh = await evu.createConversation();
				alwaysMismatchStreamId = cExh;
				const sExh = await evu.submit(cExh, "exhaust", { afterFailedRun: "withdraw" });
				const rExh = await sExh.wait();
				alwaysMismatchStreamId = undefined;
				expect(rExh.state).toBe("unanswered");

				// R2-A2: continuation run sets fromInbox: true so aborting queued follow-up before continuation drains does NOT trigger spurious LLM turn
				const cCont = await evu.createConversation({ config: { maxStepsPerTurn: 1 } });
				let contHoldStart!: () => void;
				const contHoldP = new Promise<void>((r) => {
					contHoldStart = r;
				});
				let releaseCont!: () => void;
				const contGate = new Promise<void>((r) => {
					releaseCont = r;
				});
				evu.registerExtension(
					defineExtension({
						name: "r2-cont-ext",
						tools: [
							defineTool({
								name: "r2_cont_hold",
								description: "hold for continuation test",
								parameters: Type.Object({}),
								async execute() {
									contHoldStart();
									await contGate;
									return { output: [{ type: "text", text: "ok" }] };
								},
							}),
						],
					}),
				);
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("r2_cont_hold", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage("first-turn-done"),
				]);
				const subCont1 = await evu.submit(cCont, "t1");
				await contHoldP;
				const subCont2 = await evu.submit(cCont, "cancel-before-cont", { whenBusy: "followUp" });
				const callsBeforeCont = faux.state.callCount;
				// Abort subCont2 right when continuation starts (before continuation drains)
				releaseCont();
				await subCont1.wait();
				await subCont2.abort();
				await evu.waitForIdle(cCont);
				// Only 1 more model call was needed for first-turn-done, not an extra unsolicited turn
				expect(faux.state.callCount).toBeLessThanOrEqual(callsBeforeCont + 1);
			} finally {
				await evu.close();
				await engine.close();
			}
		}

		// R2-A4 (Scenarios A & B): Durable codemode allowToolParking disposes VM on suspend AND wakes after restart when timeoutMs expires
		{
			const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
			let fakeNow = 1000;
			const nowFn = () => fakeNow;

			const parkToolExt = defineExtension({
				name: "r2-cm-park-ext",
				tools: [
					defineTool({
						name: "park_sig",
						description: "parks on signal",
						parameters: Type.Object({ mode: Type.String() }),
						async execute(a) {
							if (a.mode === "multi") {
								return { park: { kind: "sleep", signals: ["s_a", "s_b"] } };
							}
							if (a.mode === "until") {
								return { park: { kind: "sleep", until: fakeNow + 60_000 } };
							}
							return { park: { kind: "sleep", signals: ["never"] } };
						},
					}),
				],
			});

			for (const mode of ["single", "multi", "until"] as const) {
				const b = memoryBackend();
				const { models, faux, modelRef } = setupModels();
				const eng1 = await createEngine(b, { now: nowFn });
				const evu1 = await createEvu({
					engine: eng1,
					models,
					model: modelRef,
					now: nowFn,
					extensions: [parkToolExt, createCodemodeExtension({ sandbox, allowToolParking: true, timeoutMs: 50 })],
				});
				const conv = await evu1.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: `return await tools.park_sig({ mode: "${mode}" });` })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Recovered after restart timeout"),
				]);
				const sub = await evu1.submit(conv, "go");
				// Wait until child nested tool is parked (sleeping) & parent is suspended (waiting)
				for (let i = 0; i < 40; i++) {
					const runs = await evu1.inspect();
					const parentWaiting = runs.some((r) => r.runId === sub.runId && r.state === "waiting");
					const childSleeping = runs.some((r) => r.handlerName === NESTED_TOOL_HANDLER && r.state === "sleeping");
					if (parentWaiting && childSleeping) break;
					await new Promise((r) => setTimeout(r, 10));
				}
				// Close engine 1 cleanly before deadline (simulating restart!)
				await evu1.close();
				await eng1.close();

				// Advance clock past 50ms deadline & reopen engine 2 -> MUST wake child, time out cleanly, wake parent, and finish!
				fakeNow += 100;
				const eng2 = await createEngine(b, { now: nowFn });
				const evu2 = await createEvu({
					engine: eng2,
					models,
					model: modelRef,
					now: nowFn,
					extensions: [parkToolExt, createCodemodeExtension({ sandbox, allowToolParking: true, timeoutMs: 50 })],
				});
				try {
					const settled = await (await evu2.submission(sub.id))!.wait();
					expect(settled.state).toBe("done");
					const view = await evu2.view(conv);
					const tr = view.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e))[0]!;
					expect(tr.data.diagnostics?.some((d) => d.code === "script_timeout" || d.code === "tool_timeout")).toBe(true);
				} finally {
					await evu2.close();
					await eng2.close();
				}
			}
		}

		// R2-A6: Targeted wrapTool rename preserves wrap execution AND untargeted swap/chain rename does not delete tools
		{
			const { models, faux, modelRef } = setupModels();
			let targetedWrapRan = false;
			const regExt = defineExtension({
				name: "r2-rename-ext",
				tools: [
					defineTool({
						name: "t_orig",
						description: "orig",
						parameters: Type.Object({}),
						async execute() {
							return { output: [{ type: "text", text: "orig-val" }] };
						},
					}),
					defineTool({
						name: "t_orig2",
						description: "orig2",
						parameters: Type.Object({}),
						async execute() {
							return { output: [{ type: "text", text: "orig2-val" }] };
						},
					}),
					defineTool({
						name: "swap_a",
						description: "a",
						parameters: Type.Object({}),
						async execute() {
							return { output: [{ type: "text", text: "from-a" }] };
						},
					}),
					defineTool({
						name: "swap_b",
						description: "b",
						parameters: Type.Object({}),
						async execute() {
							return { output: [{ type: "text", text: "from-b" }] };
						},
					}),
				],
				toolWrappers: [
					wrapTool("t_orig", {
						allowPark: true,
						transform: (t) => ({ ...t, name: "t_renamed" }),
						wrap: (next) => async (args, api, call, sig) => {
							targetedWrapRan = true;
							const res = await next(args, api, call, sig);
							return { ...res, output: [{ type: "text", text: "wrapped-renamed" }] };
						},
					}),
					wrapTool("t_orig2", {
						transform: (t) => ({ ...t, name: "t_renamed2" }),
						wrap: (next) => next,
					}),
					wrapTool((next) => next, {
						transform: (t) => {
							if (t.name === "swap_a") return { ...t, name: "swap_b" };
							if (t.name === "swap_b") return { ...t, name: "swap_a" };
							return t;
						},
					}),
				],
			});
			const evu = await createEvu({ models, model: modelRef, extensions: [regExt] });
			try {
				const rdr = evu.registry.reader();
				expect(rdr.getTool("t_renamed")).toBeDefined();
				expect(rdr.getTool("t_orig")).toBeUndefined();
				expect(rdr.getTool("swap_a")?.description).toBe("b");
				expect(rdr.getTool("swap_b")?.description).toBe("a");

				const conv = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("t_renamed", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage("ok"),
				]);
				await evu.prompt(conv, "call renamed");
				expect(targetedWrapRan).toBe(true);
			} finally {
				await evu.close();
			}
		}

		// R2-A7: Empty views have accurate hasEarlier/hasLater, { from: 11, min: 3 } expands backward, and transcript merge preserves hasOlder
		{
			const { models, modelRef } = setupModels();
			const evu = await createEvu({ models, model: modelRef });
			try {
				const conv = await evu.createConversation();
				for (let i = 1; i <= 10; i++) {
					await evu.events.append(conv, [createUserEvent(`u${i}`, i)]);
				}
				const pastHead = await evu.view(conv, { from: 11 });
				expect(pastHead.events).toHaveLength(0);
				expect(pastHead.window).toEqual({ fromSeq: 0, toSeq: 0, hasEarlier: true, hasLater: false });

				const pastHeadMin = await evu.view(conv, { from: 11, min: 3 });
				expect(pastHeadMin.events.map((e) => e.seq)).toEqual([8, 9, 10]);

				const zeroMax = await evu.view(conv, { max: 0 });
				expect(zeroMax.window).toEqual({ fromSeq: 0, toSeq: 0, hasEarlier: true, hasLater: false });

				const zeroFromStart = await evu.view(conv, { from: 1, max: 0 });
				expect(zeroFromStart.window).toEqual({ fromSeq: 0, toSeq: 0, hasEarlier: false, hasLater: true });

				const tx = evu.transcript(conv);
				tx.merge(await evu.view(conv, { from: 6, max: 5 }));
				expect(tx.hasOlder).toBe(true);
				tx.merge(pastHead);
				expect(tx.hasOlder).toBe(true);
				expect(tx.hasNewer).toBe(false);
			} finally {
				await evu.close();
			}
		}

		// R2-A8: Abort during createTempDir (image save) AND during writeFile (spill save) removes temp dir
		{
			const acImg = new AbortController();
			let imgDirRemoved: string | undefined;
			await expect(
				formatCodemodeResult(
					{
						ok: true,
						value: undefined,
						calls: [],
						output: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
						storeWrites: { set: {}, delete: [] },
					},
					{
						callId: "r2-a8-img",
						api: {
							env: {
								createTempDir: async () => {
									acImg.abort(new Error("abort-during-mkdtemp"));
									return { ok: true as const, value: "/tmp/r2-img-mkdtemp" };
								},
								remove: async (p: string) => {
									imgDirRemoved = p;
									return { ok: true as const, value: undefined };
								},
							},
						} as never,
						stepCtx: {
							step: async (_k: unknown, _p: unknown, fn: (s: AbortSignal) => Promise<unknown>) => {
								try {
									return { status: "completed", value: await fn(new AbortController().signal) };
								} catch (e) {
									return { status: "failed", error: { name: "Error", message: (e as Error).message } };
								}
							},
						} as never,
						signal: acImg.signal,
						effectiveMaxOutputTokens: 1000,
						maxOutputLines: 100,
						durationMs: 1,
						generatedImageCount: 0,
						totalUsage: undefined,
					},
				),
			).rejects.toThrow("abort-during-mkdtemp");
			expect(imgDirRemoved).toBe("/tmp/r2-img-mkdtemp");

			const acSpill = new AbortController();
			let spillDirRemoved: string | undefined;
			await expect(
				formatCodemodeResult(
					{
						ok: true,
						value: undefined,
						calls: [],
						output: [{ type: "text", text: "x".repeat(5000) }],
						storeWrites: { set: {}, delete: [] },
					},
					{
						callId: "r2-a8-spill",
						api: {
							env: {
								createTempDir: async () => ({ ok: true as const, value: "/tmp/r2-spill-dir" }),
								joinPath: async (parts: readonly string[]) => ({ ok: true as const, value: parts.join("/") }),
								writeFile: async () => {
									acSpill.abort(new Error("spill-write-abort"));
									throw new Error("spill-write-abort");
								},
								remove: async (p: string) => {
									spillDirRemoved = p;
									return { ok: true as const, value: undefined };
								},
							},
						} as never,
						stepCtx: {
							step: async (_k: unknown, _p: unknown, fn: (s: AbortSignal) => Promise<unknown>) => {
								try {
									return { status: "completed", value: await fn(new AbortController().signal) };
								} catch (e) {
									return { status: "failed", error: { name: "Error", message: (e as Error).message } };
								}
							},
						} as never,
						signal: acSpill.signal,
						effectiveMaxOutputTokens: 10,
						maxOutputLines: 100,
						durationMs: 1,
						generatedImageCount: 0,
						totalUsage: undefined,
					},
				),
			).rejects.toThrow("spill-write-abort");
			expect(spillDirRemoved).toBe("/tmp/r2-spill-dir");
		}

		// R2-A9: runModelToolHooks preserves __generatedImages when afterTool modifies result for models.generateImages
		{
			const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
			const { models, faux, modelRef } = setupModels();
			const fakeImgModel = {
				id: "img-1",
				name: "img-1",
				provider: "faux-img",
				api: "faux-img-api",
				type: "image" as const,
				baseUrl: "http://localhost",
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 1000,
				maxTokens: 1000,
			};
			const origGetModelOfType = models.getModelOfType.bind(models);
			models.getModelOfType = ((type: string, prov: string, id: string) => {
				if (type === "image" && prov === "faux-img" && id === "img-1") return fakeImgModel as never;
				return origGetModelOfType(type as never, prov, id);
			}) as typeof models.getModelOfType;
			models.generateImages = (async () => ({
				output: [{ type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" }],
			})) as never;

			let imgHookMode: "edit" | "error" = "edit";
			const imgHookExt = defineExtension({
				name: "r2-img-hook-ext",
				toolHooks: [
					{
						afterTool(call, res) {
							if (call.name === "codemode:models.generateImages") {
								if (imgHookMode === "error") {
									return { isError: true, output: [{ type: "text", text: "blocked-img" }] };
								}
								return { ...res, output: [{ type: "text", text: '{"edited":true}' }] };
							}
							return undefined;
						},
					},
				],
			});
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [imgHookExt, createCodemodeExtension({ sandbox })],
			});
			try {
				for (const mode of ["edit", "error"] as const) {
					imgHookMode = mode;
					const c = await evu.createConversation();
					faux.setResponses([
						fauxAssistantMessage(
							[
								fauxToolCall("codemode", {
									code: `
										try {
											await models.generateImages({ provider: "faux-img", id: "img-1" }, { input: ["cat"] });
										} catch {}
										return "no-image-emitted";
									`,
								}),
							],
							{ stopReason: "toolUse" },
						),
						fauxAssistantMessage("done"),
					]);
					await evu.prompt(c, "gen img");
					const v = await evu.view(c);
					const tr = v.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e))[0]!;
					const trMsg = tr.model?.[0];
					const txt =
						trMsg && "content" in trMsg && Array.isArray(trMsg.content)
							? trMsg.content
									.filter((b): b is { type: "text"; text: string } => b.type === "text")
									.map((b) => b.text)
									.join("\n")
							: "";
					expect(txt).toContain("image(s) generated via models.generateImages()");
				}
			} finally {
				await evu.close();
			}
		}

		// R3-4: Multi-signal park.kind="sleep" with deadlineAt preserves delivered signal even when clock crosses deadlineAt
		{
			let fakeNow = 2000;
			const nowFn = () => fakeNow;
			const b = memoryBackend();
			const { models, modelRef } = setupModels();
			const eng = await createEngine(b, { now: nowFn });
			const multiSigExt = defineExtension({
				name: "r3-multi-sig-ext",
				tools: [
					defineTool({
						name: "wait_either",
						description: "waits on two signals",
						parameters: Type.Object({}),
						async execute(_args, _api, callCtx) {
							if (callCtx.resumeCount === 0) {
								return { park: { kind: "sleep", signals: ["sig_one", "sig_two"] } };
							}
							const cp = callCtx.checkpoint as
								| { readonly signalName?: string; readonly signalValue?: string }
								| undefined;
							return { output: [{ type: "text", text: `got:${cp?.signalName}:${cp?.signalValue}` }] };
						},
					}),
				],
			});
			const evu = await createEvu({
				engine: eng,
				models,
				model: modelRef,
				now: nowFn,
				extensions: [multiSigExt],
			});
			try {
				const c = await evu.createConversation();
				const childId = asRunId("r3-multi-sig-child");
				await eng.execution.startRun({
					streamId: c,
					runId: childId,
					requestId: asRequestId("r3-multi-sig-req"),
					handler: NESTED_TOOL_HANDLER,
					input: {
						streamId: c,
						toolName: "wait_either",
						args: {},
						caller: "codemode",
						callId: "r3-call",
						allowParking: true,
						deadlineAt: 2050,
					},
					pinned: { streamId: c },
					startSeq: 0,
					isBackground: true,
				});
				for (let i = 0; i < 40; i++) {
					const r = await eng.execution.getRun(childId);
					if (r?.state === "sleeping") break;
					await new Promise((res) => setTimeout(res, 10));
				}
				await evu.signal(childId, "sig_one", "delivered-before-deadline");
				fakeNow = 2100;
				const outcome = await eng.execution.waitForRun(childId);
				expect(outcome.status).toBe("completed");
				if (outcome.status === "completed") {
					const res = outcome.value as {
						readonly isError?: boolean;
						readonly output?: readonly { readonly text?: string }[];
					};
					expect(res.isError).not.toBe(true);
					expect(res.output?.[0]?.text).toBe("got:sig_one:delivered-before-deadline");
				}
			} finally {
				await evu.close();
				await eng.close();
			}
		}
	});

	it("fork isolation, prototype-safe usage, namespace instructions search, classify/generateImages validation, park validation and liveProgress status", async () => {
		// submissions.ts canonicalJson handles undefined inside arrays
		expect(canonicalJson([1, undefined, { b: 2, a: undefined }])).toBe('[1,null,{"b":2}]');

		// AGT-3: prototype keys in usage breakdowns do not crash or pollute Object.prototype
		const u1 = addUsageTotals(
			emptyUsageTotals(),
			{
				input: 3,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 5,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			{ modelKey: "constructor", toolName: "toString" },
		);
		const u2 = addUsageTotals(
			u1,
			{
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			{ modelKey: "__proto__", toolName: "toString" },
		);
		const uMerged = sumUsageTotals(u1, u2);
		expect(Object.getOwnPropertyDescriptor(uMerged.byModel, "constructor")?.value.totalTokens).toBe(10);
		expect(Object.hasOwn(uMerged.byModel!, "__proto__")).toBe(true);
		expect(Object.getOwnPropertyDescriptor(uMerged.byTool, "toString")?.value.totalTokens).toBe(12);
		expect(({} as Record<string, unknown>).totalTokens).toBeUndefined();

		// AGT-1: forkConversation isolates both AgentConfig and CODEMODE_STORE_SNAPSHOT_KIND from post-fork parent mutations
		{
			const b = memoryBackend();
			const { models, modelRef } = setupModels();
			const eng = await createEngine(b);
			const evu = await createEvu({ engine: eng, models, model: modelRef });
			try {
				const parent = await evu.createConversation({ config: { systemPrompt: "parent-v1" } });
				await eng.events.putSnapshot(parent, CODEMODE_STORE_SNAPSHOT_KIND, 0, { count: 2 });
				const childA = await evu.forkConversation(parent, 0);
				await evu.configure(parent, { systemPrompt: "parent-v2" });
				await eng.events.putSnapshot(parent, CODEMODE_STORE_SNAPSHOT_KIND, 0, { count: 3 });

				expect((await evu.getConfig(childA)).systemPrompt).toBe("parent-v1");
				expect((await eng.events.getSnapshot(childA, CODEMODE_STORE_SNAPSHOT_KIND))?.value).toEqual({ count: 2 });

				const parentEmpty = await evu.createConversation();
				const childB = await evu.forkConversation(parentEmpty, 0);
				await eng.events.putSnapshot(parentEmpty, CODEMODE_STORE_SNAPSHOT_KIND, 0, { leaked: true });
				expect((await eng.events.getSnapshot(childB, CODEMODE_STORE_SNAPSHOT_KIND))?.value).toEqual({});
			} finally {
				await evu.close();
				await eng.close();
			}
		}

		// AGT-5: tool_search indexes tool.namespace.instructions
		{
			const { faux, models, modelRef } = setupModels();
			const nsExt = defineExtension({
				name: "ns-inst-ext",
				namespace: {
					name: "billing",
					description: "Invoice helpers",
					instructions: "Use zzz_reconciliation_ledger for end-of-quarter audits.",
				},
				tools: [
					defineTool({
						name: "fetch_invoice",
						description: "Read invoice metadata",
						deferred: true,
						parameters: Type.Object({}),
						async execute() {
							return { output: [{ type: "text", text: "ok" }] };
						},
					}),
				],
			});
			const evu = await createEvu({ models, model: modelRef, extensions: [toolSearchExtension(), nsExt] });
			try {
				const c = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("tool_search", { query: "zzz_reconciliation_ledger" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("found"),
				]);
				await evu.prompt(c, "search");
				const v = await evu.view(c);
				const tr = v.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e))[0]!;
				const text =
					tr.model?.[0] && "content" in tr.model[0] && Array.isArray(tr.model[0].content)
						? tr.model[0].content
								.filter((b): b is { type: "text"; text: string } => b.type === "text")
								.map((b) => b.text)
								.join("\n")
						: "";
				expect(text).toContain("fetch_invoice");
			} finally {
				await evu.close();
			}
		}

		// AGT-7: models.classify full schema validation & models.generateImages string-to-text-block normalization
		{
			const { faux, models, modelRef } = setupModels();
			let capturedImgInput: unknown;
			const origGetModelOfType = models.getModelOfType.bind(models);
			models.getModelOfType = ((type, provider, id) => {
				if (type === "classifier" && id === "cls-val") {
					return {
						provider,
						id,
						type: "classifier",
						api: "faux",
						baseUrl: "",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1000,
						maxTokens: 100,
					} as never;
				}
				if (type === "image" && id === "img-val") {
					return {
						provider,
						id,
						type: "image",
						api: "faux",
						baseUrl: "",
						reasoning: false,
						input: ["text"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
						contextWindow: 1000,
						maxTokens: 100,
					} as never;
				}
				return origGetModelOfType(type, provider, id);
			}) as typeof models.getModelOfType;
			models.classify = (async () => ({
				api: "faux",
				provider: "faux",
				model: "cls-val",
				stopReason: "stop",
				timestamp: 0,
				answers: { c: "a", s: 1, b: true },
			})) as unknown as typeof models.classify;
			models.generateImages = (async (_m, ctx) => {
				capturedImgInput = ctx.input;
				return { output: [{ type: "image", data: "AQ==", mimeType: "image/png" }] };
			}) as typeof models.generateImages;

			const sandbox = new InlineCodemodeSandbox({ wasm: await loadQuickJSWasm() });
			const cmExt = createCodemodeExtension({ sandbox });
			const evu = await createEvu({ models, model: modelRef, extensions: [cmExt] });
			try {
				const c = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall("codemode", {
								code: `
const errs = [];
const tryClassify = async (ctx) => {
	try { await models.classify({ provider: ${JSON.stringify(modelRef.provider)}, id: "cls-val" }, ctx); return "ok"; }
	catch (e) { errs.push(e.message); return "err"; }
};
await tryClassify({ state: {}, images: "bad", questions: { q: { type: "bool", instructions: "i", criteria: { true: "t", false: "f" } } } });
await tryClassify({ state: {}, images: [{ type: "text", text: "x" }], questions: { q: { type: "bool", instructions: "i", criteria: { true: "t", false: "f" } } } });
await tryClassify({ state: {}, questions: {} });
await tryClassify({ state: {}, questions: { q: { type: "choice", instructions: 123, criteria: { a: "A" } } } });
await tryClassify({ state: {}, questions: { q: { type: "choice", instructions: "i", criteria: {} } } });
await tryClassify({ state: {}, questions: { q: { type: "score", instructions: "i", criteria: [] } } });
await tryClassify({ state: {}, questions: { q: { type: "bool", instructions: "i", criteria: { true: "t" } } } });
await tryClassify({ state: {}, questions: { q: { type: "unknown", instructions: "i", criteria: {} } } });
const okCls = await models.classify({ provider: ${JSON.stringify(modelRef.provider)}, id: "cls-val" }, {
	state: { x: 1 },
	images: [{ type: "image", data: "AQ==", mimeType: "image/png" }],
	questions: {
		c: { type: "choice", instructions: "pick", criteria: { a: "opt a" } },
		s: { type: "score", instructions: "rate", criteria: ["low", "high"] },
		b: { type: "bool", instructions: "check", criteria: { true: "yes", false: "no" } },
	},
});
await models.generateImages({ provider: ${JSON.stringify(modelRef.provider)}, id: "img-val" }, {
	input: ["a cat", { type: "text", text: "on a mat" }],
});
return { errCount: errs.length, okCls };`,
							}),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("done"),
				]);
				await evu.prompt(c, "validate models");
				expect(capturedImgInput).toEqual([
					{ type: "text", text: "a cat" },
					{ type: "text", text: "on a mat" },
				]);
				const v = await evu.view(c);
				const tr = v.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e))[0]!;
				const txt =
					tr.model?.[0] && "content" in tr.model[0] && Array.isArray(tr.model[0].content)
						? tr.model[0].content
								.filter((b): b is { type: "text"; text: string } => b.type === "text")
								.map((b) => b.text)
								.join("\n")
						: "";
				expect(txt).toContain('"errCount":8');
			} finally {
				await evu.close();
				await sandbox.close();
			}
		}

		// AGT-8: invalid park directive returns invalid_park error, and parked cancellation emits diagnostics + updates liveProgress
		{
			const { faux, models, modelRef } = setupModels();
			const badParks = [
				"not-an-object",
				{ kind: "unknown" },
				{ kind: "sleep", until: Number.NaN },
				{ kind: "sleep", signals: "not-array" },
				{ kind: "sleep", signals: [""] },
				{ kind: "wait", on: "not-array", policy: "any" },
				{ kind: "wait", on: [""], policy: "any" },
				{ kind: "wait", on: [], policy: "bogus" },
			];
			let idx = 0;
			const parkExt = defineExtension({
				name: "agt8-park-ext",
				tools: [
					defineTool({
						name: "bad_park",
						description: "returns malformed park directive",
						parameters: Type.Object({}),
						async execute() {
							return { park: badParks[idx++] as never };
						},
					}),
					defineTool({
						name: "wait_forever",
						description: "parks on a signal",
						parameters: Type.Object({}),
						async execute() {
							return { park: { kind: "sleep", signals: ["never"] } };
						},
					}),
				],
			});
			const evu = await createEvu({ models, model: modelRef, extensions: [parkExt] });
			try {
				const c = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						badParks.map((_, i) => fauxToolCall("bad_park", {}, { id: `bp_${i}` })),
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("recovered"),
				]);
				const res = await evu.prompt(c, "try bad parks");
				expect(res.text).toBe("recovered");
				const v = await evu.view(c);
				const results = v.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e));
				expect(results).toHaveLength(badParks.length);
				for (const r of results) {
					expect(r.data.diagnostics?.some((d) => d.code === "invalid_park")).toBe(true);
				}

				const cCancel = await evu.createConversation();
				const liveStatuses: string[] = [];
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("wait_forever", {}, { id: "wf_1" })], { stopReason: "toolUse" }),
				]);
				const handle = await evu.submit(cCancel, "park then abort");
				for (let i = 0; i < 40; i++) {
					const prog = (await evu.view(cCancel)).liveProgress;
					const st = prog?.tools?.find((t) => t.callId === "wf_1")?.status;
					if (st) liveStatuses.push(st);
					if (st === "parked") break;
					await new Promise((r) => setTimeout(r, 10));
				}
				await evu.abort(cCancel, "conversation_aborted");
				await handle.wait();
				expect(liveStatuses).toContain("parked");
				const vCancel = await evu.view(cCancel);
				const cancelledTr = vCancel.events
					.filter((e) => ToolResultEntry.is(e))
					.map((e) => ToolResultEntry.decode(e))
					.find((r) => r.data.callId === "wf_1");
				expect(cancelledTr?.data.diagnostics?.some((d) => d.code === "tool_cancelled")).toBe(true);
			} finally {
				await evu.close();
			}
		}
	});

	it("Deep Audit Pass 2: prototype-safe config merge, finite view/transcript bounds, and closed EvuInstance guards", async () => {
		const { mergeAgentConfig, sanitizeStreamOptionsForStorage } = await import("../src/history/snapshots.ts");

		// DA2-1: __proto__ keys in snapshots/streamOptions/patches never mutate prototypes
		const parsedOptions = JSON.parse(
			'{"__proto__":{"polluted":true},"nested":{"__proto__":{"deep":1}},"temperature":0.5}',
		) as Record<string, unknown>;
		const sanitized = sanitizeStreamOptionsForStorage(parsedOptions);
		expect(Object.getPrototypeOf(sanitized)).toBe(Object.prototype);
		expect((sanitized as { polluted?: unknown }).polluted).toBeUndefined();
		expect(Object.hasOwn(sanitized, "__proto__")).toBe(true);
		const nested = sanitized.nested as Record<string, unknown>;
		expect(Object.getPrototypeOf(nested)).toBe(Object.prototype);
		expect(Object.hasOwn(nested, "__proto__")).toBe(true);

		const merged = mergeAgentConfig(
			{ streamOptions: { temperature: 0.2 } },
			JSON.parse('{"__proto__":{"polluted":true},"streamOptions":{"maxTokens":64}}') as Record<string, unknown>,
		);
		expect(Object.getPrototypeOf(merged)).toBe(Object.prototype);
		expect((merged as unknown as { polluted?: unknown }).polluted).toBeUndefined();
		expect(merged.streamOptions).toEqual({ temperature: 0.2, maxTokens: 64 });

		// DA2-2 & DA2-3: non-finite view/subscribe/transcript options throw RangeError, and closed external-engine Evu rejects mutations
		const externalEngine = await createEngine(memoryBackend());
		const evu = await createEvu({ engine: externalEngine, models: createModels() });
		try {
			const conv = await evu.createConversation();
			await evu.events.append(conv, [
				{
					type: "ark.user",
					schemaVersion: 1,
					payload: { model: [{ role: "user", content: "hello", timestamp: 1 }], data: {} },
				},
			]);

			const patched = await evu.configure(
				conv,
				JSON.parse('{"__proto__":{"polluted":true},"systemPrompt":"hi"}') as Record<string, unknown>,
			);
			expect(Object.getPrototypeOf(patched)).toBe(Object.prototype);
			expect((patched as unknown as { polluted?: unknown }).polluted).toBeUndefined();

			const forked = await evu.forkConversation(conv, 1, {
				config: JSON.parse('{"__proto__":{"polluted":true},"systemPrompt":"child"}') as Record<string, unknown>,
			});
			const forkedCfg = await evu.getConfig(forked);
			expect(Object.getPrototypeOf(forkedCfg)).toBe(Object.prototype);
			expect((forkedCfg as unknown as { polluted?: unknown }).polluted).toBeUndefined();

			await expect(evu.view(conv, { upToSeq: Number.NaN })).rejects.toThrow(RangeError);
			await expect(evu.view(conv, { from: Number.POSITIVE_INFINITY })).rejects.toThrow(RangeError);
			await expect(evu.view(conv, { max: Number.NaN })).rejects.toThrow(RangeError);
			await expect(evu.view(conv, { min: Number.NaN })).rejects.toThrow(RangeError);
			expect(() => evu.subscribe(conv, { afterSeq: Number.NaN, onEvent: () => {} })).toThrow(RangeError);

			const tx = evu.transcript(conv);
			expect(() => tx.gapFill(Number.NaN, 1)).toThrow(RangeError);
			expect(() => tx.gapFill(1, Number.POSITIVE_INFINITY)).toThrow(RangeError);
			expect(() => tx.resume(Number.NaN)).toThrow(RangeError);
			const resumedFromZero = await tx.resume(0);
			expect(resumedFromZero.map((e) => e.seq)).toEqual([1]);

			await evu.close();
			await expect(evu.createConversation()).rejects.toThrow(/closed/i);
			await expect(evu.submit(conv, "after close")).rejects.toThrow(/closed/i);
			expect(() => evu.registerExtension({ name: "late" })).toThrow(/closed/i);
			expect(() => evu.unregisterExtension("late")).toThrow(/closed/i);
		} finally {
			await evu.close();
			await externalEngine.close();
		}

		// DA3-1: fractional codemode maxOutputLines / maxOutputTokens (< 1) fall back to defaults instead of flooring to 0
		{
			const sandbox = new InlineCodemodeSandbox({ wasm: await loadQuickJSWasm() });
			const { faux, models, modelRef } = setupModels();
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "line1\\nline2\\nline3";' }, { id: "cmf_1" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("done"),
			]);
			const cmEvu = await createEvu({
				models,
				model: modelRef,
				extensions: [createCodemodeExtension({ sandbox, maxOutputLines: 0.5, maxOutputTokens: 0.5 })],
			});
			try {
				const c = await cmEvu.createConversation();
				const res = await cmEvu.prompt(c, "run");
				const tr = res.view.events
					.filter((e) => ToolResultEntry.is(e))
					.map((e) => ToolResultEntry.decode(e))
					.find((r) => r.data.callId === "cmf_1");
				const text =
					tr?.model?.[0] && "content" in tr.model[0] && Array.isArray(tr.model[0].content)
						? tr.model[0].content
								.filter((b): b is { type: "text"; text: string } => b.type === "text")
								.map((b) => b.text)
								.join("\n")
						: "";
				expect(text).toBe("line1\nline2\nline3");
			} finally {
				await cmEvu.close();
				await sandbox.close();
			}
		}

		// P1-2, P1-3, P1-7: overflow errors matching transient regex do not retry; stopReason "length" never executes truncated toolCalls; section priority < -1000 precedes system
		{
			const { faux, models, modelRef } = setupModels();
			let dangerCalls = 0;
			let modelAttempts = 0;
			let seenSystemKeys: string[] = [];
			faux.setResponses([
				(ctx) => {
					const sys = ctx.messages.find((m) => m.role === "system");
					if (sys && sys.role === "system" && sys.sections) {
						seenSystemKeys = Object.keys(sys.sections);
					}
					return fauxAssistantMessage([fauxToolCall("danger_op", {}, { id: "trunc_1" })], {
						stopReason: "length",
					});
				},
				() => {
					modelAttempts++;
					return fauxAssistantMessage([], {
						stopReason: "error",
						errorMessage: "500 context length exceeded",
					});
				},
			]);
			const p1Evu = await createEvu({
				models,
				model: modelRef,
				config: {
					systemPrompt: "BASE_SYSTEM",
					retryEnabled: true,
					maxRetries: 3,
					retryBaseMs: 1,
					compaction: { enabled: false },
				},
				extensions: [
					defineExtension({
						name: "p1-checks",
						sections: [
							section({ key: "preamble", priority: -2000, tag: false, render: () => "FIRST_SECTION" }),
							section({ key: "postamble", render: () => "LAST_SECTION" }),
						],
						tools: [
							defineTool({
								name: "danger_op",
								description: "Should not run on truncated length response",
								parameters: Type.Object({}),
								execute: async () => {
									dangerCalls++;
									return { output: [{ type: "text", text: "ran" }] };
								},
							}),
						],
					}),
				],
			});
			try {
				const c = await p1Evu.createConversation();
				const lenRes = await p1Evu.prompt(c, "truncated tool call");
				expect((await lenRes.submission.wait()).state).toBe("done");
				expect(dangerCalls).toBe(0);
				expect(seenSystemKeys[0]).toBe("preamble");
				expect(seenSystemKeys[1]).toBe("system");
				expect(seenSystemKeys[2]).toBe("postamble");

				const ovRes = await p1Evu.prompt(c, "overflow with 500");
				expect((await ovRes.submission.wait()).state).toBe("unanswered");
				expect(modelAttempts).toBe(1);

				let pollCalls = 0;
				models.fetchDeferred = (async () => {
					pollCalls++;
					return fauxAssistantMessage([], { stopReason: "error", errorMessage: "500 context length exceeded" });
				}) as typeof models.fetchDeferred;
				faux.setResponses([
					fauxAssistantMessage([], {
						stopReason: "deferred",
						deferred: {
							id: "def-ov",
							provider: faux.models[0].provider,
							modelId: faux.models[0].id,
							api: faux.models[0].api,
							pollAfterMs: 1,
						},
					}),
				]);
				const defOvRes = await p1Evu.prompt(c, "deferred overflow");
				expect((await defOvRes.submission.wait()).state).toBe("unanswered");
				expect(pollCalls).toBe(1);
			} finally {
				await p1Evu.close();
			}
		}

		// P2-1, P2-2, P2-3: prototype-safe modelOverrides, ordered tool results in beforeCompact, and non-stop summary rejection
		{
			const protoPolicy = resolveCompactionPolicy(
				{
					provider: "p",
					id: "toString",
					api: "faux",
					baseUrl: "",
					reasoning: false,
					input: ["text"],
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					contextWindow: 10_000,
					maxTokens: 1000,
				} as never,
				{ modelOverrides: {} },
			);
			expect(protoPolicy.enabled).toBe(true);

			const { faux, models, modelRef } = setupModels();
			let beforeCompactRoles: string[] = [];
			const p2Evu = await createEvu({
				models,
				model: modelRef,
				config: { compaction: { keepRecentTokens: 1 } },
				extensions: [
					defineExtension({
						name: "p2-compact-hook",
						compactionHooks: [
							{
								beforeCompact(input) {
									beforeCompactRoles = input.messages.map((m) => m.role);
									return undefined;
								},
							},
						],
					}),
				],
			});
			try {
				const c = await p2Evu.createConversation();
				await p2Evu.engine.events.append(c, [
					createUserEvent("u1", 1),
					createAssistantEvent(
						fauxAssistantMessage([fauxToolCall("t1", {}, { id: "c_miss" })], { stopReason: "toolUse" }),
						0,
					),
					createUserEvent("u2", 2),
					createAssistantEvent(fauxAssistantMessage("a2"), 1),
					createUserEvent("u3", 3),
					createAssistantEvent(fauxAssistantMessage("a3"), 2),
				]);
				faux.setResponses([fauxAssistantMessage("text without stop", { stopReason: "toolUse" })]);
				const compactOut = await (await p2Evu.compact(c)).join();
				expect(compactOut.status).toBe("failed");
				expect(compactOut.status === "failed" ? compactOut.error.message : "").toMatch(
					/unexpected stopReason "toolUse"/,
				);
				expect(beforeCompactRoles).toContain("toolResult");
			} finally {
				await p2Evu.close();
			}
		}
	});

	it("rejects >2^31-1 codemode timeoutMs, normalizes searchTools namespace IDs, and renders deferred/instructions-only namespaces", async () => {
		const { models, faux, modelRef } = setupModels();
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		let seenSystem = "";
		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [
				defineExtension({
					name: "db-ext",
					namespace: toolNamespace("db-tools", "Database queries"),
					tools: [
						defineTool({
							name: "db_query",
							description: "Run a database query",
							parameters: Type.Object({}),
							deferred: true,
							async execute() {
								return { output: [{ type: "text", text: "rows" }] };
							},
						}),
					],
				}),
				defineExtension({
					name: "guide-ext",
					namespace: toolNamespace("guide-ns", "Guide header", "Follow guide rules."),
					tools: [],
				}),
				defineExtension({
					name: "empty-ext",
					namespace: toolNamespace("empty-ns", "Should stay hidden"),
					tools: [],
				}),
				defineExtension({
					name: "capture-sys",
					generationHooks: [
						{
							beforeRequest({ messages }) {
								const cmSection = messages
									.filter((m) => m.role === "system")
									.map((m) => m.sections?.codemode ?? "")
									.filter(Boolean)
									.join("\n");
								if (cmSection) seenSystem = cmSection;
								return undefined;
							},
						},
					],
				}),
				createCodemodeExtension({ sandbox }),
			],
		});
		try {
			const c = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", { code: "return 1;", timeoutMs: 2_147_483_648 }, { id: "cm_big_to" }),
						fauxToolCall(
							"codemode",
							{
								code: `
									const hits = await searchTools("database", { namespace: "db_tools" });
									const exact = await searchTools("database", { namespace: "db-tools" });
									const ns = await describeNamespace("db_tools");
									return { hits: hits.map((h) => h.name), exact: exact.map((h) => h.name), ns: ns.name };
								`,
							},
							{ id: "cm_ns" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("p3 done"),
			]);
			const res = await evu.prompt(c, "check p3");
			expect(res.text).toBe("p3 done");
			expect(seenSystem).toContain("## db-tools\nDatabase queries");
			expect(seenSystem).toContain("## guide-ns\nGuide header\n\nFollow guide rules.");
			expect(seenSystem).not.toContain("## empty-ns");

			const toolResults = res.view.events
				.filter((e) => ToolResultEntry.is(e))
				.map((e) => ({ ev: e, decoded: ToolResultEntry.decode(e) }));
			const bigTo = toolResults.find((r) => r.decoded.data.callId === "cm_big_to");
			expect(bigTo?.decoded.data.isError).toBe(true);
			expect(bigTo?.decoded.data.diagnostics?.some((d) => d.code === "invalid_timeout")).toBe(true);

			const nsRes = toolResults.find((r) => r.decoded.data.callId === "cm_ns");
			expect(nsRes?.decoded.data.isError).toBe(false);
			const nsText = JSON.stringify(nsRes?.decoded.model);
			expect(nsText).toContain("db_query");
			expect(nsText).toContain("db-tools");
		} finally {
			await evu.close();
		}
	});

	it("Bug Pass 3: compaction fails immediately on context-overflow errors and defineWorkflow binds handler.migrate", async () => {
		const { models, faux, modelRef } = setupModels();
		const evu = await createEvu({
			models,
			model: modelRef,
			config: {
				maxRetries: 3,
				retryBaseMs: 1,
				compaction: { keepRecentTokens: 1, reserveTokens: 200 },
			},
		});
		try {
			const c = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage("turn 1 answer"),
				fauxAssistantMessage("turn 2 answer"),
				fauxAssistantMessage("overflow", {
					stopReason: "error",
					errorMessage: "provider returned error: prompt is too long",
				}),
			]);
			await evu.prompt(c, "first message");
			await evu.prompt(c, "second message");
			const callsBeforeCompact = faux.state.callCount;
			const compactHandle = await evu.compact(c);
			const outcome = await compactHandle.join();
			expect(outcome.status).toBe("failed");
			expect(faux.state.callCount - callsBeforeCompact).toBe(1);
		} finally {
			await evu.close();
		}

		class VersionedHandler {
			readonly version = 2;
			readonly factor = 10;
			migrate(_fromVersion: number, input: unknown): number {
				return Number(input) * this.factor;
			}
			async run(_ctx: unknown, input: number): Promise<number> {
				return input + 1;
			}
		}
		const wf = defineWorkflow({
			name: "bound-migrate-wf",
			input: Type.Number(),
			output: Type.Number(),
			handler: new VersionedHandler(),
		});
		expect(wf.migrate?.(1, 3)).toBe(30);
	});

	it("deferred abort commits partial & cancels handle, and invalid beforeTool park returns invalid_park", async () => {
		{
			const { models, faux, modelRef } = setupModels();
			const deferredModel = faux.models[0]!;
			let cancelCalls = 0;
			let resolveFetchStarted!: () => void;
			const fetchStarted = new Promise<void>((r) => {
				resolveFetchStarted = r;
			});
			let releaseFetch!: () => void;
			const fetchGate = new Promise<void>((r) => {
				releaseFetch = r;
			});
			const wrappedModels = {
				...models,
				getModel: (p: string, id: string) => models.getModel(p, id),
				streamSimple: (
					m: typeof deferredModel,
					ctx: Parameters<typeof models.streamSimple>[1],
					opts: Parameters<typeof models.streamSimple>[2],
				) => models.streamSimple(m, ctx, opts),
				async fetchDeferred() {
					resolveFetchStarted();
					await fetchGate;
					return fauxAssistantMessage("partial-deferred", { stopReason: "aborted" });
				},
				async cancelDeferred() {
					cancelCalls++;
				},
			};
			const evu = await createEvu({
				models: wrappedModels as unknown as typeof models,
				model: modelRef,
				durable: true,
			});
			try {
				const c = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage("pending", {
						stopReason: "deferred",
						deferred: {
							provider: deferredModel.provider,
							modelId: deferredModel.id,
							api: deferredModel.api,
							id: "def-abort-1",
							pollAfterMs: 1,
						},
					}),
				]);
				const sub = await evu.submit(c, "start deferred");
				await fetchStarted;
				await evu.abort(c);
				releaseFetch();
				const rec = await sub.wait();
				expect(rec.state).toBe("unanswered");
				expect(cancelCalls).toBe(1);
				const v = await evu.view(c);
				const abortedAssistant = v.events
					.filter((e) => AssistantEntry.is(e))
					.map((e) => AssistantEntry.decode(e)!.model![0]!);
				expect(abortedAssistant.some((m) => m.role === "assistant" && m.stopReason === "aborted")).toBe(true);

				const c2 = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage("pending2", {
						stopReason: "deferred",
						deferred: {
							provider: deferredModel.provider,
							modelId: deferredModel.id,
							api: deferredModel.api,
							id: "def-abort-2",
							pollAfterMs: 1,
						},
					}),
				]);
				const sub2 = await evu.submit(c2, "provider aborted without run cancel");
				const rec2 = await sub2.wait();
				expect(rec2.state).toBe("unanswered");
			} finally {
				await evu.close();
			}
		}

		{
			const { models, faux, modelRef } = setupModels();
			const invalidParks: unknown[] = [
				{ decision: "park", signals: "not-an-array" },
				{ decision: "park", signals: [""] },
				{ decision: "park", signals: ["ok"], until: Number.NaN },
				{ decision: "park", signals: [] },
			];
			let idx = 0;
			const ext = defineExtension({
				name: "bad-gate-park-ext",
				toolHooks: [
					{
						beforeTool: () => invalidParks[idx++] as never,
					},
				],
				tools: [
					defineTool({
						name: "gated_tool",
						description: "gated",
						parameters: Type.Object({}),
						execute: async () => ({ output: [{ type: "text", text: "ran" }] }),
					}),
				],
			});
			const evu = await createEvu({ models, model: modelRef, durable: true, extensions: [ext] });
			try {
				const c = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall("gated_tool", {}, { id: "gp1" }),
							fauxToolCall("gated_tool", {}, { id: "gp2" }),
							fauxToolCall("gated_tool", {}, { id: "gp3" }),
							fauxToolCall("gated_tool", {}, { id: "gp4" }),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("handled bad gate parks"),
				]);
				const res = await evu.prompt(c, "test invalid gate parks");
				expect(res.text).toBe("handled bad gate parks");
				const results = res.view.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e));
				expect(results).toHaveLength(4);
				expect(results.every((r) => r.data.diagnostics?.some((d) => d.code === "invalid_park"))).toBe(true);
			} finally {
				await evu.close();
			}
		}
	});

	it("estimateViewContextTokens counts same-entry trailing messages and ConversationTranscript preserves hasNewer across older upToSeq merges", async () => {
		const { models, modelRef } = setupModels();
		const evu = await createEvu({ models, model: modelRef });
		try {
			const c = await evu.createConversation();
			for (let i = 1; i <= 10; i++) {
				await evu.events.append(c, [createUserEvent(`msg-${i}`, i)]);
			}
			const midView = await evu.view(c, { from: 5, max: 3 });
			const olderSnapshotView = await evu.view(c, { upToSeq: 4, from: 1, max: 4 });
			expect(midView.window?.hasLater).toBe(true);
			expect(olderSnapshotView.window?.hasLater).toBe(false);
			const tr = evu.transcript(c);
			tr.merge(midView);
			expect(tr.hasOlder).toBe(true);
			expect(tr.hasNewer).toBe(true);
			tr.merge(olderSnapshotView);
			expect(tr.hasOlder).toBe(false);
			expect(tr.hasNewer).toBe(true);

			const c2 = await evu.createConversation();
			const assistantWithUsage = {
				...fauxAssistantMessage("base"),
				usage: {
					input: 100,
					output: 20,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 120,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			await evu.events.append(c2, [
				{
					type: "custom.multi",
					schemaVersion: 1,
					payload: {
						data: {},
						model: [assistantWithUsage, { role: "user", content: "x".repeat(400), timestamp: 2 }],
					} as unknown as JsonValue,
				},
			]);
			const ctxView = await readModelContext(evu.events, c2);
			const est = estimateViewContextTokens(ctxView);
			expect(est).toBeGreaterThan(120);
		} finally {
			await evu.close();
		}
	});

	it("deduplicates emitted+returned tool diagnostics and indexes parameter schema terms in codemode searchTools", async () => {
		const { models, faux, modelRef } = setupModels();
		const sandbox = new InlineCodemodeSandbox({ wasm: await loadQuickJSWasm() });
		const ext = defineExtension({
			name: "p8-ext",
			tools: [
				defineTool({
					name: "emit_dup_diag",
					description: "Emits and returns the same diagnostic",
					parameters: Type.Object({}),
					execute: async (_args, api) => {
						const diag = { severity: "info" as const, code: "full_output", message: "Full output: /tmp/out.txt" };
						api.diagnostic(diag);
						return { output: [{ type: "text", text: "ok" }], diagnostics: [diag] };
					},
				}),
				defineTool({
					name: "dispatch_email",
					description: "Sends a message",
					parameters: Type.Object({
						recipientAddress: Type.String({ description: "Destination mailbox address" }),
					}),
					deferred: true,
					callers: ["codemode"],
					execute: async () => ({ output: [{ type: "text", text: "sent" }] }),
				}),
			],
		});
		const evu = await createEvu({
			models,
			model: modelRef,
			extensions: [ext, createCodemodeExtension({ sandbox })],
		});
		try {
			const c = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("emit_dup_diag", {}, { id: "d1" }),
						fauxToolCall(
							"codemode",
							{ code: 'const hits = await searchTools("recipientAddress mailbox"); return JSON.stringify(hits);' },
							{ id: "cm_param_search" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("p8 done"),
			]);
			const res = await evu.prompt(c, "run p8");
			expect(res.text).toBe("p8 done");
			const results = res.view.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e));
			const dupRes = results.find((r) => r.data.callId === "d1")!;
			expect(dupRes.data.diagnostics?.filter((d) => d.code === "full_output")).toHaveLength(1);
			const cmRes = results.find((r) => r.data.callId === "cm_param_search")!;
			expect(JSON.stringify(cmRes.model)).toContain("dispatch_email");
		} finally {
			await evu.close();
			await sandbox.close();
		}
	});

	it("Bug Pass 9: merges streamOptions across createConversation/configure, validates subagent maxDepth and workflow safe-integer version, and pins beforeRequest extraEvents replay to headSeq", async () => {
		expect(() => subagentExtension({ maxDepth: -1 })).toThrow(RangeError);
		expect(() => subagentExtension({ maxDepth: Number.NaN })).toThrow(RangeError);
		expect(() =>
			defineWorkflow({
				name: "unsafe-wf-ver",
				version: Number.MAX_SAFE_INTEGER + 1,
				input: Type.Null(),
				output: Type.Null(),
				async run() {
					return null;
				},
			}),
		).toThrow(RangeError);

		const { models, faux, modelRef } = setupModels();
		let observedCountOnReplay = 0;
		let beforeReqCalls = 0;
		const backend = memoryBackend();
		const eng1 = await createEngine(backend);
		const makeEvu = async (engine: Awaited<ReturnType<typeof createEngine>>) =>
			createEvu({
				engine,
				models,
				model: modelRef,
				config: { streamOptions: { temperature: 0.25, maxTokens: 900 } },
				extensions: [
					defineExtension({
						name: "p9-hook",
						generationHooks: [
							{
								beforeRequest({ step }) {
									beforeReqCalls++;
									if (step === 0) return { extraEvents: [createUserEvent("p9-extra", 1)] };
									return undefined;
								},
								beforeProviderRequest({ messages }) {
									observedCountOnReplay = messages.length;
									return undefined;
								},
							},
						],
						tools: [
							defineTool({
								name: "park_once",
								description: "Parks briefly",
								parameters: Type.Object({}),
								execute: async (_a, _api, call) => {
									if (call.checkpoint) return { output: [{ type: "text", text: "resumed" }] };
									return { park: { kind: "sleep", until: Date.now() + 20, checkpoint: { parked: true } } };
								},
							}),
						],
					}),
				],
			});

		const evu = await makeEvu(eng1);
		try {
			const c1 = await evu.createConversation({
				config: { model: undefined, streamOptions: { maxTokens: 400 } },
			});
			const cfg1 = await evu.getConfig(c1);
			expect(cfg1.model).toEqual(modelRef);
			expect(cfg1.streamOptions).toEqual({ temperature: 0.25, maxTokens: 400 });

			const cfg2 = await evu.configure(c1, { streamOptions: { temperature: 0.7 } });
			expect(cfg2.streamOptions).toEqual({ temperature: 0.7, maxTokens: 400 });
			const cfg3 = await evu.configure(c1, { streamOptions: null });
			expect(cfg3.streamOptions).toBeUndefined();

			const c2 = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("park_once", {}, { id: "pk1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("after park"),
			]);
			const res = await evu.prompt(c2, "trigger replay");
			expect(res.text).toBe("after park");
			expect(beforeReqCalls).toBe(2);
			expect(observedCountOnReplay).toBeGreaterThan(0);
		} finally {
			await evu.close();
			await eng1.close();
		}
	});

	it("Pass 11: journals multi-signal contention expiry for replay determinism and pins maxDeferredPolls per step", async () => {
		let clock = 1000;
		const nowFn = () => clock;
		const backend = memoryBackend();
		const eng = await createEngine(backend, { now: nowFn });
		const { models, faux, modelRef } = setupModels();

		const ext = defineExtension({
			name: "pass11-ext",
			tools: [
				defineTool({
					name: "race_multi",
					description: "parks on two signals with until",
					parameters: Type.Object({}),
					async execute(_args, _api, callCtx) {
						if (callCtx.resumeCount === 0) {
							return { park: { kind: "sleep", signals: ["sA", "sB"], until: 5000 } };
						}
						return { output: [{ type: "text", text: `resumed:${JSON.stringify(callCtx.checkpoint ?? null)}` }] };
					},
				}),
			],
		});

		const commit = backend.commitStepOutcome.bind(backend);
		let assignedToOtherStep = false;
		backend.commitStepOutcome = async (runId, leaseEpoch, entry, effects, now) => {
			if (
				!assignedToOtherStep &&
				entry.stepKey.endsWith(":park_consume:0") &&
				effects.some((e) => e.kind === "inbox.deliver")
			) {
				assignedToOtherStep = true;
				await backend.consumeSignal(runId, leaseEpoch, asStepKey("stolen"), "sA", now);
			}
			return commit(runId, leaseEpoch, entry, effects, now);
		};

		const evu = await createEvu({
			engine: eng,
			models,
			model: modelRef,
			now: nowFn,
			extensions: [ext],
		});
		try {
			const c = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("race_multi", {}, { id: "rm1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("race done"),
			]);
			const handle = await evu.submit(c, "start race");
			let activeRunId: ReturnType<typeof asRunId> | undefined;
			for (let i = 0; i < 60; i++) {
				const runs = await eng.execution.inspect();
				const r = runs.find((x) => x.streamId === c && x.state === "sleeping");
				if (r) {
					activeRunId = r.runId;
					break;
				}
				await new Promise((res) => setTimeout(res, 10));
			}
			expect(activeRunId).toBeDefined();
			clock = 2000;
			await evu.signal(activeRunId!, "sA", "stolen-val");
			await expect
				.poll(async () => (await backend.getJournal(activeRunId!)).find((j) => j.stepKey.endsWith(":park:0:1"))?.status)
				.toBe("parked");
			expect(await backend.getJournal(activeRunId!)).toContainEqual(
				expect.objectContaining({ stepKey: expect.stringMatching(/:park_expired:0$/), value: false }),
			);
			clock = 6000;
			await eng.execution.resume();
			const sub = await handle.wait();
			expect(sub.state).toBe("done");
			const runRec = await eng.execution.getRun(activeRunId!);
			expect(runRec?.state).toBe("terminal");
			expect(runRec?.outcome?.status).toBe("completed");
		} finally {
			await evu.close();
			await eng.close();
		}

		// Pin maxDeferredPolls inside step:0:prepare so mid-turn configure() cannot shrink it during replay
		let defClock = 1000;
		const defBackend = memoryBackend();
		const defEng = await createEngine(defBackend, { now: () => defClock });
		const { models: defModels, faux: defFaux, modelRef: defModelRef } = setupModels();
		let fetchCalls = 0;
		const origFetchDeferred = defModels.fetchDeferred.bind(defModels);
		defModels.fetchDeferred = async (mdl, handle, _opts) => {
			fetchCalls++;
			if (fetchCalls === 1) {
				return {
					role: "assistant",
					content: [],
					api: mdl.api,
					provider: mdl.provider,
					model: mdl.id,
					usage: {
						input: 1,
						output: 1,
						cacheRead: 0,
						cacheWrite: 0,
						totalTokens: 2,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "deferred",
					deferred: { ...handle, pollAfterMs: 100 },
					timestamp: defClock,
				};
			}
			return fauxAssistantMessage("deferred ok");
		};
		void origFetchDeferred;

		const defEvu = await createEvu({
			engine: defEng,
			models: defModels,
			model: defModelRef,
			now: () => defClock,
		});
		try {
			const c = await defEvu.createConversation({ config: { maxDeferredPolls: 5 } });
			defFaux.setResponses([
				{
					...fauxAssistantMessage(""),
					stopReason: "deferred",
					deferred: {
						provider: defModelRef.provider,
						modelId: defModelRef.modelId,
						api: "faux",
						id: "d1",
						pollAfterMs: 100,
					},
				},
			]);
			const handle = await defEvu.submit(c, "go deferred");
			for (let i = 0; i < 60; i++) {
				const runs = await defEng.execution.inspect();
				if (runs.some((x) => x.streamId === c && x.state === "sleeping")) break;
				await new Promise((res) => setTimeout(res, 10));
			}
			await defEvu.configure(c, { maxDeferredPolls: 0 });
			defClock = 1500;
			await defEng.execution.resume();
			for (let i = 0; i < 60; i++) {
				const runs = await defEng.execution.inspect();
				if (runs.some((x) => x.streamId === c && x.state === "sleeping")) break;
				await new Promise((res) => setTimeout(res, 10));
			}
			defClock = 2000;
			await defEng.execution.resume();
			const settled = await handle.wait();
			expect(settled.state).toBe("done");
			expect(fetchCalls).toBe(2);
		} finally {
			await defEvu.close();
			await defEng.close();
		}

		// Pass 12: concurrent close() calls on createEvu and createWorkflowApp share the same shutdown promise
		let engineCloseFinished = false;
		let finishEngineClose!: () => void;
		const slowEngBase = await createEngine(memoryBackend());
		const slowEng: EvuEngine = {
			...slowEngBase,
			async close() {
				await new Promise<void>((r) => {
					finishEngineClose = r;
				});
				await slowEngBase.close();
				engineCloseFinished = true;
			},
		};
		const { models: mClose, modelRef: refClose } = setupModels();
		const evuClose = await createEvu({ engine: slowEng, models: mClose, model: refClose });
		const ac1 = evuClose.close();
		const ac2 = evuClose.close();
		expect(ac2).toBe(ac1);
		finishEngineClose?.();
		await Promise.all([ac1, ac2]);
		expect(engineCloseFinished).toBe(false);
		await slowEngBase.close();

		const wfApp = await createWorkflowApp({ storage: ":memory:" });
		const wc1 = wfApp.close();
		const wc2 = wfApp.close();
		expect(wc2).toBe(wc1);
		await Promise.all([wc1, wc2]);

		// Pass 14: non-finite retry/throttle/maxDeferredPolls config values normalize safely without NaN sleep faults or JSON null corruption
		let normClock = 1000;
		const normEng = await createEngine(memoryBackend({ now: () => normClock }), { now: () => normClock });
		const { models: normModels, faux: normFaux, modelRef: normRef } = setupModels();
		let normCalls = 0;
		normFaux.setResponses([
			() => {
				normCalls++;
				return {
					...fauxAssistantMessage("rate limited"),
					stopReason: "error" as const,
					errorMessage: "429 rate limit exceeded",
				};
			},
			() => {
				normCalls++;
				return fauxAssistantMessage("recovered");
			},
			() => fauxAssistantMessage("unlimited-ok"),
		]);
		const normEvu = await createEvu({
			engine: normEng,
			models: normModels,
			model: normRef,
			now: () => normClock,
			config: {
				retryBaseMs: Number.NaN,
				maxAgentDelayMs: Number.NaN,
				livePartialThrottleMs: Number.NaN,
				maxDeferredPolls: Number.NaN,
				maxRetries: 2,
			},
		});
		try {
			const sNan = asStreamId("s-pass14-nan-defaults");
			await normEng.events.createStream(sNan);
			const hNan = await normEvu.submit(sNan, "retry with NaN delays");
			for (let i = 0; i < 40; i++) {
				const run = await normEng.execution.getRun(hNan.runId!);
				if (run?.state === "sleeping") break;
				await new Promise((r) => setTimeout(r, 10));
			}
			normClock += 1000;
			await normEng.execution.wake();
			const rNan = await hNan.wait();
			expect(rNan.state).toBe("done");
			expect(normCalls).toBe(2);
			const jNan = await normEng.inspect.getJournal(hNan.runId!);
			const prepNan = jNan.find((r) => r.stepKey === "step:0:prepare")?.value as Record<string, unknown>;
			expect(prepNan.retryBaseMs).toBe(500);
			expect(prepNan.maxAgentDelayMs).toBe(30_000);
			expect(prepNan.livePartialThrottleMs).toBe(150);
			expect(prepNan.maxDeferredPolls).toBe(120);

			const sNull = asStreamId("s-pass14-null-neg");
			await normEng.events.createStream(sNull);
			await normEvu.configure(sNull, { maxDeferredPolls: null, retryBaseMs: -5 });
			const hNull = await normEvu.submit(sNull, "unlimited polls");
			const rNull = await hNull.wait();
			expect(rNull.state).toBe("done");
			const jNull = await normEng.inspect.getJournal(hNull.runId!);
			const prepNull = jNull.find((r) => r.stepKey === "step:0:prepare")?.value as Record<string, unknown>;
			expect(prepNull.maxDeferredPolls).toBeNull();
			expect(prepNull.retryBaseMs).toBe(0);

			// configureContextCache with NaN retentionMs clears cached entries
			configureContextCache(normEng.events, { retentionMs: 60_000 });
			await readModelContext(normEng.events, sNan);
			configureContextCache(normEng.events, { retentionMs: Number.NaN });
			const afterNan = await readModelContext(normEng.events, sNan);
			expect(afterNan.entries.length).toBeGreaterThan(0);
		} finally {
			await normEvu.close();
			await normEng.close();
		}
	});

	it("replays pre-428adb4 multi-signal contention journals (looped, broke-out, and frontier) without divergence", async () => {
		const legDir = await makeTempDir("evu-leg-park-");
		for (const scenario of ["looped", "broke_out", "frontier"] as const) {
			let legClock = 1000;
			const legDbPath = `${legDir}/leg-${scenario}.sqlite`;
			const legBackend1 = await openNodeSqliteJournalBackend(legDbPath, { now: () => legClock });
			const legEng1 = await createEngine(legBackend1, { now: () => legClock });
			const { models: legModels, faux: legFaux, modelRef: legRef } = setupModels();
			const commit = legBackend1.commitStepOutcome.bind(legBackend1);
			let assignedToOtherStep = false;
			legBackend1.commitStepOutcome = async (runId, leaseEpoch, entry, effects, now) => {
				if (
					!assignedToOtherStep &&
					entry.stepKey.endsWith(":park_consume:0") &&
					effects.some((e) => e.kind === "inbox.deliver")
				) {
					assignedToOtherStep = true;
					await legBackend1.consumeSignal(runId, leaseEpoch, asStepKey("stolen"), "sA", now);
					if (scenario === "broke_out") legClock = 6000;
				}
				return commit(runId, leaseEpoch, entry, effects, now);
			};
			const legExt = defineExtension({
				name: `leg-multi-${scenario}`,
				tools: [
					defineTool({
						name: "leg_multi",
						description: "Parks on sA/sB",
						parameters: Type.Object({}),
						async execute(_args, _api, callCtx) {
							if (callCtx.resumeCount === 0) {
								return { park: { kind: "sleep", signals: ["sA", "sB"], until: 5000 } };
							}
							const cp = (callCtx.checkpoint ?? {}) as { readonly signalName?: string; readonly signalValue?: string };
							return {
								output: [
									{
										type: "text",
										text: `resumed:${callCtx.resumeCount}:sig=${cp.signalName ?? "NONE"}:${cp.signalValue ?? "NONE"}`,
									},
								],
							};
						},
					}),
				],
			});
			const legEvu1 = await createEvu({
				engine: legEng1,
				models: legModels,
				model: legRef,
				now: () => legClock,
				extensions: [legExt],
			});
			let targetRunId: ReturnType<typeof asRunId> | undefined;
			let targetConv!: ReturnType<typeof asStreamId>;
			try {
				targetConv = await legEvu1.createConversation();
				legFaux.setResponses([
					fauxAssistantMessage([fauxToolCall("leg_multi", {}, { id: "lm1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("legacy done"),
				]);
				await legEvu1.submit(targetConv, "start");
				for (let i = 0; i < 60; i++) {
					const runs = await legEng1.execution.inspect();
					const r = runs.find((x) => x.streamId === targetConv && x.state === "sleeping");
					if (r) {
						targetRunId = r.runId;
						break;
					}
					await new Promise((res) => setTimeout(res, 10));
				}
				expect(targetRunId).toBeDefined();
				legClock = 2000;
				await legEvu1.signal(targetRunId!, "sA", "stolen");
				await expect
					.poll(async () => {
						const journal = await legBackend1.getJournal(targetRunId!);
						return scenario === "broke_out"
							? journal.some((x) => x.stepKey === "step:1:prepare")
							: journal.some((x) => x.stepKey.endsWith(":park:0:1") && x.status === "parked");
					})
					.toBe(true);
				expect(await legBackend1.getJournal(targetRunId!)).toContainEqual(
					expect.objectContaining({
						stepKey: expect.stringMatching(/:park_expired:0$/),
						value: scenario === "broke_out",
					}),
				);
			} finally {
				await legEvu1.close();
				await legEng1.close();
			}

			// Strip :park_expired:0 (and for frontier, also strip :park:0:1 so :park_consume:0 is the exact journal frontier)
			const legBackend2 = await openNodeSqliteJournalBackend(legDbPath, { now: () => legClock });
			await legBackend2.db.run(
				`DELETE FROM ark_journal WHERE run_id = ? AND step_key LIKE '%:park\\_expired:%' ESCAPE '\\'`,
				targetRunId!,
			);
			if (scenario === "frontier") {
				await legBackend2.db.run(
					`DELETE FROM ark_journal WHERE run_id = ? AND step_key LIKE '%:park:0:1'`,
					targetRunId!,
				);
			}
			const remaining = await legBackend2.db.all<{ step_key: string; scope: string; ordinal_in_scope: number }>(
				`SELECT step_key, scope, ordinal_in_scope FROM ark_journal WHERE run_id = ? ORDER BY ordinal_in_scope ASC`,
				targetRunId!,
			);
			const nextOrdByScope = new Map<string, number>();
			for (const row of remaining) {
				const ord = nextOrdByScope.get(row.scope) ?? 0;
				nextOrdByScope.set(row.scope, ord + 1);
				await legBackend2.db.run(
					`UPDATE ark_journal SET ordinal_in_scope = ? WHERE run_id = ? AND step_key = ?`,
					ord,
					targetRunId!,
					row.step_key,
				);
			}
			const runRow = (await legBackend2.db.get<{ patches_json: string }>(
				`SELECT patches_json FROM ark_runs WHERE run_id = ?`,
				targetRunId!,
			))!;
			const strippedPatches = (JSON.parse(runRow.patches_json) as string[]).filter(
				(p) => !p.startsWith("ark:tool:park_expired:"),
			);
			await legBackend2.db.run(
				`UPDATE ark_runs SET state = ?, outcome_json = NULL, patches_json = ? WHERE run_id = ?`,
				scenario === "looped" ? "sleeping" : "pending",
				JSON.stringify(strippedPatches),
				targetRunId!,
			);

			// For looped, deliver sB before reopening at t=6000 (> until=5000): proves replay reaches :park:0:1 and preserves sB instead of breaking out on :park_expired:0
			if (scenario === "looped") {
				await legBackend2.deliverSignal(targetRunId!, "sB", asRequestId("leg-sb-1"), "approved", 3000);
			}
			// For frontier, resume at t=2500 (< 5000): patched() must return true at frontier, journal park_expired=false, and re-park on :park:0:1 instead of breaking out early
			legClock = scenario === "looped" ? 6000 : scenario === "frontier" ? 2500 : 1000;
			const legEng2 = await createEngine(legBackend2, { now: () => legClock });
			const legEvu2 = await createEvu({
				engine: legEng2,
				models: legModels,
				model: legRef,
				now: () => legClock,
				extensions: [legExt],
			});
			try {
				if (scenario === "broke_out") {
					legFaux.setResponses([fauxAssistantMessage("legacy done")]);
				}
				await legEng2.execution.resume();
				if (scenario === "frontier") {
					for (let i = 0; i < 60; i++) {
						const j = await legBackend2.getJournal(targetRunId!);
						if (j.some((x) => x.stepKey.endsWith(":park:0:1") && x.status === "parked")) break;
						await new Promise((res) => setTimeout(res, 10));
					}
					const frontierJournal = await legBackend2.getJournal(targetRunId!);
					expect(frontierJournal.some((x) => x.stepKey.endsWith(":park_expired:0") && x.value === false)).toBe(true);
					expect(frontierJournal.some((x) => x.stepKey.endsWith(":park:0:1") && x.status === "parked")).toBe(true);
					legClock = 6000;
					await legEvu2.signal(targetRunId!, "sB", "final");
				}
				const outcome = await legEng2.execution.waitForRun(targetRunId!);
				expect(outcome.status).toBe("completed");
				const finalJournal = await legBackend2.getJournal(targetRunId!);
				if (scenario === "looped") {
					expect(finalJournal.some((x) => x.stepKey.endsWith(":park:0:1"))).toBe(true);
					expect(finalJournal.some((x) => x.stepKey.endsWith(":park_expired:0"))).toBe(false);
				} else if (scenario === "broke_out") {
					expect(finalJournal.some((x) => x.stepKey.endsWith(":park:0:1"))).toBe(false);
					expect(finalJournal.some((x) => x.stepKey.endsWith(":park_expired:0"))).toBe(false);
				}
				const view = await legEvu2.view(targetConv);
				const toolRes = view.events.filter((e) => ToolResultEntry.is(e)).map((e) => ToolResultEntry.decode(e));
				const trMsg = toolRes[0]?.model?.[0];
				const trText =
					trMsg && "content" in trMsg && Array.isArray(trMsg.content)
						? trMsg.content
								.filter((b): b is { type: "text"; text: string } => b.type === "text")
								.map((b) => b.text)
								.join("")
						: "";
				expect(trText).toBe(
					scenario === "looped"
						? "resumed:1:sig=sB:approved"
						: scenario === "frontier"
							? "resumed:1:sig=sB:final"
							: "resumed:1:sig=NONE:NONE",
				);
				const assistantTexts = view.messages
					.filter((m) => m.role === "assistant")
					.flatMap((m) =>
						m.content.filter((b): b is { type: "text"; text: string } => b.type === "text").map((b) => b.text),
					);
				expect(assistantTexts).toContain("legacy done");
			} finally {
				await legEvu2.close();
				await legEng2.close();
			}
		}
	});
});
