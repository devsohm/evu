import { describe, expect, it } from "vitest";
import { Type, fauxAssistantMessage } from "@evu/ai";
import type { CodemodeHostCall, CodemodeResult, CodemodeRun, CodemodeSandboxBase } from "@evu/codemode";
import type { JsonValue } from "@evu/core/json";
import {
	asInboxId,
	asRunId,
	asStreamId,
	createBroadcastStreamSink,
	createDirectEngine,
	memoryEngine,
	memoryStore,
	type EvuEngine,
} from "@evu/engine";
import {
	CommittedEventBus,
	createEvu,
	createCodingAgent,
	createRegistry,
	createUserEvent,
	defineExtension,
	defineTool,
	subagentExtension,
	submitToStream,
	subscribeToConversation,
} from "../src/index.ts";
import { createCodemodeExtension } from "../src/integrations/codemode.ts";
import { setupModels } from "./helpers/fakes.ts";

describe("@evu/agent context, views, compaction, and presets edge behaviors", () => {
	it("closes context, views, compaction, extensions, presets, submissions, and codemode final branches", async () => {
		const { models, faux, modelRef } = setupModels({ maxTokens: 500 });

		// 1) context.ts: envelope without model field -> falls back to []
		const { buildContextView } = await import("../src/turn/context.ts");
		expect(
			buildContextView([
				{
					streamId: asStreamId("c"),
					seq: 1,
					type: "evu.custom",
					schemaVersion: 1,
					payload: { data: {} },
					committedAt: 1,
				},
			]).messages,
		).toEqual([]);

		// 2) views.ts: unsubscribe BEFORE queued gap-fill executes (hits L93 early return)
		const vStore = memoryStore();
		const vEng = createDirectEngine(vStore);
		const vs = asStreamId("v-close-gap");
		await vStore.createStream(vs);
		const vBus = new CommittedEventBus();
		const vSink = createBroadcastStreamSink();
		let releaseFirstGap!: () => void;
		let readCount = 0;
		const slowGapEng = {
			...vEng,
			events: {
				...vEng.events,
				read: async () => {
					readCount++;
					if (readCount === 1) return [];
					if (readCount === 2) {
						await new Promise<void>((r) => {
							releaseFirstGap = r;
						});
					}
					return [];
				},
			},
		} as EvuEngine;
		const vSub = subscribeToConversation(slowGapEng, vs, vSink, vBus, { onEvent: () => {} });
		await new Promise((r) => setTimeout(r, 15));
		// Enqueue two gaps so the second runs after unsubscribe()
		vBus.publish(vs, [
			{ streamId: vs, seq: 3, type: "x", schemaVersion: 1, payload: {}, committedAt: 3 },
			{ streamId: vs, seq: 6, type: "x", schemaVersion: 1, payload: {}, committedAt: 6 },
		]);
		await new Promise((r) => setTimeout(r, 10));
		vSub.unsubscribe();
		releaseFirstGap();
		await new Promise((r) => setTimeout(r, 15));
		await vEng.close?.();

		// 3) compaction.ts: explicit startSeq in hookApi.spawnChild + beforeCompact WITH instructions
		const evuComp = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { compaction: { keepRecentTokens: 10 } },
			extensions: [
				defineExtension({
					name: "c-instr",
					handlers: [
						{
							name: "noop.c",
							version: 1,
							async run() {
								return 1;
							},
						},
					],
					compactionHooks: [
						{
							async beforeCompact(inp, api) {
								expect(inp.instructions).toBe("keep ids");
								const c = await api.spawnChild("noop.c", {}, { startSeq: 0 });
								await c.join();
								const cMissing = await api.spawnChild("noop.c", {}, { streamId: asStreamId("missing-comp-s") });
								await cMissing.cancel("run_cancelled");
								return { kind: "summary", summary: "custom summary" };
							},
						},
					],
				}),
			],
		});
		try {
			const c = await evuComp.createConversation();
			await evuComp.events.append(c, [createUserEvent("a".repeat(200), 1), createUserEvent("b".repeat(200), 2)]);
			const out = await (await evuComp.compact(c, { instructions: "keep ids" })).join();
			expect(out.status).toBe("completed");
		} finally {
			await evuComp.close();
		}

		// 4) extensions.ts: subagent resume when child stream has zero assistant messages
		const subTool = subagentExtension().tools![0]!;
		const mSub = await memoryEngine();
		const emptyChildStream = asStreamId("empty-child-stream");
		await mSub.events.createStream(emptyChildStream);
		const resEmptyChild = await subTool.execute(
			{ task: "t" },
			{ streamId: asStreamId("p"), runId: asRunId("r"), events: mSub.events } as never,
			{
				callId: "c",
				name: "subagent",
				arguments: {},
				caller: "model",
				resumeCount: 1,
				checkpoint: {
					childStreamId: emptyChildStream,
					runId: asRunId("cr"),
					children: [{ runId: asRunId("cr"), outcome: { status: "completed", value: {} } }],
				},
			},
			new AbortController().signal,
		);
		expect(JSON.stringify(resEmptyChild.output)).toContain("empty response");
		await mSub.close();

		// 5) presets.ts: createCodingAgent() with 0 args (via EVU_STORAGE=:memory:), continue() on owned engine, and publishAppendedRange empty read
		process.env.EVU_STORAGE = ":memory:";
		const coding0 = await createCodingAgent();
		await coding0.close();
		delete process.env.EVU_STORAGE;

		faux.setResponses([fauxAssistantMessage("cont owned")]);
		const ownedEvu = await createEvu({ models, model: modelRef, durable: false });
		try {
			const oc = await ownedEvu.createConversation();
			await ownedEvu.events.append(oc, [createUserEvent("unanswered", 1)]);
			const h = await ownedEvu.continue(oc);
			expect((await h.wait()).state).toBe("done");
		} finally {
			await ownedEvu.close();
		}
		// External engine publishAppendedRange when read returns empty
		const extEmpty = await memoryEngine();
		const emptyReadEng: EvuEngine = {
			...extEmpty,
			events: { ...extEmpty.events, read: async () => [] },
		};
		const evuEmptyRead = await createEvu({ engine: emptyReadEng, models, model: modelRef });
		const ec = await evuEmptyRead.createConversation();
		await evuEmptyRead.submit(ec, "note", { kind: "write" });
		await new Promise((r) => setTimeout(r, 15));
		await evuEmptyRead.close();
		await extEmpty.close();

		// 6) submissions.ts: continue rejected on normal assistant stopReason, req CAS race where getRecord returns undefined once,
		//    abort() CAS exhaustion with latest === undefined, and settled === undefined when record deleted mid-wait
		const sEng = await memoryEngine();
		const sc = asStreamId("sub-fin");
		await sEng.events.createStream(sc);
		await sEng.events.append(sc, [
			{
				type: "ark.assistant",
				schemaVersion: 1,
				payload: { data: { step: 0 }, model: [fauxAssistantMessage("done")] } as unknown as JsonValue,
			},
		]);
		await expect(submitToStream(sEng, sc, undefined, { kind: "continue" }, () => 1)).rejects.toThrow(
			"no unanswered input to continue",
		);

		// Submission CAS fails once while getRecord returns undefined, then succeeds on retry
		let casCalls = 0;
		const retryReqEng: EvuEngine = {
			...sEng,
			events: {
				...sEng.events,
				compareAndSetRecord: async (ns, k, exp, val) => {
					if (ns === "ark.submissions" && casCalls++ === 0) {
						return { ok: false, currentVersion: 1 };
					}
					return sEng.events.compareAndSetRecord(ns, k, exp, val);
				},
			},
		};
		const hRetryReq = await submitToStream(retryReqEng, sc, "w", { kind: "write", requestId: "retry-req-1" }, () => 1);
		expect((await hRetryReq.status())?.state).toBe("done");

		// abort() CAS exhaustion where final read returns undefined
		let abortReads = 0;
		const undefSubId = `sub:${JSON.stringify([sc, "req-undef"])}`;
		const undefAbortEng: EvuEngine = {
			...sEng,
			events: {
				...sEng.events,
				getRecord: (async (ns: string, k: string) => {
					if (ns === "ark.submissions" && k === undefSubId) {
						abortReads++;
						if (abortReads > 9) return undefined;
						return {
							namespace: ns,
							key: k,
							version: 1,
							updatedAt: 1,
							value: {
								id: k,
								streamId: sc,
								requestId: "req-undef",
								kind: "input",
								state: "queued",
								inboxId: "inbox:undef",
								onAbort: "withdraw",
								afterFailedRun: "keep",
								createdAt: 1,
								updatedAt: 1,
							},
						};
					}
					return sEng.events.getRecord(ns, k);
				}) as EvuEngine["events"]["getRecord"],
				compareAndSetRecord: async () => ({ ok: false, currentVersion: 2 }),
			},
		};
		const hUndef = await submitToStream(undefAbortEng, sc, "x", { requestId: "req-undef" }, () => 1);
		expect(await hUndef.abort()).toBe("settled");

		// abort() CAS exhaustion where final read observes placed state
		let placedReads = 0;
		const placedSubId = `sub:${JSON.stringify([sc, "req-placed-late"])}`;
		const placedAbortEng: EvuEngine = {
			...sEng,
			events: {
				...sEng.events,
				getRecord: (async (ns: string, k: string) => {
					if (ns === "ark.submissions" && k === placedSubId) {
						placedReads++;
						return {
							namespace: ns,
							key: k,
							version: placedReads,
							updatedAt: 1,
							value: {
								id: k,
								streamId: sc,
								requestId: "req-placed-late",
								kind: "input",
								state: placedReads > 9 ? "placed" : "queued",
								inboxId: "inbox:placed-late",
								onAbort: "withdraw",
								afterFailedRun: "keep",
								createdAt: 1,
								updatedAt: 1,
							},
						};
					}
					return sEng.events.getRecord(ns, k);
				}) as EvuEngine["events"]["getRecord"],
				compareAndSetRecord: async () => ({ ok: false, currentVersion: 2 }),
			},
		};
		const hPlacedLate = await submitToStream(placedAbortEng, sc, "x", { requestId: "req-placed-late" }, () => 1);
		expect(await hPlacedLate.abort()).toBe("already_placed");

		// wait() when updateSubmissionState returns undefined (record vanished right before update) -> next loop throws "not found"
		let vanishReads = 0;
		const vanishSubId = `sub:${JSON.stringify([sc, "req-vanish"])}`;
		const vanishEng: EvuEngine = {
			...sEng,
			events: {
				...sEng.events,
				getRecord: (async (ns: string, k: string) => {
					if (ns === "ark.submissions" && k === vanishSubId) {
						vanishReads++;
						if (vanishReads > 2) return undefined;
						return {
							namespace: ns,
							key: k,
							version: 1,
							updatedAt: 1,
							value: {
								id: k,
								streamId: sc,
								requestId: "req-vanish",
								kind: "input",
								state: "queued",
								inboxId: asInboxId("ib-vanish"),
								onAbort: "withdraw",
								afterFailedRun: "keep",
								createdAt: 1,
								updatedAt: 1,
							},
						};
					}
					return sEng.events.getRecord(ns, k);
				}) as EvuEngine["events"]["getRecord"],
				compareAndSetRecord: async () => ({ ok: false, currentVersion: 2 }),
			},
		};
		const hVanish = await submitToStream(vanishEng, sc, "x", { requestId: "req-vanish" }, () => 1);
		await expect(hVanish.wait()).rejects.toThrow("not found");
		await sEng.close();

		// 7) codemode.ts: without models option, error tool with text output, completeModel with undefined prompt, abort with undefined reason
		type StubCmOpts = Parameters<CodemodeSandboxBase["start"]>[1];
		let cmRunner!: (opts: StubCmOpts) => Promise<CodemodeResult>;
		const stubSandbox = {
			start(_code: string, opts: StubCmOpts): CodemodeRun {
				const pending = new Map<number, (o: unknown) => void>();
				(opts as unknown as { __call: (c: CodemodeHostCall) => Promise<unknown> }).__call = (c) =>
					new Promise((r) => {
						pending.set(c.id, r);
						opts.onCall(c);
					});
				return {
					finished: false,
					deliver(_s, _n, id, outcome) {
						pending.get(id)?.(outcome);
						pending.delete(id);
					},
					result: Promise.resolve().then(() => cmRunner(opts)),
				};
			},
		} as unknown as CodemodeSandboxBase;
		const cmNoModels = createCodemodeExtension({ sandbox: stubSandbox }).tools![0]!;
		const errTool = defineTool({
			name: "err_txt",
			description: "e",
			parameters: Type.Object({}),
			async execute() {
				return {};
			},
		});
		const cmReg = createRegistry([defineExtension({ name: "e", tools: [errTool] })]);
		const stepAc = new AbortController();
		Object.defineProperty(stepAc.signal, "reason", { get: () => undefined });
		let releaseHold!: () => void;
		const hold = new Promise<void>((r) => {
			releaseHold = r;
		});
		faux.setResponses([
			async () => {
				await hold;
				return fauxAssistantMessage("held");
			},
		]);
		const mockCmApi = {
			streamId: asStreamId("cm2"),
			runId: asRunId("r2"),
			models,
			registry: cmReg.reader(),
			events: memoryStore(),
			stepCtx: (() => {
				const makeSc = (): unknown => ({
					now: async () => 1,
					randomSeed: async () => 1,
					scope: async (_n: string, fn: (c: unknown) => Promise<unknown>) => fn(makeSc()),
					step: async (_k: string, _p: string, sfn: (s: AbortSignal) => Promise<unknown>) => ({
						status: "completed",
						value: await sfn(stepAc.signal),
					}),
				});
				return makeSc();
			})(),
			getAgentConfig: async () => ({ model: modelRef }),
			readSnapshot: async () => undefined,
			executeTool: async () => ({ isError: true, output: [{ type: "text", text: "explicit_err" }] }),
		} as never;

		cmRunner = async (opts) => {
			const call = (opts as unknown as { __call: (c: CodemodeHostCall) => Promise<unknown> }).__call;
			await call({ id: 1, target: "tool", name: "err_txt", args: {} });
			return { ok: true, value: undefined, output: [], calls: [], storeWrites: { set: {}, delete: [] } };
		};
		await cmNoModels.execute(
			{ code: "return 1;" },
			mockCmApi,
			{ callId: "1", name: "codemode", arguments: {}, caller: "model", resumeCount: 0 },
			new AbortController().signal,
		);

		const cmWithModels = createCodemodeExtension({ sandbox: stubSandbox, models: { maxConcurrent: 1 } }).tools![0]!;
		cmRunner = async (opts) => {
			const call = (opts as unknown as { __call: (c: CodemodeHostCall) => Promise<unknown> }).__call;
			const p1 = call({ id: 1, target: "global", name: "completeModel", args: {} });
			const p2 = call({ id: 2, target: "global", name: "completeModel", args: {} });
			await new Promise((r) => setTimeout(r, 15));
			stepAc.abort(undefined);
			await p2;
			await call({ id: 3, target: "global", name: "completeModel", args: {} });
			releaseHold();
			await p1;
			return { ok: true, value: undefined, output: [], calls: [], storeWrites: { set: {}, delete: [] } };
		};
		await cmWithModels.execute(
			{ code: "return 1;" },
			mockCmApi,
			{ callId: "2", name: "codemode", arguments: {}, caller: "model", resumeCount: 0 },
			new AbortController().signal,
		);
	});
});
