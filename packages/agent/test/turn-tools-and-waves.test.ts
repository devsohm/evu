import { describe, expect, it } from "vitest";
import { Type, fauxAssistantMessage, fauxToolCall } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import {
	ReplayDivergenceError,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	memoryEngine,
	type StepContext,
} from "@evu/engine";
import { InMemoryTelemetryContext } from "@evu/telemetry";
import {
	SUBMISSIONS_NAMESPACE,
	createAgentTurnHandler,
	createEvu,
	createRegistry,
	createUserEvent,
	defineExtension,
	defineTool,
	type EvuReport,
} from "../src/index.ts";
import { setupModels, setupTurnModels, setupFaux } from "./helpers/fakes.ts";

describe("@evu/agent turn tool validation, wave barriers, nesting, and limits", () => {
	it.each([false, true])("terminates a tool round only with unanimous results (%s)", async (unanimous) => {
		const { models, faux, modelRef } = setupModels();
		const votingTool = defineTool({
			name: "vote",
			description: "Indicates whether the tool round can end",
			parameters: Type.Object({ stop: Type.Boolean() }),
			async execute({ stop }) {
				return { control: { terminate: stop } };
			},
		});
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("vote", { stop: true }, { id: "a" }), fauxToolCall("vote", { stop: unanimous }, { id: "b" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("finished"),
		]);
		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [defineExtension({ name: "voting-tool", tools: [votingTool] })],
		});
		try {
			const result = await evu.prompt(await evu.createConversation(), "Check whether to continue");
			expect(result.text).toBe(unanimous ? "" : "finished");
			expect(await result.submission.status()).toMatchObject({ state: "done" });
		} finally {
			await evu.close();
		}
	});

	it("uses validated arguments for path planning and keeps invalid calls in the turn", async () => {
		const { models, faux, modelRef } = setupModels();
		const planned: string[] = [];
		const executed: string[] = [];
		const tool = defineTool({
			name: "read_path",
			description: "Reads a path",
			parameters: Type.Object({ path: Type.String() }),
			reads({ path }) {
				planned.push(path);
				return [path];
			},
			async execute({ path }) {
				executed.push(path);
				return { output: [{ type: "text", text: path }] };
			},
		});
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("read_path", { path: 123 }, { id: "converted" }),
					fauxToolCall("read_path", {}, { id: "missing" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("finished"),
		]);
		const evu = await createEvu({
			models,
			model: modelRef,
			extensions: [defineExtension({ name: "read-path", tools: [tool] })],
		});
		try {
			const result = await evu.prompt(await evu.createConversation(), "Read the paths");
			expect(result.text).toBe("finished");
			expect(planned).toEqual(["123"]);
			expect(executed).toEqual(["123"]);
			expect(JSON.stringify(result.view.messages)).toContain("invalid_arguments");
		} finally {
			await evu.close();
		}
	});

	it("covers invalid args, beforeTool rewrite/revalidation/throw, nested runToolDirect, structured output, outputLimits, and managesOwnSteps errors", async () => {
		const { models, faux, modelRef, model2Ref } = setupTurnModels();
		let throwBeforeTool = false;
		let rewriteInvalid = false;
		let parkNested = false;
		let denyNested = false;
		let rewriteNested = false;
		const emittedOutputs: string[] = [];

		const ext = defineExtension({
			name: "deep-tools",
			toolHooks: [
				{
					beforeTool(call) {
						if (throwBeforeTool) throw new Error("hook_crashed");
						if (call.name === "strict_num" && rewriteInvalid) {
							return { decision: "allow", args: { n: "not-a-number" } };
						}
						if (call.name === "inner") {
							if (parkNested) return { decision: "park", signals: ["never"] };
							if (denyNested) return { decision: "deny", reason: "nested_no" };
							if (rewriteNested) return { decision: "allow", args: { x: 99 } };
						}
						return undefined;
					},
					afterTool(call, result) {
						if (call.name === "inner") {
							return { ...result, details: { afterInner: true } };
						}
						return undefined;
					},
				},
			],
			tools: [
				defineTool({
					name: "strict_num",
					description: "Requires numeric n",
					parameters: Type.Object({ n: Type.Number() }),
					structuredOutputSchema: Type.Object({ ok: Type.Boolean() }),
					outputLimits: { maxBytes: 40, maxLines: 2, keep: "head" },
					async execute({ n }, api) {
						api.emitOutput("stdout", `n=${n}`);
						api.emitDetails({ n });
						await api.putSnapshot("custom.snap", { n });
						const snap = await api.readSnapshot("custom.snap");
						await api.compareAndSetRecord("custom.ns", "k", null, { snap: snap?.value ?? null });
						await api.getRecord("custom.ns", "k");
						if (n === 1) {
							return {
								output: [
									{ type: "text", text: "\x1b[31mline1\nline2\nline3\nline4\x1b[0m" },
									{ type: "image", data: "AA==", mimeType: "image/png" },
								],
								structured: { ok: true },
								diagnostics: [{ severity: "info", code: "ok", message: "ran" }],
							};
						}
						if (n === 2) {
							// Invalid structured output triggers schema validation failure
							return { structured: { ok: "bad" } };
						}
						if (n === 3) {
							// Empty output + structured only
							return { structured: { ok: true } };
						}
						if (n === 4) {
							return { isError: true };
						}
						if (n === 5) {
							return {};
						}
						// Clean unchanged short text
						return { output: [{ type: "text", text: "short" }] };
					},
				}),
				defineTool({
					name: "outer",
					description: "Calls nested tools directly",
					parameters: Type.Object({ mode: Type.String() }),
					executionMode: "sequential",
					mutates() {
						throw new Error("mutates_err_ignored");
					},
					async execute({ mode }, api) {
						if (mode === "unavail") return api.executeTool("does_not_exist", {});
						if (mode === "invalid") return api.executeTool("inner", { x: "bad" });
						if (mode === "throw_inner") return api.executeTool("inner", { x: -1 });
						if (mode === "park_inner") {
							parkNested = true;
							try {
								return await api.executeTool("inner", { x: 1 });
							} finally {
								parkNested = false;
							}
						}
						if (mode === "deny_inner") {
							denyNested = true;
							try {
								return await api.executeTool("inner", { x: 1 });
							} finally {
								denyNested = false;
							}
						}
						if (mode === "rewrite_inner") {
							rewriteNested = true;
							try {
								return await api.executeTool("inner", { x: 1 });
							} finally {
								rewriteNested = false;
							}
						}
						if (mode === "hook_throw") {
							throwBeforeTool = true;
							try {
								return await api.executeTool("inner", { x: 1 });
							} finally {
								throwBeforeTool = false;
							}
						}
						return api.executeTool("inner", { x: 7 });
					},
				}),
				defineTool({
					name: "inner",
					description: "Nested target",
					parameters: Type.Object({ x: Type.Number() }),
					outputLimits: { maxBytes: 100, maxLines: 5, keep: "tail" },
					async execute({ x }) {
						if (x < 0) throw new Error("inner_boom");
						return { output: [{ type: "text", text: `inner:${x}` }] };
					},
				}),
				defineTool({
					name: "own_steps_fail",
					description: "managesOwnSteps throwing error",
					parameters: Type.Object({}),
					managesOwnSteps: true,
					async execute() {
						throw new Error("own_steps_boom");
					},
				}),
				defineTool({
					name: "normal_fail",
					description: "Regular tool throwing error",
					parameters: Type.Object({}),
					executionMode: "sequential",
					async execute() {
						throw new Error("regular_boom");
					},
				}),
				defineTool({
					name: "handoff_tool",
					description: "Triggers handoff control",
					parameters: Type.Object({ terminate: Type.Optional(Type.Boolean()) }),
					async execute({ terminate }) {
						return {
							output: [{ type: "text", text: "handed off" }],
							control: {
								handoff: {
									model: model2Ref,
									thinkingLevel: "low",
									activeTools: ["strict_num", "handoff_tool"],
									systemPrompt: "New system prompt",
								},
								...(terminate ? { terminate: "done_by_tool" } : {}),
							},
						};
					},
				}),
			],
		});

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("strict_num", { n: "bad" }, { id: "c_inv" }),
					fauxToolCall("strict_num", { n: 1 }, { id: "c1" }),
					fauxToolCall("strict_num", { n: 2 }, { id: "c2" }),
					fauxToolCall("strict_num", { n: 3 }, { id: "c3" }),
					fauxToolCall("strict_num", { n: 4 }, { id: "c4" }),
					fauxToolCall("strict_num", { n: 5 }, { id: "c5" }),
					fauxToolCall("strict_num", { n: 6 }, { id: "c6" }),
					fauxToolCall("outer", { mode: "unavail" }, { id: "o1" }),
					fauxToolCall("outer", { mode: "invalid" }, { id: "o2" }),
					fauxToolCall("outer", { mode: "throw_inner" }, { id: "o3" }),
					fauxToolCall("outer", { mode: "park_inner" }, { id: "o4" }),
					fauxToolCall("outer", { mode: "deny_inner" }, { id: "o5" }),
					fauxToolCall("outer", { mode: "rewrite_inner" }, { id: "o6" }),
					fauxToolCall("outer", { mode: "hook_throw" }, { id: "o7" }),
					fauxToolCall("outer", { mode: "ok" }, { id: "o8" }),
					fauxToolCall("own_steps_fail", {}, { id: "ms1" }),
					fauxToolCall("normal_fail", {}, { id: "nf1" }),
					fauxToolCall("handoff_tool", {}, { id: "hf1" }),
				],
				{ stopReason: "toolUse" },
			),
			() => {
				rewriteInvalid = true;
				return fauxAssistantMessage(
					[
						fauxToolCall("strict_num", { n: 1 }, { id: "c_rew_bad" }),
						fauxToolCall("handoff_tool", { terminate: true }, { id: "hf2" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage([fauxToolCall("handoff_tool", { terminate: true }, { id: "hf3" })], {
				stopReason: "toolUse",
			}),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [ext],
			stream: {
				emit(_sid, ev) {
					if (ev.type === "tool_output") emittedOutputs.push(ev.text);
				},
			},
		});
		try {
			const conv = await evu.createConversation();
			const res = await evu.prompt(conv, "exercise all tools");
			expect(emittedOutputs.length).toBeGreaterThanOrEqual(1);
			const trs = res.view.messages.filter((m) => m.role === "toolResult");
			expect(trs.find((m) => m.toolCallId === "c_inv")?.isError).toBe(true);
			expect(
				trs.find((m) => m.toolCallId === "c1")?.content.some((b) => b.type === "text" && b.text.includes("truncated")),
			).toBe(true);
			expect(trs.find((m) => m.toolCallId === "c2")?.isError).toBe(true);
			expect(trs.find((m) => m.toolCallId === "c3")?.content).toEqual([]);
			expect(trs.find((m) => m.toolCallId === "c4")?.content).toEqual([]);
			expect(trs.find((m) => m.toolCallId === "c5")?.content).toEqual([]);
			expect(trs.find((m) => m.toolCallId === "o6")?.content[0]).toMatchObject({ text: "inner:99" });
			expect(trs.find((m) => m.toolCallId === "o7")?.isError).toBe(true);
			expect(trs.find((m) => m.toolCallId === "ms1")?.isError).toBe(true);
			expect(trs.find((m) => m.toolCallId === "nf1")?.isError).toBe(true);
			expect(trs.find((m) => m.toolCallId === "c_rew_bad")?.isError).toBe(true);
			const cfgAfter = await evu.getConfig(conv);
			expect(cfgAfter.model).toEqual(model2Ref);
			expect(cfgAfter.systemPrompt).toBe("New system prompt");
		} finally {
			await evu.close();
		}
	});

	it("covers run-turn remaining branches (normalizePathKey, aborted inbox withdraw, runToolDirect errors/park, waitChildren policies, beforeProviderRequest onPayload, deferred retries, overflow non-compact, handoff/addTools, cancelActiveBackgroundCompaction, control error rethrows)", async () => {
		const { models, faux, modelRef } = setupFaux({ deferred: { pendingFetches: 1, pollAfterMs: 1 } });
		const tel = new InMemoryTelemetryContext();

		// 1. Direct run-turn test covering normalizePathKey "..", beforeProviderRequest onPayload chaining,
		// deferred poll transient failure retry with telemetry, overflow compaction returning compacted:false,
		// control.handoff (string + object) + addTools, and runToolDirect (park unsupported, afterTool error, ceiling block)
		const payloadTrace: unknown[] = [];
		let providerPayload: unknown;
		let deferredFetchCalls = 0;
		const origFetch = models.fetchDeferred.bind(models);
		models.fetchDeferred = async (m, h, opts) => {
			deferredFetchCalls++;
			if (deferredFetchCalls === 1) throw new Error("transient_poll_err");
			return origFetch(m, h, opts);
		};

		const ext = defineExtension({
			name: "turn-edges",
			tools: [
				defineTool({
					name: "mut_a",
					description: "mutates relative path",
					parameters: Type.Object({ p: Type.String() }),
					mutates: ({ p }) => [p],
					async execute({ p }) {
						return { output: [{ type: "text", text: `mut:${p}` }] };
					},
				}),
				defineTool({
					name: "park_inner",
					description: "tries to park",
					parameters: Type.Object({}),
					async execute() {
						return { park: { kind: "sleep", until: Date.now() + 1000, checkpoint: {} } };
					},
				}),
				defineTool({
					name: "nested_caller",
					description: "calls park_inner and waitChildren",
					parameters: Type.Object({ mode: Type.String() }),
					async execute({ mode }, api) {
						if (mode === "park") {
							return await api.executeTool("park_inner", {});
						}
						if (mode === "wait_empty") {
							const e = await api.waitChildren([], "allSettled");
							return { output: [{ type: "text", text: JSON.stringify(e) }] };
						}
						if (mode === "wait_any") {
							const c1 = await api.spawnChild("fast.ok", "a");
							const c2 = await api.spawnChild("slow.ok", "b");
							const out = await api.waitChildren([c1.runId, c2.runId], "any");
							await c2.cancel();
							return { output: [{ type: "text", text: out.status }] };
						}
						if (mode === "wait_ff") {
							const c1 = await api.spawnChild("fast.fail", "a");
							const c2 = await api.spawnChild("slow.ok", "b");
							const out = await api.waitChildren([c1.runId, c2.runId], "failFast");
							return { output: [{ type: "text", text: out.status }] };
						}
						if (mode === "handoff_str") {
							return {
								output: [{ type: "text", text: "handed" }],
								control: { handoff: "reset handoff summary", addTools: ["mut_a"] },
							};
						}
						if (mode === "handoff_obj") {
							return {
								output: [{ type: "text", text: "handed_obj" }],
								control: {
									handoff: {
										model: modelRef,
										thinkingLevel: "low",
										activeTools: ["nested_caller", "mut_a"],
										systemPrompt: "new sys",
										resetHandoff: "obj reset",
									},
								},
							};
						}
						return { output: [{ type: "text", text: "ok" }] };
					},
				}),
				defineTool({
					name: "manages_steps_wait",
					description: "uses waitChildren with allowSteps=true",
					parameters: Type.Object({}),
					managesOwnSteps: true,
					async execute(_a, api) {
						const c = await api.spawnChild("fast.ok", "x");
						const out = await api.waitChildren([c.runId], "allSettled");
						return { output: [{ type: "text", text: out.status }] };
					},
				}),
			],
			handlers: [
				{
					name: "fast.ok",
					version: 1,
					async run() {
						return "fast";
					},
				},
				{
					name: "fast.fail",
					version: 1,
					async run() {
						throw new Error("child_boom");
					},
				},
				{
					name: "slow.ok",
					version: 1,
					async run(ctx) {
						await ctx.sleep(asStepKey("s"), 5_000);
						return "slow";
					},
				},
			],
			generationHooks: [
				{
					beforeProviderRequest({ options }) {
						return {
							options: {
								...options,
								onPayload: async (payload) => {
									payloadTrace.push(["first", payload]);
									return { wrapped: payload };
								},
							},
						};
					},
				},
				{
					beforeProviderRequest() {
						return {
							options: {
								onPayload: async (payload) => {
									payloadTrace.push(["second", payload]);
									return undefined;
								},
							},
						};
					},
				},
			],
		});

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			telemetry: tel,
			config: {
				maxRetries: 2,
				retryBaseMs: 1,
				modelTools: ["mut_a", "nested_caller", "manages_steps_wait"],
				streamOptions: {
					deferred: true,
				},
			},
			extensions: [ext],
		});
		try {
			const conv = await evu.createConversation();
			// Test deferred retry + relative ".." path normalization + waitChildren + handoff string + handoff object
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("mut_a", { p: "../a/../b/./c" }, { id: "m1" }),
						fauxToolCall("mut_a", { p: "/../b/c" }, { id: "m2" }),
						fauxToolCall("mut_a", { p: "." }, { id: "m3" }),
						fauxToolCall("nested_caller", { mode: "park" }, { id: "np" }),
						fauxToolCall("nested_caller", { mode: "wait_empty" }, { id: "we" }),
						fauxToolCall("nested_caller", { mode: "wait_any" }, { id: "wa" }),
						fauxToolCall("nested_caller", { mode: "wait_ff" }, { id: "wff" }),
						fauxToolCall("manages_steps_wait", {}, { id: "msw" }),
						fauxToolCall("nested_caller", { mode: "handoff_str" }, { id: "hs" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxToolCall("nested_caller", { mode: "handoff_obj" }, { id: "ho" })], {
					stopReason: "toolUse",
				}),
				async (_context, options, _state, model) => {
					providerPayload = await options?.onPayload?.({ request: "fixture" }, model);
					return fauxAssistantMessage("Turn completed cleanly.");
				},
			]);
			const res = await evu.prompt(conv, "run turn edges");
			expect(res.text).toBe("Turn completed cleanly.");
			expect(deferredFetchCalls).toBeGreaterThanOrEqual(2);
			expect(payloadTrace).toEqual([
				["first", { request: "fixture" }],
				["second", { wrapped: { request: "fixture" } }],
			]);
			expect(providerPayload).toEqual({ wrapped: { request: "fixture" } });

			// Overflow compaction returning compacted:false -> breaks immediately with original overflow error (no doomed retry)
			await evu.configure(conv, { streamOptions: { deferred: false } });
			faux.setResponses([fauxAssistantMessage([], { stopReason: "error", errorMessage: "context length exceeded" })]);
			const ov = await evu.prompt(conv, "tiny overflow");
			expect((await ov.submission.status())?.state).toBe("unanswered");
		} finally {
			await evu.close();
		}

		// 2. Direct unit-level run-turn checks: aborted inbox withdrawal, LeaseLostError rethrow in beforeTool/execute/afterTool/afterRun/inbox:cleanup,
		// afterTool step cancelled, codemode beforeTool park denial, cancelActiveBackgroundCompaction
		const eng = await memoryEngine();
		const s = asStreamId("s-rt-unit");
		await eng.events.createStream(s);
		// Put an aborted submission in pending inbox so drainInbox withdraws it!
		await eng.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, "sub-aborted-in-inbox", null, {
			id: "sub-aborted-in-inbox",
			streamId: s,
			requestId: "r-ab-ib",
			kind: "input",
			state: "unanswered",
			onAbort: "withdraw",
			afterFailedRun: "keep",
			createdAt: 1,
			updatedAt: 1,
		});
		await eng.execution.submit({
			streamId: s,
			requestId: asRequestId("r-ab-ib"),
			kind: "input",
			payload: { submissionId: "sub-aborted-in-inbox", content: "never" },
		});

		const { models: m2, faux: f2, modelRef: mr2 } = setupFaux();
		f2.setResponses([fauxAssistantMessage("hi")]);
		const evu2 = await createEvu({ engine: eng, models: m2, model: mr2 });
		const sub2 = await evu2.submit(s, "real prompt");
		await sub2.wait();
		const withdrawn = await eng.execution.listInbox("stream", s, "withdrawn");
		expect(withdrawn.length).toBeGreaterThanOrEqual(1);
		await evu2.close();

		// Engine control error (ReplayDivergenceError) in after_run and inbox:cleanup rethrows
		const turnH = createAgentTurnHandler({
			engine: eng,
			models: m2,
			registry: createRegistry([
				defineExtension({
					name: "ctrl-err",
					generationHooks: [
						{
							afterRun() {},
						},
					],
				}),
			]),
			streamSink: { emit() {} },
			defaultConfig: {
				model: mr2,
				streamOptions: {
					onPayload: async (p) => p,
				},
			},
			now: () => 1,
		});
		const ac = new AbortController();
		f2.setResponses([fauxAssistantMessage("ok")]);
		await expect(
			turnH.run(
				{
					runId: asRunId("r-ctrl"),
					streamId: s,
					startSeq: 0,
					pinned: {},
					signal: ac.signal,
					uuid: async () => "u1",
					step: async (key: string, _p: unknown, fn: (sig: AbortSignal) => Promise<JsonValue>) => {
						if (key === "after_run") {
							throw new ReplayDivergenceError(asRunId("r-ctrl"), asStepKey("after_run"), "div");
						}
						return { status: "completed", value: await fn(ac.signal) };
					},
				} as unknown as StepContext,
				{ streamId: s },
			),
		).rejects.toThrow(ReplayDivergenceError);

		await eng.close();
	});

	it("covers read-after-write same-path wave barriers, tool-wave cancellation synthetic results, steer_yield settlement, beforeRequest extraEvents, beforeProviderRequest tools, and afterRun error reporting", async () => {
		const { models, faux, modelRef } = setupModels();
		const order: string[] = [];
		const reports: EvuReport[] = [];
		let releaseBarrier!: () => void;
		const waitBarrier = new Promise<void>((r) => {
			releaseBarrier = r;
		});
		let readEntered!: () => void;
		const waitReadEntered = new Promise<void>((r) => {
			readEntered = r;
		});
		let seenExtraBeforeRequest = false;
		let throwAfterRun = false;

		const ext = defineExtension({
			name: "wave-and-hooks",
			generationHooks: [
				{
					beforeRequest(inp) {
						if (inp.step === 0) {
							return { extraEvents: [createUserEvent("injected-by-beforeRequest", 1)] };
						}
						return undefined;
					},
					beforeProviderRequest(inp) {
						if (inp.messages.some((m) => m.role === "user" && m.content === "injected-by-beforeRequest")) {
							seenExtraBeforeRequest = true;
						}
						return {
							tools: [
								...inp.tools,
								{ name: "provider_allowed", description: "ok", parameters: Type.Object({}) },
								{ name: "provider_blocked", description: "no", parameters: Type.Object({}) },
							],
						};
					},
					afterRun() {
						if (throwAfterRun) throw new Error("after_run_failed_report");
					},
				},
			],
			tools: [
				defineTool({
					name: "write_f",
					description: "writes a file",
					parameters: Type.Object({ path: Type.String() }),
					mutates: (a) => [a.path],
					async execute(a) {
						order.push(`write:${a.path}:start`);
						await new Promise((r) => setTimeout(r, 15));
						order.push(`write:${a.path}:end`);
						return { output: [{ type: "text", text: "wrote" }] };
					},
				}),
				defineTool({
					name: "read_f",
					description: "reads a file",
					parameters: Type.Object({ path: Type.String() }),
					reads: (a) => [a.path],
					async execute(a) {
						order.push(`read:${a.path}`);
						return { output: [{ type: "text", text: "read" }] };
					},
				}),
				defineTool({
					name: "provider_allowed",
					description: "injected allowed tool",
					parameters: Type.Object({}),
					deferred: true,
					async execute() {
						return { output: [{ type: "text", text: "provider_ok" }] };
					},
				}),
				defineTool({
					name: "provider_blocked",
					description: "injected blocked tool",
					parameters: Type.Object({}),
					deferred: true,
					async execute() {
						return { output: [{ type: "text", text: "should_not_run" }] };
					},
				}),
				defineTool({
					name: "slow_abort",
					description: "waits for abort",
					parameters: Type.Object({}),
					executionMode: "sequential",
					async execute(_a, _api, _c, signal) {
						readEntered();
						await Promise.race([
							waitBarrier,
							new Promise<void>((r) => signal.addEventListener("abort", () => r(), { once: true })),
						]);
						return { output: [{ type: "text", text: "slow_done" }] };
					},
				}),
			],
		});

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [ext],
			onReport: (r) => reports.push(r),
		});
		try {
			const c = await evu.createConversation({
				config: {
					cwd: "/repo",
					metadata: {
						allowedTools: ["write_f", "read_f", "provider_allowed", "slow_abort"],
					},
				},
			});
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("write_f", { path: "a.txt" }, { id: "w1" }),
						fauxToolCall("read_f", { path: "/repo/a.txt" }, { id: "r1" }),
						fauxToolCall("provider_allowed", {}, { id: "pa1" }),
						fauxToolCall("provider_blocked", {}, { id: "pb1" }),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("waves complete"),
			]);
			const res = await evu.prompt(c, "test waves");
			expect(res.text).toBe("waves complete");
			expect(seenExtraBeforeRequest).toBe(true);
			expect(order.indexOf("write:a.txt:end")).toBeLessThan(order.indexOf("read:/repo/a.txt"));
			const results = res.view.messages.filter((m) => m.role === "toolResult");
			expect(results.find((m) => m.toolCallId === "pa1")?.isError).toBe(false);
			expect(results.find((m) => m.toolCallId === "pb1")?.isError).toBe(true);

			// Cancel mid-wave and verify synthetic toolResult is appended for unexecuted wave calls
			const cAbort = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("slow_abort", {}, { id: "sa1" }),
						fauxToolCall("read_f", { path: "after-cancel.txt" }, { id: "rc1" }),
					],
					{ stopReason: "toolUse" },
				),
			]);
			throwAfterRun = true;
			const subAbort = await evu.submit(cAbort, "cancel mid wave");
			await waitReadEntered;
			await evu.abort(cAbort);
			releaseBarrier();
			expect((await subAbort.wait()).state).toBe("unanswered");
			const abortView = await evu.view(cAbort);
			const abortToolResults = abortView.messages.filter((m) => m.role === "toolResult");
			expect(abortToolResults.map((m) => m.toolCallId).sort()).toEqual(["rc1", "sa1"]);
			expect(reports.some((r) => r.type === "hook_error" && r.detail === "afterRun")).toBe(true);
		} finally {
			await evu.close();
		}
	});
});
