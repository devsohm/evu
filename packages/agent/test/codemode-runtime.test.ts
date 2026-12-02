import { describe, expect, it } from "vitest";
import {
	Type,
	fauxAssistantMessage,
	fauxToolCall,
	type AssistantImages,
	type ClassifierApi,
	type ClassifierModel,
	type ImageApi,
	type ImageModel,
	type Model,
	type Models,
} from "@evu/ai";
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@evu/codemode";
import type { JsonValue } from "@evu/core/json";
import { LeaseLostError, asRunId, asStreamId, type EvuEngine, type StepContext } from "@evu/engine";
import { NodeExecutionEnv } from "@evu/env/node";
import { InMemoryTelemetryContext } from "@evu/telemetry";
import {
	createEvu,
	createRegistry,
	defineExtension,
	defineTool,
	toolNamespace,
	type ToolApi,
	type ToolCallContext,
} from "../src/index.ts";
import { createCodemodeExtension, createCodemodeTool, namespacesOf } from "../src/integrations/codemode.ts";
import { useTempDir, setupImageModels, setupFaux } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("@evu/agent/codemode sandbox execution, models, globals, and persistence", () => {
	it("rejects reserved custom globals and identifier collisions, respects budgets/namespaces/timeout/globals/completeModel/store deletes", async () => {
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		expect(() => createCodemodeExtension({ sandbox, globals: { store: () => 1 } })).toThrow("reserved global");

		const { models, faux, modelRef } = setupImageModels();

		// Identifier collision test ("a-b" and "a_b" both map to "a_b")
		const collideExt = defineExtension({
			name: "collide",
			tools: [
				defineTool({
					name: "a-b",
					description: "d1",
					parameters: Type.Object({}),
					async execute() {
						return {};
					},
				}),
				defineTool({
					name: "a_b",
					description: "d2",
					parameters: Type.Object({}),
					async execute() {
						return {};
					},
				}),
			],
		});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: "return 1;" }, { id: "col1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Collision handled."),
		]);
		const evuCol = await createEvu({
			models,
			model: modelRef,
			durable: false,
			extensions: [collideExt, createCodemodeExtension({ sandbox })],
		});
		try {
			const c = await evuCol.createConversation();
			const r = await evuCol.prompt(c, "collide");
			expect(JSON.stringify(r.view.messages)).toContain("identifier collision");
		} finally {
			await evuCol.close();
		}

		// Comprehensive codemode script exercising:
		// - tight inlineBudget (triggers "Some tools are not listed")
		// - empty namespace skipped
		// - tool with structured output, plain text output, error with empty output
		// - searchTools (with namespace & limit), describeTool (valid & unknown), describeNamespace (valid & unknown)
		// - completeModel (with concurrency limit 1, system prompt, and model response)
		// - custom global (success & throw)
		// - console.log, image output, return value, store set & delete, script error, invalid timeoutMs
		const toolsExt = defineExtension({
			name: "math-ns",
			namespace: toolNamespace("math", "Math operations"),
			tools: [
				defineTool({
					name: "math-echo",
					description: "Echoes plain text message",
					parameters: Type.Object({ msg: Type.String() }),
					async execute({ msg }) {
						return { output: [{ type: "text", text: `echo:${msg}` }] };
					},
				}),
				defineTool({
					name: "math-fail",
					description: "Always fails without text",
					parameters: Type.Object({}),
					async execute() {
						return { isError: true };
					},
				}),
			],
		});
		const emptyNsExt = defineExtension({
			name: "empty-ns",
			namespace: toolNamespace("empty", "No codemode tools"),
			tools: [
				defineTool({
					name: "model_only",
					description: "Not callable from codemode",
					parameters: Type.Object({}),
					callers: ["model"],
					async execute() {
						return {};
					},
				}),
			],
		});

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("codemode", { code: "return 1;", timeoutMs: -5 }, { id: "cm_bad_to" }),
					fauxToolCall(
						"codemode",
						{
							timeoutMs: 5000,
							code: `
								console.log("trace-line");
								const e = await tools.math_echo({ msg: "hi" });
								let failMsg = "";
								try { await tools.math_fail({}); } catch (err) { failMsg = err.message; }
								const found = await searchTools("echo", { namespace: "math", limit: 2 });
								const foundAll = await searchTools("echo");
								const desc = await describeTool("math_echo");
								let badDesc = "";
								try { await describeTool("missing_t"); } catch (err) { badDesc = err.message; }
								const ns = await describeNamespace("math");
								let badNs = "";
								try { await describeNamespace("missing_ns"); } catch (err) { badNs = err.message; }
								const [m1, m2] = await Promise.all([
									completeModel({ system: "sys", prompt: "p1" }),
									completeModel({ prompt: "p2" }),
								]);
								const cg = await customPing({ v: 1 });
								let badCg = "";
								try { await customThrow({}); } catch (err) { badCg = err.message; }
								store("k1", "v1");
								store("k2", "v2");
								return { e, failMsg, found: found.length, foundAll: foundAll.length, hasDesc: desc.length > 0, badDesc, nsTools: ns.tools.length, badNs, m1, m2, cg, badCg };
							`,
						},
						{ id: "cm_full" },
					),
				],
				{ stopReason: "toolUse" },
			),
			// Two completeModel responses
			fauxAssistantMessage("cm-model-1"),
			fauxAssistantMessage("cm-model-2"),
			// Next step deletes k1 from store and triggers a script runtime error
			fauxAssistantMessage(
				[
					fauxToolCall(
						"codemode",
						{
							code: `store("k1", undefined); return { k1: load("k1"), k2: load("k2") };`,
						},
						{ id: "cm_del" },
					),
					fauxToolCall(
						"codemode",
						{
							code: `throw new Error("script_exploded");`,
						},
						{ id: "cm_err" },
					),
					fauxToolCall(
						"codemode",
						{
							code: `// returns undefined with no output -> "OK"`,
						},
						{ id: "cm_ok" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("All codemode tests passed."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [
				toolsExt,
				emptyNsExt,
				createCodemodeExtension({
					sandbox,
					inlineBudget: 1,
					timeoutMs: 2000,
					models: { defaultModel: modelRef, maxConcurrent: 1 },
					globals: {
						customPing: (arg) => ({ pong: arg }),
						customThrow: () => {
							throw new Error("custom_boom");
						},
					},
				}),
			],
		});
		try {
			const conv = await evu.createConversation();
			const res = await evu.prompt(conv, "run codemode suite");
			expect(res.text).toBe("All codemode tests passed.");
			const trs = res.view.messages.filter((m) => m.role === "toolResult");
			expect(trs.find((m) => m.toolCallId === "cm_bad_to")?.isError).toBe(true);
			const fullTxt = JSON.stringify(trs.find((m) => m.toolCallId === "cm_full"));
			expect(fullTxt).toContain("trace-line");
			expect(fullTxt).toContain("echo:hi");
			expect(fullTxt).toContain("Tool failed");
			expect(fullTxt).toContain("cm-model-1");
			expect(fullTxt).toContain("cm-model-2");
			expect(fullTxt).toContain("custom_boom");
			expect(trs.find((m) => m.toolCallId === "cm_err")?.isError).toBe(true);
			expect(trs.find((m) => m.toolCallId === "cm_ok")?.content[0]).toMatchObject({ text: "OK" });
		} finally {
			await evu.close();
		}
	});

	it("covers @evu/agent/codemode full surface (namespacesOf, models.*, allowedModels, deferred, store fail, output spill, telemetry, structured errors, delivery order)", async () => {
		const dir = await makeTempDir("evu-cm-final-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const tel = new InMemoryTelemetryContext();
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });

		try {
			const { models, faux, model, modelRef } = setupFaux();
			const nsA = toolNamespace("alpha-ns", "Alpha tools", "Use alpha carefully for secret_instr.");
			const ext1 = defineExtension({
				name: "e1",
				namespace: nsA,
				tools: [
					defineTool({
						name: "struct_err",
						description: "Returns structured output even when isError is true",
						parameters: Type.Object({}),
						structuredOutputSchema: Type.Object({ code: Type.Number() }),
						async execute() {
							return { isError: true, structured: { code: 42 }, output: [{ type: "text", text: "failed" }] };
						},
					}),
					defineTool({
						name: "diag_err",
						description: "Fails with diagnostics only",
						parameters: Type.Object({}),
						async execute() {
							return { isError: true, diagnostics: [{ severity: "error", code: "e", message: "diag_msg" }] };
						},
					}),
					defineTool({
						name: "hidden_def",
						description: "Deferred codemode tool",
						parameters: Type.Object({}),
						deferred: true,
						async execute() {
							return { output: [{ type: "text", text: "hidden_ok" }] };
						},
					}),
				],
			});
			const ext2 = defineExtension({
				name: "e2",
				tools: [
					defineTool({
						name: "struct_err",
						description: "Duplicate ignored by namespacesOf",
						parameters: Type.Object({}),
						async execute() {
							return {};
						},
					}),
					defineTool({
						name: "unscoped_tool",
						description: "No namespace",
						parameters: Type.Object({}),
						async execute() {
							return { output: [{ type: "text", text: "u" }] };
						},
					}),
				],
			});

			// namespacesOf
			const nsMap = namespacesOf([ext1, ext2, defineExtension({ name: "empty" })]);
			expect(nsMap.get("struct_err")?.name).toBe("alpha-ns");
			expect(nsMap.has("unscoped_tool")).toBe(false);

			// Custom globals array: reserved conflict throws + valid array works
			expect(() =>
				createCodemodeTool({
					sandbox,
					globals: [{ name: "store", execute: () => 1 }],
				}),
			).toThrow("conflicts with a reserved global");

			// Register fake classifier & image models via extended models object
			const clsModel = {
				id: "cls-1",
				name: "cls-1",
				api: "openai-responses",
				provider: "faux",
				type: "classifier",
				baseUrl: "https://example.invalid",
				headers: { Authorization: "secret" },
			} as unknown as ClassifierModel<ClassifierApi>;
			const clsBlocked = { ...clsModel, id: "cls-blocked" } as unknown as ClassifierModel<ClassifierApi>;
			const imgModel = {
				id: "img-1",
				name: "img-1",
				api: "openai-images",
				provider: "faux",
				type: "image",
				baseUrl: "https://example.invalid",
			} as unknown as ImageModel<ImageApi>;
			const imgBlocked = { ...imgModel, id: "img-blocked" } as unknown as ImageModel<ImageApi>;
			const listModelsByType = (type: string, provider?: string) => {
				const all = type === "chat" ? [model] : type === "classifier" ? [clsModel, clsBlocked] : [imgModel, imgBlocked];
				return provider ? all.filter((m) => m.provider === provider) : all;
			};
			const typedModels = {
				...models,
				getModel: models.getModel.bind(models),
				streamSimple: models.streamSimple.bind(models),
				completeSimple: models.completeSimple.bind(models),
				fetchDeferred: models.fetchDeferred.bind(models),
				cancelDeferred: models.cancelDeferred.bind(models),
				getModelsOfType: listModelsByType,
				async getAvailableOfType(type: string, provider?: string) {
					return listModelsByType(type, provider);
				},
				getModelOfType(type: string, provider: string, id: string) {
					return listModelsByType(type, provider).find((m) => m.id === id);
				},
				async classify() {
					return {
						answers: { q: "yes" },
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
				async generateImages(): Promise<AssistantImages> {
					return {
						api: "openai-images" as AssistantImages["api"],
						provider: "faux",
						model: "img-1",
						output: [{ type: "image", data: "AA==", mimeType: "image/png" }],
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
					};
				},
			} as unknown as Models;

			const cmExt = createCodemodeExtension({
				sandbox,
				maxOutputTokens: Number.NaN, // fallback to default
				models: {
					defaultModel: modelRef,
					maxConcurrent: 1,
					allowedModels: [modelRef, { provider: "faux", modelId: "cls-1" }, { provider: "faux", modelId: "img-1" }],
				},
				globals: [{ name: "echoGlobal", execute: (args) => args }],
			});

			const evu = await createEvu({
				models: typedModels,
				model: modelRef,
				env,
				telemetry: tel,
				durable: true,
				extensions: [ext1, ext2, cmExt],
			});
			try {
				const conv = await evu.createConversation({ config: { extensions: [ext1.name, cmExt.name] } });
				const script = `// @options: {"max_output_tokens": 200, "timeout_ms": 15000}
const sErr = await tools.struct_err();
let diagErrMsg = "";
try { await tools.diag_err(); } catch (e) { diagErrMsg = e.message; }
const found = await searchTools("secret_instr");
const nsByJs = await describeNamespace("alpha_ns");
const chats = await models.getModelsOfType("chat", "faux");
const avail = await models.getAvailableOfType("classifier");
const one = await models.getModelOfType("image", "faux", "img-1");
const blocked = await models.getModelOfType("image", "faux", "img-blocked");
let badType = "", badProv = "", badProvAvail = "", badGetArgs = "", badCls = "", badClsCtx = "", blockedCls = "", badImg = "", badImgCtx = "", blockedImg = "";
try { await models.getModelsOfType("nope"); } catch (e) { badType = e.message; }
try { await models.getModelsOfType("chat", 123); } catch (e) { badProv = e.message; }
try { await models.getAvailableOfType("chat", 123); } catch (e) { badProvAvail = e.message; }
try { await models.getModelOfType("chat", 1, 2); } catch (e) { badGetArgs = e.message; }
try { await models.classify("bad", {}); } catch (e) { badCls = e.message; }
try { await models.classify({ provider: "faux", id: "nope" }, {}); } catch (e) { badCls = e.message; }
try { await models.classify({ provider: "faux", id: "cls-blocked" }, { state: {}, questions: {} }); } catch (e) { blockedCls = e.message; }
try { await models.classify({ provider: "faux", id: "cls-1" }, {}); } catch (e) { badClsCtx = e.message; }
const clsOk = await models.classify({ provider: "faux", id: "cls-1" }, { state: { x: 1 }, questions: { q: { type: "choice", instructions: "?", criteria: { yes: "y" } } } });
try { await models.generateImages({ provider: "faux", id: "img-blocked" }, { input: ["cat"] }); } catch (e) { blockedImg = e.message; }
try { await models.generateImages({ provider: "faux", id: "img-1" }, { input: [] }); } catch (e) { badImgCtx = e.message; }
const imgOk = await models.generateImages({ provider: "faux", id: "img-1" }, { input: ["cat"] });
const cm1 = await completeModel({ prompt: "hi", system: "sys" });
let badPrompt = "", badSys = "", badMdl = "", disMdl = "", errMdl = "";
try { await completeModel({ prompt: 1 }); } catch (e) { badPrompt = e.message; }
try { await completeModel({ system: 1 }); } catch (e) { badSys = e.message; }
try { await completeModel({ model: "x" }); } catch (e) { badMdl = e.message; }
try { await completeModel({ model: { provider: "faux", modelId: "nope" } }); } catch (e) { disMdl = e.message; }
try { await completeModel({ prompt: "trigger-err" }); } catch (e) { errMdl = e.message; }
const g = await echoGlobal("ok");
return { sErr, diagErrMsg, foundCount: found.length, nsByJs: nsByJs.name, chats: chats.length, avail: avail.length, one: one?.id, blocked, badType, badProv, badProvAvail, badGetArgs, badCls, blockedCls, badClsCtx, clsOk: clsOk.answers.q, blockedImg, badImgCtx, imgCount: imgOk.output.length, cm1, badPrompt, badSys, badMdl, disMdl, errMdl, g };`;

				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("codemode", { code: script }, { id: "cm_1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("complete-ok"),
					fauxAssistantMessage("", { stopReason: "error", errorMessage: "cm_model_err" }),
					fauxAssistantMessage("All codemode checks done."),
				]);
				const r = await evu.prompt(conv, "run full codemode");
				const tr = r.view.messages.find(
					(m): m is Extract<(typeof r.view.messages)[number], { role: "toolResult" }> =>
						m.role === "toolResult" && m.toolCallId === "cm_1",
				);
				expect(tr?.isError).toBe(false);
				const txt = tr?.content.map((b) => (b.type === "text" ? b.text : "")).join("\n") ?? "";
				expect(txt).toContain('"code":42');
				expect(txt).toContain("diag_msg");
				expect(txt).toContain("alpha-ns");
				expect(txt).toContain("were not emitted with image()");

				// Second turn: invalid timeoutMs, invalid // @options source, output truncation spilling to env temp file, and script error with stack
				faux.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall("codemode", { code: "return 1;", timeoutMs: -5 }, { id: "cm_bad_to" }),
							fauxToolCall("codemode", { code: "// @options: not-json\nreturn 1;" }, { id: "cm_bad_src" }),
							fauxToolCall(
								"codemode",
								{ code: '// @options: {"max_output_tokens": 5}\nreturn "a".repeat(200);' },
								{ id: "cm_trunc" },
							),
							fauxToolCall("codemode", { code: 'throw new Error("boom_stack");' }, { id: "cm_err" }),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Edge checks complete."),
				]);
				const r2 = await evu.prompt(conv, "codemode edges");
				const trs2 = r2.view.messages.filter((m) => m.role === "toolResult");
				expect(trs2.find((m) => m.toolCallId === "cm_bad_to")?.isError).toBe(true);
				expect(trs2.find((m) => m.toolCallId === "cm_bad_src")?.isError).toBe(true);
				const truncTr = trs2.find((m) => m.toolCallId === "cm_trunc");
				expect(JSON.stringify(truncTr?.content)).toContain("[Full output:");
				expect(JSON.stringify(trs2.find((m) => m.toolCallId === "cm_err")?.content)).toContain("boom_stack");
			} finally {
				await evu.close();
			}

			// Direct unit-level codemode edges: init-store failed/cancelled, store step failed, missing toolNames fallback,
			// completeModel abort while waiting on semaphore, order < nextDeliverySeq + LeaseLostError propagation
			const cmTool = createCodemodeTool({ sandbox, models: { defaultModel: modelRef, maxConcurrent: 1 } });
			const reg = createRegistry([ext1]);
			const makeCmApi = (
				stepImpl: (k: string, fn: (sig: AbortSignal) => Promise<JsonValue>) => Promise<unknown>,
				extra: Partial<ToolApi> = {},
			) =>
				({
					streamId: asStreamId("s-cm"),
					runId: asRunId("r-cm"),
					models,
					env,
					registry: reg.reader(),
					events: {} as EvuEngine["events"],
					stepCtx: (() => {
						const makeSc = (): StepContext =>
							({
								now: async () => 1000,
								randomSeed: async () => 1,
								step: (k: string, _p: unknown, fn: (sig: AbortSignal) => Promise<JsonValue>) => stepImpl(k, fn),
								scope: async (_n: string, fn: (sc: StepContext) => Promise<unknown>) => fn(makeSc()),
							}) as unknown as StepContext;
						return makeSc();
					})(),
					getAgentConfig: async () => ({ model: modelRef }),
					readSnapshot: async () => undefined,
					executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
					...extra,
				}) as unknown as ToolApi;
			const cmCall: ToolCallContext = {
				callId: "x1",
				name: "codemode",
				arguments: {},
				caller: "model",
				resumeCount: 0,
			};

			// init-store failed
			const initFail = await cmTool.execute(
				{ code: "return 1;" },
				makeCmApi(async () => ({ status: "failed", error: { name: "E", message: "bad" } })),
				cmCall,
				new AbortController().signal,
			);
			expect(initFail.isError).toBe(true);

			// store step failed + init-store omitting toolNames (legacy fallback)
			const storeFail = await cmTool.execute(
				{ code: 'store("k", 1); return 1;' },
				makeCmApi(async (k) => {
					if (k.endsWith("init-store")) return { status: "completed", value: { store: {} } };
					if (k.endsWith(":store")) return { status: "failed", error: { name: "E", message: "store_err" } };
					return { status: "completed", value: 1 };
				}),
				cmCall,
				new AbortController().signal,
			);
			expect(storeFail.isError).toBe(true);
			expect(storeFail.diagnostics?.[0]?.code).toBe("store_failed");

			// Out-of-order deliverySeq replay (order=2 arrives before order=1, plus order < nextDeliverySeq)
			let orderCallIdx = 0;
			const orderRes = await cmTool.execute(
				{
					code: 'const [a, b, c] = await Promise.all([describeTool("struct_err"), describeTool("diag_err"), describeTool("struct_err")]); return [Boolean(a), Boolean(b), Boolean(c)];',
				},
				makeCmApi(async (k, fn) => {
					if (k.endsWith("init-store"))
						return { status: "completed", value: { store: {}, toolNames: ["struct_err", "diag_err"] } };
					if (k === "order") {
						orderCallIdx++;
						return { status: "completed", value: orderCallIdx === 1 ? 2 : 1 };
					}
					return { status: "completed", value: await fn(new AbortController().signal) };
				}),
				cmCall,
				new AbortController().signal,
			);
			expect(orderRes.isError).toBe(false);

			// Engine control error (LeaseLostError) inside host call propagates out of codemode
			await expect(
				cmTool.execute(
					{ code: 'return await describeTool("struct_err");' },
					makeCmApi(async (k) => {
						if (k.endsWith("init-store"))
							return { status: "completed", value: { store: {}, toolNames: ["struct_err"] } };
						throw new LeaseLostError(asRunId("r"), 1);
					}),
					cmCall,
					new AbortController().signal,
				),
			).rejects.toThrow(LeaseLostError);

			// completeModel abort while queued on maxConcurrent semaphore
			let releaseFirstModel!: () => void;
			const firstModelEntered = new Promise<void>((r) => {
				releaseFirstModel = r;
			});
			const slowModels = {
				...models,
				getModel: models.getModel.bind(models),
				completeSimple: async (_m: Model<never>, _c: unknown, opts?: { signal?: AbortSignal }) => {
					releaseFirstModel();
					await new Promise<void>((_res, rej) => {
						opts?.signal?.addEventListener("abort", () => rej(opts.signal?.reason ?? new Error("Aborted")), {
							once: true,
						});
					});
					return fauxAssistantMessage("never");
				},
			} as unknown as Models;
			const acSem = new AbortController();
			const semPromise = cmTool.execute(
				{ code: 'await Promise.all([completeModel({ prompt: "a" }), completeModel({ prompt: "b" })]); return 1;' },
				makeCmApi(
					async (k, fn) => {
						if (k.endsWith("init-store")) return { status: "completed", value: { store: {}, toolNames: [] } };
						return { status: "completed", value: await fn(acSem.signal) };
					},
					{ models: slowModels },
				),
				cmCall,
				acSem.signal,
			);
			await firstModelEntered;
			await new Promise((r) => setTimeout(r, 15));
			acSem.abort(new Error("sem_cancel"));
			await expect(semPromise).rejects.toThrow("sem_cancel");
		} finally {
			await sandbox.close();
		}
	});
});
