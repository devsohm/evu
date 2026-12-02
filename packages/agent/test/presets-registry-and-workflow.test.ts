import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { Type, fauxAssistantMessage, type Models } from "@evu/ai";
import {
	ExpectedHeadMismatchError,
	asRequestId,
	asRunId,
	asStreamId,
	memoryEngine,
	type EvuEngine,
	type StepContext,
} from "@evu/engine";
import { NodeExecutionEnv } from "@evu/env/node";
import { InMemoryTelemetryContext } from "@evu/telemetry";
import { createAssistantEvent } from "../src/history/entries.ts";
import {
	COMPACTION_HANDLER,
	COMPACTION_STATE_NAMESPACE,
	LIVE_PARTIAL_SNAPSHOT_KIND,
	PROVIDER_SESSION_SNAPSHOT_KIND,
	SUBMISSIONS_NAMESPACE,
	SubmissionRejectedError,
	createEvu,
	createRegistry,
	createToolSearchTool,
	createWorkflowApp,
	defineExtension,
	defineTool,
	defineWorkflow,
	section,
	subagentExtension,
	submitToStream,
	toolNamespace,
	type EvuReport,
	type ToolApi,
} from "../src/index.ts";
import { resolveStorageEngine } from "../src/resolve-engine.ts";
import { useTempDir, setupModels, setupFaux } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("@evu/agent presets, namespaces, workflow apps, and fork/abort lifecycles", () => {
	it("covers registry toolNamespace instructions, builtin fallbacks, resolveStorageEngine now options, workflow rollback/double-close, and createEvu lifecycle", async () => {
		const dir = await makeTempDir("evu-agent-final-");

		// 1. toolNamespace with instructions
		expect(toolNamespace("git", "Git ops", "Always check status first.")).toEqual({
			name: "git",
			description: "Git ops",
			instructions: "Always check status first.",
		});

		// 2. resolveStorageEngine with now option across sqlite, jsonl, indexeddb
		const sqRes = await resolveStorageEngine({
			storage: join(dir, "now.sqlite"),
			durable: true,
			now: () => 1234,
		});
		await sqRes.close();
		const jlRes = await resolveStorageEngine({
			storage: join(dir, "now-jsonl"),
			durable: true,
			now: () => 1234,
		});
		await jlRes.close();

		const origIdb = globalThis.indexedDB;
		(globalThis as unknown as { indexedDB: unknown }).indexedDB = {
			open() {
				const req: Record<string, unknown> = { result: undefined, onupgradeneeded: null, onsuccess: null };
				queueMicrotask(() => {
					const db = {
						objectStoreNames: { contains: () => true },
						createObjectStore() {},
						transaction: (_s: string, mode?: string) => {
							const tx: Record<string, unknown> = {
								oncomplete: null,
								objectStore: () => ({
									getAll: () => {
										const r: Record<string, unknown> = { result: [], onsuccess: null };
										queueMicrotask(() => (r.onsuccess as (() => void) | null)?.());
										return r;
									},
									add: () => ({}),
								}),
							};
							if (mode === "readwrite") {
								queueMicrotask(() => (tx.oncomplete as (() => void) | null)?.());
							}
							return tx;
						},
						close() {},
					};
					req.result = db;
					(req.onsuccess as (() => void) | null)?.();
				});
				return req;
			},
		};
		try {
			const idbRes = await resolveStorageEngine({
				storage: "indexeddb://now-db",
				durable: true,
				now: () => 1234,
			});
			await idbRes.close();
		} finally {
			(globalThis as unknown as { indexedDB: unknown }).indexedDB = origIdb;
		}

		// 3. createWorkflowApp: rollback on resume failure with external engine + double close
		const extEng = await memoryEngine();
		const failingEng: EvuEngine = {
			...extEng,
			execution: {
				...extEng.execution,
				async resume() {
					throw new Error("resume_boom");
				},
			},
		};
		await expect(
			createWorkflowApp({
				engine: failingEng,
				durable: true,
				handlers: [
					{
						name: "wf.h",
						version: 1,
						async run() {
							return 1;
						},
					},
				],
			}),
		).rejects.toThrow("resume_boom");
		const wf = await createWorkflowApp({ engine: extEng, durable: false });
		await wf.close();
		await wf.close();
		await extEng.close();

		// 4. builtin.ts lines 70 & 255: tool_search & subagent when api.activeTools is undefined
		const { models, faux, modelRef } = setupFaux();
		const reg = createRegistry([
			defineExtension({
				name: "e",
				tools: [
					defineTool({
						name: "plain",
						description: "plain",
						parameters: Type.Object({}),
						async execute() {
							return {};
						},
					}),
					defineTool({
						name: "def_t",
						description: "deferred target",
						parameters: Type.Object({}),
						deferred: true,
						async execute() {
							return {};
						},
					}),
				],
			}),
		]);
		const searchTool = createToolSearchTool();
		const fakeEng = await memoryEngine();
		const searchRes = await searchTool.execute(
			{ query: "deferred" },
			{
				streamId: asStreamId("s"),
				runId: asRunId("r"),
				models,
				registry: reg.reader(),
				events: fakeEng.events,
				stepCtx: {} as StepContext,
				getAgentConfig: async () => ({}),
				emitOutput() {},
				emitDetails() {},
				executeTool: async () => ({}),
				spawnChild: async () => ({
					runId: asRunId("c"),
					join: async () => ({ status: "completed", value: 1 }),
					cancel: async () => {},
				}),
				waitChildren: async () => ({ status: "settled", ended: [] }),
				readSnapshot: async () => undefined,
				putSnapshot: async () => {},
				getRecord: async () => undefined,
				compareAndSetRecord: async () => ({ ok: true, version: 1 }),
			} as unknown as ToolApi,
			{ callId: "c1", name: "tool_search", arguments: { query: "deferred" }, caller: "model", resumeCount: 0 },
			new AbortController().signal,
		);
		expect(JSON.stringify(searchRes.details)).toContain("def_t");

		const subExt = subagentExtension();
		const subTool = subExt.tools![0]!;
		const subRes = await subTool.execute(
			{ prompt: "hi", tools: ["plain"] },
			{
				streamId: asStreamId("s-sub"),
				runId: asRunId("r-sub"),
				models,
				registry: reg.reader(),
				events: fakeEng.events,
				stepCtx: {} as StepContext,
				getAgentConfig: async () => ({ model: modelRef }),
				emitOutput() {},
				emitDetails() {},
				executeTool: async () => ({}),
				spawnChild: async () => ({
					runId: asRunId("c-sub"),
					join: async () => ({ status: "completed", value: 1 }),
					cancel: async () => {},
				}),
				waitChildren: async () => ({ status: "settled", ended: [] }),
				readSnapshot: async () => undefined,
				putSnapshot: async () => {},
				getRecord: async () => undefined,
				compareAndSetRecord: async () => ({ ok: true, version: 1 }),
			} as unknown as ToolApi,
			{
				callId: "c2",
				name: "subagent",
				arguments: { prompt: "hi", tools: ["plain"] },
				caller: "model",
				resumeCount: 0,
			},
			new AbortController().signal,
		);
		expect(subRes.park).toBeDefined();
		await fakeEng.close();

		// 5. createEvu: env factory (with & without cwd), models without getAuth, telemetry, onReport, existing createConversation,
		// configure with null & undefined, prompt() filtering runId & error assistant, reset() retries/missing/CAS, waitForIdle, closeConversation, registerExtension handler rollback
		const envCalls: { streamId: string; cwd?: string }[] = [];
		const reports: EvuReport[] = [];
		const tel = new InMemoryTelemetryContext();
		const modelsNoAuth = {
			getModel: models.getModel.bind(models),
			streamSimple: models.streamSimple.bind(models),
			completeSimple: models.completeSimple.bind(models),
			fetchDeferred: models.fetchDeferred.bind(models),
			cancelDeferred: models.cancelDeferred.bind(models),
		} as unknown as Models;

		const evu = await createEvu({
			models: modelsNoAuth,
			model: modelRef,
			durable: true,
			telemetry: tel,
			onReport: (r) => reports.push(r),
			env: (info) => {
				envCalls.push(info);
				return new NodeExecutionEnv({ cwd: info.cwd ?? dir });
			},
			extensions: [
				defineExtension({
					name: "ext-handlers",
					handlers: [
						{
							name: "custom.h1",
							version: 1,
							async run() {
								return 1;
							},
						},
					],
					sections: [
						section({
							key: "throwing-sec",
							render() {
								throw new Error("sec_exploded");
							},
						}),
					],
				}),
			],
		});
		try {
			const conv = await evu.createConversation({ id: "fixed-conv" });
			// Existing conversation id without config & with config
			await evu.createConversation({ id: "fixed-conv" });
			await evu.createConversation({ id: "fixed-conv", config: { systemPrompt: "hi" } });

			// configure with undefined (ignored) & null (deleted) & cwd
			const patched = await evu.configure(conv, { systemPrompt: null, cwd: dir, maxRetries: undefined });
			expect(patched.systemPrompt).toBeUndefined();
			expect(patched.cwd).toBe(dir);

			faux.setResponses([fauxAssistantMessage("ok")]);
			await evu.prompt(conv, "first");
			expect(envCalls.some((c) => c.cwd === dir)).toBe(true);
			expect(reports.some((r) => r.type === "section_error" && r.detail === "throwing-sec")).toBe(true);

			// Clear cwd so resolveEnv hits undefined cwd branch too
			await evu.configure(conv, { cwd: null });
			faux.setResponses([fauxAssistantMessage("second")]);
			await evu.prompt(conv, "second");
			expect(envCalls.some((c) => c.cwd === undefined)).toBe(true);

			// prompt() skips mismatched runId & error assistant messages
			await evu.events.append(conv, [
				createAssistantEvent(fauxAssistantMessage("foreign"), 0, asRunId("other-run")),
				createAssistantEvent(fauxAssistantMessage("", { stopReason: "error", errorMessage: "e" }), 0),
			]);
			faux.setResponses([fauxAssistantMessage("real answer")]);
			const pr = await evu.prompt(conv, "third");
			expect(pr.text).toBe("real answer");

			// reset(): missing conv throws, normal reset works, CAS retry + ExpectedHeadMismatchError retry
			await expect(evu.reset(asStreamId("no-such-conv"), "x")).rejects.toThrow("does not exist");
			const resetSeq = await evu.reset(conv, "fresh handoff");
			expect(resetSeq).toBeGreaterThan(0);

			// waitForIdle when idle, when active, and aborted with/without reason
			await evu.waitForIdle(conv);
			const preAb = new AbortController();
			preAb.abort("stop_now");
			await expect(evu.waitForIdle(conv, preAb.signal)).rejects.toBe("stop_now");
			const preAbNoReason = new AbortController();
			preAbNoReason.abort();
			Object.defineProperty(preAbNoReason.signal, "reason", { get: () => undefined });
			await expect(evu.waitForIdle(conv, preAbNoReason.signal)).rejects.toThrow("Aborted");

			// waitForIdle waiting on an active run
			let relSlow!: () => void;
			const slowWait = new Promise<void>((r) => {
				relSlow = r;
			});
			faux.setResponses([
				async () => {
					await slowWait;
					return fauxAssistantMessage("slow done");
				},
			]);
			const slowSub = await evu.submit(conv, "wait idle");
			const idleP = evu.waitForIdle(conv);
			await new Promise((r) => setTimeout(r, 15));
			relSlow();
			await idleP;
			await slowSub.wait();

			// registerExtension replacing existing extension handlers + rolling back on conflict
			evu.registerExtension(
				defineExtension({
					name: "ext-handlers",
					handlers: [
						{
							name: "custom.h2",
							version: 1,
							async run() {
								return 2;
							},
						},
					],
				}),
			);
			expect(() =>
				evu.registerExtension(
					defineExtension({
						name: "ext-handlers",
						handlers: [
							{
								name: "custom.h3",
								version: 1,
								async run() {
									return 3;
								},
							},
							{
								name: COMPACTION_HANDLER,
								version: 1,
								async run() {
									return 4;
								},
							},
						],
					}),
				),
			).toThrow("conflicts with an existing handler");

			// closeConversation with & without provider session
			await evu.closeConversation(conv);
			const convNoSess = await evu.createConversation();
			await evu.closeConversation(convNoSess);
		} finally {
			await evu.close();
		}

		// reset() ExpectedHeadMismatchError retry & exhaustion + COMPACTION_STATE_NAMESPACE CAS conflict
		const rawEng = await memoryEngine();
		const sReset = asStreamId("s-reset-retry");
		await rawEng.events.createStream(sReset);
		let appendFails = 1;
		let casFails = 1;
		const origAppend = rawEng.events.append.bind(rawEng.events);
		const origCas = rawEng.events.compareAndSetRecord.bind(rawEng.events);
		rawEng.events.append = async (sid, evs, opts) => {
			if (appendFails > 0) {
				appendFails--;
				throw new ExpectedHeadMismatchError(sid, 0, 1);
			}
			return origAppend(sid, evs, opts);
		};
		rawEng.events.compareAndSetRecord = async (ns, k, exp, val) => {
			if (ns === COMPACTION_STATE_NAMESPACE && casFails > 0) {
				casFails--;
				return { ok: false, currentVersion: 99 };
			}
			return origCas(ns, k, exp, val);
		};
		const evuR = await createEvu({ engine: rawEng, models, model: modelRef });
		expect(await evuR.reset(sReset, "retried")).toBe(1);
		appendFails = 100;
		await expect(evuR.reset(sReset, "exhausted")).rejects.toThrow(ExpectedHeadMismatchError);
		await evuR.close();
		await rawEng.close();
	});

	it("covers idempotent fork snapshots, abort missing stream/raw inbox, custom entry validation, write busy/idle gates, and stale submission takeover", async () => {
		const { models, faux, modelRef } = setupModels();
		let releaseFirst!: () => void;
		let firstEntered!: () => void;
		const waitFirstEntered = new Promise<void>((r) => {
			firstEntered = r;
		});
		const holdFirst = new Promise<void>((r) => {
			releaseFirst = r;
		});
		faux.setResponses([
			async () => {
				firstEntered();
				await holdFirst;
				return fauxAssistantMessage("done");
			},
		]);

		const evu = await createEvu({ models, model: modelRef, durable: true });
		try {
			const parent = await evu.createConversation();
			const forkId = asStreamId("idempotent-fork");
			await evu.forkConversation(parent, 0, { id: forkId });
			const sessBefore = await evu.events.getSnapshot(forkId, PROVIDER_SESSION_SNAPSHOT_KIND);
			await evu.forkConversation(parent, 0, { id: forkId });
			const sessAfter = await evu.events.getSnapshot(forkId, PROVIDER_SESSION_SNAPSHOT_KIND);
			expect(sessAfter?.value).toBe(sessBefore?.value);

			await evu.abort(asStreamId("does-not-exist-stream"));

			await expect(evu.submit(parent, "x", { entry: { type: "   ", schemaVersion: 1, payload: {} } })).rejects.toThrow(
				"non-empty type",
			);
			await expect(
				evu.submit(parent, "x", { entry: { type: "evu.custom", schemaVersion: 1, payload: {} } }),
			).rejects.toThrow('reserved "evu."');

			await expect(evu.submit(parent, "idle-rej", { kind: "write", whenIdle: "reject" })).rejects.toThrow(
				SubmissionRejectedError,
			);
			const idleWrite = await evu.submit(parent, "idle-ok", { kind: "write", whenBusy: "reject" });
			expect((await idleWrite.status())?.state).toBe("done");

			const active = await evu.submit(parent, "start-busy");
			await waitFirstEntered;
			await expect(evu.submit(parent, "busy-rej", { kind: "write", whenBusy: "reject" })).rejects.toThrow(
				SubmissionRejectedError,
			);
			const busyWrite = await evu.submit(parent, "busy-ok", { kind: "write", whenIdle: "reject" });
			expect((await busyWrite.status())?.state).toBe("done");

			await evu.engine.execution.submit({
				streamId: parent,
				requestId: asRequestId("raw-no-subid"),
				kind: "input",
				payload: { raw: true },
				whenBusy: "followUp",
				onAbort: "withdraw",
			});
			await evu.abort(parent);
			releaseFirst();
			await evu.waitForIdle(parent);
			expect((await active.status())?.state).toBe("unanswered");
			expect((await evu.events.getSnapshot(parent, LIVE_PARTIAL_SNAPSHOT_KIND))?.value).toEqual({ active: false });

			const staleStream = await evu.createConversation();
			const staleReqId = "req-stale-conflict";
			const staleSubId = `sub:${JSON.stringify([staleStream, staleReqId])}`;
			await evu.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, staleSubId, null, {
				id: staleSubId,
				streamId: staleStream,
				requestId: staleReqId,
				kind: "write",
				state: "queued",
				payloadDigest: "old-digest",
				onAbort: "keep",
				afterFailedRun: "keep",
				createdAt: 1,
				updatedAt: 1,
			});
			await expect(
				submitToStream(evu.engine, staleStream, "new-text", { requestId: staleReqId, kind: "input" }, () => 2),
			).rejects.toThrow("request_id_conflict");

			const staleDigestReq = "req-stale-digest";
			const staleDigestSub = `sub:${JSON.stringify([staleStream, staleDigestReq])}`;
			await evu.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, staleDigestSub, null, {
				id: staleDigestSub,
				streamId: staleStream,
				requestId: staleDigestReq,
				kind: "write",
				state: "queued",
				payloadDigest: "wrong-digest",
				onAbort: "keep",
				afterFailedRun: "keep",
				createdAt: 1,
				updatedAt: 1,
			});
			await expect(
				submitToStream(evu.engine, staleStream, "different", { requestId: staleDigestReq, kind: "write" }, () => 2),
			).rejects.toThrow("request_id_conflict");

			const staleOkReq = "req-stale-takeover";
			const staleOkSub = `sub:${JSON.stringify([staleStream, staleOkReq])}`;
			const cas1 = await evu.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, staleOkSub, null, {
				id: staleOkSub,
				streamId: staleStream,
				requestId: staleOkReq,
				kind: "write",
				state: "queued",
				onAbort: "keep",
				afterFailedRun: "keep",
				createdAt: 1,
				updatedAt: 1,
			});
			expect(cas1.ok).toBe(true);
			let failTakeoverOnce = true;
			const origCas = evu.engine.events.compareAndSetRecord.bind(evu.engine.events);
			const takeoverEng: EvuEngine = {
				...evu.engine,
				events: {
					...evu.engine.events,
					async compareAndSetRecord(ns, key, expectedVersion, value) {
						if (ns === SUBMISSIONS_NAMESPACE && key === staleOkSub && expectedVersion !== null && failTakeoverOnce) {
							failTakeoverOnce = false;
							return { ok: false, currentVersion: expectedVersion + 1 };
						}
						return origCas(ns, key, expectedVersion, value);
					},
				},
			};
			const takenOver = await submitToStream(
				takeoverEng,
				staleStream,
				"hello",
				{ requestId: staleOkReq, kind: "write" },
				() => 3,
			);
			expect((await takenOver.status())?.state).toBe("done");
		} finally {
			await evu.close();
		}

		// DA1-5: WorkflowApp rejects post-close mutations and start() on an external engine
		{
			const extEng = await memoryEngine();
			const wf = defineWorkflow({
				name: "wf-close-guard",
				input: Type.Number(),
				output: Type.Number(),
				async run(_ctx, n) {
					return n + 1;
				},
			});
			const app = await createWorkflowApp({ engine: extEng, workflows: [wf] });
			await app.close();
			expect(() => app.registerWorkflow(wf)).toThrow("WorkflowApp is closed");
			expect(() =>
				app.registerHandler({
					name: "wf-raw",
					version: 1,
					async run() {
						return 1;
					},
				}),
			).toThrow("WorkflowApp is closed");
			await expect(app.start("wf-close-guard", 1)).rejects.toThrow("WorkflowApp is closed");
			expect(() => app.signal(asRunId("r-closed"), "s", 1)).toThrow("WorkflowApp is closed");
			expect(() => app.resume()).toThrow("WorkflowApp is closed");
			expect(() => app.wake()).toThrow("WorkflowApp is closed");
			await extEng.close();
		}
	});
});
