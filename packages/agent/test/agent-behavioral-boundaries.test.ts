import { describe, expect, it } from "vitest";
import {
	Type,
	fauxAssistantMessage,
	fauxToolCall,
	type ClassifierApi,
	type ClassifierModel,
	type ImageApi,
	type ImageModel,
	type Models,
} from "@evu/ai";
import { InlineCodemodeSandbox, loadQuickJSWasm, type CodemodeSandboxBase } from "@evu/codemode";
import type { JsonValue } from "@evu/core/json";
import {
	LeaseLostError,
	ReplayDivergenceError,
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	memoryEngine,
	type EvuEngine,
	type StepContext,
} from "@evu/engine";
import { InMemoryTelemetryContext } from "@evu/telemetry";
import { createAssistantEvent, createUserEvent } from "../src/history/entries.ts";
import {
	SUBMISSIONS_NAMESPACE,
	createAgentTurnHandler,
	createEvu,
	createCompactionHandler,
	createRegistry,
	createWorkflowApp,
	defineExtension,
	defineTool,
	submitToStream,
	type ToolApi,
	type ToolCallContext,
} from "../src/index.ts";
import { createCodemodeExtension, createCodemodeTool } from "../src/integrations/codemode.ts";
import { setupFaux } from "./helpers/fakes.ts";

