import path from "node:path";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, Type } from "@evu/ai";
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@evu/codemode";
import type { JsonValue } from "@evu/core/json";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createDirectEngine,
	createEmptyMemoryState,
	createEngine,
	defineStateMachine,
	memoryBackend,
	memoryEngine,
	memoryStore,
	MemoryJournalBackend,
	type EvuEngine,
	type RunHandler,
	type StreamId,
} from "@evu/engine";
import { InMemoryTelemetryContext } from "@evu/telemetry";
import { describe, expect, it } from "vitest";
import { createCodemodeExtension } from "../src/integrations/codemode.ts";
import { mergeUsage } from "../src/integrations/codemode/models.ts";
import {
	createEvu,
	createServerAgent,
	createWorkflowApp,
	defineExtension,
	defineTool,
	defineWorkflow,
	WorkflowValidationError,
	type EvuReport,
	type QueueMode,
	type ToolApi,
} from "../src/index.ts";
import { makeFakePostgresPool, setupModels, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("A-to-Z audit and user-reported regressions", () => {
	it("USR-1: second createServerAgent on shared SQLite does not interrupt live turn as a crash", async () => {
		const dir = await makeTempDir("evu-shared-sqlite-");
		const dbPath = path.join(dir, "shared.sqlite");

		const fauxA = fauxProvider();
		fauxA.setResponses([
			fauxAssistantMessage([fauxToolCall("hold", {}, { id: "c-hold" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("worker-a-finished")]),
		]);
		const modelsA = createModels();
		modelsA.setProvider(fauxA.provider);
		const modelRef = { provider: fauxA.getModel().provider, modelId: fauxA.getModel().id };

		const toolStarted = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const holdExt = defineExtension({
			name: "hold-ext",
			tools: [
				defineTool({
					name: "hold",
					description: "Blocks until released",
					parameters: Type.Object({}),
					replay: "once",
					async execute() {
						toolStarted.resolve();
						await releaseTool.promise;
						return { output: [{ type: "text", text: "released" }] };
					},
				}),
			],
		});

		const workerA = await createServerAgent({
			storage: dbPath,
			models: modelsA,
			model: modelRef,
			extensions: [holdExt],
			leaseMs: 10_000,
			leaseRenewMs: 2_000,
		});
		const streamId = await workerA.createConversation();
		const turnPromise = workerA.prompt(streamId, "run hold");
		await toolStarted.promise;

		// Boot Worker B against the exact same SQLite file while Worker A holds a live lease.
		const fauxB = fauxProvider();
		const modelsB = createModels();
		modelsB.setProvider(fauxB.provider);
		const workerB = await createServerAgent({
			storage: dbPath,
			models: modelsB,
			model: modelRef,
			extensions: [holdExt],
			leaseMs: 10_000,
			leaseRenewMs: 2_000,
		});

		const runsSeenByB = await workerB.inspect();
		const liveRun = runsSeenByB.find((r) => r.streamId === streamId);
		expect(liveRun).toBeDefined();
		expect(liveRun!.state).toBe("running");
		expect(liveRun!.restartCount).toBe(0);

		// Closing Worker B while Worker A is mid-turn also leaves Worker A undisturbed.
		await workerB.close();
		releaseTool.resolve();

		const result = await turnPromise;
		expect(result.text).toBe("worker-a-finished");
		const finalRuns = await workerA.inspect();
		const completedRun = finalRuns.find((r) => r.runId === liveRun!.runId);
		expect(completedRun?.state).toBe("terminal");
		expect(completedRun?.restartCount).toBe(0);
		await workerA.close();
	});

	it("USR-1: PostgreSQL defaults multiNode: true so a peer worker preserves live runs, and createWorkflowApp forwards lease options", async () => {
		const fakePg = makeFakePostgresPool();
		try {
			const fauxA = fauxProvider();
			fauxA.setResponses([
				fauxAssistantMessage([fauxToolCall("wait_pg", {}, { id: "pg-1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("pg-ok")]),
			]);
			const modelsA = createModels();
			modelsA.setProvider(fauxA.provider);
			const modelRef = { provider: fauxA.getModel().provider, modelId: fauxA.getModel().id };

			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const ext = defineExtension({
				name: "pg-hold",
				tools: [
					defineTool({
						name: "wait_pg",
						description: "Holds",
						parameters: Type.Object({}),
						async execute() {
							entered.resolve();
							await release.promise;
							return { output: [{ type: "text", text: "done" }] };
						},
					}),
				],
			});

			const workerA = await createEvu({
				pool: fakePg.pool,
				durable: true,
				models: modelsA,
				model: modelRef,
				extensions: [ext],
				ownerId: "pg-worker-a",
				leaseMs: 15_000,
				leaseRenewMs: 3_000,
				pollIntervalMs: 1_000,
			});
			const streamId = await workerA.createConversation();
			const promptP = workerA.prompt(streamId, "go");
			await entered.promise;

			const workerB = await createEvu({
				pool: fakePg.pool,
				durable: true,
				models: modelsA,
				model: modelRef,
				extensions: [ext],
				ownerId: "pg-worker-b",
			});
			const seen = (await workerB.inspect()).find((r) => r.streamId === streamId);
			expect(seen?.state).toBe("running");
			expect(seen?.restartCount).toBe(0);
			await workerB.close();

			release.resolve();
			const res = await promptP;
			expect(res.text).toBe("pg-ok");
			const ended = (await workerA.inspect()).find((r) => r.runId === seen!.runId);
			expect(ended?.restartCount).toBe(0);
			await workerA.close();

			// WorkflowApp also forwards multiNode/ownerId/lease options and accepts typed AnyRunHandler.
			const typedHandler: RunHandler<{ readonly n: number }, { readonly doubled: number }> = {
				name: "double-num",
				version: 1,
				async run(_ctx, input) {
					return { doubled: input.n * 2 };
				},
			};
			const smHandler = defineStateMachine<
				{ readonly v: string },
				"start",
				{ readonly done: boolean },
				{ readonly out: string }
			>({
				name: "sm-echo",
				version: 1,
				initial: () => ({ phase: "start", state: { done: false } }),
				phases: {
					start: async ({ input }) => ({ kind: "done", output: { out: input.v } }),
				},
			});
			const wf = await createWorkflowApp({
				pool: fakePg.pool,
				multiNode: true,
				ownerId: "wf-node-1",
				leaseMs: 10_000,
				leaseRenewMs: 3_000,
				pollIntervalMs: 500,
				handlers: [typedHandler, smHandler],
			});
			const started = await wf.start("double-num", { n: 21 });
			expect(await started.join()).toEqual({ status: "completed", value: { doubled: 42 } });
			const smStarted = await wf.start("sm-echo", { v: "typed" });
			expect(await smStarted.join()).toEqual({ status: "completed", value: { out: "typed" } });
			await wf.close();
		} finally {
			await fakePg.close();
		}
	});

	it("USR-4: custom EvuEngine declares capabilities.durable independently of atomicEffects and triggers automatic resume", async () => {
		const inner = createDirectEngine(memoryStore());
		let resumeCalls = 0;
		const customNonAtomicDurableEngine: EvuEngine = {
			capabilities: {
				durable: true,
				atomicEffects: false,
				durableMarkers: "os-cache",
				timers: "external",
				multiNodeLeases: true,
				supportsForks: true,
			},
			events: inner.events,
			execution: {
				...inner.execution,
				async resume() {
					resumeCalls++;
					await inner.execution.resume();
				},
			},
			close: () => inner.close?.() ?? Promise.resolve(),
		};

		const evu = await createEvu({ engine: customNonAtomicDurableEngine });
		expect(evu.durable).toBe(true);
		expect(resumeCalls).toBe(1);
		await evu.close();

		// Explicit durable: false overrides capabilities.durable: true and skips resume().
		const evuOverride = await createEvu({ engine: customNonAtomicDurableEngine, durable: false });
		expect(evuOverride.durable).toBe(false);
		expect(resumeCalls).toBe(1);
		await evuOverride.close();

		// Direct engine explicitly declares capabilities.durable: false, and default createEvu() lazily constructs models.
		expect(inner.capabilities.durable).toBe(false);
		const directEvu = await createEvu({ engine: inner });
		expect(directEvu.durable).toBe(false);
		expect(typeof directEvu.models.getModel).toBe("function");
		await directEvu.close();
		await inner.close?.();
	});

	it("initializes extensions before resuming their queued work", async () => {
		const engine = await memoryEngine();
		const streamId = asStreamId("extension-init");
		const runId = asRunId("extension-init-run");
		let resource: string | undefined;
		const handler: RunHandler = {
			name: "read-extension-resource",
			version: 1,
			run: async () => resource ?? null,
		};
		try {
			await engine.events.createStream(streamId);
			await engine.execution.startRun({
				streamId,
				runId,
				requestId: asRequestId("extension-init-request"),
				handler: handler.name,
				input: {},
				pinned: {},
				startSeq: 0,
			});
			const evu = await createEvu({
				engine: {
					capabilities: engine.capabilities,
					events: engine.events,
					execution: {
						...engine.execution,
						async resume() {
							await engine.execution.resume();
							await engine.execution.waitForRun(runId);
						},
					},
				},
				extensions: [
					defineExtension({
						name: "extension-resource",
						handlers: [handler],
						async init() {
							resource = await Promise.resolve("ready");
						},
					}),
				],
			});
			try {
				expect(await engine.execution.waitForRun(runId)).toEqual({ status: "completed", value: "ready" });
			} finally {
				await evu.close();
			}
		} finally {
			await engine.close();
		}
	});

	it("releases registered handlers when extension installation fails", async () => {
		const engine = await memoryEngine();
		const registered = new Set<string>();
		const handler: RunHandler = { name: "shared-handler", version: 1, run: async () => null };
		try {
			await expect(
				createEvu({
					engine: {
						capabilities: engine.capabilities,
						events: engine.events,
						execution: {
							...engine.execution,
							registerHandler(handler) {
								engine.execution.registerHandler(handler);
								registered.add(handler.name);
							},
							unregisterHandler(name) {
								engine.execution.unregisterHandler?.(name);
								registered.delete(name);
							},
						},
					},
					extensions: [
						defineExtension({ name: "first", handlers: [handler] }),
						defineExtension({ name: "second", handlers: [handler] }),
					],
				}),
			).rejects.toThrow(/shared-handler.*conflicts/);
			expect(registered.size).toBe(0);
		} finally {
			await engine.close();
		}
	});

	it("checks the Code Mode fingerprint before executing host calls", async () => {
		const { models, faux, modelRef } = setupModels();
		const backend = memoryBackend();
		const engine = await createEngine(backend);
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		const finishRead = Promise.withResolvers<void>();
		const hostCallReceived = Promise.withResolvers<void>();
		const start = sandbox.start.bind(sandbox);
		sandbox.start = (code, options) =>
			start(code, {
				...options,
				onCall(call) {
					options.onCall(call);
					setImmediate(hostCallReceived.resolve);
				},
			});
		let effects = 0;
		const getRecord = backend.events.getRecord.bind(backend.events);
		backend.events.getRecord = async (namespace, key) => {
			if (namespace === "ark.codemode.fingerprint") await finishRead.promise;
			return getRecord(namespace, key);
		};
		const evu = await createEvu({
			engine,
			durable: false,
			models,
			model: modelRef,
			extensions: [
				createCodemodeExtension({ models: false, sandbox }),
				defineExtension({
					name: "counter",
					tools: [
						defineTool({
							name: "count",
							description: "Increments a local counter",
							parameters: Type.Object({}),
							execute: async () => ({ structured: ++effects }),
						}),
					],
				}),
			],
		});
		try {
			const streamId = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("codemode", { code: "return await tools.count({});" }, { id: "check-fingerprint" })],
					{ stopReason: "toolUse" },
				),
			]);
			const submission = await evu.submit(streamId, "Count");
			const runId = submission.runId!;
			await engine.events.compareAndSetRecord(
				"ark.codemode.fingerprint",
				`${runId}:s0:t0:check-fingerprint`,
				null,
				"earlier-fingerprint",
			);
			await evu.resume();
			await hostCallReceived.promise;
			finishRead.resolve();
			await expect(engine.execution.waitForRun(runId)).rejects.toThrow(/fingerprint diverged/);
			expect(effects).toBe(0);
		} finally {
			finishRead.resolve();
			await evu.close();
			await engine.close();
			await sandbox.close();
		}
	});

	it.each([
		{ receipt: "current foreground", legacy: false, nested: false },
		{ receipt: "legacy foreground", legacy: true, nested: false },
		{ receipt: "legacy nested", legacy: true, nested: true },
	])("recovers an interrupted tool with a $receipt preparation receipt", async ({ legacy, nested }) => {
		const { models, faux, modelRef } = setupModels();
		const entered = Promise.withResolvers<void>();
		const state = createEmptyMemoryState();
		let effects = 0;
		const extension = defineExtension({
			name: "record-effect",
			tools: [
				defineTool({
					name: "record",
					description: "Records an external effect",
					parameters: Type.Object({}),
					async execute() {
						if (++effects === 1) {
							entered.resolve();
							await new Promise<never>(() => {});
						}
						return { output: [{ type: "text", text: "recorded" }] };
					},
				}),
				defineTool({
					name: "invoke",
					description: "Runs the effect as a durable child tool",
					parameters: Type.Object({}),
					replay: "safe",
					execute: (_args, api) => api.executeTool("record", {}, { durable: true, wait: true }),
				}),
			],
		});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall(nested ? "invoke" : "record", {}, { id: "record" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("recovered"),
		]);
		const engine = await createEngine(new MemoryJournalBackend({}, state));
		const first = await createEvu({
			engine,
			models,
			model: modelRef,
			extensions: [extension],
			...(legacy ? { config: { defaultToolReplay: "safe" } } : {}),
		});
		const streamId = await first.createConversation();
		const submission = await first.submit(streamId, "Record it");
		await entered.promise;
		engine.abortForCrashTest();
		await first.close();
		await engine.close();

		if (legacy) {
			const key = asStepKey(nested ? "nested:prepare" : "step:0:prepare");
			const journal = [...state.journalByRun.values()].find((rows) => rows.has(key))!;
			const prep = journal.get(key)!;
			const { defaultToolReplay, ...priorShape } = prep.value as Record<string, JsonValue>;
			expect(defaultToolReplay).toBe("safe");
			journal.set(key, { ...prep, value: nested ? { ...priorShape, defaultToolReplay: null } : priorShape });
		}

		const reopenedEngine = await createEngine(new MemoryJournalBackend({}, state));
		const reopened = await createEvu({ engine: reopenedEngine, models, model: modelRef, extensions: [extension] });
		try {
			await reopenedEngine.execution.waitForRun(submission.runId!);
			const view = await reopened.view(streamId);
			expect(effects).toBe(legacy ? 2 : 1);
			expect(JSON.stringify(view.messages)).toContain(legacy ? "recorded" : "tool_uncertain");
			expect(JSON.stringify(view.messages)).toContain("recovered");
		} finally {
			await reopened.close();
			await reopenedEngine.close();
		}
	});

	it("AGT-1 & AGT-7: foreground abort(streamId) cascades to waited nested tools, hook tasks, and overflow compaction", async () => {
		// 1. Waited nested tool child run & waited hook task cancel on foreground abort (without background: true),
		//    while background nested tool child survives foreground abort.
		const nestedStarted = Promise.withResolvers<void>();
		const bgStarted = Promise.withResolvers<void>();
		const bgDone = Promise.withResolvers<void>();
		let nestedAborted = false;
		let bgAborted = false;

		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("parent_tool", {}, { id: "tc-p" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("done")]),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const modelRef = { provider: faux.getModel().provider, modelId: faux.getModel().id };

		const evu = await createEvu({
			durable: true,
			models,
			model: modelRef,
			extensions: [
				defineExtension({
					name: "cascade-ext",
					tools: [
						defineTool({
							name: "child_fg",
							description: "Foreground nested child",
							parameters: Type.Object({}),
							async execute(_args, _api, _call, signal) {
								nestedStarted.resolve();
								await new Promise<void>((resolve) => {
									signal.addEventListener(
										"abort",
										() => {
											nestedAborted = true;
											resolve();
										},
										{ once: true },
									);
								});
								return { output: [{ type: "text", text: "aborted" }] };
							},
						}),
						defineTool({
							name: "child_bg",
							description: "Background nested child",
							parameters: Type.Object({}),
							async execute(_args, _api, _call, signal) {
								bgStarted.resolve();
								signal.addEventListener("abort", () => {
									bgAborted = true;
								});
								await bgDone.promise;
								return { output: [{ type: "text", text: "bg-ok" }] };
							},
						}),
						defineTool({
							name: "parent_tool",
							description: "Spawns background then foreground nested tools",
							parameters: Type.Object({}),
							async execute(_args, api, _call, signal) {
								await api.executeTool("child_bg", {}, { durable: true, wait: false });
								await bgStarted.promise;
								return api.executeTool("child_fg", {}, { durable: true, wait: true, signal });
							},
						}),
					],
				}),
			],
		});

		const streamId = await evu.createConversation();
		const sub = await evu.submit(streamId, "start nested");
		await nestedStarted.promise;

		await evu.abort(streamId);
		const settled = await sub.wait();
		expect(settled.state).toBe("unanswered");
		expect(nestedAborted).toBe(true);
		expect(bgAborted).toBe(false);

		bgDone.resolve();
		await evu.waitForIdle();
		await evu.close();

		// 2. Overflow compaction cancels on foreground abort and takes the RUN_CANCELLED branch in model-step.
		const compactEntered = Promise.withResolvers<void>();
		let compactAborted = false;
		const {
			models: modelsOvf,
			faux: fauxOvf,
			modelRef: ovfModelRef,
		} = setupModels({
			contextWindow: 1_000,
			maxTokens: 200,
		});
		fauxOvf.setResponses([
			fauxAssistantMessage([fauxText("seed 1")]),
			fauxAssistantMessage([], {
				stopReason: "error",
				errorMessage: "prompt is too long: maximum context length exceeded",
			}),
			async (_ctx, opts) => {
				compactEntered.resolve();
				await new Promise<void>((resolve) => {
					opts?.signal?.addEventListener(
						"abort",
						() => {
							compactAborted = true;
							resolve();
						},
						{ once: true },
					);
				});
				return fauxAssistantMessage([], { stopReason: "aborted" });
			},
		]);
		const evuOvf = await createEvu({
			durable: true,
			models: modelsOvf,
			model: ovfModelRef,
			config: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 100 } },
		});
		const ovfStream = await evuOvf.createConversation();
		await evuOvf.prompt(ovfStream, "turn one with enough content for a compaction cut");
		const ovfSub = await evuOvf.submit(ovfStream, "turn two triggers overflow");
		await compactEntered.promise;
		await evuOvf.abort(ovfStream);
		const ovfSettled = await ovfSub.wait();
		expect(ovfSettled.state).toBe("unanswered");
		expect(compactAborted).toBe(true);
		await evuOvf.close();

		// Direct engine: cancelling the overflow compaction child directly hits compactOut.status === "cancelled".
		const directEntered = Promise.withResolvers<void>();
		const {
			models: modelsOvf2,
			faux: fauxOvf2,
			modelRef: ovfModelRef2,
		} = setupModels({
			contextWindow: 1_000,
			maxTokens: 200,
		});
		fauxOvf2.setResponses([
			fauxAssistantMessage([fauxText("seed 1")]),
			fauxAssistantMessage([], {
				stopReason: "error",
				errorMessage: "prompt is too long: maximum context length exceeded",
			}),
			async (_ctx, opts) => {
				directEntered.resolve();
				await new Promise<void>((resolve) => opts?.signal?.addEventListener("abort", () => resolve(), { once: true }));
				return fauxAssistantMessage([], { stopReason: "aborted" });
			},
		]);
		const evuOvf2 = await createEvu({
			durable: false,
			models: modelsOvf2,
			model: ovfModelRef2,
			config: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 100 } },
		});
		const ovfStream2 = await evuOvf2.createConversation();
		await evuOvf2.prompt(ovfStream2, "turn one with enough content for a compaction cut");
		const ovfSub2 = await evuOvf2.submit(ovfStream2, "turn two triggers overflow");
		await directEntered.promise;
		const compactRun = (await evuOvf2.inspect()).find((r) => r.handlerName === "ark.compact");
		expect(compactRun).toBeDefined();
		await evuOvf2.engine.execution.cancel(compactRun!.runId, "run_cancelled");
		const ovfSettled2 = await ovfSub2.wait();
		expect(ovfSettled2.state).toBe("unanswered");
		await evuOvf2.close();
	});

	it("AGT-2: api.outputWindow reflects tool.outputLimits (default, custom tail, false, and head)", async () => {
		const seen: Record<string, ToolApi["outputWindow"]> = {};
		const faux = fauxProvider();
		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall("t_default", {}, { id: "c1" }),
					fauxToolCall("t_tail", {}, { id: "c2" }),
					fauxToolCall("t_false", {}, { id: "c3" }),
					fauxToolCall("t_head", {}, { id: "c4" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage([fauxText("ok")]),
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const evu = await createEvu({
			models,
			model: { provider: faux.getModel().provider, modelId: faux.getModel().id },
			extensions: [
				defineExtension({
					name: "win-ext",
					tools: [
						defineTool({
							name: "t_default",
							description: "default limits",
							parameters: Type.Object({}),
							async execute(_a, api) {
								seen.default = api.outputWindow;
								return { output: [{ type: "text", text: "ok" }] };
							},
						}),
						defineTool({
							name: "t_tail",
							description: "custom tail limits",
							parameters: Type.Object({}),
							outputLimits: { keep: "tail", maxBytes: 4096, maxLines: 50 },
							async execute(_a, api) {
								seen.tail = api.outputWindow;
								return { output: [{ type: "text", text: "ok" }] };
							},
						}),
						defineTool({
							name: "t_false",
							description: "disabled limits",
							parameters: Type.Object({}),
							outputLimits: false,
							async execute(_a, api) {
								seen.false = api.outputWindow;
								return { output: [{ type: "text", text: "ok" }] };
							},
						}),
						defineTool({
							name: "t_head",
							description: "head limits",
							parameters: Type.Object({}),
							outputLimits: { keep: "head", maxBytes: 2048, maxLines: 20 },
							async execute(_a, api) {
								seen.head = api.outputWindow;
								return { output: [{ type: "text", text: "ok" }] };
							},
						}),
					],
				}),
			],
		});
		const streamId = await evu.createConversation();
		await evu.prompt(streamId, "check windows");
		expect(seen.default?.maxBytes).toBe(50 * 1024);
		expect(seen.default?.maxLines).toBe(2000);
		expect(seen.tail?.maxBytes).toBe(4096);
		expect(seen.tail?.maxLines).toBe(50);
		expect(seen.false).toBeUndefined();
		expect(seen.head).toBeUndefined();
		await evu.close();
	});

	it("AGT-3: lazy options.models and options.config hot-reload, and safeReport catches stream, wake, tool.cancel, and onReport errors", async () => {
		const faux1 = fauxProvider({ provider: "faux-1" });
		faux1.setResponses([fauxAssistantMessage([fauxText("from-models-1")])]);
		const models1 = createModels();
		models1.setProvider(faux1.provider);

		const faux2 = fauxProvider({ provider: "faux-2" });
		faux2.setResponses([fauxAssistantMessage([fauxText("from-models-2")])]);
		const models2 = createModels();
		models2.setProvider(faux2.provider);

		let activeModels = models1;
		let activeSystemPrompt = "prompt-v1";
		let activeModelRef = { provider: faux1.getModel().provider, modelId: faux1.getModel().id };
		const reports: EvuReport[] = [];
		let throwOnReport = false;
		const telemetry = new InMemoryTelemetryContext();

		const cancelEntered = Promise.withResolvers<void>();
		const evu = await createEvu({
			durable: true,
			telemetry,
			models: () => activeModels,
			config: () => ({ model: activeModelRef, systemPrompt: activeSystemPrompt }),
			stream: {
				emit() {
					throw new Error("stream boom");
				},
			},
			onWake() {
				throw new Error("wake boom");
			},
			onReport(report) {
				reports.push(report);
				if (throwOnReport) throw new Error("report handler boom");
			},
			extensions: [
				defineExtension({
					name: "lazy-ext",
					init(runtime) {
						// Extension.init receives strongly-typed EvuInstance!
						expect(typeof runtime.createConversation).toBe("function");
					},
					tools: [
						defineTool({
							name: "bad_cancel",
							description: "Throws in cancel hook",
							replay: "safe",
							parameters: Type.Object({}),
							async execute(_a, _api, _call, signal) {
								cancelEntered.resolve();
								await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
								return { output: [{ type: "text", text: "aborted" }] };
							},
							async cancel() {
								throw new Error("cancel boom");
							},
						}),
					],
				}),
			],
		});

		// Same raw Models instance returns memoized wrapped reference.
		const wrappedA = evu.models;
		const wrappedB = evu.models;
		expect(wrappedA).toBe(wrappedB);

		const s1 = await evu.createConversation();
		const res1 = await evu.prompt(s1, "first");
		expect(res1.text).toBe("from-models-1");
		expect((await evu.getConfig(s1)).systemPrompt).toBe("prompt-v1");

		// Hot-swap models & config without recreating Evu.
		activeModels = models2;
		activeModelRef = { provider: faux2.getModel().provider, modelId: faux2.getModel().id };
		activeSystemPrompt = "prompt-v2";
		expect(evu.models).not.toBe(wrappedA);

		const s2 = await evu.createConversation();
		const res2 = await evu.prompt(s2, "second");
		expect(res2.text).toBe("from-models-2");
		expect((await evu.getConfig(s2)).systemPrompt).toBe("prompt-v2");

		// Trigger wake_listener_error and throwing onReport safety.
		throwOnReport = true;
		await evu.wake();
		throwOnReport = false;

		// Trigger tool_cancel_error.
		faux2.setResponses([
			fauxAssistantMessage([fauxToolCall("bad_cancel", {}, { id: "bc-1" })], { stopReason: "toolUse" }),
		]);
		const subCancel = await evu.submit(s2, "cancel me");
		await cancelEntered.promise;
		await evu.abort(s2);
		await subCancel.wait();

		expect(reports.some((r) => r.type === "stream_error")).toBe(true);
		expect(reports.some((r) => r.type === "wake_listener_error")).toBe(true);
		expect(reports.some((r) => r.type === "tool_cancel_error" && r.detail === "bad_cancel")).toBe(true);
		await evu.close();
	});

	it("AGT-4, AGT-5, AGT-6, AGT-8: codemode mergeUsage fields, runtime-wide waitForIdle, forkConversation config override, and transactional notify", async () => {
		// AGT-4: mergeUsage preserves cacheWrite1h, reasoning, imageOutput
		const merged = mergeUsage(
			{
				input: 10,
				output: 5,
				cacheRead: 1,
				cacheWrite: 2,
				cacheWrite1h: 3,
				reasoning: 7,
				imageOutput: 1,
				totalTokens: 29,
				cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
			},
			{
				input: 4,
				output: 6,
				cacheRead: 0,
				cacheWrite: 1,
				cacheWrite1h: 2,
				reasoning: 5,
				imageOutput: 2,
				totalTokens: 20,
				cost: { input: 0.04, output: 0.06, cacheRead: 0, cacheWrite: 0, total: 0.1 },
			},
		);
		expect(merged.cacheWrite1h).toBe(5);
		expect(merged.reasoning).toBe(12);
		expect(merged.imageOutput).toBe(3);

		// AGT-5 & AGT-6: runtime-wide waitForIdle + forkConversation config override + QueueMode type check
		const queueMode: QueueMode = "all";
		const faux = fauxProvider();
		const gate1 = Promise.withResolvers<void>();
		const gate2 = Promise.withResolvers<void>();
		const releaseAll = Promise.withResolvers<void>();
		let calls = 0;
		faux.setResponses([
			async () => {
				calls++;
				if (calls === 1) gate1.resolve();
				else gate2.resolve();
				await releaseAll.promise;
				return fauxAssistantMessage([fauxText(`reply-${calls}`)]);
			},
			async () => {
				calls++;
				if (calls === 1) gate1.resolve();
				else gate2.resolve();
				await releaseAll.promise;
				return fauxAssistantMessage([fauxText(`reply-${calls}`)]);
			},
		]);
		const models = createModels();
		models.setProvider(faux.provider);
		const modelRef = { provider: faux.getModel().provider, modelId: faux.getModel().id };
		const dir = await makeTempDir("evu-txn-notify-");
		const evu = await createEvu({
			storage: path.join(dir, "notify.sqlite"),
			durable: true,
			models,
			model: modelRef,
			config: { steeringMode: queueMode },
		});

		const parent = await evu.createConversation({
			config: { systemPrompt: "parent-sys", cwd: "/parent", thinkingLevel: "low" },
		});
		const other = await evu.createConversation();
		const sub1 = await evu.submit(parent, "work 1");
		const sub2 = await evu.submit(other, "work 2");
		await Promise.all([gate1.promise, gate2.promise]);

		// Runtime-wide waitForIdle respects AbortSignal
		const ac = new AbortController();
		ac.abort(new Error("idle-aborted"));
		await expect(evu.waitForIdle(ac.signal)).rejects.toThrow("idle-aborted");

		// Runtime-wide waitForIdle waits until BOTH conversations settle
		let idleDone = false;
		const idlePromise = evu.waitForIdle().then(() => {
			idleDone = true;
		});
		await new Promise((r) => setTimeout(r, 15));
		expect(idleDone).toBe(false);
		releaseAll.resolve();
		await idlePromise;
		expect(idleDone).toBe(true);
		expect((await sub1.wait()).state).toBe("done");
		expect((await sub2.wait()).state).toBe("done");

		// AGT-6: forkConversation with config override inherits unmodified parent settings and overrides specified keys
		const parentStream = (await evu.events.getStream(parent))!;
		const forkSeq = parentStream.nextSeq - 1;
		const forked = await evu.forkConversation(parent, forkSeq, {
			config: { systemPrompt: "forked-sys", thinkingLevel: "high", cwd: undefined },
		});
		const forkedCfg = await evu.getConfig(forked);
		expect(forkedCfg.systemPrompt).toBe("forked-sys");
		expect(forkedCfg.thinkingLevel).toBe("high");
		expect(forkedCfg.cwd).toBe("/parent");
		expect((await evu.getConfig(parent)).systemPrompt).toBe("parent-sys");

		// AGT-8: admitInTransaction preserves options.notify in SubmissionRecord
		const notifyTarget = { runId: (await evu.inspect())[0]!.runId, name: "inbox_placed" };
		const sqliteFile = path.join(dir, "tx-direct.sqlite");
		const { openNodeSqliteJournalBackend } = await import("@evu/engine/sqlite/node");
		const { createEngine } = await import("@evu/engine");
		const backend = await openNodeSqliteJournalBackend(sqliteFile);
		const txEngine = await createEngine(backend);
		const txEvu = await createEvu({ engine: txEngine, models, model: modelRef });
		const txStream: StreamId = asStreamId("conv:tx-notify");
		await txEvu.createConversation({ id: txStream });
		let txSubId = "";
		await backend.db.transaction(async (tx) => {
			const admitted = await txEvu.admitInTransaction(tx, txStream, "tx message", {
				notify: notifyTarget,
			});
			txSubId = admitted.submissionId;
		});
		const handle = await txEvu.submission(txSubId);
		const rec = await handle?.status();
		expect(rec?.notify).toEqual(notifyTarget);

		await txEvu.close();
		await txEngine.close();
		await evu.close();
	});

	it("USR-5: defineWorkflow ties TypeBox input/output schemas to workflow names at compile time and validates on start, execution, and replay", async () => {
		const dir = await makeTempDir("evu-workflow-schema-");
		const dbPath = path.join(dir, "wf.sqlite");

		// Invalid defineWorkflow definitions rejected eagerly
		expect(() =>
			defineWorkflow({
				name: "   ",
				input: Type.Number(),
				output: Type.Number(),
				run: async (_ctx, n) => n,
			}),
		).toThrow(RangeError);
		expect(() =>
			defineWorkflow({
				name: "bad.version",
				version: 0,
				input: Type.Number(),
				output: Type.Number(),
				run: async (_ctx, n) => n,
			}),
		).toThrow(RangeError);
		expect(() =>
			defineWorkflow({
				name: "bad.version.float",
				version: 1.5,
				input: Type.Number(),
				output: Type.Number(),
				run: async (_ctx, n) => n,
			}),
		).toThrow(RangeError);

		let stepExecutions = 0;
		const doubleWf = defineWorkflow({
			name: "math.double",
			input: Type.Number(),
			output: Type.Number(),
			async run(ctx, n) {
				const computed = await ctx.step(
					asStepKey("compute"),
					"safe",
					async () => {
						stepExecutions++;
						return n * 2;
					},
					{ kind: "custom" },
				);
				if (computed.status !== "completed") throw new Error("step failed");
				const sig = await ctx.waitForSignal(asStepKey("confirm"), "go");
				if (sig.status !== "signaled") throw new Error("not signaled");
				return computed.value as number;
			},
		});

		const orderWf = defineWorkflow({
			name: "order.create",
			version: 2,
			supportsAbortHook: true,
			input: Type.Object({ count: Type.Number(), note: Type.Optional(Type.String()) }),
			output: Type.Object({ total: Type.Number(), hasNote: Type.Boolean() }),
			migrate: (_fromVersion, raw) => {
				const old = raw as { readonly qty: number };
				return { count: old.qty };
			},
			async run(_ctx, input) {
				return { total: input.count * 10, hasNote: input.note !== undefined };
			},
		});

		const rawSm = defineStateMachine({
			name: "fsm.echo",
			version: 1,
			replayCompatibleWith: [1],
			initial: (input: { readonly text: string }) => ({ phase: "done" as const, state: { text: input.text } }),
			phases: {
				done: async ({ state }) => ({ kind: "done", output: { echoed: state.text } }),
			},
		});
		const smWf = defineWorkflow({
			name: "fsm.echo",
			input: Type.Object({ text: Type.String() }),
			output: Type.Object({ echoed: Type.String() }),
			handler: rawSm,
		});

		const badOutputWf = defineWorkflow({
			name: "math.bad_output",
			input: Type.Number(),
			output: Type.Number(),
			async run() {
				return "not-a-number" as unknown as number;
			},
		});

		const app1 = await createWorkflowApp({
			storage: dbPath,
			workflows: [doubleWf, orderWf, smWf, badOutputWf],
		});

		// Compile-time strict checks (enforced by tsc -p tsconfig.json):
		const typeChecks = async () => {
			// @ts-expect-error string is not assignable to number input
			await app1.start("math.double", "not-a-number");
			// @ts-expect-error unknown workflow name rejected
			await app1.start("unknown.workflow", 1);
			// @ts-expect-error caller cannot fabricate input/result type arguments on start()
			await app1.start<string, { bogus: boolean }>("math.double", "not-a-number");
			const okHandle = await app1.start("math.double", 21);
			const out = await okHandle.join();
			if (out.status === "completed") {
				const validNum: number = out.value;
				// @ts-expect-error result type follows output schema (number), not caller-declared shape
				const bogus: { bogus: boolean } = out.value;
				void validNum;
				void bogus;
			}
		};
		void typeChecks;

		// Plain typed RunHandler also enforces input & output types on createWorkflowApp({ handlers })
		const plainNumHandler: RunHandler<number, number> = {
			name: "plain.double",
			version: 1,
			async run(_ctx, n) {
				return n * 2;
			},
		};
		const plainApp = await createWorkflowApp({ durable: false, handlers: [plainNumHandler] });
		const plainTypeChecks = async () => {
			// @ts-expect-error plain RunHandler<number, number> rejects string input
			await plainApp.start("plain.double", "bad");
			const ph = await plainApp.start("plain.double", 5);
			const po = await ph.join();
			if (po.status === "completed") {
				// @ts-expect-error plain RunHandler<number, number> output is number
				const badRes: string = po.value;
				void badRes;
			}
		};
		void plainTypeChecks;
		expect(await (await plainApp.start("plain.double", 5)).join()).toEqual({ status: "completed", value: 10 });
		await plainApp.close();

		// Runtime start validation rejects mismatched root & nested inputs and non-JSON BEFORE persisting a run
		const beforeCount = (await app1.inspect()).length;
		await expect(app1.start("math.double", "not-a-number" as unknown as number)).rejects.toSatisfy(
			(err: unknown) =>
				err instanceof WorkflowValidationError &&
				err.stage === "input" &&
				err.phase === "start" &&
				err.workflow === "math.double" &&
				err.issues.length > 0,
		);
		await expect(app1.start("order.create", { count: "bad" } as unknown as { count: number })).rejects.toSatisfy(
			(err: unknown) =>
				err instanceof WorkflowValidationError &&
				err.stage === "input" &&
				err.phase === "start" &&
				err.issues.some((issue) => issue.path === "/count"),
		);
		await expect(app1.start("math.double", Number.NaN)).rejects.toSatisfy(
			(err: unknown) => err instanceof WorkflowValidationError && err.stage === "input" && err.phase === "start",
		);
		expect((await app1.inspect()).length).toBe(beforeCount);

		// Optional undefined properties are omitted cleanly for JSON storage
		const orderHandle = await app1.start("order.create", { count: 3, note: undefined });
		expect(await orderHandle.join()).toEqual({ status: "completed", value: { total: 30, hasNote: false } });

		// Persisted v1 run replays through migrate() and validates migrated input against v2 schema
		const migDb = path.join(dir, "wf-migrate.sqlite");
		const orderV1 = defineWorkflow({
			name: "order.create",
			version: 1,
			input: Type.Object({ qty: Type.Number() }),
			output: Type.Object({ total: Type.Number(), hasNote: Type.Boolean() }),
			async run(ctx, input) {
				await ctx.waitForSignal(asStepKey("hold-v1"), "upgrade");
				return { total: input.qty * 10, hasNote: false };
			},
		});
		const migApp1 = await createWorkflowApp({ storage: migDb, workflows: [orderV1] });
		const migRun = await migApp1.start("order.create", { qty: 4 }, { requestId: "wf-mig-1" });
		for (let i = 0; i < 40; i++) {
			const r = (await migApp1.inspect()).find((item) => item.runId === migRun.runId);
			if (r?.state === "sleeping") break;
			await new Promise((r) => setTimeout(r, 15));
		}
		await migApp1.close();
		const migApp2 = await createWorkflowApp({ storage: migDb, workflows: [orderWf] });
		expect(await migApp2.signal(migRun.runId, "upgrade", true)).toBe("delivered");
		expect(await migApp2.engine.execution.waitForRun(migRun.runId)).toEqual({
			status: "completed",
			value: { total: 40, hasNote: false },
		});
		await migApp2.close();

		// State machine wrapped via defineWorkflow validates input & output
		const smHandle = await app1.start("fsm.echo", { text: "hello" });
		expect(await smHandle.join()).toEqual({ status: "completed", value: { echoed: "hello" } });

		// Handler returning invalid output fails with WorkflowValidationError (output/complete)
		const badOutHandle = await app1.start("math.bad_output", 5);
		const badOutOutcome = await badOutHandle.join();
		expect(badOutOutcome.status).toBe("failed");
		if (badOutOutcome.status === "failed") {
			expect(badOutOutcome.error.name).toBe("WorkflowValidationError");
			expect(badOutOutcome.error.message).toContain("output validation failed (complete)");
		}

		// Start a durable workflow that parks on a signal, then close and replay on a fresh app instance
		const parkedHandle = await app1.start("math.double", 21, { requestId: "wf-replay-21" });
		for (let i = 0; i < 40; i++) {
			const r = (await app1.inspect()).find((item) => item.runId === parkedHandle.runId);
			if (r?.state === "sleeping") break;
			await new Promise((r) => setTimeout(r, 15));
		}
		expect(stepExecutions).toBe(1);

		// Also inject a persisted run with corrupt input directly via engine.execution.startRun (bypassing start())
		const corruptStream = asStreamId("wf:corrupt-replay");
		await app1.engine.events.createStream(corruptStream);
		const corruptRunId = asRunId("run:corrupt-replay");
		await app1.engine.execution.startRun({
			streamId: corruptStream,
			runId: corruptRunId,
			requestId: asRequestId("req:corrupt-replay"),
			handler: "math.double",
			input: "corrupt-persisted-string",
			pinned: {},
			startSeq: 0,
		});
		const corruptOutcome = await app1.engine.execution.waitForRun(corruptRunId);
		expect(corruptOutcome.status).toBe("failed");
		if (corruptOutcome.status === "failed") {
			expect(corruptOutcome.error.name).toBe("WorkflowValidationError");
			expect(corruptOutcome.error.message).toContain("input validation failed (replay)");
		}

		await app1.close();

		// Reopen on fresh WorkflowApp instance: replays parked workflow without re-running step 1!
		const app2 = await createWorkflowApp({
			storage: dbPath,
			workflows: [doubleWf],
		});
		expect(await app2.signal(parkedHandle.runId, "go", true)).toBe("delivered");
		const replayedHandle = await app2.start("math.double", 21, { requestId: "wf-replay-21" });
		expect(replayedHandle.deduplicated).toBe(true);
		expect(await replayedHandle.join()).toEqual({ status: "completed", value: 42 });
		expect(stepExecutions).toBe(1);
		await app2.close();

		// Persisted completed output violating a tightened outputSchema is caught on deduplicated join()
		const tightenedWf = defineWorkflow({
			name: "math.double",
			input: Type.Number(),
			output: Type.Number({ minimum: 100 }),
			async run(_ctx, n) {
				return n * 10;
			},
		});
		const app3 = await createWorkflowApp({ storage: dbPath, workflows: [tightenedWf] });
		const staleOutHandle = await app3.start("math.double", 21, { requestId: "wf-replay-21" });
		expect(staleOutHandle.deduplicated).toBe(true);
		await expect(staleOutHandle.join()).rejects.toSatisfy(
			(err: unknown) => err instanceof WorkflowValidationError && err.stage === "output" && err.phase === "replay",
		);
		await app3.close();

		// Dynamic registerWorkflow chaining + registerHandler overriding schema cleanly
		const baseEng = await memoryEngine();
		const baseApp = await createWorkflowApp({ engine: baseEng, durable: true });
		const typedDynamic = baseApp.registerWorkflow(smWf);
		const dynamicChecks = async () => {
			// @ts-expect-error chained registerWorkflow enforces input schema
			await typedDynamic.start("fsm.echo", { text: 123 });
		};
		void dynamicChecks;
		expect(await (await typedDynamic.start("fsm.echo", { text: "dyn" })).join()).toEqual({
			status: "completed",
			value: { echoed: "dyn" },
		});
		baseApp.registerHandler({
			name: "fsm.echo",
			version: 1,
			async run(_ctx, input) {
				return input;
			},
		});
		expect(await (await baseApp.start("fsm.echo", 999)).join()).toEqual({ status: "completed", value: 999 });
		await baseApp.close();
		await baseEng.close();
	});
});
