import { describe, expect, it } from "vitest";
import { Type, fauxAssistantMessage, fauxToolCall } from "@evu/ai";
import type { CodemodeHostCall, CodemodeResult, CodemodeRun, CodemodeSandboxBase } from "@evu/codemode";
import { asRunId, asStreamId, memoryEngine, memoryStore } from "@evu/engine";
import { toBase64, type ImageProcessor } from "@evu/images/fit";
import { createNodePhotonImages } from "@evu/images/node";
import { PhotonImage } from "@silvia-odwyer/photon/photon_rs.js";
import {
	createEvu,
	createRegistry,
	createUserEvent,
	defineExtension,
	defineTool,
	fitImagesExtension,
	section,
	subagentExtension,
	toolSearchExtension,
} from "../src/index.ts";
import { createCodemodeExtension } from "../src/integrations/codemode.ts";
import { setupModels, setupImageModels } from "./helpers/fakes.ts";

describe("@evu/agent built-in extensions (tool_search, fitImages, subagent)", () => {
	it("handles cyclic schemas, activeTools isolation, explicit deferredTools, invalid query/limit, and no-match", async () => {
		const { models, faux, modelRef } = setupImageModels();
		const cyclicSchema: Record<string, unknown> = {
			type: "object",
			description: "root desc",
			$defs: {
				node: { type: "object", description: "recursive node", properties: { next: { $ref: "#/$defs/node" } } },
			},
			properties: {
				tree: { $ref: "#/$defs/node" },
				items: { type: "array", items: { type: "string", description: "item desc" } },
				union: { anyOf: [{ type: "string", description: "union desc" }] },
			},
		};

		const ext = defineExtension({
			name: "ext-tools",
			tools: [
				defineTool({
					name: "secret_admin",
					description: "Non-deferred admin tool excluded by activeTools",
					parameters: Type.Object({}),
					deferred: false,
					async execute() {
						return { output: [{ type: "text", text: "admin" }] };
					},
				}),
				defineTool({
					name: "cyclic_tool",
					description: "Searches recursive node tree\nSecond line",
					parameters: cyclicSchema as never,
					deferred: true,
					async execute() {
						return { output: [{ type: "text", text: "ok" }] };
					},
				}),
			],
		});

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("tool_search", { query: "   " }, { id: "s_empty" }),
					fauxToolCall("tool_search", { query: "x", limit: 0 }, { id: "s_badlim" }),
					fauxToolCall("tool_search", { query: "admin" }, { id: "s_escape" }),
					fauxToolCall("tool_search", { query: "recursive union" }, { id: "s_ok" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Search checks complete."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: false,
			config: { activeTools: ["tool_search"] },
			extensions: [toolSearchExtension(), ext],
		});
		try {
			const conv = await evu.createConversation();
			const res = await evu.prompt(conv, "test tool_search");
			const trs = res.view.messages.filter((m) => m.role === "toolResult");
			expect(trs.find((m) => m.toolCallId === "s_empty")?.isError).toBe(true);
			expect(trs.find((m) => m.toolCallId === "s_badlim")?.isError).toBe(true);
			// Non-deferred secret_admin must NOT leak through tool_search!
			expect(JSON.stringify(trs.find((m) => m.toolCallId === "s_escape"))).toContain("No matching tools found.");
			expect(JSON.stringify(trs.find((m) => m.toolCallId === "s_ok"))).toContain("cyclic_tool");

			// Explicit deferredTools config
			await evu.configure(conv, { deferredTools: ["secret_admin"] });
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("tool_search", { query: "admin", limit: 1 }, { id: "s_def" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("Found explicit deferred."),
			]);
			const res2 = await evu.prompt(conv, "find explicit deferred");
			expect(JSON.stringify(res2.view.messages.filter((m) => m.role === "toolResult").at(-1))).toContain(
				"secret_admin",
			);
		} finally {
			await evu.close();
		}
	});

	it("handles fitImagesExtension unchanged/no-image/nested skip and subagent maxDepth, tool narrowing, background, failure, and empty response", async () => {
		const { models, faux, modelRef, model2Ref } = setupImageModels();
		const processor = await createNodePhotonImages({ worker: false });
		// 2x2 PNG fits within 4x4 limit -> unchanged branch
		const smallImg = new PhotonImage(new Uint8Array(2 * 2 * 4).fill(100), 2, 2);
		const smallPng = toBase64(smallImg.get_bytes());
		smallImg.free();

		const imgExt = defineExtension({
			name: "img-ext",
			tools: [
				defineTool({
					name: "small_pic",
					description: "Returns small 2x2 PNG",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "image", data: smallPng, mimeType: "image/png" }] };
					},
				}),
				defineTool({
					name: "text_only",
					description: "Returns text",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "plain" }] };
					},
				}),
			],
		});

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("small_pic", {}, { id: "img_small" }),
					fauxToolCall("text_only", {}, { id: "txt_only" }),
					fauxToolCall("subagent", { task: "bg task", background: true }, { id: "sub_bg" }),
					fauxToolCall("subagent", { task: "fail task", tools: ["text_only", "forbidden"] }, { id: "sub_fail" }),
					fauxToolCall("subagent", { task: "empty task", systemPrompt: "be brief" }, { id: "sub_empty" }),
					fauxToolCall("subagent", { task: "depth test" }, { id: "sub_depth" }),
				],
				{ stopReason: "toolUse" },
			),
			// Subagent responses in order: bg, fail, empty, depth-child (which tries nested subagent -> hits maxDepth 1!)
			fauxAssistantMessage("bg done"),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "sub_boom" }),
			fauxAssistantMessage(""),
			fauxAssistantMessage([fauxToolCall("subagent", { task: "too deep" }, { id: "deep_call" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Child saw max depth error."),
			fauxAssistantMessage("All subagent scenarios complete."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { activeTools: ["small_pic", "text_only", "subagent"] },
			extensions: [
				imgExt,
				fitImagesExtension(processor),
				subagentExtension({
					defaultModel: model2Ref,
					defaultSystemPrompt: "default sub",
					allowedTools: ["text_only", "subagent"],
					maxDepth: 1,
				}),
			],
		});
		try {
			const conv = await evu.createConversation();
			const res = await evu.prompt(conv, "test images and subagents");
			expect(res.text).toBe("All subagent scenarios complete.");
			const trs = res.view.messages.filter((m) => m.role === "toolResult");
			expect(JSON.stringify(trs.find((m) => m.toolCallId === "sub_bg"))).toContain("background subagent");
			expect(trs.find((m) => m.toolCallId === "sub_fail")?.isError).toBe(true);
			expect(JSON.stringify(trs.find((m) => m.toolCallId === "sub_empty"))).toContain("empty response");
			expect(JSON.stringify(trs.find((m) => m.toolCallId === "sub_depth"))).toContain("Child saw max depth error");
		} finally {
			await evu.close();
		}
	});

	it("covers remaining extensions and codemode branches", async () => {
		const { models, faux, modelRef } = setupModels();

		// 1) extensions.ts: non-record $ref, fitImages with empty notes & no model, subagent narrowing variants & child cancelled & existing childStream
		const noNoteProcessor: ImageProcessor = {
			async prepare() {
				return { data: "AQID", mimeType: "image/jpeg" };
			},
		};
		const extTools = defineExtension({
			name: "ext-edge",
			tools: [
				defineTool({
					name: "non_rec_ref",
					description: "   ",
					parameters: {
						type: "object",
						$defs: { prim: "not-an-object" },
						properties: { p: { $ref: "#/$defs/prim" } },
					} as never,
					deferred: true,
					async execute() {
						return {};
					},
				}),
				defineTool({
					name: "img_no_note",
					description: "img",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "image", data: "AA==", mimeType: "image/png" }] };
					},
				}),
				defineTool({
					name: "echo_a",
					description: "a",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "a" }] };
					},
				}),
			],
		});

		// Subagent with allowedTools only (no parent activeTools) + child cancelled
		let holdChild!: () => void;
		const childWait = new Promise<void>((r) => {
			holdChild = r;
		});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("img_no_note", {}, { id: "in1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("img ok"),
			fauxAssistantMessage([fauxToolCall("subagent", { task: "cancel child", tools: ["echo_a"] }, { id: "subc" })], {
				stopReason: "toolUse",
			}),
			async (_c, opts) => {
				holdChild();
				await new Promise<void>((_, rej) =>
					opts?.signal?.addEventListener("abort", () => rej(new Error("ab")), { once: true }),
				);
				return fauxAssistantMessage("never");
			},
			fauxAssistantMessage("Parent saw child cancelled."),
		]);

		const evuE = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [
				extTools,
				toolSearchExtension(),
				fitImagesExtension(noNoteProcessor),
				subagentExtension({ allowedTools: ["echo_a"] }),
			],
		});
		try {
			const c1 = await evuE.createConversation();
			// fitImages without notes
			expect((await evuE.prompt(c1, "img")).text).toBe("img ok");

			// Child cancelled while parent waits
			const subP = await evuE.submit(c1, "spawn and cancel child");
			await childWait;
			const runs = await evuE.inspect();
			const childRun = runs.find((r) => r.parentRunId !== undefined)!;
			await evuE.engine.execution.cancel(childRun.runId, "run_cancelled");
			await subP.wait();
			const v = await evuE.view(c1);
			expect(JSON.stringify(v.messages)).toContain("Subagent cancelled");
		} finally {
			await evuE.close();
		}

		// Subagent with parentActiveTools only (no allowedTools) and with neither (unrestricted requested tools) + idempotent replay on existing childStream
		const subOnly = subagentExtension();
		const subTool = subOnly.tools![0]!;
		const mEng = await memoryEngine();
		const ps = asStreamId("ps");
		await mEng.events.createStream(ps);
		const preChild = asStreamId(`${ps}:sub:r1:c1`);
		await mEng.events.createStream(preChild);
		await mEng.events.append(preChild, [createUserEvent("already there", 1)]);
		const mockApi = (activeTools?: readonly string[]) =>
			({
				streamId: ps,
				runId: asRunId("r1"),
				models,
				registry: createRegistry().reader(),
				events: mEng.events,
				stepCtx: {} as never,
				getAgentConfig: async () => ({ ...(activeTools ? { activeTools } : {}) }),
				emitOutput() {},
				emitDetails() {},
				executeTool: async () => ({}),
				spawnChild: async () => ({
					runId: asRunId("cr"),
					join: async () => ({ status: "completed" as const, value: {} }),
					cancel: async () => {},
				}),
				waitChildren: async () => ({ status: "settled" as const, ended: [] }),
				readSnapshot: async () => undefined,
				putSnapshot: async () => {},
				getRecord: async () => undefined,
				compareAndSetRecord: async () => ({ ok: true as const, version: 1 }),
			}) as never;
		// Existing childStream (nextSeq > 1) + parentActiveTools only
		await subTool.execute(
			{ task: "t" },
			mockApi(["echo_a"]),
			{ callId: "c1", name: "subagent", arguments: {}, caller: "model", resumeCount: 0 },
			new AbortController().signal,
		);
		// Neither allowedTools nor parentActiveTools, requested tools passed
		await subTool.execute(
			{ task: "t", tools: ["echo_a"] },
			mockApi(undefined),
			{ callId: "c2", name: "subagent", arguments: {}, caller: "model", resumeCount: 0 },
			new AbortController().signal,
		);
		// fitImagesExtension when config.model is undefined
		const fitExt = fitImagesExtension(noNoteProcessor);
		await fitExt.toolHooks![0]!.afterTool!(
			{ callId: "x", name: "img", arguments: {}, caller: "model", resumeCount: 0 },
			{ output: [{ type: "image", data: "AA==", mimeType: "image/png" }] },
			mockApi(undefined),
			new AbortController().signal,
		);
		await mEng.close();

		// 2) codemode.ts: custom sandbox stub covering EVERY remaining defensive branch!
		type CodemodeRunOpts = Parameters<CodemodeSandboxBase["start"]>[1];
		const deliveredCalls: { id: number; outcome: unknown }[] = [];
		let sandboxScript!: (opts: CodemodeRunOpts, deliver: (cb: () => void) => void) => Promise<CodemodeResult>;
		const fakeSandbox = {
			start(_code: string, opts: CodemodeRunOpts): CodemodeRun {
				const pending = new Map<number, (outcome: unknown) => void>();
				let throwOnDeliver = false;
				const result = Promise.resolve().then(() => sandboxScript(opts, (fn) => fn()));
				const runObj: CodemodeRun = {
					finished: false,
					deliver(_seq, _now, id, outcome) {
						deliveredCalls.push({ id, outcome });
						pending.get(id)?.(outcome);
						pending.delete(id);
						if (throwOnDeliver) throw new Error("sandbox_dead");
					},
					result,
				};
				(opts as unknown as { __call: (c: CodemodeHostCall) => Promise<unknown>; __throwDeliver: () => void }).__call =
					(c: CodemodeHostCall) =>
						new Promise((resolve) => {
							pending.set(c.id, resolve);
							opts.onCall(c);
						});
				(opts as unknown as { __throwDeliver: () => void }).__throwDeliver = () => {
					throwOnDeliver = true;
				};
				return runObj;
			},
		} as unknown as CodemodeSandboxBase;

		// Empty codemode section returns undefined when no codemode tools exist
		const emptyCm = createCodemodeExtension({ sandbox: fakeSandbox });
		expect(
			emptyCm.sections![0]!.render(
				{
					streamId: asStreamId("s"),
					config: {},
					view: { entries: [], contributions: [], messages: [] },
					tools: [],
					deferredTools: [],
					registry: createRegistry([emptyCm]).reader(),
				},
				{} as never,
			),
		).toBeUndefined();

		const cmTool = createCodemodeExtension({
			sandbox: fakeSandbox,
			models: { maxConcurrent: 1 },
			globals: {
				nonErrThrow: () => {
					throw "raw_string";
				},
			},
		}).tools![0]!;

		// Build a mock ToolApi to test every codemode hostCall & output branch deterministically
		const ungroupedTool = defineTool({
			name: "plain_t",
			description: "no output",
			parameters: Type.Object({}),
			async execute() {
				return {};
			},
		});
		const cmReg = createRegistry([defineExtension({ name: "u", tools: [ungroupedTool] })]);
		let failScopeOnce = false;
		let failScopeNonErr = false;
		let stepStatus: "completed" | "cancelled" = "completed";
		let hasModel = false;
		let releaseSlotHold!: () => void;
		const slotHold = new Promise<void>((r) => {
			releaseSlotHold = r;
		});
		const { models: cmModels, faux: cmFaux } = setupModels();
		cmFaux.setResponses([
			async () => {
				await slotHold;
				return fauxAssistantMessage("slot1");
			},
		]);

		const stepAc = new AbortController();
		const cmApi = {
			streamId: asStreamId("cm-s"),
			runId: asRunId("cm-r"),
			models: cmModels,
			registry: cmReg.reader(),
			events: memoryStore(),
			stepCtx: (() => {
				const makeSc = (isHost = false): unknown => ({
					now: async () => (isHost ? 101 : 100),
					randomSeed: async () => 42,
					scope: async (_n: string, fn: (c: unknown) => Promise<unknown>) => {
						if (failScopeOnce) {
							failScopeOnce = false;
							throw new Error("scope_err");
						}
						if (failScopeNonErr) {
							failScopeNonErr = false;
							throw "scope_str";
						}
						return fn(makeSc(true));
					},
					step: async (_k: string, _p: string, sfn: (s: AbortSignal) => Promise<unknown>) => {
						if (stepStatus === "cancelled") return { status: "cancelled", reason: "c" };
						return { status: "completed", value: await sfn(stepAc.signal) };
					},
				});
				return makeSc(false);
			})(),
			getAgentConfig: async () => (hasModel ? { model: { provider: "faux", modelId: "faux-1" } } : {}),
			readSnapshot: async () => undefined,
			executeTool: async (name: string) => {
				if (name === "plain_t") return { isError: false };
				return { isError: true };
			},
		} as never;

		sandboxScript = async (opts) => {
			const call = (opts as unknown as { __call: (c: CodemodeHostCall) => Promise<unknown> }).__call;
			// Unknown tool, non-object args on plain_t (empty output), unknown global, non-Error throw global
			await call({ id: 1, target: "tool", name: "ghost", args: null });
			await call({ id: 2, target: "tool", name: "plain_t", args: null });
			await call({ id: 3, target: "global", name: "searchTools", args: "plain" });
			await call({ id: 4, target: "global", name: "searchTools", args: [undefined, null] });
			await call({ id: 5, target: "global", name: "describeTool", args: undefined });
			await call({ id: 6, target: "global", name: "describeNamespace", args: undefined });
			await call({ id: 7, target: "global", name: "completeModel", args: undefined });
			await call({ id: 8, target: "global", name: "nonErrThrow", args: null });
			await call({ id: 9, target: "global", name: "unknown_g", args: null });
			// Cancelled step outcome
			stepStatus = "cancelled";
			await call({ id: 10, target: "global", name: "searchTools", args: "x" });
			stepStatus = "completed";
			// Scope throws Error and non-Error
			failScopeOnce = true;
			await call({ id: 11, target: "global", name: "searchTools", args: "x" });
			failScopeNonErr = true;
			await call({ id: 12, target: "global", name: "searchTools", args: "x" });
			// completeModel concurrency abort while waiting + already aborted!
			hasModel = true;
			const p1 = call({ id: 13, target: "global", name: "completeModel", args: { prompt: "first" } });
			const p2 = call({ id: 14, target: "global", name: "completeModel", args: { prompt: "second" } });
			await new Promise((r) => setTimeout(r, 15));
			stepAc.abort(new Error("slot_aborted"));
			await p2;
			// Already-aborted acquireModelSlot (with undefined reason)
			const p3 = call({ id: 15, target: "global", name: "completeModel", args: { prompt: "third" } });
			await p3;
			releaseSlotHold();
			await p1;
			// Deliver throws cleanly caught
			(opts as unknown as { __throwDeliver: () => void }).__throwDeliver();
			await call({ id: 16, target: "global", name: "searchTools", args: "plain" });
			return {
				ok: true,
				value: "string-return",
				output: [
					{ type: "image", data: "AA==", mimeType: "image/png" },
					{ type: "text", text: "direct-out" },
				],
				calls: [],
				storeWrites: { set: {}, delete: [] },
			};
		};

		const cmRes = await cmTool.execute(
			{ code: "return 'string-return';" },
			cmApi,
			{ callId: "c1", name: "codemode", arguments: {}, caller: "model", resumeCount: 0 },
			new AbortController().signal,
		);
		expect(cmRes.isError).toBe(false);
		expect(cmRes.output?.some((b) => b.type === "image")).toBe(true);
		expect(cmRes.output?.some((b) => b.type === "text" && b.text === "string-return")).toBe(true);
		expect(deliveredCalls.some((d) => JSON.stringify(d.outcome).includes("Unknown tool"))).toBe(true);
		expect(deliveredCalls.some((d) => JSON.stringify(d.outcome).includes("Unknown global"))).toBe(true);
		expect(deliveredCalls.some((d) => JSON.stringify(d.outcome).includes("No model available"))).toBe(true);
	});

	it("matches PromptInput.deferredTools to tool.deferred, config.deferredTools, and allowedTools ceiling", async () => {
		const { models, faux, modelRef } = setupModels();
		const observedDeferred: string[][] = [];
		const ext = defineExtension({
			name: "deferred-prompt-check",
			sections: [
				section({
					key: "deferred-observer",
					render(input) {
						observedDeferred.push(input.deferredTools.map((t) => t.name).sort());
						return `deferred:${input.deferredTools
							.map((t) => t.name)
							.sort()
							.join(",")}`;
					},
				}),
			],
			tools: [
				defineTool({
					name: "active_one",
					description: "Active tool",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "ok" }] };
					},
				}),
				defineTool({
					name: "disabled_non_deferred",
					description: "Excluded via activeTools and not deferred",
					parameters: Type.Object({}),
					deferred: false,
					async execute() {
						return { output: [{ type: "text", text: "ok" }] };
					},
				}),
				defineTool({
					name: "default_deferred",
					description: "Deferred by default",
					parameters: Type.Object({}),
					deferred: true,
					async execute() {
						return { output: [{ type: "text", text: "ok" }] };
					},
				}),
			],
		});
		faux.setResponses([fauxAssistantMessage("turn 1"), fauxAssistantMessage("turn 2"), fauxAssistantMessage("turn 3")]);
		const evu = await createEvu({
			models,
			model: modelRef,
			durable: false,
			config: { activeTools: ["active_one"] },
			extensions: [ext],
		});
		try {
			const conv = await evu.createConversation();
			await evu.prompt(conv, "first");
			await evu.configure(conv, { deferredTools: ["disabled_non_deferred"] });
			await evu.prompt(conv, "second");
			await evu.configure(conv, { metadata: { allowedTools: ["active_one"] } });
			await evu.prompt(conv, "third");
			expect(observedDeferred).toEqual([["default_deferred"], ["disabled_non_deferred"], []]);
		} finally {
			await evu.close();
		}
	});
});