describe("@evu/agent end-to-end behavioral boundary conditions", () => {
	it("closes all remaining behavioral edge branches across workflow, compaction, create-evu, submissions, codemode, and run-turn", async () => {
		const { models, faux, model, modelRef } = setupFaux();
		const tel = new InMemoryTelemetryContext();

		// 1. workflow.ts:83[1] — init failure with owned (non-external) engine closes cleanly
		await expect(
			createWorkflowApp({
				durable: true,
				handlers: [
					{
						get name(): string {
							throw new Error("owned_init_boom");
						},
						version: 1,
						async run() {
							return 1;
						},
					},
				],
			}),
		).rejects.toThrow("owned_init_boom");

		// 2. compaction.ts:509[1] — summarize cancelled when ctx.signal.reason is undefined
		{
			const eng = await memoryEngine();
			const s = asStreamId("s-comp-cancel-noreason");
			await eng.events.createStream(s);
			await eng.events.append(s, [createUserEvent("u1 ".repeat(100), 1), createUserEvent("u2", 2)]);
			const compH = createCompactionHandler({
				engine: eng,
				models,
				registry: createRegistry(),
				defaultConfig: { model: modelRef, compaction: { keepRecentTokens: 5 } },
				now: () => 1,
			});
			const ac = new AbortController();
			await expect(
				compH.run(
					{
						runId: asRunId("r-c"),
						streamId: s,
						startSeq: 0,
						pinned: {},
						signal: ac.signal,
						async step(key: string, _p: unknown, fn: (sig: AbortSignal) => Promise<JsonValue>) {
							if (key === "compact:summarize:1") return { status: "cancelled", reason: "run_cancelled" };
							return { status: "completed", value: await fn(ac.signal) };
						},
						async sleep() {},
					} as unknown as StepContext,
					{ streamId: s, reason: "manual" },
				),
			).rejects.toThrow("Compaction cancelled");
			await eng.close();
		}

		// 3. create-evu.ts:447[1], 461-462, 465-466 — prompt() on missing stream + skipping foreign-runId and error assistant emitted during turn
		{
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [
					defineExtension({
						name: "inject-events",
						tools: [
							defineTool({
								name: "inject_foreign_and_err",
								description: "injects foreign-runId and error assistant events mid-turn",
								parameters: Type.Object({}),
								async execute(_a, api) {
									await api.events.append(api.streamId, [
										createAssistantEvent(fauxAssistantMessage("foreign"), 0, asRunId("foreign-run")),
										createAssistantEvent(fauxAssistantMessage([], { stopReason: "error", errorMessage: "e" }), 0),
									]);
									return { output: [{ type: "text", text: "injected" }] };
								},
							}),
						],
					}),
				],
			});
			try {
				await expect(evu.prompt(asStreamId("no-such-conv"), "hi")).rejects.toThrow();
				const conv = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("inject_foreign_and_err", {}, { id: "inj1" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("final answer"),
				]);
				const out = await evu.prompt(conv, "go");
				expect(out.text).toBe("final answer");
			} finally {
				await evu.close();
			}
		}

		// 4. submissions.ts — sleepAbortable pre-aborted (with & without reason), mid-sleep without reason,
		//    handle.wait auto-wake (failed+continue, failed+keep, background run, recheckActive active, missing stream, non-pending recheckActive)
		{
			const baseEng = await memoryEngine();
			const s = asStreamId("s-sub-wait");
			await baseEng.events.createStream(s);

			// 4a. sleepAbortable pre-aborted (signal aborts during inspect() right before sleepAbortable) — with reason & without reason
			for (const withReason of [true, false]) {
				const ac = new AbortController();
				const stub: EvuEngine = {
					...baseEng,
					events: {
						...baseEng.events,
						getRecord: (async () => ({
							namespace: SUBMISSIONS_NAMESPACE,
							key: `sub:${JSON.stringify([s, `req-pre-${withReason}`])}`,
							version: 1,
							updatedAt: 1,
							value: {
								id: `sub:${JSON.stringify([s, `req-pre-${withReason}`])}`,
								streamId: s,
								requestId: `req-pre-${withReason}`,
								kind: "input",
								state: "queued",
								onAbort: "withdraw",
								afterFailedRun: "keep",
								createdAt: 1,
								updatedAt: 1,
							},
						})) as unknown as EvuEngine["events"]["getRecord"],
						compareAndSetRecord: async () => ({ ok: true, version: 1 }),
					},
					execution: {
						...baseEng.execution,
						submit: async () => ({ status: "admitted", inboxId: asInboxId("ib"), deduplicated: false }),
						inspect: async () => {
							if (!ac.signal.aborted) {
								if (withReason) {
									ac.abort("pre_sleep_reason");
								} else {
									ac.abort();
									Object.defineProperty(ac.signal, "reason", { get: () => undefined });
								}
							}
							return [];
						},
					},
				};
				const h = await submitToStream(stub, s, "hi", { requestId: `req-pre-${withReason}` }, () => 1);
				if (withReason) {
					await expect(h.wait(ac.signal)).rejects.toBe("pre_sleep_reason");
				} else {
					await expect(h.wait(ac.signal)).rejects.toThrow("Aborted");
				}
			}

			// 4b. sleepAbortable mid-sleep abort with reason === undefined
			{
				const ac = new AbortController();
				const stub: EvuEngine = {
					...baseEng,
					events: {
						...baseEng.events,
						getRecord: (async () => ({
							namespace: SUBMISSIONS_NAMESPACE,
							key: `sub:${JSON.stringify([s, "req-mid-noreason"])}`,
							version: 1,
							updatedAt: 1,
							value: {
								id: `sub:${JSON.stringify([s, "req-mid-noreason"])}`,
								streamId: s,
								requestId: "req-mid-noreason",
								kind: "input",
								state: "queued",
								onAbort: "withdraw",
								afterFailedRun: "keep",
								createdAt: 1,
								updatedAt: 1,
							},
						})) as unknown as EvuEngine["events"]["getRecord"],
						compareAndSetRecord: async () => ({ ok: true, version: 1 }),
					},
					execution: {
						...baseEng.execution,
						submit: async () => ({ status: "admitted", inboxId: asInboxId("ib"), deduplicated: false }),
						inspect: async () => [],
					},
				};
				const h = await submitToStream(stub, s, "hi", { requestId: "req-mid-noreason" }, () => 1);
				setTimeout(() => {
					Object.defineProperty(ac.signal, "reason", { get: () => undefined });
					ac.abort();
				}, 5);
				await expect(h.wait(ac.signal)).rejects.toThrow("Aborted");
			}

			// 4c. handle.wait() auto-wake branches:
			//  - failed run + afterFailedRun:"continue" + recheckActive sees bg run then missing stream (st===undefined -> 535[1])
			//  - failed run + afterFailedRun:"keep" (canAutoWake=false -> 521[1])
			//  - stillPending=true + recheckActive finds foreground active run (525[1])
			//  - stillPending=false + recheckActive finds foreground active run (544[1])
			const makeWaitStub = (opts: {
				reqId: string;
				afterFailedRun: "continue" | "keep";
				pending: boolean;
				inspectSeq: readonly (readonly { runId: string; streamId: string; state: string; isBackground: boolean }[])[];
				missingStream?: boolean;
			}) => {
				let readCount = 0;
				let inspectIdx = 0;
				let getStreamCalls = 0;
				const key = `sub:${JSON.stringify([s, opts.reqId])}`;
				const stub: EvuEngine = {
					...baseEng,
					events: {
						...baseEng.events,
						getStream: async (sid) =>
							opts.missingStream && getStreamCalls++ > 0 ? undefined : baseEng.events.getStream(sid),
						getRecord: (async () => {
							readCount++;
							return {
								namespace: SUBMISSIONS_NAMESPACE,
								key,
								version: 1,
								updatedAt: 1,
								value: {
									id: key,
									streamId: s,
									requestId: opts.reqId,
									kind: "input",
									state: readCount >= 3 ? "done" : "queued",
									runId: "r-failed",
									inboxId: "ib-1",
									onAbort: "withdraw",
									afterFailedRun: opts.afterFailedRun,
									createdAt: 1,
									updatedAt: 1,
								},
							};
						}) as unknown as EvuEngine["events"]["getRecord"],
						compareAndSetRecord: async () => ({ ok: true, version: 1 }),
					},
					execution: {
						...baseEng.execution,
						submit: async () => ({ status: "admitted", inboxId: asInboxId("ib-1"), deduplicated: false }),
						getRun: async () =>
							({
								runId: asRunId("r-failed"),
								streamId: s,
								state: "terminal",
								outcome: { status: "failed", error: { name: "E", message: "boom" } },
							}) as never,
						inspect: async () => (opts.inspectSeq[Math.min(inspectIdx++, opts.inspectSeq.length - 1)] ?? []) as never,
						listInbox: async () => (opts.pending ? [{ id: asInboxId("ib-1"), state: "pending" }] : []) as never,
						startRun: async () => ({ runId: asRunId("r-woke"), deduplicated: false }),
					},
				};
				return submitToStream(stub, s, "hi", { requestId: opts.reqId }, () => 1);
			};

			// Case 1: failed + continue + recheckActive sees only background run (523[2]) + missing stream (535[1])
			const hWake1 = await makeWaitStub({
				reqId: "w-cont-bg",
				afterFailedRun: "continue",
				pending: true,
				missingStream: true,
				inspectSeq: [[], [{ runId: "bg-1", streamId: s, state: "running", isBackground: true }]],
			});
			expect((await hWake1.wait()).state).toBe("done");

			// Case 2: failed + keep -> canAutoWake === false (521[1])
			const hWake2 = await makeWaitStub({
				reqId: "w-keep",
				afterFailedRun: "keep",
				pending: true,
				inspectSeq: [[]],
			});
			expect((await hWake2.wait()).state).toBe("done");

			// Case 3: stillPending + recheckActive sees foreground active run (525[1])
			const hWake3 = await makeWaitStub({
				reqId: "w-recheck-pend",
				afterFailedRun: "continue",
				pending: true,
				inspectSeq: [[], [{ runId: "fg-1", streamId: s, state: "running", isBackground: false }]],
			});
			expect((await hWake3.wait()).state).toBe("done");

			// Case 4: not pending + recheckActive sees foreground active run (544[1])
			const hWake4 = await makeWaitStub({
				reqId: "w-recheck-nopend",
				afterFailedRun: "continue",
				pending: false,
				inspectSeq: [[], [{ runId: "fg-2", streamId: s, state: "running", isBackground: false }]],
			});
			expect((await hWake4.wait()).state).toBe("done");

			await baseEng.close();
		}

		// 5. codemode.ts remaining branches
		{
			const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
			try {
				const reg = createRegistry([
					defineExtension({
						name: "cm-e",
						tools: [
							defineTool({
								name: "with_usage_and_struct",
								description: "Returns usage and structured without schema",
								parameters: Type.Object({}),
								async execute() {
									return {
										isError: false,
										structured: { val: 7 },
										usage: {
											input: 1,
											output: 2,
											cacheRead: 0,
											cacheWrite: 0,
											totalTokens: 3,
											cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
										},
									};
								},
							}),
						],
					}),
				]);

				const cmTool = createCodemodeTool({
					sandbox,
					maxOutputTokens: 200,
					models: { defaultModel: modelRef, maxConcurrent: 1 },
					globals: [{ name: "spreadG", spread: true, execute: (a) => a }],
				});
				const clsM = {
					id: "cls-u",
					name: "cls-u",
					api: "openai-responses",
					provider: "faux",
					type: "classifier",
					baseUrl: "https://x.invalid",
				} as unknown as ClassifierModel<ClassifierApi>;
				const imgM = {
					id: "img-u",
					name: "img-u",
					api: "openai-images",
					provider: "faux",
					type: "image",
					baseUrl: "https://x.invalid",
				} as unknown as ImageModel<ImageApi>;
				const cmModels = {
					...models,
					getModel: models.getModel.bind(models),
					getModelsOfType: (t: string) => (t === "classifier" ? [clsM] : t === "image" ? [imgM] : [model]),
					getAvailableOfType: async (t: string) => (t === "classifier" ? [clsM] : t === "image" ? [imgM] : [model]),
					getModelOfType: (t: string) => (t === "classifier" ? clsM : t === "image" ? imgM : model),
					classify: async () => ({ answers: { q: "yes" } }), // usage: undefined -> 766[1]
					generateImages: async () => ({
						api: "openai-images",
						provider: "faux",
						model: "img-u",
						output: [], // 0 images -> 799[1], usage: undefined -> 798[1]
						stopReason: "stop",
						timestamp: 1,
					}),
					completeSimple: async () => fauxAssistantMessage([], { stopReason: "aborted" }),
				} as unknown as Models;

				const makeApi = (
					extra: Partial<ToolApi> = {},
					stepFn?: (k: string, fn: (s: AbortSignal) => Promise<JsonValue>) => Promise<unknown>,
				) =>
					({
						streamId: asStreamId("s-cm2"),
						runId: asRunId("r-cm2"),
						models: cmModels,
						registry: reg.reader(),
						events: {} as EvuEngine["events"],
						stepCtx: (() => {
							const makeSc = (): StepContext =>
								({
									now: async () => 1,
									randomSeed: async () => 1,
									step: (k: string, _p: unknown, fn: (s: AbortSignal) => Promise<JsonValue>) =>
										stepFn
											? stepFn(k, fn)
											: fn(new AbortController().signal).then((value) => ({ status: "completed", value })),
									scope: async (_n: string, fn: (sc: StepContext) => Promise<unknown>) => fn(makeSc()),
								}) as unknown as StepContext;
							return makeSc();
						})(),
						getAgentConfig: async () => ({ model: modelRef }),
						readSnapshot: async () => undefined,
						executeTool: async (name: string) => {
							const t = reg.reader().getTool(name)!;
							return t.execute(
								{},
								{} as ToolApi,
								{ callId: "t", name, arguments: {}, caller: "codemode", resumeCount: 0 },
								new AbortController().signal,
							);
						},
						...extra,
					}) as unknown as ToolApi;
				const callCtx: ToolCallContext = {
					callId: "c-cm",
					name: "codemode",
					arguments: {},
					caller: "model",
					resumeCount: 0,
				};

				// 5a. non-CodemodeSourceError in parseCodemodeSource rethrows (S:340, B:333[1])
				await expect(
					cmTool.execute({ code: null as unknown as string }, makeApi(), callCtx, new AbortController().signal),
				).rejects.toThrow(TypeError);

				// 5b. pre-aborted signal with reason & without reason (475[0], 476[0], 476[1])
				const preAb1 = new AbortController();
				preAb1.abort("pre_ab");
				await expect(cmTool.execute({ code: "return 1;" }, makeApi(), callCtx, preAb1.signal)).rejects.toBe("pre_ab");
				const preAb2 = new AbortController();
				preAb2.abort();
				Object.defineProperty(preAb2.signal, "reason", { get: () => undefined });
				await expect(cmTool.execute({ code: "return 1;" }, makeApi(), callCtx, preAb2.signal)).rejects.toThrow(
					"Aborted",
				);

				// 5c. init-store containing missing tool name (397[1]), tool with usage & structured without schema (611, 627),
				//     classify & generateImages without telemetry/usage/images (759[1], 766[1], 790[1], 798[1], 799[1]), spread custom global (438[0]),
				//     explicit allowed model in completeModel (819[1])
				const rMain = await cmTool.execute(
					{
						code: `
const tRes = await tools.with_usage_and_struct();
const cRes = await models.classify({ provider: "faux", id: "cls-u" }, { state: {}, questions: { q: { type: "choice", instructions: "pick", criteria: { yes: "y" } } } });
const iRes = await models.generateImages({ provider: "faux", id: "img-u" }, { input: ["a"] });
const sg = await spreadG(1, 2);
let mExplicit = "";
try { await completeModel({ model: ${JSON.stringify(modelRef)}, prompt: "hi" }); } catch (e) { mExplicit = e.message; }
return { tRes, cRes, iRes, sg, mExplicit };`,
					},
					makeApi({}, async (k, fn) => {
						if (k.endsWith("init-store")) {
							return {
								status: "completed",
								value: { store: {}, toolNames: ["removed_tool", "with_usage_and_struct"] },
							};
						}
						return { status: "completed", value: await fn(new AbortController().signal) };
					}),
					callCtx,
					new AbortController().signal,
				);
				expect(rMain.isError).toBe(false);
				expect(rMain.usage?.totalTokens).toBe(3);

				// 5d. completeModel with stepSignal aborted & reason undefined (863[1]), plus acquireModelSlot pre-aborted & queued-abort without reason (448[1], 455[1], 474[1])
				let holdRelease!: () => void;
				const holdPromise = new Promise<void>((r) => {
					holdRelease = r;
				});
				let cmCalls = 0;
				const abModels = {
					...cmModels,
					completeSimple: async () => {
						cmCalls++;
						if (cmCalls === 1) {
							await holdPromise;
							return fauxAssistantMessage([], { stopReason: "aborted" });
						}
						return fauxAssistantMessage("second");
					},
				} as unknown as Models;
				const acParent = new AbortController();
				let globalStepCalls = 0;
				const pSem = cmTool.execute(
					{
						code: 'await Promise.allSettled([completeModel({ prompt: "1" }), completeModel({ prompt: "2" }), completeModel({ prompt: "3" })]); return 1;',
					},
					makeApi({ models: abModels }, async (k, fn) => {
						if (k.endsWith("init-store")) return { status: "completed", value: { store: {}, toolNames: [] } };
						if (k === "global") {
							globalStepCalls++;
							if (globalStepCalls === 3) {
								// Pre-aborted stepSignal with reason === undefined hits acquireModelSlot while-loop line 448[1]!
								const preStep = new AbortController();
								preStep.abort();
								Object.defineProperty(preStep.signal, "reason", { get: () => undefined });
								try {
									return { status: "completed", value: await fn(preStep.signal) };
								} catch (e) {
									return { status: "failed", error: { name: "E", message: String(e) } };
								}
							}
							try {
								return { status: "completed", value: await fn(acParent.signal) };
							} catch (e) {
								return { status: "failed", error: { name: "E", message: String(e) } };
							}
						}
						return { status: "completed", value: await fn(acParent.signal) };
					}),
					callCtx,
					acParent.signal,
				);
				await new Promise((r) => setTimeout(r, 20));
				Object.defineProperty(acParent.signal, "reason", { get: () => undefined });
				acParent.abort();
				holdRelease();
				await expect(pSem).rejects.toThrow("Aborted");

				// 5e. Output truncation: max_output_tokens:0 (989[1]), api.env undefined (992[1]), and env createTempDir/joinPath/writeFile returning err (996[1], 998[1], 1000[1])
				const rZero = await cmTool.execute(
					{ code: '// @options: {"max_output_tokens": 0}\nreturn "abcdef";' },
					makeApi({ env: undefined }),
					callCtx,
					new AbortController().signal,
				);
				expect(rZero.isError).toBe(false);
				for (const failStage of ["dir", "join", "write"] as const) {
					const badEnv = {
						createTempDir: async () =>
							failStage === "dir"
								? { ok: false, error: { code: "unknown", message: "e" } }
								: { ok: true, value: "/tmp/x" },
						joinPath: async () =>
							failStage === "join"
								? { ok: false, error: { code: "unknown", message: "e" } }
								: { ok: true, value: "/tmp/x/out.txt" },
						writeFile: async () =>
							failStage === "write"
								? { ok: false, error: { code: "unknown", message: "e" } }
								: { ok: true, value: undefined },
					} as unknown as ToolApi["env"];
					const rFailSpill = await cmTool.execute(
						{ code: '// @options: {"max_output_tokens": 2}\nreturn "x".repeat(50);' },
						makeApi({ env: badEnv }),
						callCtx,
						new AbortController().signal,
					);
					expect(rFailSpill.isError).toBe(false);
				}

				// 5f. spreadArgs false branch via stub sandbox delivering non-array args to models.getModelsOfType
				const nonArraySandbox = {
					start(_code: string, opts: { onCall(call: unknown): void }) {
						let resolveResult!: (v: unknown) => void;
						const result = new Promise((r) => {
							resolveResult = r;
						});
						queueMicrotask(() => {
							opts.onCall({ id: 1, target: "global", name: "models.getModelsOfType", args: "not-an-array" });
						});
						return {
							finished: false,
							deliver() {
								resolveResult({ ok: true, value: 1, output: [], calls: [], storeWrites: { set: {}, delete: [] } });
							},
							result: result as never,
						};
					},
					async close() {},
				} as unknown as CodemodeSandboxBase;
				const cmNonArr = createCodemodeTool({ sandbox: nonArraySandbox, models: true });
				const rNonArr = await cmNonArr.execute({ code: "return 1;" }, makeApi(), callCtx, new AbortController().signal);
				expect(rNonArr.isError).toBe(false);
			} finally {
				await sandbox.close();
			}
		}

		// 6. run-turn.ts remaining branches
		{
			// 6a. Real engine turn covering:
			//   - steeringMode: "all" with 2 pending items (531[1])
			//   - toolExecution: "sequential" (1366[0])
			//   - beforeRequest with constrainedSampling tool (1559[0])
			//   - beforeProviderRequest onPayload actually invoked by models.streamSimple (1650-1656)
			//   - compaction with backgroundTokens (1321[0]), in-flight bg compaction checked in step 1 (1304[1]) & cancelled by handoff resetText (1309[1], 1310-1316)
			//   - runToolDirect: explicit durationMs (670[1]), afterTool normal error (676-678)
			//   - waitChildren failFast all-completed (837[1]), waitChildren when activeSignal.aborted (798-799)
			//   - codemode beforeTool returning "park" denied (924-925)
			//   - handoff ceiling filtering activeTools & addTools (2140[1], 2166-2167, 2171-2174[1])
			const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
			const {
				models: mRun,
				faux: fRun,
				model: mdlRun,
				modelRef: mrRun,
			} = setupFaux({
				models: [{ id: "small-bg", contextWindow: 1000 }],
			});
			const origStream = mRun.streamSimple.bind(mRun);
			let payloadInvoked = false;
			mRun.streamSimple = (mdl, ctx, opts) => {
				if (opts?.onPayload) {
					void Promise.resolve(opts.onPayload({ test: true }, mdl)).then(() => {
						payloadInvoked = true;
					});
				}
				return origStream(mdl, ctx, opts);
			};
			// Slow down compaction summarization so background compaction is still running during step 1!
			let releaseBgComp!: () => void;
			const bgCompStarted = new Promise<void>((r) => {
				releaseBgComp = r;
			});
			const origComplete = mRun.completeSimple.bind(mRun);
			mRun.completeSimple = async (mdl, ctx, opts) => {
				releaseBgComp();
				await new Promise<void>((_res, rej) => {
					const t = setTimeout(() => rej(new Error("timeout")), 5000);
					opts?.signal?.addEventListener("abort", () => {
						clearTimeout(t);
						rej(new Error("bg_comp_aborted"));
					});
				});
				return origComplete(mdl, ctx, opts);
			};

			let failAfterOnce = true;
			const ext = defineExtension({
				name: "rt-all",
				tools: [
					defineTool({
						name: "with_grammar",
						description: "Has constrainedSampling & explicit durationMs",
						parameters: Type.Object({}),
						constrainedSampling: { type: "grammar", variants: { openai_regex: "ok" } },
						async execute() {
							return { output: [{ type: "text", text: "g" }], durationMs: 5 };
						},
					}),
					defineTool({
						name: "direct_driver",
						description: "Drives runToolDirect and waitChildren",
						parameters: Type.Object({ mode: Type.String() }),
						async execute({ mode }, api) {
							if (mode === "direct_ok_and_after_err") {
								const r1 = await api.executeTool("with_grammar", {});
								const r2 = await api.executeTool("with_grammar", {});
								return { output: [{ type: "text", text: `${r1.isError}:${r2.isError}` }] };
							}
							if (mode === "wait_ff_ok") {
								const c1 = await api.spawnChild("rt.ok", 1);
								const c2 = await api.spawnChild("rt.ok", 2);
								const w = await api.waitChildren([c1.runId, c2.runId], "failFast");
								return { output: [{ type: "text", text: w.status }] };
							}
							if (mode === "handoff_ceiling") {
								await bgCompStarted;
								return {
									output: [{ type: "text", text: "hc" }],
									control: {
										addTools: ["blocked_by_ceiling"],
										handoff: { activeTools: ["direct_driver", "blocked_by_ceiling"], resetHandoff: "reset_bg" },
									},
								};
							}
							return {
								output: [{ type: "text", text: "patch_only_sys" }],
								control: { handoff: { systemPrompt: "only sys" } },
							};
						},
					}),
					defineTool({
						name: "cm_park_target",
						description: "Parked by beforeTool when called from codemode",
						parameters: Type.Object({}),
						callers: ["codemode", "model"],
						async execute() {
							return { output: [{ type: "text", text: "ok" }] };
						},
					}),
				],
				handlers: [
					{
						name: "rt.ok",
						version: 1,
						async run() {
							return "ok";
						},
					},
				],
				toolHooks: [
					{
						beforeTool(call) {
							if (call.name === "cm_park_target" && call.caller === "codemode") {
								return { decision: "park", signals: ["s"] };
							}
							return undefined;
						},
						afterTool(call, result) {
							if (call.name === "with_grammar" && failAfterOnce) {
								failAfterOnce = false;
								throw new Error("after_direct_boom");
							}
							return result;
						},
					},
				],
				generationHooks: [
					{
						beforeRequest: () => undefined,
						beforeProviderRequest: () => ({
							options: {
								onPayload: async (p) => p,
							},
						}),
					},
					{
						beforeProviderRequest: () => ({
							options: {
								onPayload: async () => undefined,
							},
						}),
					},
				],
			});

			const evu = await createEvu({
				models: mRun,
				model: mrRun,
				durable: true,
				config: {
					steeringMode: "all",
					toolExecution: "sequential",
					compaction: {
						enabled: true,
						reserveTokens: 100,
						backgroundTokens: 800, // backgroundAt = 1000 - 100 - 800 = 100 tokens!
						blockingThresholdRatio: 0.99,
						keepRecentTokens: 10,
					},
					metadata: { allowedTools: ["with_grammar", "direct_driver", "codemode", "cm_park_target"] },
				},
				extensions: [ext, createCodemodeExtension({ sandbox })],
			});
			try {
				const conv = await evu.createConversation();
				// Seed enough history so backgroundAt (100 tokens) is crossed on step 0!
				await evu.events.append(conv, [
					createUserEvent("history ".repeat(120), 1),
					createAssistantEvent(fauxAssistantMessage("ack ".repeat(40)), 2),
				]);
				// Queue 2 steering items simultaneously before turn starts so drainInbox runs with mode="all" on >1 items (531[1])
				await evu.engine.execution.submit({
					streamId: conv,
					requestId: asRequestId("st-1"),
					kind: "input",
					whenBusy: "steer",
					payload: { content: "s1" },
				});
				await evu.engine.execution.submit({
					streamId: conv,
					requestId: asRequestId("st-2"),
					kind: "input",
					whenBusy: "steer",
					payload: { content: "s2" },
				});
				fRun.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall("direct_driver", { mode: "direct_ok_and_after_err" }, { id: "d1" }),
							fauxToolCall("direct_driver", { mode: "wait_ff_ok" }, { id: "d2" }),
							fauxToolCall(
								"codemode",
								{ code: 'try { await tools.cm_park_target(); return "no"; } catch (e) { return e.message; }' },
								{ id: "d3" },
							),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage(
						[
							fauxToolCall("direct_driver", { mode: "handoff_ceiling" }, { id: "d4" }),
							fauxToolCall("direct_driver", { mode: "sys_only" }, { id: "d5" }),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("done_rt_all"),
				]);
				const h = await evu.continue(conv);
				expect((await h.wait()).state).toBe("done");
				expect(payloadInvoked).toBe(true);

				// maxStepsPerTurn: 1 hits 2323[1] and 2382[1] (skips steer_yield & followup at maxSteps boundary)
				const conv1 = await evu.createConversation({ config: { maxStepsPerTurn: 1, compaction: { enabled: false } } });
				fRun.setResponses([fauxAssistantMessage("one_step")]);
				expect((await evu.prompt(conv1, "single")).text).toBe("one_step");
			} finally {
				await evu.close();
				await sandbox.close();
			}
			void mdlRun;
		}

		// 6b. Unit-level run-turn edge cases:
		//  - LeaseLostError in runToolDirect (beforeTool 630, execute 655, afterTool 676[0])
		//  - waitChildren: activeSignal.aborted (798-799), policy:"any" rejecting twice with aborted=true (822,850[0]) and aborted=false (850[1],853)
		//  - executeSingleTool: beforeTool throws LeaseLostError (935), managesOwnSteps throws LeaseLostError (997), afterTool step cancelled (1208-1210)
		//  - deferred MAX_DEFERRED_POLLS (1748-1752) + pollAfterMs: NaN (1761[1]) + cancelDeferredWithSpan with telemetry (1738-1741)
		//  - wave catch normal error (2031[1], 2032-2033) & LeaseLostError (2031[0])
		//  - handoff resetText when getStream returns undefined (2193[1])
		//  - turn catch LeaseLostError (2447[0], 2449[0], 2462[1]) & ReplayDivergenceError (2449[1], 2450-2453)
		//  - finally: after_run non-control throw (2488[1]), remaining inbox with unanswered sub (2534-2536) + kind:"write" (2567[1]), inbox:cleanup non-control throw (2584[1]) & LeaseLostError (2584[0])
		{
			const eng = await memoryEngine();
			const s = asStreamId("s-rt-deep");
			await eng.events.createStream(s);

			let directMode:
				| "before_lease"
				| "exec_lease"
				| "after_lease"
				| "wait_aborted"
				| "wait_any_err"
				| "wait_any_abort"
				| "none" = "none";
			let topBeforeLease = false;
			const reg = createRegistry([
				defineExtension({
					name: "deep-rt",
					tools: [
						defineTool({
							name: "inner_t",
							description: "inner",
							parameters: Type.Object({}),
							async execute() {
								if (directMode === "exec_lease") throw new LeaseLostError(asRunId("r"), 1);
								return { output: [{ type: "text", text: "ok" }] };
							},
						}),
						defineTool({
							name: "outer_t",
							description: "outer",
							parameters: Type.Object({}),
							async execute(_a, api, _c, sig) {
								if (directMode === "wait_aborted") {
									const out = await api.waitChildren([asRunId("c1")]);
									return { output: [{ type: "text", text: out.status }] };
								}
								if (directMode === "wait_any_err" || directMode === "wait_any_abort") {
									const out = await api.waitChildren([asRunId("c1"), asRunId("c2")], "any");
									return { output: [{ type: "text", text: out.status }] };
								}
								void sig;
								return await api.executeTool("inner_t", {});
							},
						}),
						defineTool({
							name: "own_steps_t",
							description: "managesOwnSteps",
							parameters: Type.Object({}),
							managesOwnSteps: true,
							async execute() {
								throw new LeaseLostError(asRunId("r"), 1);
							},
						}),
						defineTool({
							name: "reset_t",
							description: "triggers handoff reset",
							parameters: Type.Object({}),
							async execute() {
								return { output: [{ type: "text", text: "ok" }], control: { handoff: "rs" } };
							},
						}),
					],
					toolHooks: [
						{
							beforeTool(call) {
								if (call.name === "inner_t" && directMode === "before_lease") throw new LeaseLostError(asRunId("r"), 1);
								if (topBeforeLease) throw new LeaseLostError(asRunId("r"), 1);
								return undefined;
							},
							afterTool(call, res) {
								if (call.name === "inner_t" && directMode === "after_lease") throw new LeaseLostError(asRunId("r"), 1);
								return res;
							},
						},
					],
					generationHooks: [{ afterRun() {} }],
				}),
			]);

			const makeStepCtx = (
				opts: {
					ac?: AbortController;
					stepOverride?: (key: string, fn: (sig: AbortSignal) => Promise<JsonValue>) => Promise<unknown>;
					scopeOverride?: (name: string, fn: (sc: StepContext) => Promise<unknown>) => Promise<unknown>;
				} = {},
			) => {
				const ac = opts.ac ?? new AbortController();
				const base: StepContext = {
					runId: asRunId("r-deep"),
					streamId: s,
					startSeq: 0,
					pinned: {},
					signal: ac.signal,
					now: async () => 1,
					uuid: async () => "u",
					randomSeed: async () => 1,
					sleep: async () => {},
					gate: async (_k: unknown, fn: (sig: AbortSignal) => Promise<unknown>) => fn(ac.signal),
					step: (async (k: string, _p: unknown, fn: (sig: AbortSignal) => Promise<JsonValue>) => {
						if (opts.stepOverride) {
							const r = await opts.stepOverride(k, fn);
							if (r !== undefined) return r;
						}
						return { status: "completed", value: await fn(ac.signal) };
					}) as unknown as StepContext["step"],
					scope: (async (name: string, fn: (sc: StepContext) => Promise<unknown>) => {
						if (opts.scopeOverride) return opts.scopeOverride(name, fn);
						return fn(base);
					}) as StepContext["scope"],
					all: async <T>(fns: readonly (() => Promise<T>)[]) => Promise.all(fns.map((f) => f())),
					spawnChild: async () => ({
						runId: asRunId("bg-c"),
						join: async () => ({ status: "completed", value: 1 }),
						cancel: async () => {},
					}),
					waitChildren: async () => ({ status: "settled", ended: [] }),
				} as unknown as StepContext;
				return base;
			};

			const runH = (
				engOverride: EvuEngine = eng,
				modelsOverride: Models = models,
				telOverride?: InMemoryTelemetryContext,
			) =>
				createAgentTurnHandler({
					engine: engOverride,
					models: modelsOverride,
					registry: reg,
					streamSink: { emit() {} },
					telemetry: telOverride,
					defaultConfig: { model: modelRef, compaction: { enabled: false } },
					now: () => 1,
				});

			// 6b-1. runToolDirect LeaseLostError in beforeTool (630), execute (655), afterTool (676[0])
			for (const mode of ["before_lease", "exec_lease", "after_lease"] as const) {
				directMode = mode;
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("outer_t", {}, { id: `m_${mode}` })], { stopReason: "toolUse" }),
				]);
				await expect(runH().run(makeStepCtx(), { streamId: s })).rejects.toThrow(LeaseLostError);
			}

			// 6b-2. waitChildren: activeSignal.aborted (798-799), policy:"any" rejecting twice with aborted=false (822,850[1],853) & aborted=true (850[0])
			{
				const acAb = new AbortController();
				directMode = "wait_aborted";
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("outer_t", {}, { id: "wa1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("ok"),
				]);
				const ctxWa = makeStepCtx({
					stepOverride: async (k, fn) => {
						if (k.includes(":exec:")) {
							acAb.abort();
							return { status: "completed", value: await fn(acAb.signal) };
						}
						return undefined;
					},
				});
				await runH().run(ctxWa, { streamId: s });

				const rejectWaitEng: EvuEngine = {
					...eng,
					execution: {
						...eng.execution,
						waitForRun: async () => {
							throw new Error("wait_boom");
						},
					},
				};
				directMode = "wait_any_err";
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("outer_t", {}, { id: "wa2" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("ok"),
				]);
				await runH(rejectWaitEng).run(makeStepCtx(), { streamId: s });

				const acMid = new AbortController();
				const rejectWaitAbEng: EvuEngine = {
					...eng,
					execution: {
						...eng.execution,
						waitForRun: async () => {
							acMid.abort();
							throw new Error("wait_ab_boom");
						},
					},
				};
				directMode = "wait_any_abort";
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("outer_t", {}, { id: "wa3" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("ok"),
				]);
				await runH(rejectWaitAbEng).run(
					makeStepCtx({
						stepOverride: async (k, fn) => {
							if (k.includes(":exec:")) return { status: "completed", value: await fn(acMid.signal) };
							return undefined;
						},
					}),
					{ streamId: s },
				);
			}
			directMode = "none";

			// 6b-3. executeSingleTool: beforeTool LeaseLostError (935), managesOwnSteps LeaseLostError (997), afterTool step cancelled (1208-1210)
			topBeforeLease = true;
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("inner_t", {}, { id: "tb1" })], { stopReason: "toolUse" }),
			]);
			await expect(runH().run(makeStepCtx(), { streamId: s })).rejects.toThrow(LeaseLostError);
			topBeforeLease = false;

			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("own_steps_t", {}, { id: "os1" })], { stopReason: "toolUse" }),
			]);
			await expect(runH().run(makeStepCtx(), { streamId: s })).rejects.toThrow(LeaseLostError);

			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("inner_t", {}, { id: "at1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("ok"),
			]);
			await runH().run(
				makeStepCtx({
					stepOverride: async (k) =>
						k.endsWith(":after_tool") ? { status: "cancelled", reason: "run_cancelled" } : undefined,
				}),
				{ streamId: s },
			);

			// 6b-4. deferred MAX_DEFERRED_POLLS (1748-1752) + pollAfterMs: NaN (1761[1]) + cancelDeferredWithSpan with telemetry (1738-1741)
			{
				let cancelledDeferred = false;
				const defModels = {
					...models,
					getModel: models.getModel.bind(models),
					cancelDeferred: async () => {
						cancelledDeferred = true;
					},
				} as unknown as Models;
				const defMsg = {
					...fauxAssistantMessage([], { stopReason: "deferred" }),
					deferred: { id: "d-max", pollAfterMs: Number.NaN },
				} as unknown as JsonValue;
				await expect(
					runH(eng, defModels, tel).run(
						makeStepCtx({
							stepOverride: async (k) => {
								if (k.includes(":model:") || k.includes(":deferred_poll:")) {
									return { status: "completed", value: defMsg };
								}
								return undefined;
							},
						}),
						{ streamId: s },
					),
				).rejects.toThrow("exceeded max polls");
				expect(cancelledDeferred).toBe(true);
			}

			// 6b-5. wave catch normal error (2031[1], 2032-2033) & LeaseLostError (2031[0])
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("inner_t", {}, { id: "wc1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("recovered"),
			]);
			await runH().run(
				makeStepCtx({
					scopeOverride: async () => {
						throw new Error("scope_normal_err");
					},
				}),
				{ streamId: s },
			);
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("inner_t", {}, { id: "wc2" })], { stopReason: "toolUse" }),
			]);
			await expect(
				runH().run(
					makeStepCtx({
						scopeOverride: async () => {
							throw new LeaseLostError(asRunId("r"), 1);
						},
					}),
					{ streamId: s },
				),
			).rejects.toThrow(LeaseLostError);

			// 6b-6. handoff resetText when getStream returns undefined (2193[1]) AND cancelActiveBackgroundCompaction when bg already terminal (1314[1])
			{
				let hideStream = false;
				const hideEng: EvuEngine = {
					...eng,
					events: {
						...eng.events,
						getStream: async (sid) => (hideStream ? undefined : eng.events.getStream(sid)),
					},
					execution: {
						...eng.execution,
						getRun: async () => undefined,
					},
				};
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("reset_t", {}, { id: "hr1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("ok"),
				]);
				await runH(hideEng).run(
					makeStepCtx({
						stepOverride: async (k, fn) => {
							if (k === "step:0:compact_check") {
								return { status: "completed", value: "background" };
							}
							if (k.endsWith(":handoff")) {
								hideStream = true;
								try {
									return { status: "completed", value: await fn(new AbortController().signal) };
								} finally {
									hideStream = false;
								}
							}
							return undefined;
						},
					}),
					{ streamId: s },
				);
			}

			// 6b-7. turn catch ReplayDivergenceError (2449[1], 2450-2453) + finally: after_run non-control throw (2488[1]),
			//       remaining inbox unanswered (2534-2536) + kind:"write" (2567[1]), inbox:cleanup non-control (2584[1]) & LeaseLostError (2584[0])
			await expect(
				runH().run(
					makeStepCtx({
						stepOverride: async (k) => {
							if (k === "turn:init") throw new ReplayDivergenceError(asRunId("r"), asStepKey("turn:init"), "div");
							return undefined;
						},
					}),
					{ streamId: s },
				),
			).rejects.toThrow(ReplayDivergenceError);

			const remEng: EvuEngine = {
				...eng,
				events: {
					...eng.events,
					getRecord: (async (ns: string, k: string) => {
						if (ns === SUBMISSIONS_NAMESPACE && k === "sub-unans") {
							return {
								namespace: ns,
								key: k,
								version: 1,
								updatedAt: 1,
								value: {
									id: k,
									streamId: s,
									requestId: "r-u",
									kind: "input",
									state: "unanswered",
									onAbort: "withdraw",
									afterFailedRun: "keep",
									createdAt: 1,
									updatedAt: 1,
								},
							};
						}
						return eng.events.getRecord(ns, k);
					}) as unknown as EvuEngine["events"]["getRecord"],
				},
				execution: {
					...eng.execution,
					listInbox: async () =>
						[
							{
								id: asInboxId("ib-unans"),
								streamId: s,
								kind: "input",
								state: "pending",
								payload: { submissionId: "sub-unans" },
								policy: {},
							},
							{
								id: asInboxId("ib-write"),
								streamId: s,
								kind: "write",
								state: "pending",
								payload: {},
								policy: {},
							},
						] as never,
				},
			};
			// Non-control throw in after_run (2488[1]) & inbox:cleanup (2584[1])
			faux.setResponses([fauxAssistantMessage("fin1")]);
			await runH(remEng).run(
				makeStepCtx({
					stepOverride: async (k) => {
						if (k === "after_run") throw new Error("after_run_ignored");
						if (k === "inbox:cleanup") throw new Error("cleanup_ignored");
						return undefined;
					},
				}),
				{ streamId: s },
			);
			// LeaseLostError in inbox:cleanup rethrows (2584[0])
			faux.setResponses([fauxAssistantMessage("fin2")]);
			await expect(
				runH(remEng).run(
					makeStepCtx({
						stepOverride: async (k) => {
							if (k === "inbox:cleanup") throw new LeaseLostError(asRunId("r"), 1);
							return undefined;
						},
					}),
					{ streamId: s },
				),
			).rejects.toThrow(LeaseLostError);

			await eng.close();
		}
	});
});
