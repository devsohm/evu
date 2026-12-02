import { describe, expect, it } from "vitest";
import { Type, createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@evu/ai";
import { getCurrentTools } from "@evu/ai/utils/transcript";
import {
	InlineCodemodeSandbox,
	loadQuickJSWasm,
	type CodemodeResult,
	type CodemodeRun,
	type CodemodeSandboxBase,
} from "@evu/codemode";
import type { JsonValue } from "@evu/core/json";
import {
	LeaseLostError,
	MemoryJournalBackend,
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createBroadcastStreamSink,
	createEmptyMemoryState,
	createEngine,
	memoryBackend,
	memoryEngine,
	serializeError,
	type EvuEngine,
	type StreamId,
} from "@evu/engine";
import type { PostgresClient } from "@evu/engine/postgres";
import {
	AGENT_TURN_HANDLER,
	COMPACTION_HANDLER,
	CommittedEventBus,
	ConversationTranscript,
	SUBMISSIONS_NAMESPACE,
	SubmissionRejectedError,
	createEvu,
	createCompactionEvent,
	createCompactionHandler,
	createRegistry,
	createSystemEvent,
	createUserEvent,
	createWorkflowApp,
	defineExtension,
	defineTool,
	extractEnvelope,
	resolveCompactionPolicy,
	subagentExtension,
	submitToStream,
	subscribeToConversation,
	toolSearchExtension,
	updateSubmissionState,
} from "../src/index.ts";
import { createCodemodeExtension } from "../src/integrations/codemode.ts";
import { planToolWaves } from "../src/turn/tool-waves.ts";
import { resolveStorageEngine } from "../src/resolve-engine.ts";
import { setupModels, makeFakePgPoolClass } from "./helpers/fakes.ts";

describe("@evu/agent runtime invariants and cross-module contracts", () => {
	it("verifies audit fixes across submissions, views, snapshots, create-evu, presets, extensions, codemode, compaction, context, and run-turn", async () => {
		const { models, faux, modelRef } = setupModels();

		// 1. Unknown preset throws RangeError and startup error closes owned storage & presets cleanly
		await expect(
			createEvu({ models, model: modelRef, presets: ["codemode", "unknown_preset" as never] }),
		).rejects.toThrow(RangeError);
		const failResumeEng = await memoryEngine();
		const brokenResumeEng: EvuEngine = {
			...failResumeEng,
			execution: {
				...failResumeEng.execution,
				resume: async () => {
					throw new Error("resume_boom");
				},
			},
		};
		await expect(
			createEvu({ engine: brokenResumeEng, models, model: modelRef, durable: true, presets: ["codemode"] }),
		).rejects.toThrow("resume_boom");
		await failResumeEng.close();

		// 2. Throwing options.stream.emit is isolated, prompt() returns "" on unanswered submission, unregisterExtension removes handlers, close() is idempotent
		const extEng = await memoryEngine();
		let customHandlerRan = false;
		const dynExt = defineExtension({
			name: "dyn-ext",
			handlers: [
				{
					name: "dyn.handler",
					version: 1,
					async run() {
						customHandlerRan = true;
						return "ok";
					},
				},
			],
		});
		faux.setResponses([fauxAssistantMessage("turn one reply")]);
		const evu = await createEvu({
			engine: extEng,
			models,
			model: modelRef,
			stream: {
				emit() {
					throw new Error("ui_sink_boom");
				},
			},
		});
		evu.registerExtension(dynExt);
		expect(evu.unregisterExtension("dyn-ext")).toBe(true);
		expect(customHandlerRan).toBe(false);
		const conv = await evu.createConversation();
		const firstPrompt = await evu.prompt(conv, "hi");
		expect(firstPrompt.text).toBe("turn one reply");

		// Retrying same requestId after whenBusy:"reject" succeeds cleanly, and tuple reqKey isolates "a:b"+"c" vs "a"+"b:c"
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((r) => {
			releaseSlow = r;
		});
		const slowTool = defineTool({
			name: "wait_gate",
			description: "waits",
			parameters: Type.Object({}),
			execute: async () => {
				await slowGate;
				return { output: [{ type: "text", text: "done" }] };
			},
		});
		evu.registerExtension(defineExtension({ name: "slow-gate", tools: [slowTool] }));
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("wait_gate", {}, { id: "g1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("after gate"),
			fauxAssistantMessage("after retry"),
		]);
		const active = await evu.submit(conv, "start slow");
		await new Promise((r) => setTimeout(r, 25));
		await expect(evu.submit(conv, "busy msg", { requestId: "retry-after-busy", whenBusy: "reject" })).rejects.toThrow(
			SubmissionRejectedError,
		);
		// Queue a followUp and abort it BEFORE placement — verify aborted content is NOT placed!
		const abortedFollow = await evu.submit(conv, "DO_NOT_PLACE_ABORTED", { whenBusy: "followUp" });
		expect(await abortedFollow.abort()).toBe("aborted");
		releaseSlow();
		expect((await active.wait()).state).toBe("done");
		const eventsAfterAbort = await evu.events.read(conv);
		expect(JSON.stringify(eventsAfterAbort)).not.toContain("DO_NOT_PLACE_ABORTED");

		// Retrying the previously rejected requestId succeeds with state "done"!
		const retried = await evu.submit(conv, "retried msg", { requestId: "retry-after-busy" });
		expect((await retried.wait()).state).toBe("done");

		// Stream delimiter isolation ("a:b"+"c" vs "a"+"b:c")
		const sAB = await evu.createConversation({ id: "a:b" });
		const sA = await evu.createConversation({ id: "a" });
		const wAB = await evu.submit(sAB, "from ab", { kind: "write", requestId: "c" });
		const wA = await evu.submit(sA, "from a", { kind: "write", requestId: "b:c" });
		expect(wAB.id).not.toBe(wA.id);
		expect(wA.deduplicated).toBe(false);

		// prompt() on write-only submission returns "" (not previous turn's text!), and prompt({ kind: "continue" }) resolves assistant reply when placedSeq is undefined
		const writePrompt = await evu.prompt(conv, "note", { kind: "write" });
		expect(writePrompt.text).toBe("");
		await evu.events.append(conv, [createUserEvent("continue-prompt", 1)]);
		faux.setResponses([fauxAssistantMessage("continued reply")]);
		const contPrompt = await evu.prompt(conv, "", { kind: "continue" });
		expect(contPrompt.text).toBe("continued reply");

		// prompt() when a turn finishes done without appending an assistant message returns ""
		const skipEng = await memoryEngine();
		const skipEvu = await createEvu({ engine: skipEng, models, model: modelRef });
		skipEng.execution.registerHandler({
			name: "ark.agent_turn",
			version: 1,
			async run(_ctx, input: { streamId: StreamId }) {
				const pending = await skipEng.execution.listInbox("stream", input.streamId, "pending");
				for (const item of pending) {
					const subId = (item.payload as { submissionId?: string }).submissionId;
					if (subId) await updateSubmissionState(skipEng, subId, { state: "done", updatedAt: 1 });
				}
				return { steps: 0 };
			},
		});
		const skipConv = await skipEvu.createConversation();
		const skippedPrompt = await skipEvu.prompt(skipConv, "skip me");
		expect(skippedPrompt.text).toBe("");
		await skipEvu.close();
		await skipEng.close();

		// Subagent inheriting parentActiveTools without explicit options.allowedTools
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("subagent", { task: "do child work" }, { id: "sub-p" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("child ok"),
			fauxAssistantMessage("parent done"),
		]);
		const subParentEvu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { activeTools: ["subagent"] },
			extensions: [subagentExtension()],
		});
		const spConv = await subParentEvu.createConversation();
		expect((await subParentEvu.prompt(spConv, "run child")).text).toBe("parent done");
		await subParentEvu.close();

		// close() is idempotent
		await evu.close();
		await evu.close();
		await extEng.close();

		// 3. subscribeToConversation isolates throwing onEvent via onError and keeps delivering subsequent events
		const subEng = await memoryEngine();
		const subStream = asStreamId("sub-err-stream");
		await subEng.events.createStream(subStream);
		const bus = new CommittedEventBus();
		const bSink = createBroadcastStreamSink();
		const subErrors: unknown[] = [];
		const subSeen: number[] = [];
		const sub = subscribeToConversation(subEng, subStream, bSink, bus, {
			onEvent(ev) {
				if (ev.seq === 1) throw new Error("listener_boom");
				subSeen.push(ev.seq);
			},
			onError(err) {
				subErrors.push(err);
			},
		});
		await new Promise((r) => setTimeout(r, 15));
		bus.publish(subStream, [
			{ streamId: subStream, seq: 1, type: "e", schemaVersion: 1, payload: 1, committedAt: 1 },
			{ streamId: subStream, seq: 2, type: "e", schemaVersion: 1, payload: 2, committedAt: 2 },
		]);
		await new Promise((r) => setTimeout(r, 15));
		expect(subErrors).toHaveLength(1);
		expect(subSeen).toEqual([2]);
		sub.unsubscribe();
		await subEng.close();

		// 4. addUsageTotals sanitizes NaN / Infinity from provider deltas
		const { addUsageTotals, emptyUsageTotals } = await import("../src/history/snapshots.ts");
		const u = addUsageTotals(emptyUsageTotals(), {
			input: Number.NaN,
			output: Number.POSITIVE_INFINITY,
			cacheRead: 5,
			cacheWrite: 0,
			totalTokens: 5,
			cost: { input: Number.NaN, output: 1, cacheRead: 0, cacheWrite: 0, total: 1 },
		});
		expect(u.input).toBe(0);
		expect(u.output).toBe(0);
		expect(u.cacheRead).toBe(5);
		expect(u.cost.input).toBe(0);
		expect(u.cost.output).toBe(1);

		// 5. orderToolResults matches reused toolCallIds in FIFO order across turns
		const { orderToolResults } = await import("../src/turn/context.ts");
		const reused = orderToolResults([
			fauxAssistantMessage([fauxToolCall("t", { n: 1 }, { id: "call_0" })], { stopReason: "toolUse" }),
			{
				role: "toolResult",
				toolCallId: "call_0",
				toolName: "t",
				content: [{ type: "text", text: "first" }],
				isError: false,
				timestamp: 1,
			},
			fauxAssistantMessage([fauxToolCall("t", { n: 2 }, { id: "call_0" })], { stopReason: "toolUse" }),
			{
				role: "toolResult",
				toolCallId: "call_0",
				toolName: "t",
				content: [{ type: "text", text: "second" }],
				isError: false,
				timestamp: 2,
			},
		]);
		const trTexts = reused.filter((m) => m.role === "toolResult").map((m) => (m.content[0] as { text: string }).text);
		expect(trTexts).toEqual(["first", "second"]);

		// 6. resolveStorageEngine closes ownedPool when postgresBackend fails
		let poolEnded = false;
		await expect(
			resolveStorageEngine({
				storage: "postgres://user:pass@127.0.0.1:1/db",
				loadPostgresModule: async () => ({
					Pool: class FakePool {
						async query<Row = Record<string, unknown>>(): Promise<{
							readonly rows: readonly Row[];
							readonly rowCount?: number | null;
						}> {
							throw new Error("pg_init_fail");
						}
						async connect(): Promise<PostgresClient> {
							throw new Error("pg_init_fail");
						}
						async end() {
							poolEnded = true;
						}
					},
				}),
			}),
		).rejects.toThrow("pg_init_fail");
		expect(poolEnded).toBe(true);

		// 7. tool_search enforces metadata.allowedTools ceiling, codemode rejects parked nested tool & prototype-polluting keys
		const { createToolSearchTool } = await import("../src/extensions/builtin.ts");
		const tsTool = createToolSearchTool();
		const allowedOnlyTool = defineTool({
			name: "allowed_secret",
			description: "secret alpha",
			parameters: Type.Object({}),
			deferred: true,
			execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
		});
		const blockedTool = defineTool({
			name: "blocked_secret",
			description: "secret alpha",
			parameters: Type.Object({}),
			deferred: true,
			execute: async () => ({ output: [{ type: "text", text: "nope" }] }),
		});
		const reg = createRegistry([defineExtension({ name: "ceil", tools: [allowedOnlyTool, blockedTool] })]);
		const tsRes = await tsTool.execute(
			{ query: "secret alpha" },
			{
				registry: reg.reader(),
				getAgentConfig: async () => ({ metadata: { allowedTools: ["allowed_secret"] } }),
			} as never,
			{ callId: "ts1", name: "tool_search", arguments: {}, caller: "model", resumeCount: 0 },
			new AbortController().signal,
		);
		expect((tsRes.details as { loaded: string[] }).loaded).toEqual(["allowed_secret"]);

		// Codemode rejects parking tool & prototype keys in storeWrites
		const parkingTool = defineTool({
			name: "park_me",
			description: "parks",
			parameters: Type.Object({}),
			callers: ["codemode"],
			execute: async () => ({ park: { kind: "sleep", ms: 100 } }),
		});
		let cmParkResult: unknown;
		const parkSandbox = {
			start(_code: string, opts: Parameters<CodemodeSandboxBase["start"]>[1]): CodemodeRun {
				let resDone!: (v: CodemodeResult) => void;
				const result = new Promise<CodemodeResult>((r) => {
					resDone = r;
				});
				queueMicrotask(() => {
					opts.onCall({ id: 1, target: "tool", name: "park_me", args: {} });
				});
				return {
					finished: false,
					deliver(_seq, _now, _id, outcome) {
						cmParkResult = outcome;
						resDone({
							ok: true,
							value: "done",
							output: [],
							calls: [],
							storeWrites: {
								set: JSON.parse('{"__proto__":{"polluted":true},"okKey":1}'),
								delete: ["constructor", "missing"],
							},
						});
					},
					result,
				};
			},
			async close() {},
		};
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("codemode", { code: "return 1" }, { id: "cm-p" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("cm done"),
		]);
		const evuCm = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [
				defineExtension({ name: "park-ext", tools: [parkingTool] }),
				createCodemodeExtension({ sandbox: parkSandbox as unknown as CodemodeSandboxBase }),
			],
		});
		try {
			const cmConv = await evuCm.createConversation();
			await evuCm.prompt(cmConv, "run cm");
			expect(cmParkResult).toEqual({
				ok: false,
				message: "Tool parking is not supported inside codemode scripts.",
			});
			const snap = await evuCm.events.getSnapshot(cmConv, "ark.codemode.store");
			expect(snap?.value).toEqual({ okKey: 1 });
			expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
		} finally {
			await evuCm.close();
		}
		// Codemode handles non-completed init-store step gracefully (empty initialStore fallback)
		const cmExtRaw = createCodemodeExtension({ sandbox: parkSandbox as unknown as CodemodeSandboxBase });
		const cmToolRaw = cmExtRaw.tools![0]!;
		const cancelledInitRes = await cmToolRaw.execute(
			{ code: "return 1" },
			{
				streamId: asStreamId("cm-init-c"),
				runId: asRunId("r"),
				events: (await memoryEngine()).events,
				models,
				registry: createRegistry([]).reader(),
				getAgentConfig: async () => ({}),
				readSnapshot: async () => undefined,
				executeTool: async () => ({ isError: true, output: [{ type: "text", text: "err" }] }),
				stepCtx: (() => {
					const makeSc = (): unknown => ({
						now: async () => 1,
						randomSeed: async () => 1,
						step: async () => ({ status: "cancelled" as const, reason: "run_cancelled" as const }),
						scope: async (_n: string, fn: (c: unknown) => Promise<unknown>) => fn(makeSc()),
					});
					return makeSc();
				})(),
			} as never,
			{ callId: "c-init", name: "codemode", arguments: {}, caller: "model", resumeCount: 0 },
			new AbortController().signal,
		);
		expect(cancelledInitRes.isError).toBe(true);
		expect(cancelledInitRes.diagnostics?.[0]?.code).toBe("tool_cancelled");

		// 8. Compaction rejects empty hook summary and handles NaN maxRetries
		faux.setResponses([fauxAssistantMessage("summary ok")]);
		const evuCompEmpty = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { compaction: { keepRecentTokens: 10 } },
			extensions: [
				defineExtension({
					name: "empty-sum",
					compactionHooks: [
						{
							async beforeCompact() {
								return { kind: "summary", summary: "   " };
							},
						},
					],
				}),
			],
		});
		try {
			const cc = await evuCompEmpty.createConversation();
			await evuCompEmpty.events.append(cc, [createUserEvent("a".repeat(200), 1), createUserEvent("b".repeat(200), 2)]);
			const out = await (await evuCompEmpty.compact(cc)).join();
			expect(out.status).toBe("failed");
		} finally {
			await evuCompEmpty.close();
		}
		// NaN maxRetries falls back to 3 retries safely when config is supplied via defaultConfig
		const nanCompEng = await memoryEngine();
		const nanStream = asStreamId("nan-comp");
		await nanCompEng.events.createStream(nanStream);
		await nanCompEng.events.append(nanStream, [
			createUserEvent("a".repeat(200), 1),
			createUserEvent("b".repeat(200), 2),
		]);
		faux.setResponses([fauxAssistantMessage("## Goal\nRecovered with default retries.")]);
		nanCompEng.execution.registerHandler(
			createCompactionHandler({
				engine: nanCompEng,
				models,
				registry: createRegistry([]),
				defaultConfig: { model: modelRef, maxRetries: Number.NaN, compaction: { keepRecentTokens: 10 } },
				now: () => 1,
			}),
		);
		const nanRun = await nanCompEng.execution.startRun({
			streamId: nanStream,
			runId: asRunId("nan-c"),
			requestId: asRequestId("nan-c"),
			handler: "ark.compact",
			input: { streamId: nanStream, reason: "manual" },
			pinned: { streamId: nanStream },
			startSeq: 2,
		});
		await nanCompEng.execution.resume();
		expect((await nanCompEng.execution.waitForRun(nanRun.runId)).status).toBe("completed");
		await nanCompEng.close();

		// 9. Claim loop bound in submissions.ts throws after 32 failed CAS attempts with missing record
		const spinEng = await memoryEngine();
		const spinStream = asStreamId("spin-s");
		await spinEng.events.createStream(spinStream);
		const badCasEng: EvuEngine = {
			...spinEng,
			events: {
				...spinEng.events,
				compareAndSetRecord: async () => ({ ok: false, currentVersion: 1 }),
				getRecord: async () => undefined,
			},
		};
		await expect(submitToStream(badCasEng, spinStream, "hi", { requestId: "spin" }, () => 1)).rejects.toThrow(
			"Failed to claim submission request",
		);
		// Rejected submit deletes the claimed submission record so a subsequent retry succeeds
		let rejectOnce = true;
		const subRejectEng: EvuEngine = {
			...spinEng,
			execution: {
				...spinEng.execution,
				submit: async (draft) => {
					if (rejectOnce) {
						rejectOnce = false;
						return { status: "rejected", reason: "busy" };
					}
					return spinEng.execution.submit(draft);
				},
			},
		};
		await expect(
			submitToStream(subRejectEng, spinStream, "hi", { requestId: "sub-reject-retry" }, () => 1),
		).rejects.toThrow(SubmissionRejectedError);
		expect(
			await spinEng.events.getRecord(SUBMISSIONS_NAMESPACE, `sub:${JSON.stringify([spinStream, "sub-reject-retry"])}`),
		).toBeUndefined();
		await spinEng.close();

		// 10. run-turn fails even when thrown error has empty message "" and skips steer drain on final maxStepsPerTurn iteration
		const emptyErrEvu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [
				defineExtension({
					name: "empty-err-ext",
					generationHooks: [
						{
							async beforeRequest() {
								throw new Error("");
							},
						},
					],
				}),
			],
		});
		const ecEmpty = await emptyErrEvu.createConversation();
		const emptyErrSub = await emptyErrEvu.submit(ecEmpty, "fail empty");
		const emptyErrOutcome = await emptyErrEvu.engine.execution.waitForRun(emptyErrSub.runId!);
		expect(emptyErrOutcome.status).toBe("failed");
		if (emptyErrOutcome.status === "failed") {
			expect(emptyErrOutcome.error.message).toBe("Agent turn failed");
		}
		await emptyErrEvu.close();

		faux.setResponses([fauxAssistantMessage([fauxToolCall("quick_t", {}, { id: "q1" })], { stopReason: "toolUse" })]);
		const evuMax = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { maxStepsPerTurn: 1 },
			extensions: [
				defineExtension({
					name: "quick-ext",
					tools: [
						defineTool({
							name: "quick_t",
							description: "quick",
							parameters: Type.Object({}),
							execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
						}),
					],
				}),
			],
		});
		try {
			const mc = await evuMax.createConversation();
			const mRes = await evuMax.prompt(mc, "go");
			expect(mRes.text).toBe("");
		} finally {
			await evuMax.close();
		}

		// 11. Pass-2 / Sonnet hardening: reserved handler rejection + rollback, rejecting notifyRegistryChanged, invalid forkSeq, extractEnvelope edit validation, views early close + NaN pageSize, codemode allowedTools + NaN maxConcurrent + error stopReason, workflow createStream error, resolveStorageEngine close-on-fail, compaction NaN reserveTokens, run-turn non-finite maxSteps/maxRetries + invalid sleep park, submissions stale req claim + CAS exhaustion in wait()
		const regEng = await memoryEngine();
		const unregistered: string[] = [];
		const guardedEng: EvuEngine = {
			...regEng,
			execution: {
				...regEng.execution,
				unregisterHandler(name: string) {
					unregistered.push(name);
					return regEng.execution.unregisterHandler?.(name) ?? false;
				},
				notifyRegistryChanged() {
					return Promise.reject(new Error("notify_boom"));
				},
			},
		};
		const evuReg = await createEvu({ engine: guardedEng, models, model: modelRef });
		expect(() =>
			evuReg.registerExtension(
				defineExtension({
					name: "reserved-h",
					handlers: [
						{
							name: "ok.pre",
							version: 1,
							async run() {
								return 1;
							},
						},
						{
							name: AGENT_TURN_HANDLER,
							version: 1,
							async run() {
								return 1;
							},
						},
					],
				}),
			),
		).toThrow("conflicts with an existing handler");
		expect(unregistered).toContain("ok.pre");
		const throwReg = evuReg.registry;
		const origRegister = throwReg.register.bind(throwReg);
		throwReg.register = () => {
			throw new Error("registry_fail");
		};
		expect(() =>
			evuReg.registerExtension(
				defineExtension({
					name: "rollback-ext",
					handlers: [
						{
							name: "rollback.h",
							version: 1,
							async run() {
								return 1;
							},
						},
					],
				}),
			),
		).toThrow("registry_fail");
		throwReg.register = origRegister;
		expect(unregistered).toContain("rollback.h");
		evuReg.registerExtension(defineExtension({ name: "fires-notify" }));
		await new Promise((r) => setTimeout(r, 5));
		await expect(evuReg.forkConversation(asStreamId("any"), -1)).rejects.toThrow(RangeError);
		await evuReg.close();
		await regEng.close();

		// extractEnvelope rejects malformed edits and out-of-range headSeq
		const fakeRec = (payload: JsonValue) => ({
			streamId: asStreamId("s"),
			seq: 2,
			type: "evu.custom",
			schemaVersion: 1,
			payload,
			committedAt: 1,
		});
		expect(extractEnvelope(fakeRec({ data: {}, edits: [null as never] }))).toBeUndefined();
		expect(extractEnvelope(fakeRec({ data: {}, edits: [{ targetSeq: 1.5, action: "omit" }] }))).toBeUndefined();
		expect(
			extractEnvelope(fakeRec({ data: {}, edits: [{ targetSeq: 1, action: "replace", messages: [123] }] })),
		).toBeUndefined();
		expect(extractEnvelope(fakeRec({ data: {}, model: [null as never] }))).toBeUndefined();
		expect(extractEnvelope(fakeRec({ data: {}, headSeq: 99 }))).toBeUndefined();

		// subscribeToConversation unsubscribed before initial read resolves + ConversationTranscript NaN pageSize
		const viewMem = await memoryEngine();
		const viewStream = asStreamId("v-early-close");
		await viewMem.events.createStream(viewStream);
		let releaseRead!: () => void;
		const slowReadEng: EvuEngine = {
			...viewMem,
			events: {
				...viewMem.events,
				read: async (id, opts) => {
					await new Promise<void>((r) => {
						releaseRead = r;
					});
					return viewMem.events.read(id, opts);
				},
			},
		};
		const earlyEvents: unknown[] = [];
		const earlySub = subscribeToConversation(
			slowReadEng,
			viewStream,
			createBroadcastStreamSink(),
			new CommittedEventBus(),
			{ onEvent: (ev) => earlyEvents.push(ev) },
		);
		earlySub.unsubscribe();
		releaseRead();
		await new Promise((r) => setTimeout(r, 10));
		expect(earlyEvents).toEqual([]);
		const nanTx = new ConversationTranscript(viewMem, viewStream, { pageSize: Number.NaN });
		expect(await nanTx.loadLatest()).toEqual([]);
		await viewMem.close();

		// workflow registerHandler rejecting notifyRegistryChanged + createStream failing without creating stream
		const wfFailEng = await memoryEngine();
		const wfWrapped: EvuEngine = {
			...wfFailEng,
			events: {
				...wfFailEng.events,
				getStream: async () => undefined,
				createStream: async () => {
					throw new Error("storage_down");
				},
			},
			execution: {
				...wfFailEng.execution,
				notifyRegistryChanged() {
					return Promise.reject(new Error("wf_notify_boom"));
				},
			},
		};
		const wfFail = await createWorkflowApp({ engine: wfWrapped, durable: false });
		wfFail.registerHandler({
			name: "h",
			version: 1,
			async run() {
				return 1;
			},
		});
		await expect(wfFail.start("h", {})).rejects.toThrow("storage_down");
		await wfFail.close();
		await wfFailEng.close();

		// resolveStorageEngine closes owned backend if createEngine fails
		let ownedClosed = false;
		const failReopenBackend = memoryBackend();
		failReopenBackend.reopen = async () => {
			throw new Error("reopen_boom");
		};
		await expect(resolveStorageEngine({ storage: failReopenBackend, durable: true })).rejects.toThrow("reopen_boom");
		const BaseFakePool = makeFakePgPoolClass();
		let pgConnects = 0;
		const ThrowingReopenPool = class extends BaseFakePool {
			override async connect() {
				pgConnects++;
				if (pgConnects >= 2) {
					throw new Error("reopen_query_boom");
				}
				return super.connect();
			}
			override async end() {
				ownedClosed = true;
			}
		};
		await expect(
			resolveStorageEngine({
				storage: "postgres://user:pass@localhost/fail",
				durable: true,
				loadPostgresModule: async () => ({ Pool: ThrowingReopenPool }),
			}),
		).rejects.toThrow("reopen_query_boom");
		expect(ownedClosed).toBe(true);

		// Codemode: allowedTools ceiling, NaN maxConcurrent, completeModel stopReason error (with & without errorMessage), prototype global blocked
		const cmFaux = fauxProvider();
		const cmModels = createModels();
		cmModels.setProvider(cmFaux.provider);
		const cmRef = { provider: cmFaux.provider.id, modelId: cmFaux.getModel().id };
		const cmSandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		const cmEvu = await createEvu({
			models: cmModels,
			model: cmRef,
			durable: true,
			config: {
				maxStepsPerTurn: Number.POSITIVE_INFINITY,
				maxRetries: Number.NaN,
				compaction: { reserveTokens: Number.NaN, keepRecentTokens: 1 },
				metadata: { allowedTools: ["allowed_t", "bad_sleep", "codemode"] },
			},
			extensions: [
				defineExtension({
					name: "cm-tools",
					tools: [
						defineTool({
							name: "allowed_t",
							description: "allowed",
							parameters: Type.Object({}),
							callers: ["model", "codemode"],
							execute: async () => ({ output: [{ type: "text", text: "yes" }] }),
						}),
						defineTool({
							name: "blocked_t",
							description: "blocked",
							parameters: Type.Object({}),
							callers: ["model", "codemode"],
							execute: async () => ({ output: [{ type: "text", text: "no" }] }),
						}),
						defineTool({
							name: "bad_sleep",
							description: "returns invalid sleep park",
							parameters: Type.Object({}),
							execute: async () => ({ park: { kind: "sleep" } }),
						}),
					],
				}),
				defineExtension({ name: "ns-ext-z", namespace: { name: "z_ns", description: "z" } }),
				defineExtension({ name: "ns-ext-a", namespace: { name: "a_ns", description: "a" } }),
				defineExtension({ name: "ns-ext-m", namespace: { name: "m_ns", description: "m" } }),
				createCodemodeExtension({
					sandbox: cmSandbox,
					models: { maxConcurrent: Number.NaN },
					globals: { safeFn: () => 42 },
				}),
			],
		});
		try {
			const cmConv = asStreamId("cm-nonfinite-conv");
			await cmEvu.events.createStream(cmConv);
			cmFaux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("bad_sleep", {}, { id: "bs1" }),
						fauxToolCall(
							"codemode",
							{
								code: `
									let blockedErr = "";
									try { await tools.blocked_t({}); } catch (e) { blockedErr = String(e.message || e); }
									let err1 = "";
									try { await completeModel({ prompt: "p1" }); } catch (e) { err1 = String(e.message || e); }
									let err2 = "";
									try { await completeModel({ prompt: "p2" }); } catch (e) { err2 = String(e.message || e); }
									return { ok: await tools.allowed_t({}), blockedErr, err1, err2 };
								`,
							},
							{ id: "cm_err" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("", { stopReason: "error", errorMessage: "model_err_msg" }),
				fauxAssistantMessage("", { stopReason: "aborted" }),
				fauxAssistantMessage("cm-done"),
			]);
			const cmRes = await cmEvu.prompt(cmConv, "run cm");
			expect(cmRes.text).toBe("cm-done");
			// Exercise compaction with reserveTokens: NaN -> safe fallback 16_384
			await cmEvu.events.append(cmConv, [createUserEvent("u1", 1), createUserEvent("u2", 2), createUserEvent("u3", 3)]);
			cmFaux.setResponses([fauxAssistantMessage("compacted summary")]);
			const cmpHandle = await cmEvu.compact(cmConv);
			const cmpOut = await cmpHandle.join();
			expect(cmpOut.status).toBe("completed");
		} finally {
			await cmEvu.close();
			await cmSandbox.close();
		}

		// Submissions: concurrent same-requestId write appends once + wait() keeps looping when updateSubmissionState fails CAS and returns non-terminal
		const staleEng = await memoryEngine();
		const staleStream = asStreamId("stale-req");
		await staleEng.events.createStream(staleStream);
		const [writeDupA, writeDupB] = await Promise.all([
			submitToStream(staleEng, staleStream, "once", { kind: "write", requestId: "req-once-write" }, () => 1),
			submitToStream(staleEng, staleStream, "once", { kind: "write", requestId: "req-once-write" }, () => 2),
		]);
		expect(writeDupA.id).toBe(writeDupB.id);
		expect(writeDupA.deduplicated || writeDupB.deduplicated).toBe(true);
		expect((await staleEng.events.read(staleStream)).length).toBe(1);

		// wait() when CAS fails 8 times and returns non-terminal record loops and then sees terminal record on next iteration
		const casSubId = `sub:${JSON.stringify([staleStream, "req-cas-loop"])}`;
		await staleEng.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, casSubId, null, {
			id: casSubId,
			streamId: staleStream,
			requestId: asRequestId("req-cas-loop"),
			kind: "input",
			state: "queued",
			inboxId: asInboxId("ib-gone"),
			onAbort: "withdraw",
			afterFailedRun: "keep",
			createdAt: 1,
			updatedAt: 1,
		});
		let casFailBudget = 8;
		const flakySubEng: EvuEngine = {
			...staleEng,
			events: {
				...staleEng.events,
				compareAndSetRecord: async (ns, key, exp, val) => {
					if (ns === SUBMISSIONS_NAMESPACE && key === casSubId && casFailBudget > 0) {
						casFailBudget--;
						return { ok: false, currentVersion: 1 };
					}
					return staleEng.events.compareAndSetRecord(ns, key, exp, val);
				},
			},
		};
		const casHandle = await submitToStream(flakySubEng, staleStream, "x", { requestId: "req-cas-loop" }, () => 3);
		const casSettled = await casHandle.wait();
		expect(casSettled.state).toBe("unanswered");

		// Pass-3 hardening:
		// (a) registerExtension rolls back earlier handlers on duplicate/throw and rejects cross-extension handler collision
		const { models: p3Models, faux: p3Faux, modelRef: p3Ref } = setupModels();
		const p3Evu = await createEvu({
			models: p3Models,
			model: p3Ref,
			extensions: [
				subagentExtension(),
				defineExtension({
					name: "p3-tools",
					tools: [
						defineTool({
							name: "safe_tool",
							description: "safe",
							parameters: Type.Object({}),
							execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
						}),
						defineTool({
							name: "secret_tool",
							description: "secret",
							parameters: Type.Object({}),
							execute: async () => ({ output: [{ type: "text", text: "nope" }] }),
						}),
					],
				}),
			],
		});
		try {
			p3Evu.registerExtension(
				defineExtension({
					name: "owner-ext",
					handlers: [
						{
							name: "shared.h",
							version: 1,
							async run() {
								return 1;
							},
						},
					],
				}),
			);
			expect(() =>
				p3Evu.registerExtension(
					defineExtension({
						name: "thief-ext",
						handlers: [
							{
								name: "fresh.h",
								version: 1,
								async run() {
									return 1;
								},
							},
							{
								name: "shared.h",
								version: 1,
								async run() {
									return 2;
								},
							},
						],
					}),
				),
			).toThrow(/conflicts/);
			// fresh.h must have been rolled back so a subsequent extension can register it
			p3Evu.registerExtension(
				defineExtension({
					name: "fresh-owner",
					handlers: [
						{
							name: "fresh.h",
							version: 1,
							async run() {
								return 3;
							},
						},
					],
				}),
			);

			// (b) subagent intersects parentConfig.metadata.allowedTools even when parentConfig.activeTools is undefined
			const p3Conv = await p3Evu.createConversation({
				config: { metadata: { allowedTools: ["safe_tool", "subagent"] } },
			});
			let childSeenTools: string[] = [];
			p3Faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("subagent", { task: "check tools", tools: ["safe_tool", "secret_tool"] }, { id: "sub1" })],
					{ stopReason: "toolUse" },
				),
				(ctx) => {
					childSeenTools = ctx.messages
						.filter((m): m is Extract<(typeof ctx.messages)[number], { role: "system" }> => m.role === "system")
						.flatMap((m) => (m.toolsAdded ?? []).map((t) => t.name));
					return fauxAssistantMessage("child-ok");
				},
				fauxAssistantMessage("parent-ok"),
			]);
			const p3Res = await p3Evu.prompt(p3Conv, "spawn child");
			expect(p3Res.text).toBe("parent-ok");
			expect(childSeenTools).toEqual(["safe_tool"]);

			// (c) prompt() returns its own assistant reply when a concurrent followUp is answered in the same run
			const fuConv = await p3Evu.createConversation();
			let holdFirstModel!: () => void;
			const firstModelEntered = new Promise<void>((r) => {
				holdFirstModel = r;
			});
			let releaseFirstModel!: () => void;
			const firstModelGate = new Promise<void>((r) => {
				releaseFirstModel = r;
			});
			p3Faux.setResponses([
				async () => {
					holdFirstModel();
					await firstModelGate;
					return fauxAssistantMessage("answer-1");
				},
				fauxAssistantMessage("answer-2"),
			]);
			const p1 = p3Evu.prompt(fuConv, "q1");
			await firstModelEntered;
			const p2 = p3Evu.prompt(fuConv, "q2", { whenBusy: "followUp" });
			await new Promise((r) => setTimeout(r, 20));
			releaseFirstModel();
			const [r1, r2] = await Promise.all([p1, p2]);
			expect(r1.text).toBe("answer-1");
			expect(r2.text).toBe("answer-2");

			// (d) subscribeToConversation fails closed on gap-fill read error instead of skipping missing events
			const gapBus = new CommittedEventBus();
			const gapStream = asStreamId("gap-fail-closed");
			const gapEvents: number[] = [];
			const gapErrors: unknown[] = [];
			const gapEngine: EvuEngine = {
				...staleEng,
				events: {
					...staleEng.events,
					read: async (_sid, opts) => {
						if ((opts?.afterSeq ?? 0) === 0 && opts?.upToSeq === undefined) {
							return [{ streamId: gapStream, seq: 1, type: "e", schemaVersion: 1, payload: 1, committedAt: 1 }];
						}
						throw new Error("gap_read_boom");
					},
				},
			};
			const gapSub = subscribeToConversation(gapEngine, gapStream, createBroadcastStreamSink(), gapBus, {
				onEvent: (ev) => gapEvents.push(ev.seq),
				onError: (err) => gapErrors.push(err),
			});
			await new Promise((r) => setTimeout(r, 15));
			gapBus.publish(gapStream, [
				{ streamId: gapStream, seq: 4, type: "e", schemaVersion: 1, payload: 4, committedAt: 4 },
				{ streamId: gapStream, seq: 5, type: "e", schemaVersion: 1, payload: 5, committedAt: 5 },
			]);
			await new Promise((r) => setTimeout(r, 20));
			expect(gapEvents).toEqual([1]);
			expect(gapErrors).toHaveLength(1);
			gapSub.unsubscribe();

			// (e) compaction skips commit if a reset head with lower headSeq was appended during summarization
			const rstConv = await p3Evu.createConversation();
			await p3Evu.events.append(rstConv, [
				createUserEvent("u1", 1),
				createUserEvent("u2", 2),
				createUserEvent("u3", 3),
				createUserEvent("u4", 4),
			]);
			p3Faux.setResponses([
				async () => {
					await p3Evu.events.append(rstConv, [createCompactionEvent("reset", 1, "manual", 10)]);
					return fauxAssistantMessage("stale-summary");
				},
			]);
			const rstCompact = await p3Evu.compact(rstConv);
			const rstOut = await rstCompact.join();
			expect(rstOut).toEqual({ status: "completed", value: { compacted: false } });
		} finally {
			await p3Evu.close();
		}
		await staleEng.close();
	});

	it("preserves once-tool errors, strips overridden system tools, persists null config tombstones, scopes subagent/handoff tools, gates compaction, orders codemode replay, settles suspended aborts, and handles Windows wave paths", async () => {
		// AG-1 (P0): replay:"once" normal error returns failed tool result without triggering uncertain or predecessor_uncertain
		const { models: mOnce, faux: fOnce, modelRef: refOnce } = setupModels();
		let wave2Ran = false;
		const evuOnce = await createEvu({
			models: mOnce,
			model: refOnce,
			extensions: [
				defineExtension({
					name: "once-errors",
					tools: [
						defineTool({
							name: "fail_once",
							description: "Throws normal error",
							parameters: Type.Object({}),
							replay: "once",
							executionMode: "sequential",
							async execute() {
								throw new Error("oldText not found in file");
							},
						}),
						defineTool({
							name: "after_fail",
							description: "Must still run",
							parameters: Type.Object({}),
							replay: "safe",
							executionMode: "sequential",
							async execute() {
								wave2Ran = true;
								return { output: [{ type: "text", text: "wave2-ok" }] };
							},
						}),
						defineTool({
							name: "abort_once",
							description: "Throws while aborted",
							parameters: Type.Object({}),
							replay: "once",
							async execute(_a, _api, _c, signal) {
								await new Promise<void>((_, reject) => {
									signal.addEventListener("abort", () => reject(new Error("aborted_mid_once")), { once: true });
								});
								return { output: [{ type: "text", text: "never" }] };
							},
						}),
						defineTool({
							name: "lease_once",
							description: "Throws LeaseLostError",
							parameters: Type.Object({}),
							replay: "once",
							async execute() {
								throw new LeaseLostError(asRunId("r"), 1);
							},
						}),
					],
				}),
			],
		});
		try {
			fOnce.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("fail_once", {}, { id: "fo1" }), fauxToolCall("after_fail", {}, { id: "fo2" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("Saw exact error and wave2."),
			]);
			const cOnce = await evuOnce.createConversation();
			const rOnce = await evuOnce.prompt(cOnce, "try once error");
			const trs = rOnce.view.messages.filter((m) => m.role === "toolResult");
			const fo1 = trs.find((m) => m.toolCallId === "fo1");
			const fo2 = trs.find((m) => m.toolCallId === "fo2");
			expect(fo1?.isError).toBe(true);
			expect(JSON.stringify(fo1?.content)).toContain("oldText not found in file");
			expect(JSON.stringify(fo1?.content)).not.toContain("uncertain");
			expect(wave2Ran).toBe(true);
			expect(JSON.stringify(fo2?.content)).toContain("wave2-ok");

			// Aborted once tool still hits signal.aborted branch -> uncertain/cancel
			fOnce.setResponses([
				fauxAssistantMessage([fauxToolCall("abort_once", {}, { id: "ao1" })], { stopReason: "toolUse" }),
			]);
			const cAbOnce = await evuOnce.createConversation();
			const hAbOnce = await evuOnce.submit(cAbOnce, "run abort once");
			await new Promise((r) => setTimeout(r, 20));
			await evuOnce.abort(cAbOnce, "conversation_aborted");
			expect((await hAbOnce.wait()).state).toBe("unanswered");

			// LeaseLostError inside once tool is not wrapped in NotAppliedError (hits isEngineControlError bypass)
			fOnce.setResponses([
				fauxAssistantMessage([fauxToolCall("lease_once", {}, { id: "lo1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("noted lease error"),
			]);
			const cLease = await evuOnce.createConversation();
			const rLease = await evuOnce.prompt(cLease, "run lease once");
			expect(JSON.stringify(rLease.view.messages)).toContain("uncertain");
		} finally {
			await evuOnce.close();
		}

		// AG-3: beforeRequest / beforeProviderRequest tool override replaces SystemMessage toolsAdded (subset, empty, and no-system-message prepend)
		const { models: mOv, faux: fOv, modelRef: refOv } = setupModels();
		const observedToolNames: string[][] = [];
		const origStreamSimple = mOv.streamSimple.bind(mOv);
		mOv.streamSimple = ((model, context, opts) => {
			observedToolNames.push(getCurrentTools(context.messages).map((t) => t.name));
			return origStreamSimple(model, context, opts);
		}) as typeof mOv.streamSimple;
		let ovMode: "subset" | "empty" | "no_system" = "subset";
		const evuOv = await createEvu({
			models: mOv,
			model: refOv,
			extensions: [
				defineExtension({
					name: "ov-ext",
					tools: [
						defineTool({
							name: "t_a",
							description: "a",
							parameters: Type.Object({}),
							async execute() {
								return { output: [{ type: "text", text: "a" }] };
							},
						}),
						defineTool({
							name: "t_b",
							description: "b",
							parameters: Type.Object({}),
							async execute() {
								return { output: [{ type: "text", text: "b" }] };
							},
						}),
					],
					generationHooks: [
						{
							beforeProviderRequest(inp) {
								if (ovMode === "subset") {
									return { tools: inp.tools.filter((t) => t.name === "t_a") };
								}
								if (ovMode === "empty") {
									return { tools: [] };
								}
								return {
									messages: inp.messages.filter((m) => m.role !== "system"),
									tools: inp.tools.filter((t) => t.name === "t_b"),
								};
							},
						},
					],
				}),
			],
		});
		try {
			const cOv = await evuOv.createConversation();
			fOv.setResponses([fauxAssistantMessage("ok1"), fauxAssistantMessage("ok2"), fauxAssistantMessage("ok3")]);
			ovMode = "subset";
			await evuOv.prompt(cOv, "m1");
			ovMode = "empty";
			await evuOv.prompt(cOv, "m2");
			ovMode = "no_system";
			await evuOv.prompt(cOv, "m3");
			expect(observedToolNames).toEqual([["t_a"], [], ["t_b"]]);
		} finally {
			await evuOv.close();
		}

		// AG-4, AG-5, AG-12: null tombstones survive defaultConfig, subagent respects modelTools & clears inherited fields, handoff activeTools clears modelTools
		const { models: mCfg, faux: fCfg, modelRef: refCfg } = setupModels();
		const childObservedTools: string[][] = [];
		const handoffObservedTools: string[][] = [];
		let childStreamPrefix = "";
		const evuCfg = await createEvu({
			models: mCfg,
			model: refCfg,
			config: {
				systemPrompt: "Default prompt",
				modelTools: ["t1", "subagent"],
				unlockedTools: ["t2"],
				deferredTools: ["t3"],
			},
			extensions: [
				subagentExtension(),
				defineExtension({
					name: "cfg-tools",
					tools: [
						defineTool({
							name: "t1",
							description: "t1",
							parameters: Type.Object({}),
							async execute() {
								return { output: [{ type: "text", text: "t1" }] };
							},
						}),
						defineTool({
							name: "t2",
							description: "t2",
							parameters: Type.Object({}),
							async execute() {
								return {
									output: [{ type: "text", text: "handoff" }],
									control: { handoff: { activeTools: ["t3"] } },
								};
							},
						}),
						defineTool({
							name: "t3",
							description: "t3",
							parameters: Type.Object({}),
							async execute() {
								return {
									output: [{ type: "text", text: "t3" }],
									control: { handoff: { systemPrompt: "Updated prompt only" } },
								};
							},
						}),
					],
					generationHooks: [
						{
							beforeProviderRequest(inp, api) {
								if (childStreamPrefix && api.streamId.startsWith(childStreamPrefix)) {
									childObservedTools.push(inp.tools.map((t) => t.name));
								} else if (api.streamId === asStreamId("conv-handoff")) {
									handoffObservedTools.push(inp.tools.map((t) => t.name));
								}
								return undefined;
							},
						},
					],
				}),
			],
		});
		try {
			const cNull = await evuCfg.createConversation();
			const afterClear = await evuCfg.configure(cNull, { systemPrompt: null });
			expect(afterClear.systemPrompt).toBeUndefined();
			const afterOther = await evuCfg.configure(cNull, { thinkingLevel: "low" });
			expect(afterOther.systemPrompt).toBeUndefined();
			expect((await evuCfg.getConfig(cNull)).systemPrompt).toBeUndefined();

			// Subagent inherits parent modelTools (["t1", "subagent"]) when tools arg omitted, NOT t3!
			const cSubParent = await evuCfg.createConversation();
			childStreamPrefix = `${cSubParent}:sub:`;
			fCfg.setResponses([
				fauxAssistantMessage([fauxToolCall("subagent", { task: "child check" }, { id: "sa1" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("child-done"),
				fauxAssistantMessage("parent-done"),
			]);
			await evuCfg.prompt(cSubParent, "spawn child");
			expect(childObservedTools[0]?.includes("t1")).toBe(true);
			expect(childObservedTools[0]?.includes("t3")).toBe(false);

			// Handoff activeTools:["t3"] clears modelTools tombstone so t3 becomes active (not shadowed by defaultConfig.modelTools),
			// then a second handoff without unlockedTools covers the else-if false branch in tool-waves.ts
			const cHo = await evuCfg.createConversation({ id: "conv-handoff" });
			fCfg.setResponses([
				fauxAssistantMessage([fauxToolCall("t2", {}, { id: "ho1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("t3", {}, { id: "ho2" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("after handoff"),
			]);
			await evuCfg.prompt(cHo, "handoff now");
			expect(handoffObservedTools[1]).toEqual(["t3"]);
			expect((await evuCfg.getConfig(cHo)).systemPrompt).toBe("Updated prompt only");
		} finally {
			await evuCfg.close();
		}

		// AG-6: resolveCompactionPolicy conversation enabled:false beats runtime modelOverrides.enabled:true; overflow skips compaction when disabled
		const { models: mCmp, faux: fCmp, modelRef: refCmp } = setupModels();
		const mdlCmp = mCmp.getModel(refCmp.provider, refCmp.modelId)!;
		const cmpModelKey = `${mdlCmp.provider}/${mdlCmp.id}`;
		expect(
			resolveCompactionPolicy(mdlCmp, { modelOverrides: { [cmpModelKey]: { enabled: true } } }, { enabled: false })
				.enabled,
		).toBe(false);
		expect(
			resolveCompactionPolicy(
				mdlCmp,
				{ modelOverrides: { [cmpModelKey]: { enabled: true } } },
				{ enabled: false, modelOverrides: { [cmpModelKey]: { enabled: true } } },
			).enabled,
		).toBe(true);
		const evuNoCmp = await createEvu({
			models: mCmp,
			model: refCmp,
			config: { compaction: { enabled: false }, retryEnabled: false },
		});
		try {
			const cNoCmp = await evuNoCmp.createConversation();
			await evuNoCmp.events.append(cNoCmp, [createUserEvent("u1", 1), createUserEvent("u2", 2)]);
			fCmp.setResponses([
				fauxAssistantMessage("prompt is too long: 999999 tokens > 4000 maximum", {
					stopReason: "error",
					errorMessage: "prompt is too long: 999999 tokens > 4000 maximum",
				}),
			]);
			await evuNoCmp.prompt(cNoCmp, "trigger overflow");
			const runs = await evuNoCmp.engine.execution.inspect();
			expect(runs.filter((r) => r.handlerName === "ark.compact")).toHaveLength(0);
		} finally {
			await evuNoCmp.close();
		}

		// AG-8 + AG-13: codemode persistent CAS delivery order (pre-seeded idempotency + contention retry) + classify/generateImages abort guard
		const wasm = await loadQuickJSWasm();
		const sandbox = new InlineCodemodeSandbox({ wasm });
		const { models: mCm, faux: fCm, modelRef: refCm } = setupModels();
		const clsModel = {
			id: "cls-ab",
			name: "cls-ab",
			api: "openai-responses",
			provider: refCm.provider,
			baseUrl: "http://faux",
			type: "classifier" as const,
			input: ["text"] as ("text" | "image")[],
			reasoning: false,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 4000,
			maxTokens: 100,
		};
		const imgModel = { ...clsModel, id: "img-ab", name: "img-ab", type: "image" as const };
		const origGetModelOfType = mCm.getModelOfType.bind(mCm);
		mCm.getModelOfType = ((t: string, p: string, id: string) => {
			if (t === "classifier" && id === "cls-ab") return clsModel as never;
			if (t === "image" && id === "img-ab") return imgModel as never;
			return origGetModelOfType(t as never, p, id);
		}) as typeof mCm.getModelOfType;
		const origClassify = mCm.classify.bind(mCm);
		const origGenImg = mCm.generateImages.bind(mCm);
		let clsEntered!: () => void;
		const clsWait = new Promise<void>((r) => {
			clsEntered = r;
		});
		let imgEntered!: () => void;
		const imgWait = new Promise<void>((r) => {
			imgEntered = r;
		});
		mCm.classify = (async (_m, _c, opts) => {
			clsEntered();
			await new Promise<void>((r) => {
				if (opts?.signal?.aborted) r();
				else opts?.signal?.addEventListener("abort", () => r(), { once: true });
			});
			return {
				answers: {},
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			} as never;
		}) as typeof mCm.classify;
		mCm.generateImages = (async (_m, _c, opts) => {
			imgEntered();
			await new Promise<void>((r) => {
				if (opts?.signal?.aborted) r();
				else opts?.signal?.addEventListener("abort", () => r(), { once: true });
			});
			return {
				output: [],
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			} as never;
		}) as typeof mCm.generateImages;
		const cmMem = memoryBackend();
		const origCas = cmMem.events.compareAndSetRecord.bind(cmMem.events);
		let failOrderCasOnce = true;
		cmMem.events.compareAndSetRecord = async (ns, key, expected, value) => {
			if (ns === "ark.codemode.order" && failOrderCasOnce) {
				failOrderCasOnce = false;
				return { ok: false, currentVersion: 0 };
			}
			return origCas(ns, key, expected, value);
		};
		const cmEng = await createEngine(cmMem, { leaseRenewMs: Number.POSITIVE_INFINITY });
		const evuCm = await createEvu({
			engine: cmEng,
			models: mCm,
			model: refCm,
			extensions: [
				createCodemodeExtension({ sandbox, models: true }),
				defineExtension({
					name: "cm-order-tools",
					tools: [
						defineTool({
							name: "slow_t",
							description: "slow",
							parameters: Type.Object({}),
							async execute() {
								await new Promise((r) => setTimeout(r, 15));
								return { output: [{ type: "text", text: "slow" }] };
							},
						}),
						defineTool({
							name: "fast_t",
							description: "fast",
							parameters: Type.Object({}),
							async execute(_a, toolApi, toolCall) {
								if (toolCall.parentCallId === "cm_idem_1") {
									await toolApi.events.compareAndSetRecord(
										"ark.codemode.order",
										`${toolApi.runId}:cm_idem_1`,
										null,
										[1],
									);
								}
								return { output: [{ type: "text", text: "fast" }] };
							},
						}),
					],
				}),
			],
		});
		try {
			const cCm = await evuCm.createConversation();
			// Pre-seed idempotent order record for hostCallId 1 to hit existingIdx >= 0 path as well
			fCm.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall(
							"codemode",
							{
								code: "const [a, b] = await Promise.all([tools.slow_t({}), tools.fast_t({})]); return [a, b];",
							},
							{ id: "cm_par_1" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("cm-par-done"),
			]);
			const cmRes = await evuCm.prompt(cCm, "run parallel codemode");
			expect(cmRes.text).toBe("cm-par-done");

			// Pre-seed existing order record inside fast_t so existingIdx >= 0 hits on replay/retry
			const cCmIdem = await evuCm.createConversation();
			fCm.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("codemode", { code: "return await tools.fast_t({});" }, { id: "cm_idem_1" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("cm-idem-done"),
			]);
			expect((await evuCm.prompt(cCmIdem, "idem order")).text).toBe("cm-idem-done");

			// Aborting while models.classify / models.generateImages are in-flight hits stepSignal.aborted check
			const cAbCls = await evuCm.createConversation();
			fCm.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall(
							"codemode",
							{
								code: `return await models.classify({ provider: ${JSON.stringify(refCm.provider)}, id: "cls-ab" }, { state: { a: 1 }, questions: { q: { type: "bool", instructions: "check", criteria: { true: "yes", false: "no" } } } });`,
							},
							{ id: "cm_cls_ab" },
						),
					],
					{ stopReason: "toolUse" },
				),
			]);
			const hCls = await evuCm.submit(cAbCls, "cls abort");
			await clsWait;
			await evuCm.abort(cAbCls, "conversation_aborted");
			expect((await hCls.wait()).state).toBe("unanswered");

			const cAbImg = await evuCm.createConversation();
			fCm.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall(
							"codemode",
							{
								code: `return await models.generateImages({ provider: ${JSON.stringify(refCm.provider)}, id: "img-ab" }, { input: [{ type: "text", text: "cat" }] });`,
							},
							{ id: "cm_img_ab" },
						),
					],
					{ stopReason: "toolUse" },
				),
			]);
			const hImg = await evuCm.submit(cAbImg, "img abort");
			await imgWait;
			await evuCm.abort(cAbImg, "conversation_aborted");
			expect((await hImg.wait()).state).toBe("unanswered");
		} finally {
			mCm.classify = origClassify;
			mCm.generateImages = origGenImg;
			await evuCm.close();
			await sandbox.close();
		}

		// AG-9: aborting a durable run while suspended (sleeping/waiting) settles its placed submission and emits turn_done,
		// and aborting a waiting parent whose child is still running hits stillLive === true
		const { models: mSusp, faux: fSusp, modelRef: refSusp } = setupModels();
		const suspSink = createBroadcastStreamSink();
		const suspStreamEvents: string[] = [];
		let childStarted!: () => void;
		const childReady = new Promise<void>((r) => {
			childStarted = r;
		});
		let releaseChild!: () => void;
		const childGate = new Promise<void>((r) => {
			releaseChild = r;
		});
		const evuSusp = await createEvu({
			models: mSusp,
			model: refSusp,
			durable: true,
			stream: suspSink,
			extensions: [
				defineExtension({
					name: "park-forever",
					handlers: [
						{
							name: "slow.child.abort",
							version: 1,
							async run() {
								childStarted();
								await childGate;
								return "done";
							},
						},
					],
					tools: [
						defineTool({
							name: "wait_sig",
							description: "Parks on a signal",
							parameters: Type.Object({}),
							async execute() {
								return { park: { kind: "sleep", signals: ["never_arrives"] } };
							},
						}),
						defineTool({
							name: "wait_slow_child",
							description: "Spawns slow foreground child and parks on it",
							parameters: Type.Object({}),
							async execute(_a, api) {
								const child = await api.spawnChild(
									"slow.child.abort",
									{},
									{ streamId: asStreamId("slow-ch-stream"), isBackground: false },
								);
								return { park: { kind: "wait", on: [child.runId], policy: "allSettled" } };
							},
						}),
					],
				}),
			],
		});
		try {
			const cSusp = await evuSusp.createConversation();
			const unsubSink = suspSink.subscribe(cSusp, (ev) => suspStreamEvents.push(ev.type));
			fSusp.setResponses([
				fauxAssistantMessage([fauxToolCall("wait_sig", {}, { id: "ws1" })], { stopReason: "toolUse" }),
			]);
			const hSusp = await evuSusp.submit(cSusp, "park me");
			for (let i = 0; i < 40; i++) {
				const runs = await evuSusp.engine.execution.inspect();
				if (runs.some((r) => r.streamId === cSusp && (r.state === "waiting" || r.state === "sleeping"))) break;
				await new Promise((r) => setTimeout(r, 15));
			}
			await evuSusp.abort(cSusp, "conversation_aborted");
			const settledSusp = await hSusp.wait();
			expect(settledSusp.state).toBe("unanswered");
			expect(settledSusp.reason).toBe("aborted");
			expect(suspStreamEvents).toContain("turn_done");
			unsubSink();

			// Parent waiting on running child -> cancel transitions parent to completing (stillLive === true)
			await evuSusp.events.createStream(asStreamId("slow-ch-stream"));
			const cCompleting = await evuSusp.createConversation();
			fSusp.setResponses([
				fauxAssistantMessage([fauxToolCall("wait_slow_child", {}, { id: "wsc1" })], { stopReason: "toolUse" }),
			]);
			await evuSusp.submit(cCompleting, "wait on child");
			await childReady;
			for (let i = 0; i < 40; i++) {
				const runs = await evuSusp.engine.execution.inspect();
				if (runs.some((r) => r.streamId === cCompleting && r.state === "waiting")) break;
				await new Promise((r) => setTimeout(r, 15));
			}
			await evuSusp.abort(cCompleting, "conversation_aborted");
			releaseChild();
			await evuSusp.waitForIdle(cCompleting);
		} finally {
			await evuSusp.close();
		}

		// AG-10 + AG-11 + AG-14 + AG-15 + AG-16:
		// write idempotency, trailing system event continue rejection, hookApi.appendEvents subscriber delivery, turn_done before continuation, Windows drive paths in planToolWaves
		const { models: mMisc, faux: fMisc, modelRef: refMisc } = setupModels();
		const miscSink = createBroadcastStreamSink();
		const evuMisc = await createEvu({
			models: mMisc,
			model: refMisc,
			stream: miscSink,
			extensions: [
				defineExtension({
					name: "misc-hooks",
					generationHooks: [
						{
							async beforeRequest(inp, api) {
								if (inp.step === 0) {
									await api.appendEvents([createUserEvent("hook-live-note", 1, { displayOnly: true })]);
								}
								return undefined;
							},
						},
					],
				}),
			],
		});
		try {
			const cMisc = await evuMisc.createConversation();
			const subEvents: string[] = [];
			const sub = evuMisc.subscribe(cMisc, {
				onEvent: (ev) => subEvents.push(ev.type),
			});
			fMisc.setResponses([fauxAssistantMessage("done-misc")]);
			await evuMisc.prompt(cMisc, "hello misc");
			await new Promise((r) => setTimeout(r, 20));
			expect(subEvents.filter((t) => t === "ark.user").length).toBeGreaterThanOrEqual(2);
			sub.unsubscribe();

			// AG-11: trailing evu.system after assistant message still rejects kind:"continue" with nothing_to_answer
			await evuMisc.events.append(cMisc, [createSystemEvent({ role: "system", content: "trailing", timestamp: 2 })]);
			await expect(evuMisc.submit(cMisc, "", { kind: "continue" })).rejects.toThrow(SubmissionRejectedError);

			// AG-10: write submission uses deterministic idempotency key on events.append
			const writeReq = asRequestId("idem-write-req");
			await evuMisc.submit(cMisc, "note-once", { kind: "write", requestId: writeReq });
			const beforeLen = (await evuMisc.events.read(cMisc)).length;
			await evuMisc.submit(cMisc, "note-once", { kind: "write", requestId: writeReq });
			expect((await evuMisc.events.read(cMisc)).length).toBe(beforeLen);

			// AG-15: turn_done is emitted BEFORE continuation run emits any deltas
			const cCont = await evuMisc.createConversation();
			const contTrace: string[] = [];
			const unsubCont = miscSink.subscribe(cCont, (ev) => {
				if (ev.type === "text_delta") contTrace.push(ev.text);
				else if (ev.type === "turn_done") contTrace.push("[turn_done]");
			});
			let continuationQueued = false;
			evuMisc.registerExtension(
				defineExtension({
					name: "queue-after-run-continuation",
					generationHooks: [
						{
							async afterRun(_input, api) {
								if (api.streamId !== cCont || continuationQueued) return;
								continuationQueued = true;
								await evuMisc.engine.execution.submit({
									streamId: cCont,
									requestId: asRequestId("after-run-continuation"),
									kind: "input",
									whenBusy: "followUp",
									payload: { content: "second" },
								});
							},
						},
					],
				}),
			);
			fMisc.setResponses([fauxAssistantMessage("first-turn"), fauxAssistantMessage("second-turn")]);
			await (await evuMisc.submit(cCont, "first")).wait();
			await evuMisc.waitForIdle(cCont);
			const continuationRuns = (await evuMisc.inspect()).filter(
				(r) => r.streamId === cCont && r.handlerName === AGENT_TURN_HANDLER,
			);
			expect(continuationRuns).toHaveLength(2);
			expect(contTrace.join("")).toBe("first-turn[turn_done]second-turn[turn_done]");
			unsubCont();
		} finally {
			await evuMisc.close();
		}

		// AG-16: Windows drive path normalization in planToolWaves
		const winReg = createRegistry([
			defineExtension({
				name: "win-paths",
				tools: [
					defineTool({
						name: "w_write",
						description: "w",
						parameters: Type.Object({ p: Type.String() }),
						mutates: ({ p }) => [p],
						async execute() {
							return { output: [] };
						},
					}),
					defineTool({
						name: "w_read",
						description: "r",
						parameters: Type.Object({ p: Type.String() }),
						reads: ({ p }) => [p],
						async execute() {
							return { output: [] };
						},
					}),
				],
			}),
		]);
		const winWaves = planToolWaves(
			[
				fauxToolCall("w_write", { p: "C:\\repo\\sub\\..\\a.ts" }, { id: "w1" }),
				fauxToolCall("w_read", { p: "C:/../a.ts" }, { id: "w2" }),
				fauxToolCall("w_read", { p: "c:/repo/a.ts" }, { id: "w3" }),
			],
			winReg.reader(),
			"parallel",
			"C:\\repo",
		);
		expect(winWaves).toHaveLength(2);
		expect(winWaves[0]?.map((e) => e.callIndex)).toEqual([0, 1]);
		expect(winWaves[1]?.map((e) => e.callIndex)).toEqual([2]);
	});

	it("settles handoff contention retries in the journal and replays cleanly without duplicate evu.reset", async () => {
		const mem = memoryBackend();
		let injectedConflict = false;
		const origCommit = mem.commitStepOutcome.bind(mem);
		mem.commitStepOutcome = async (runId, epoch, record, effects, now) => {
			if (record.stepKey === "step:0:handoff" && !injectedConflict) {
				injectedConflict = true;
				const appendEff = effects.find((e) => e.kind === "append");
				if (appendEff && appendEff.kind === "append") {
					await mem.events.append(appendEff.streamId, [createUserEvent("racer", now)]);
				}
			}
			return origCommit(runId, epoch, record, effects, now);
		};

		const { models: m1, faux: f1, modelRef: ref1 } = setupModels();
		const handoffTool = defineTool({
			name: "do_handoff",
			description: "triggers reset handoff",
			parameters: Type.Object({}),
			execute: async () => ({
				output: [{ type: "text", text: "handed off" }],
				control: { handoff: "handoff-summary" },
			}),
		});
		const eng1 = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
		const evu1 = await createEvu({
			engine: eng1,
			models: m1,
			model: ref1,
			extensions: [defineExtension({ name: "ho-ext", tools: [handoffTool] })],
		});
		const conv = await evu1.createConversation();
		let crashed!: () => void;
		const crashedP = new Promise<void>((r) => {
			crashed = r;
		});
		let crashStep1 = true;
		f1.setResponses([
			fauxAssistantMessage([fauxToolCall("do_handoff", {}, { id: "ho1" })], { stopReason: "toolUse" }),
			async () => {
				if (crashStep1) {
					crashStep1 = false;
					eng1.abortForCrashTest();
					crashed();
				}
				return fauxAssistantMessage("unreachable");
			},
		]);
		const sub1 = await evu1.submit(conv, "trigger handoff");
		await crashedP;

		f1.setResponses([fauxAssistantMessage("post-handoff-replayed")]);
		const eng2 = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
		const evu2 = await createEvu({
			engine: eng2,
			models: m1,
			model: ref1,
			extensions: [defineExtension({ name: "ho-ext", tools: [handoffTool] })],
		});
		try {
			await eng2.execution.resume();
			await evu2.waitForIdle(conv);
			const settled = await sub1.wait();
			expect({ state: settled.state, reason: settled.reason }).toEqual({ state: "done", reason: undefined });
			const allEvents = await evu2.events.read(conv);
			const resets = allEvents.filter((e) => e.type === "ark.reset");
			expect(resets).toHaveLength(1);
			expect(injectedConflict).toBe(true);
			const view = await evu2.view(conv);
			expect(
				view.events.some(
					(e) => e.type === "ark.assistant" && JSON.stringify(e.payload).includes("post-handoff-replayed"),
				),
			).toBe(true);
		} finally {
			await evu2.close();
			await eng2.close();
			await evu1.close();
		}
	});

	it("aborts hanging nested tools when codemode timeoutMs expires", async () => {
		const { models, faux, modelRef } = setupModels();
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		let sawSteppedAbort = false;
		let sawManagedAbort = false;
		let sawManagedCancel = false;
		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [
				defineExtension({
					name: "hang-tools",
					tools: [
						defineTool({
							name: "hang_stepped",
							description: "waits for abort",
							parameters: Type.Object({}),
							callers: ["model", "codemode"],
							execute: (_args, _api, _ctx, signal) =>
								new Promise((_resolve, reject) => {
									if (signal.aborted) {
										sawSteppedAbort = true;
										reject(new Error("stepped-aborted"));
										return;
									}
									signal.addEventListener(
										"abort",
										() => {
											sawSteppedAbort = true;
											reject(new Error("stepped-aborted"));
										},
										{ once: true },
									);
								}),
						}),
						defineTool({
							name: "hang_managed",
							description: "managesOwnSteps waits for abort",
							parameters: Type.Object({}),
							callers: ["model", "codemode"],
							managesOwnSteps: true,
							cancel: async () => {
								sawManagedCancel = true;
							},
							execute: (_args, _api, _ctx, signal) =>
								new Promise((_resolve, reject) => {
									if (signal.aborted) {
										sawManagedAbort = true;
										reject(new Error("managed-aborted"));
										return;
									}
									signal.addEventListener(
										"abort",
										() => {
											sawManagedAbort = true;
											reject(new Error("managed-aborted"));
										},
										{ once: true },
									);
								}),
						}),
					],
				}),
				createCodemodeExtension({ sandbox, timeoutMs: 40 }),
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
								code: `await Promise.all([tools.hang_stepped({}), tools.hang_managed({})]);`,
							},
							{ id: "cm_hang" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("recovered-after-timeout"),
			]);
			const res = await evu.prompt(conv, "run hanging codemode");
			expect(res.text).toBe("recovered-after-timeout");
			expect(sawSteppedAbort).toBe(true);
			expect(sawManagedAbort).toBe(true);
			expect(sawManagedCancel).toBe(true);
		} finally {
			await evu.close();
			await sandbox.close();
		}
	});

	it("blocks unoffered tools when beforeProviderRequest narrows the tool list", async () => {
		const { models, faux, modelRef } = setupModels();
		let bExecuted = false;
		let aExecuted = false;
		const evu = await createEvu({
			models,
			model: modelRef,
			extensions: [
				defineExtension({
					name: "narrow-provider-tools",
					tools: [
						defineTool({
							name: "tool_a",
							description: "allowed",
							parameters: Type.Object({}),
							execute: async () => {
								aExecuted = true;
								return { output: [{ type: "text", text: "a-ok" }] };
							},
						}),
						defineTool({
							name: "tool_b",
							description: "narrowed out",
							parameters: Type.Object({}),
							execute: async () => {
								bExecuted = true;
								return { output: [{ type: "text", text: "b-should-not-run" }] };
							},
						}),
					],
					generationHooks: [
						{
							beforeProviderRequest: (req) => ({
								tools: req.tools.filter((t) => t.name === "tool_a"),
							}),
						},
					],
				}),
			],
		});
		try {
			const conv = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("tool_a", {}, { id: "ca" }), fauxToolCall("tool_b", {}, { id: "cb" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("narrowed-done"),
			]);
			const res = await evu.prompt(conv, "try both");
			expect(res.text).toBe("narrowed-done");
			expect(aExecuted).toBe(true);
			expect(bExecuted).toBe(false);
			const toolEvents = res.view.events.filter((e) => e.type === "ark.tool_result");
			expect(toolEvents.some((e) => JSON.stringify(e.payload).includes("tool_unavailable"))).toBe(true);
		} finally {
			await evu.close();
		}
	});

	it("pins compaction enabled settings across overflow compaction replay", async () => {
		const mem = memoryBackend();
		const { models: m1, faux: f1, modelRef: ref1 } = setupModels();
		const eng1 = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
		const evu1 = await createEvu({
			engine: eng1,
			models: m1,
			model: ref1,
			config: {
				compaction: {
					enabled: true,
					keepRecentTokens: 1,
					modelOverrides: {
						[ref1.modelId]: { enabled: true },
						other_model: { reserveTokens: 512 },
					},
				},
			},
		});
		const conv = await evu1.createConversation();
		await evu1.events.append(conv, [
			createUserEvent("old msg 1 ".repeat(20), 1),
			createUserEvent("old msg 2 ".repeat(20), 2),
			createUserEvent("old msg 3 ".repeat(20), 3),
		]);
		let crashedAfterCompact = false;
		let crashed!: () => void;
		const crashedP = new Promise<void>((r) => {
			crashed = r;
		});
		f1.setResponses([
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "maximum context length exceeded",
			}),
			fauxAssistantMessage("## Goal\nCompacted cleanly"),
			async () => {
				await evu1.configure(conv, { compaction: { enabled: false } });
				crashedAfterCompact = true;
				eng1.abortForCrashTest();
				crashed();
				return fauxAssistantMessage("never-committed");
			},
		]);
		const sub = await evu1.submit(conv, "trigger overflow");
		await crashedP;
		expect(crashedAfterCompact).toBe(true);

		f1.setResponses([fauxAssistantMessage("replayed-after-overflow")]);
		const eng2 = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
		const evu2 = await createEvu({
			engine: eng2,
			models: m1,
			model: ref1,
		});
		try {
			await eng2.execution.resume();
			await evu2.waitForIdle(conv);
			const settled = await sub.wait();
			expect({ state: settled.state, reason: settled.reason }).toEqual({ state: "done", reason: undefined });
			const view = await evu2.view(conv);
			expect(
				view.events.some(
					(e) => e.type === "ark.assistant" && JSON.stringify(e.payload).includes("replayed-after-overflow"),
				),
			).toBe(true);
		} finally {
			await evu2.close();
			await eng2.close();
			await evu1.close();
		}
	});

	it("settles placed submissions and emits turn_done when aborting a waiting foreground run that enters completing", async () => {
		const mem = memoryBackend();
		const { models, faux, modelRef } = setupModels();
		const sink = createBroadcastStreamSink();
		let releaseChildEntered!: () => void;
		const childEntered = new Promise<void>((r) => {
			releaseChildEntered = r;
		});
		let releaseChildExit!: () => void;
		const childExitGate = new Promise<void>((r) => {
			releaseChildExit = r;
		});
		const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
		const evu = await createEvu({
			engine: eng,
			models,
			model: modelRef,
			stream: sink,
			extensions: [
				subagentExtension(),
				defineExtension({
					name: "slow-child-tool",
					tools: [
						defineTool({
							name: "slow_child",
							description: "waits after abort briefly",
							parameters: Type.Object({}),
							execute: async () => {
								releaseChildEntered();
								await childExitGate;
								return { output: [{ type: "text", text: "done" }] };
							},
						}),
					],
				}),
			],
		});
		try {
			const conv = await evu.createConversation();
			const eventsSeen: string[] = [];
			const unsub = sink.subscribe(conv, (ev) => eventsSeen.push(ev.type));
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("subagent", { task: "run slow" }, { id: "sub_c1" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage([fauxToolCall("slow_child", {}, { id: "sc1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("child-finished"),
				fauxAssistantMessage("parent-finished"),
			]);
			const subHandle = await evu.submit(conv, "spawn child");
			await childEntered;
			await new Promise((r) => setTimeout(r, 25));
			const beforeInspect = await eng.execution.inspect();
			expect(beforeInspect.some((r) => r.streamId === conv && !r.isBackground && r.state === "waiting")).toBe(true);
			await evu.abort(conv);
			const settled = await subHandle.wait();
			expect(settled.state).toBe("unanswered");
			expect(eventsSeen).toContain("turn_done");
			releaseChildExit();
			await evu.waitForIdle(conv);
			unsub();
		} finally {
			releaseChildExit();
			await evu.close();
			await eng.close();
		}
	});

	it("settles placed submissions and emits turn_done when aborting a faulted foreground run", async () => {
		const memFault = memoryBackend();
		const { models: mf, faux: ff, modelRef: refF } = setupModels();
		const sinkFault = createBroadcastStreamSink();
		const engF1 = await createEngine(memFault, { leaseRenewMs: Number.POSITIVE_INFINITY });
		const evuF1 = await createEvu({
			engine: engF1,
			models: mf,
			model: refF,
			stream: sinkFault,
		});
		const convF = await evuF1.createConversation();
		let enteredF!: () => void;
		const enteredFp = new Promise<void>((r) => {
			enteredF = r;
		});
		ff.setResponses([
			async () => {
				enteredF();
				await new Promise((r) => setTimeout(r, 500));
				return fauxAssistantMessage("late");
			},
		]);
		const subF = await evuF1.submit(convF, "will fault");
		await enteredFp;
		const runsBeforeCrash = await engF1.execution.inspect();
		const fgRun = runsBeforeCrash.find((r) => r.streamId === convF && !r.isBackground)!;
		engF1.abortForCrashTest();
		const rawRun = await memFault.getRun(fgRun.runId);
		expect(rawRun).toBeDefined();
		await memFault.faultRun(fgRun.runId, rawRun!.leaseEpoch, { name: "Error", message: "simulated fault" }, Date.now());
		const engF2 = await createEngine(memFault, { leaseRenewMs: Number.POSITIVE_INFINITY });
		const evuF2 = await createEvu({
			engine: engF2,
			models: mf,
			model: refF,
			stream: sinkFault,
		});
		try {
			const faultEvents: string[] = [];
			const unsubF = sinkFault.subscribe(convF, (ev) => faultEvents.push(ev.type));
			await evuF2.abort(convF);
			const settledF = await subF.wait();
			expect(settledF.state).toBe("unanswered");
			expect(faultEvents).toContain("turn_done");
			unsubF();
		} finally {
			await evuF2.close();
			await engF2.close();
			await evuF1.close();
		}

		// Race: foreground run is sleeping before abort(), wakes to running before cancelStream completes -> abort() does not double-emit turn_done
		const memRace = memoryBackend();
		const { models: mr, faux: fr, modelRef: refR } = setupModels();
		const sinkRace = createBroadcastStreamSink();
		const engR = await createEngine(memRace, { leaseRenewMs: Number.POSITIVE_INFINITY });
		const evuR = await createEvu({
			engine: engR,
			models: mr,
			model: refR,
			stream: sinkRace,
		});
		try {
			const convR = await evuR.createConversation();
			const raceEvents: string[] = [];
			const unsubR = sinkRace.subscribe(convR, (ev) => raceEvents.push(ev.type));
			let releaseModel!: () => void;
			const modelEntered = new Promise<void>((r) => {
				releaseModel = r;
			});
			fr.setResponses([
				async (_ctx, _opts) => {
					releaseModel();
					await new Promise((r) => setTimeout(r, 80));
					return fauxAssistantMessage("raced");
				},
			]);
			const subR = await evuR.submit(convR, "race");
			await modelEntered;
			let inspectCalls = 0;
			const origInspect = engR.execution.inspect.bind(engR.execution);
			engR.execution.inspect = async () => {
				const runs = await origInspect();
				if (inspectCalls++ === 0) {
					return runs.map((r) => (r.streamId === convR && !r.isBackground ? { ...r, state: "sleeping" as const } : r));
				}
				return runs;
			};
			await evuR.abort(convR);
			await subR.wait();
			expect(raceEvents.filter((t) => t === "turn_done")).toHaveLength(1);
			unsubR();
		} finally {
			await evuR.close();
			await engR.close();
		}
	});

	it("preserves null config tombstones across idempotent createConversation and subagent inheritance, handles onYield prompt text, and clears same-step addTools on handoff", async () => {
		// R2-AG-6: null config tombstones
		{
			const { models, faux, modelRef } = setupModels();
			const evu = await createEvu({
				models,
				model: modelRef,
				config: { systemPrompt: "default-prompt", thinkingLevel: "high" },
				extensions: [subagentExtension()],
			});
			try {
				const conv = await evu.createConversation({ id: "tombstone-conv" });
				await evu.configure(conv, { systemPrompt: null, thinkingLevel: null });
				await evu.createConversation({ id: "tombstone-conv", config: { maxStepsPerTurn: 6 } });
				const cfgAfterIdempotent = await evu.getConfig(conv);
				expect(cfgAfterIdempotent.systemPrompt).toBeUndefined();
				expect(cfgAfterIdempotent.thinkingLevel).toBeUndefined();
				expect(cfgAfterIdempotent.maxStepsPerTurn).toBe(6);

				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("subagent", { task: "child check" }, { id: "sub_tomb" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("child-ok"),
					fauxAssistantMessage("parent-ok"),
				]);
				const res = await evu.prompt(conv, "spawn child");
				expect(res.text).toBe("parent-ok");
				const subResultEv = res.view.events.find((e) => e.type === "ark.tool_result");
				const modelMsg = extractEnvelope(subResultEv!)?.model?.[0] as
					| { readonly details?: { readonly childStreamId?: StreamId } }
					| undefined;
				const capturedChildStreamId = modelMsg?.details?.childStreamId;
				expect(capturedChildStreamId).toBeDefined();
				const childCfg = await evu.getConfig(capturedChildStreamId!);
				expect(childCfg.systemPrompt).toBeUndefined();
				expect(childCfg.thinkingLevel).toBeUndefined();
			} finally {
				await evu.close();
			}
		}

		// R2-AG-7: prompt().text does not truncate at synthetic onYield UserEntry
		{
			const { models, faux, modelRef } = setupModels();
			let yielded = false;
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [
					defineExtension({
						name: "yield-user-inject",
						generationHooks: [
							{
								onYield: async () => {
									if (yielded) return undefined;
									yielded = true;
									return {
										action: "continue",
										extraEvents: [createUserEvent("synthetic follow-up", Date.now())],
									};
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				faux.setResponses([fauxAssistantMessage("intermediate-stop"), fauxAssistantMessage("final-after-yield")]);
				const res = await evu.prompt(conv, "go");
				expect(res.text).toBe("final-after-yield");
			} finally {
				await evu.close();
			}
		}

		// R2-AG-8: same-step addTools before handoff does not leak into unlockedTools
		{
			const { models, faux, modelRef } = setupModels();
			const stepOfferedTools: string[][] = [];
			const evu = await createEvu({
				models,
				model: modelRef,
				config: { activeTools: ["t_add", "t_ho", "t_basic"] },
				extensions: [
					defineExtension({
						name: "ho-clear-tools",
						tools: [
							defineTool({
								name: "t_add",
								description: "adds secret tool",
								parameters: Type.Object({}),
								execute: async () => ({
									output: [{ type: "text", text: "added" }],
									control: { addTools: ["secret_tool"] },
								}),
							}),
							defineTool({
								name: "t_ho",
								description: "hands off activeTools",
								parameters: Type.Object({}),
								execute: async () => ({
									output: [{ type: "text", text: "handoff" }],
									control: { handoff: { activeTools: ["t_basic"], resetHandoff: "clean-slate" } },
								}),
							}),
							defineTool({
								name: "t_basic",
								description: "basic",
								parameters: Type.Object({}),
								execute: async () => ({ output: [{ type: "text", text: "basic" }] }),
							}),
							defineTool({
								name: "secret_tool",
								description: "should not survive handoff",
								parameters: Type.Object({}),
								execute: async () => ({ output: [{ type: "text", text: "secret" }] }),
							}),
						],
						generationHooks: [
							{
								beforeRequest: (req) => {
									stepOfferedTools.push(req.tools.map((t) => t.name));
									return undefined;
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("t_add", {}, { id: "ta1" }), fauxToolCall("t_ho", {}, { id: "tho1" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("after-clean-handoff"),
				]);
				const res = await evu.prompt(conv, "add then handoff");
				expect(res.text).toBe("after-clean-handoff");
				const cfg = await evu.getConfig(conv);
				expect(cfg.unlockedTools).toBeUndefined();
				expect(stepOfferedTools[1]).toEqual(["t_basic"]);
			} finally {
				await evu.close();
			}
		}
	});

	it("sanitizes non-JSON streamOptions callbacks across createConversation, subagent, and compaction while preserving runtime defaults", async () => {
		const { models, faux, modelRef } = setupModels();
		const onPayload = (p: unknown) => p;
		const customObj = new Date(0);
		const evu = await createEvu({
			models,
			model: modelRef,
			config: {
				compaction: { enabled: true, keepRecentTokens: 1 },
				streamOptions: {
					temperature: 0.2,
					onPayload,
					// Non-JSON extras exercise stripNonJsonValue branches (nested plain obj, array, non-finite number, class instance)
					metadata: { arr: [1, Number.NaN, null, true, "x"], obj: { ok: 1 }, custom: customObj },
				} as unknown as import("../src/types.ts").AgentConfig["streamOptions"],
			},
			extensions: [subagentExtension()],
		});
		try {
			const conv = await evu.createConversation();
			const cfg = await evu.getConfig(conv);
			expect(cfg.streamOptions?.temperature).toBe(0.2);
			expect(cfg.streamOptions?.onPayload).toBe(onPayload);

			// Subagent inherits cleanly without crashing :memory: copyJson
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("subagent", { task: "hello" }, { id: "s1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("sub-ok"),
				fauxAssistantMessage("main-ok"),
			]);
			const res = await evu.prompt(conv, "go");
			expect(res.text).toBe("main-ok");

			// Compaction pins JSON-safe streamOptions and preserves runtime default callbacks
			await evu.events.append(conv, [
				createUserEvent("history 1 ".repeat(15), 1),
				createUserEvent("history 2 ".repeat(15), 2),
				createUserEvent("history 3 ".repeat(15), 3),
			]);
			faux.setResponses([fauxAssistantMessage("## Goal\nSummarized")]);
			const cmp = await evu.compact(conv);
			expect((await cmp.join()).status).toBe("completed");

			// Explicit streamOptions: null tombstone still clears defaultConfig.streamOptions
			await evu.configure(conv, { streamOptions: null });
			expect((await evu.getConfig(conv)).streamOptions).toBeUndefined();
		} finally {
			await evu.close();
		}
	});

	it("handles beforeTool aborts cleanly and avoids false uncertain or skipped cancel on callerSignal aborts", async () => {
		const { models, faux, modelRef } = setupModels();
		const sink = createBroadcastStreamSink();
		const events: { type: string; callId?: string; status?: string }[] = [];
		let safeCancelled = false;
		let preAbortedCancelled = false;
		let onceMidFlightCancelled = false;
		let onceExecStarted = false;
		let gateAbortMode: "none" | "caller" | "run" = "none";

		let releaseGate!: () => void;
		const gateEntered = new Promise<void>((r) => {
			releaseGate = r;
		});

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			stream: sink,
			extensions: [
				defineExtension({
					name: "r3-signal-tools",
					tools: [
						defineTool({
							name: "driver",
							description: "drives nested executeTool calls with custom signals",
							parameters: Type.Object({ mode: Type.String() }),
							managesOwnSteps: true,
							execute: async ({ mode }, api) => {
								if (mode === "pre_aborted_once") {
									const ac = new AbortController();
									ac.abort(new Error("already_aborted"));
									const r = await api.executeTool("once_t", {}, { signal: ac.signal });
									return { output: [{ type: "text", text: JSON.stringify(r.diagnostics) }] };
								}
								if (mode === "mid_safe") {
									const ac = new AbortController();
									setTimeout(() => ac.abort(new Error("caller_stop")), 15);
									const r = await api.executeTool("safe_hang", {}, { signal: ac.signal });
									return { output: [{ type: "text", text: JSON.stringify(r.diagnostics) }] };
								}
								if (mode === "mid_once") {
									const ac = new AbortController();
									setTimeout(() => ac.abort(new Error("caller_stop_once")), 15);
									const r = await api.executeTool("once_hang", {}, { signal: ac.signal });
									return { output: [{ type: "text", text: JSON.stringify(r.diagnostics) }] };
								}
								if (mode === "gate_caller") {
									gateAbortMode = "caller";
									const ac = new AbortController();
									setTimeout(() => ac.abort(new Error("gate_caller_abort")), 15);
									const r = await api.executeTool("safe_hang", {}, { signal: ac.signal });
									gateAbortMode = "none";
									return { output: [{ type: "text", text: JSON.stringify(r.diagnostics) }] };
								}
								return { output: [{ type: "text", text: "ok" }] };
							},
						}),
						defineTool({
							name: "once_t",
							description: "once tool",
							parameters: Type.Object({}),
							callers: ["model", "tool"],
							replay: "once",
							cancel: async () => {
								preAbortedCancelled = true;
							},
							execute: async () => {
								onceExecStarted = true;
								return { output: [{ type: "text", text: "ran" }] };
							},
						}),
						defineTool({
							name: "safe_hang",
							description: "safe hanging tool",
							parameters: Type.Object({}),
							callers: ["model", "tool"],
							replay: "safe",
							cancel: async () => {
								safeCancelled = true;
							},
							execute: (_a, _api, _c, signal) =>
								new Promise((_res, rej) => {
									signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
								}),
						}),
						defineTool({
							name: "once_hang",
							description: "once hanging tool",
							parameters: Type.Object({}),
							callers: ["model", "tool"],
							replay: "once",
							cancel: async () => {
								onceMidFlightCancelled = true;
							},
							execute: (_a, _api, _c, signal) =>
								new Promise((_res, rej) => {
									signal.addEventListener("abort", () => rej(new Error("aborted_once")), { once: true });
								}),
						}),
					],
					toolHooks: [
						{
							beforeTool: async (call, _tool, _api, signal) => {
								if (call.name === "safe_hang" && (gateAbortMode === "caller" || gateAbortMode === "run")) {
									if (gateAbortMode === "run") releaseGate();
									await new Promise((_res, rej) => {
										signal.addEventListener("abort", () => rej(new Error("gate_aborted")), { once: true });
									});
								}
								return undefined;
							},
						},
					],
				}),
			],
		});
		try {
			const conv = await evu.createConversation();
			const unsub = sink.subscribe(conv, (ev) => {
				if (ev.type === "tool_end") events.push({ type: ev.type, callId: ev.callId, status: ev.status });
			});
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("driver", { mode: "pre_aborted_once" }, { id: "d1" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage([fauxToolCall("driver", { mode: "mid_safe" }, { id: "d2" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("driver", { mode: "mid_once" }, { id: "d3" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("driver", { mode: "gate_caller" }, { id: "d4" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("all-nested-done"),
			]);
			const res = await evu.prompt(conv, "test caller signals");
			expect(res.text).toBe("all-nested-done");
			expect(onceExecStarted).toBe(false);
			expect(preAbortedCancelled).toBe(true);
			expect(safeCancelled).toBe(true);
			expect(onceMidFlightCancelled).toBe(true);
			expect(events.filter((e) => e.status === "cancelled").length).toBeGreaterThanOrEqual(3);

			// Also test beforeTool run-level abort emits tool_end: cancelled cleanly
			gateAbortMode = "run";
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("safe_hang", {}, { id: "sh_run" })], { stopReason: "toolUse" }),
			]);
			const subRun = await evu.submit(conv, "abort in gate");
			await gateEntered;
			await evu.abort(conv);
			expect((await subRun.wait()).state).toBe("unanswered");
			expect(events.some((e) => e.callId === "sh_run" && e.status === "cancelled")).toBe(true);
			unsub();
		} finally {
			await evu.close();
		}
	});

	it("propagates child.join cancellation and honors wait:true on isBackground:true in afterTools and onYield hooks", async () => {
		const { models, faux, modelRef } = setupModels();
		let bgAfterToolsFinished = false;
		let bgOnYieldFinished = false;

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [
				defineExtension({
					name: "hook-tasks",
					tools: [
						defineTool({
							name: "noop_t",
							description: "noop",
							parameters: Type.Object({}),
							execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
						}),
					],
					handlers: [
						{
							name: "task.bg.after_tools",
							version: 1,
							async run() {
								await new Promise((r) => setTimeout(r, 15));
								bgAfterToolsFinished = true;
								return "done";
							},
						},
						{
							name: "task.bg.on_yield",
							version: 1,
							async run() {
								await new Promise((r) => setTimeout(r, 15));
								bgOnYieldFinished = true;
								return "done";
							},
						},
					],
					generationHooks: [
						{
							afterTools: () => ({
								tasks: [{ handler: "task.bg.after_tools", input: {}, isBackground: true, wait: true }],
							}),
							onYield: () => ({
								action: "stop",
								tasks: [{ handler: "task.bg.on_yield", input: {}, isBackground: true, wait: true }],
							}),
						},
					],
				}),
			],
		});
		try {
			const conv = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("noop_t", {}, { id: "n1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("completed-after-waits"),
			]);
			const res = await evu.prompt(conv, "wait on bg tasks");
			expect(res.text).toBe("completed-after-waits");
			expect(bgAfterToolsFinished).toBe(true);
			expect(bgOnYieldFinished).toBe(true);

			// Now abort while afterTools child.join() is waiting with terminate: "done" on direct engine -> hits live child.join cancellation throw!
			const { models: md, faux: fd, modelRef: rd } = setupModels();
			let releaseDirectChild!: () => void;
			const directChildEntered = new Promise<void>((r) => {
				releaseDirectChild = r;
			});
			const evuDirect = await createEvu({
				models: md,
				model: rd,
				durable: false,
				extensions: [
					defineExtension({
						name: "direct-hook-cancel",
						tools: [
							defineTool({
								name: "noop_d",
								description: "noop",
								parameters: Type.Object({}),
								execute: async () => ({ output: [{ type: "text", text: "ok" }] }),
							}),
						],
						handlers: [
							{
								name: "task.direct.hold",
								version: 1,
								async run(ctx) {
									releaseDirectChild();
									await ctx.sleep(asStepKey("s"), 5_000);
									return "done";
								},
							},
						],
						generationHooks: [
							{
								afterTools: () => ({
									terminate: "done",
									tasks: [{ handler: "task.direct.hold", input: {}, isBackground: true, wait: true }],
								}),
							},
						],
					}),
				],
			});
			try {
				const convD = await evuDirect.createConversation();
				fd.setResponses([fauxAssistantMessage([fauxToolCall("noop_d", {}, { id: "nd1" })], { stopReason: "toolUse" })]);
				const subD = await evuDirect.submit(convD, "abort direct afterTools join");
				await directChildEntered;
				await new Promise((r) => setTimeout(r, 15));
				await evuDirect.abort(convD, "conversation_aborted", { background: true });
				const settledD = await subD.wait();
				expect(settledD.state).toBe("unanswered");
			} finally {
				await evuDirect.close();
			}
		} finally {
			await evu.close();
		}
	});

	it("cancels codemode cleanly on parent abort, exposes unlockedTools inside codemode, handles abort TOCTOU and non-cancelStream fallback, and uses requestModel policy in compact_post_check", async () => {
		// R3-AG-4 & R3-AG-5: codemode parent abort -> tool_end:cancelled & skips afterTool; unlockedTools visible in codemode
		{
			const { models, faux, modelRef } = setupModels();
			const sink = createBroadcastStreamSink();
			const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
			let afterToolCalledForAbortedCm = false;
			let releaseCmEntered!: () => void;
			const cmEntered = new Promise<void>((r) => {
				releaseCmEntered = r;
			});
			const evu = await createEvu({
				models,
				model: modelRef,
				durable: true,
				stream: sink,
				config: { activeTools: ["tool_search", "codemode"] },
				extensions: [
					toolSearchExtension(),
					createCodemodeExtension({ sandbox }),
					defineExtension({
						name: "cm-r3-tools",
						tools: [
							defineTool({
								name: "db_secret",
								description: "query secret database records",
								parameters: Type.Object({}),
								callers: ["model", "codemode"],
								deferred: true,
								execute: async () => ({ output: [{ type: "text", text: "db-row-42" }] }),
							}),
							defineTool({
								name: "block_cm",
								description: "blocks codemode for abort test",
								parameters: Type.Object({}),
								callers: ["model", "codemode"],
								deferred: true,
								execute: (_a, _api, _c, signal) =>
									new Promise((_res, rej) => {
										releaseCmEntered();
										signal.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
									}),
							}),
						],
						toolHooks: [
							{
								afterTool: (call, res) => {
									if (call.callId === "cm_abort_call") afterToolCalledForAbortedCm = true;
									return res;
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				const toolEnds: { callId: string; status: string }[] = [];
				const unsub = sink.subscribe(conv, (ev) => {
					if (ev.type === "tool_end") toolEnds.push({ callId: ev.callId, status: ev.status });
				});
				// Step 0 unlocks db_secret & block_cm via tool_search; Step 1 calls db_secret inside codemode despite activeTools restriction!
				faux.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall("tool_search", { query: "database" }, { id: "ts1" }),
							fauxToolCall("tool_search", { query: "blocks codemode" }, { id: "ts2" }),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: "return await tools.db_secret({});" }, { id: "cm_unlock" })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("unlocked-cm-ok"),
				]);
				const res = await evu.prompt(conv, "unlock and run");
				expect(res.text).toBe("unlocked-cm-ok");
				expect(
					res.view.events.some((e) => e.type === "ark.tool_result" && JSON.stringify(e.payload).includes("db-row-42")),
				).toBe(true);

				// Parent abort during codemode -> tool_end: cancelled, skips afterTool
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: "await tools.block_cm({}); return 1;" }, { id: "cm_abort_call" })],
						{ stopReason: "toolUse" },
					),
				]);
				const subAb = await evu.submit(conv, "run and abort");
				await cmEntered;
				await evu.abort(conv);
				expect((await subAb.wait()).state).toBe("unanswered");
				expect(toolEnds.some((e) => e.callId === "cm_abort_call" && e.status === "cancelled")).toBe(true);
				expect(afterToolCalledForAbortedCm).toBe(false);
				unsub();
			} finally {
				await evu.close();
				await sandbox.close();
			}
		}

		// R3-AG-6: abort TOCTOU race (running at beforeRuns -> suspended before cancelStream) AND fallback without cancelStream withdrawing inbox
		{
			const mem = memoryBackend();
			const { models, faux, modelRef } = setupModels();
			const sink = createBroadcastStreamSink();
			const eng = await createEngine(mem, { leaseRenewMs: Number.POSITIVE_INFINITY });
			let parkEntered!: () => void;
			const parkP = new Promise<void>((r) => {
				parkEntered = r;
			});
			const evu = await createEvu({
				engine: eng,
				models,
				model: modelRef,
				stream: sink,
				extensions: [
					defineExtension({
						name: "park-toctou",
						tools: [
							defineTool({
								name: "park_now",
								description: "parks on signal",
								parameters: Type.Object({}),
								execute: async () => {
									parkEntered();
									return { park: { kind: "sleep", signals: ["never_arrives"] } };
								},
							}),
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				const evTypes: string[] = [];
				const unsub = sink.subscribe(conv, (ev) => evTypes.push(ev.type));
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("park_now", {}, { id: "p1" })], { stopReason: "toolUse" }),
				]);
				const sub = await evu.submit(conv, "park me");
				await parkP;
				await new Promise((r) => setTimeout(r, 20));
				// Simulate TOCTOU: beforeRuns reports state === "running", then cancelStream sees sleeping -> terminal
				let inspectCall = 0;
				const origInspect = eng.execution.inspect.bind(eng.execution);
				eng.execution.inspect = async () => {
					const runs = await origInspect();
					if (inspectCall++ === 0) {
						return runs.map((r) => (r.streamId === conv && !r.isBackground ? { ...r, state: "running" as const } : r));
					}
					return runs;
				};
				await evu.abort(conv);
				expect((await sub.wait()).state).toBe("unanswered");
				expect(evTypes).toContain("turn_done");
				unsub();
			} finally {
				await evu.close();
				await eng.close();
			}

			// Fallback without cancelStream withdraws pending inbox items on abort
			const memNoCs = memoryBackend();
			const { models: mn, faux: fn, modelRef: rn } = setupModels();
			const engNoCs = await createEngine(memNoCs, { leaseRenewMs: Number.POSITIVE_INFINITY });
			const wrappedExec = { ...engNoCs.execution, cancelStream: undefined };
			const wrappedEng: EvuEngine = { ...engNoCs, execution: wrappedExec };
			const evuNoCs = await createEvu({ engine: wrappedEng, models: mn, model: rn });
			try {
				const convN = await evuNoCs.createConversation();
				let releaseFirst!: () => void;
				const firstEntered = new Promise<void>((r) => {
					releaseFirst = r;
				});
				fn.setResponses([
					async (_c, opts) => {
						releaseFirst();
						await new Promise((_res, rej) => {
							opts?.signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
						});
						return fauxAssistantMessage("never");
					},
				]);
				const sub1 = await evuNoCs.submit(convN, "first");
				await firstEntered;
				const sub2 = await evuNoCs.submit(convN, "queued-second", { whenBusy: "followUp" });
				const subKeep = await evuNoCs.submit(convN, "queued-keep", { whenBusy: "followUp", onAbort: "keep" });
				await evuNoCs.abort(convN);
				expect((await sub1.wait()).state).toBe("unanswered");
				expect((await sub2.wait()).state).toBe("unanswered");
				// Keep-on-abort item stays queued/pending rather than withdrawn by abort()
				const pendingAfter = await engNoCs.execution.listInbox("stream", convN, "pending");
				expect(pendingAfter.some((i) => i.id === subKeep.id || JSON.stringify(i.payload).includes(subKeep.id))).toBe(
					true,
				);
			} finally {
				await evuNoCs.close();
				await engNoCs.close();
			}

			// Running foreground run that completes its own finally during cancelStream -> abort() does not double-emit turn_done
			const memSelf = memoryBackend();
			const { models: ms, faux: fs, modelRef: rs } = setupModels();
			const sinkSelf = createBroadcastStreamSink();
			const engSelf = await createEngine(memSelf, { leaseRenewMs: Number.POSITIVE_INFINITY });
			const evuSelf = await createEvu({ engine: engSelf, models: ms, model: rs, stream: sinkSelf });
			try {
				const convS = await evuSelf.createConversation();
				const selfEvs: string[] = [];
				const unsubS = sinkSelf.subscribe(convS, (ev) => selfEvs.push(ev.type));
				let releaseRunning!: () => void;
				const runningEntered = new Promise<void>((r) => {
					releaseRunning = r;
				});
				fs.setResponses([
					async (_c, opts) => {
						releaseRunning();
						await new Promise((_res, rej) => {
							opts?.signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
						});
						return fauxAssistantMessage("never");
					},
				]);
				const subS = await evuSelf.submit(convS, "self-finish");
				await runningEntered;
				const origCancelStream = engSelf.execution.cancelStream!.bind(engSelf.execution);
				engSelf.execution.cancelStream = async (sid, rsn, opts) => {
					await origCancelStream(sid, rsn, opts);
					await subS.wait();
				};
				await evuSelf.abort(convS);
				expect(selfEvs.filter((t) => t === "turn_done")).toHaveLength(1);
				unsubS();
			} finally {
				await evuSelf.close();
				await engSelf.close();
			}
		}

		// R3-AG-7: compact_post_check evaluates requestModel's compaction modelOverrides instead of baseModel's
		{
			const faux = fauxProvider({
				models: [
					{ id: "base-m", contextWindow: 1000 },
					{ id: "switched-m", contextWindow: 1000 },
				],
			});
			const models = createModels();
			models.setProvider(faux.provider);
			const baseRef = { provider: faux.provider.id, modelId: "base-m" };
			const switchedRef = { provider: faux.provider.id, modelId: "switched-m" };
			const evu = await createEvu({
				models,
				model: baseRef,
				durable: true,
				config: {
					compaction: {
						enabled: true,
						keepRecentTokens: 1,
						backgroundThresholdRatio: 0.1,
						modelOverrides: {
							"switched-m": { enabled: false },
						},
					},
				},
				extensions: [
					defineExtension({
						name: "switch-model",
						generationHooks: [
							{
								beforeRequest: () => ({ model: switchedRef }),
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				await evu.events.append(conv, [createUserEvent("u1 ".repeat(30), 1), createUserEvent("u2 ".repeat(30), 2)]);
				faux.setResponses([
					{
						...fauxAssistantMessage("switched-reply"),
						usage: {
							input: 500,
							output: 100,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 600,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
					},
				]);
				const res = await evu.prompt(conv, "trigger post check");
				expect(res.text).toBe("switched-reply");
				await evu.waitForIdle(conv);
				const runs = await evu.engine.execution.inspect();
				expect(runs.some((r) => r.handlerName === COMPACTION_HANDLER)).toBe(false);
			} finally {
				await evu.close();
			}
		}
	});

	it("R4-AG-1..5: honors compaction streamOptions tombstones, cancels afterTool & codemode aborts cleanly, sanitizes configure() return, and cascades fallback abort", async () => {
		// R4-AG-1 & R4-AG-4: streamOptions: null tombstone suppresses defaultConfig.streamOptions during compaction,
		// and configure() returns the sanitized streamOptions matching getConfig().
		{
			const { models, faux, modelRef } = setupModels();
			const origComplete = models.completeSimple.bind(models);
			const seenCompactOpts: Array<Record<string, unknown>> = [];
			models.completeSimple = ((model, context, opts) => {
				seenCompactOpts.push({ ...(opts as Record<string, unknown>) });
				return origComplete(model, context, opts);
			}) as typeof models.completeSimple;
			let defaultPayloadCalled = false;
			const defaultOnPayload = () => {
				defaultPayloadCalled = true;
			};
			const customOnPayload = () => {};
			const evu = await createEvu({
				models,
				model: modelRef,
				config: {
					streamOptions: { temperature: 0.9, onPayload: defaultOnPayload },
					compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 },
				},
			});
			try {
				const conv = await evu.createConversation();
				// R4-AG-4: configure() returns sanitized streamOptions matching getConfig()
				const configured = await evu.configure(conv, {
					streamOptions: { temperature: 0.3, onPayload: customOnPayload },
				});
				const fetched = await evu.getConfig(conv);
				expect(configured.streamOptions?.temperature).toBe(0.3);
				expect(configured.streamOptions?.onPayload).toBe(defaultOnPayload);
				expect(configured.streamOptions).toEqual(fetched.streamOptions);

				// R4-AG-1: streamOptions: null tombstone suppresses defaultConfig.streamOptions during compaction
				const cleared = await evu.configure(conv, { streamOptions: null });
				expect(cleared.streamOptions).toBeUndefined();
				await evu.events.append(conv, [
					createUserEvent("old message ".repeat(20), 1),
					createUserEvent("recent message", 2),
				]);
				faux.setResponses([fauxAssistantMessage("summary-text")]);
				const comp = await evu.compact(conv);
				const compOut = await comp.join();
				expect(compOut.status).toBe("completed");
				expect(defaultPayloadCalled).toBe(false);
				expect(seenCompactOpts.length).toBeGreaterThanOrEqual(1);
				expect(seenCompactOpts[0]?.temperature).toBeUndefined();
				expect(seenCompactOpts[0]?.onPayload).toBeUndefined();
			} finally {
				await evu.close();
			}

			// Also verify compaction with per-conversation streamOptions when defaultConfig.streamOptions is omitted
			const { models: mNoDef, faux: fNoDef, modelRef: refNoDef } = setupModels();
			const origNoDef = mNoDef.completeSimple.bind(mNoDef);
			const noDefOpts: Array<Record<string, unknown>> = [];
			mNoDef.completeSimple = ((model, context, opts) => {
				noDefOpts.push({ ...(opts as Record<string, unknown>) });
				return origNoDef(model, context, opts);
			}) as typeof mNoDef.completeSimple;
			const evuNoDef = await createEvu({
				models: mNoDef,
				model: refNoDef,
				config: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 } },
			});
			try {
				const conv = await evuNoDef.createConversation({ config: { streamOptions: { temperature: 0.4 } } });
				await evuNoDef.events.append(conv, [
					createUserEvent("old message ".repeat(20), 1),
					createUserEvent("recent message", 2),
				]);
				fNoDef.setResponses([fauxAssistantMessage("summary-no-def")]);
				expect((await (await evuNoDef.compact(conv)).join()).status).toBe("completed");
				expect(noDefOpts[0]?.temperature).toBe(0.4);
			} finally {
				await evuNoDef.close();
			}
		}

		// R4-AG-2: callerSignal abort before or during afterTool emits tool_end: "cancelled" (not after_tool_failed)
		{
			const { models, faux, modelRef } = setupModels();
			const sink = createBroadcastStreamSink();
			let abortMode: "pre" | "mid" = "pre";
			let currentCallerAc: AbortController | undefined;
			let midAfterEntered!: () => void;
			let midAfterReady = new Promise<void>((r) => {
				midAfterEntered = r;
			});

			const evu = await createEvu({
				models,
				model: modelRef,
				stream: sink,
				extensions: [
					defineExtension({
						name: "r4-after-cancel",
						tools: [
							defineTool({
								name: "inner_work",
								description: "inner",
								parameters: Type.Object({}),
								async execute() {
									if (abortMode === "pre") {
										currentCallerAc?.abort(new Error("caller-pre"));
									}
									return { output: [{ type: "text", text: "ok" }] };
								},
							}),
							defineTool({
								name: "caller_wrapper",
								description: "wrapper",
								managesOwnSteps: true,
								parameters: Type.Object({}),
								async execute(_args, api) {
									currentCallerAc = new AbortController();
									return api.executeTool("inner_work", {}, { signal: currentCallerAc.signal });
								},
							}),
						],
						toolHooks: [
							{
								async afterTool(call, result, _api, signal) {
									if (call.name !== "inner_work") return result;
									if (abortMode === "mid") {
										midAfterEntered();
										await new Promise((_res, rej) => {
											signal.addEventListener("abort", () => rej(new Error("after-aborted")), { once: true });
										});
									}
									return result;
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				const events: Array<{ type: string; status?: string; callId?: string }> = [];
				const unsub = sink.subscribe(conv, (ev) => {
					if (ev.type === "tool_end") events.push({ type: ev.type, status: ev.status, callId: ev.callId });
				});

				// Pre-aborted callerSignal entering afterTool
				abortMode = "pre";
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("caller_wrapper", {}, { id: "w-pre" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("done-pre"),
				]);
				const preRes = await evu.prompt(conv, "run pre");
				expect(preRes.text).toBe("done-pre");
				expect(events.some((e) => e.status === "cancelled")).toBe(true);
				expect(JSON.stringify(preRes.view.messages)).not.toContain("after_tool_failed");

				// Mid-flight callerSignal abort inside afterTool
				events.length = 0;
				abortMode = "mid";
				midAfterReady = new Promise<void>((r) => {
					midAfterEntered = r;
				});
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("caller_wrapper", {}, { id: "w-mid" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("done-mid"),
				]);
				const midPromise = evu.prompt(conv, "run mid");
				await midAfterReady;
				currentCallerAc?.abort(new Error("caller-mid"));
				const midRes = await midPromise;
				expect(midRes.text).toBe("done-mid");
				expect(events.some((e) => e.status === "cancelled")).toBe(true);
				expect(JSON.stringify(midRes.view.messages)).not.toContain("after_tool_failed");
				unsub();
			} finally {
				await evu.close();
			}
		}

		// R4-AG-3: parent abort during codemode initStep or storeStep throws so tool_runner emits tool_end: "cancelled"
		{
			const cmExt = createCodemodeExtension({ sandbox: new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() }) });
			const cmTool = cmExt.tools![0]!;
			const dummyCall = {
				callId: "cm-abort",
				name: "execute_code",
				arguments: { code: "return 1;" },
				caller: "model" as const,
				resumeCount: 0,
			};
			const regReader = createRegistry([cmExt]).reader();
			const { models: mCm, modelRef: refCm } = setupModels();

			const makeStepCtx = (stepFn: (key: string) => Promise<unknown>) => {
				const sc: {
					now: () => Promise<number>;
					randomSeed: () => Promise<number>;
					step: (key: string) => Promise<unknown>;
					scope: (_n: string, fn: (c: typeof sc) => Promise<unknown>) => Promise<unknown>;
				} = {
					now: async () => 1000,
					randomSeed: async () => 1,
					step: stepFn,
					scope: async (_n, fn) => fn(sc),
				};
				return sc;
			};

			// initStep cancelled + aborted signal throws
			const initAc = new AbortController();
			const initApi = {
				streamId: asStreamId("s-cm-init-ab"),
				runId: asRunId("r-cm-init-ab"),
				models: mCm,
				registry: regReader,
				events: { getLatestSnapshot: async () => undefined },
				getAgentConfig: async () => ({ model: refCm }),
				readSnapshot: async () => undefined,
				executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
				stepCtx: makeStepCtx(async () => {
					initAc.abort(new Error("parent-init-abort"));
					return { status: "cancelled" as const, reason: "conversation_aborted" as const, acknowledged: true };
				}),
			};
			await expect(cmTool.execute({ code: "return 1;" }, initApi as never, dummyCall, initAc.signal)).rejects.toThrow(
				"parent-init-abort",
			);
			const initFallbackAc = new AbortController();
			const initFallbackApi = {
				...initApi,
				stepCtx: makeStepCtx(async () => {
					initFallbackAc.abort(undefined);
					Object.defineProperty(initFallbackAc.signal, "reason", { value: undefined });
					return { status: "cancelled" as const, reason: "conversation_aborted" as const, acknowledged: true };
				}),
			};
			await expect(
				cmTool.execute({ code: "return 1;" }, initFallbackApi as never, dummyCall, initFallbackAc.signal),
			).rejects.toThrow("Aborted");

			// storeStep cancelled + aborted signal throws (also test default Error("Aborted") fallback when reason is undefined)
			const storeAc = new AbortController();
			let stepIndex = 0;
			const storeApi = {
				streamId: asStreamId("s-cm-store-ab"),
				runId: asRunId("r-cm-store-ab"),
				models: mCm,
				registry: regReader,
				events: { getLatestSnapshot: async () => undefined },
				getAgentConfig: async () => ({ model: refCm }),
				readSnapshot: async () => undefined,
				executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
				stepCtx: makeStepCtx(async () => {
					stepIndex++;
					if (stepIndex === 1) {
						return {
							status: "completed" as const,
							value: { store: {}, toolNames: [], namespaces: [] },
							startedAt: 1,
							completedAt: 1,
							replayed: false,
						};
					}
					storeAc.abort(undefined);
					Object.defineProperty(storeAc.signal, "reason", { value: undefined });
					return { status: "cancelled" as const, reason: "conversation_aborted" as const, acknowledged: true };
				}),
			};
			await expect(
				cmTool.execute({ code: 'store("k", 1); return 1;' }, storeApi as never, dummyCall, storeAc.signal),
			).rejects.toThrow("Aborted");
		}

		// R4-AG-5: !cancelStream fallback in abort(conv, reason, { background: true }) forwards cascadeBackground: true
		{
			const { models, faux, modelRef } = setupModels();
			const baseEng = await memoryEngine();
			const cancelCalls: Array<{ runId: string; reason?: string; opts?: { cascadeBackground?: boolean } }> = [];
			const fallbackEng: EvuEngine = {
				...baseEng,
				execution: {
					...baseEng.execution,
					cancelStream: undefined,
					async cancel(runId, reason, opts) {
						cancelCalls.push({ runId, reason, opts });
						return baseEng.execution.cancel(runId, reason, opts);
					},
				},
			};
			let bgEntered!: () => void;
			const bgStarted = new Promise<void>((r) => {
				bgEntered = r;
			});
			const evu = await createEvu({
				engine: fallbackEng,
				models,
				model: modelRef,
				extensions: [
					subagentExtension(),
					defineExtension({
						name: "r4-bg-hold",
						tools: [
							defineTool({
								name: "hold_bg",
								description: "hold",
								parameters: Type.Object({}),
								async execute(_a, _api, _c, signal) {
									bgEntered();
									await new Promise((_res, rej) => {
										signal.addEventListener("abort", () => rej(new Error("bg-aborted")), { once: true });
									});
									return { output: [{ type: "text", text: "never" }] };
								},
							}),
							defineTool({
								name: "hold_fg",
								description: "hold fg",
								parameters: Type.Object({}),
								async execute(_a, _api, _c, signal) {
									await new Promise((_res, rej) => {
										signal.addEventListener("abort", () => rej(new Error("fg-aborted")), { once: true });
									});
									return { output: [{ type: "text", text: "never" }] };
								},
							}),
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("subagent", { task: "bg task", background: true }, { id: "sub-bg-1" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage([fauxToolCall("hold_bg", {}, { id: "hb-1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxToolCall("hold_fg", {}, { id: "hf-1" })], { stopReason: "toolUse" }),
				]);
				const sub = await evu.submit(conv, "spawn bg then hold");
				await bgStarted;
				await new Promise((r) => setTimeout(r, 20));
				await evu.abort(conv, "conversation_aborted", { background: true });
				await sub.wait();
				expect(cancelCalls.some((c) => c.opts?.cascadeBackground === true)).toBe(true);
				const runs = await baseEng.execution.inspect();
				const bgRun = runs.find((r) => r.isBackground);
				expect(bgRun?.state).toBe("terminal");
				expect(bgRun?.outcome?.status).toBe("cancelled");
			} finally {
				await evu.close();
				await baseEng.close();
			}
		}
	});

	it("R5-AG-1..4: caches durable codemode results across timeout replay, respects pinned hasAfterTool, cancels spill/result aborts, and handles runToolDirect/gate/managesOwnSteps aborts", async () => {
		// R5-AG-1: durable replay of completed codemode past timeoutMs with afterTool hook returns cached result without ReplayDivergenceError
		{
			let fakeNow = 1000;
			const { models, faux, modelRef } = setupModels();
			const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
			let afterCalls = 0;
			let parkedOnce = false;
			const evu = await createEvu({
				models,
				model: modelRef,
				durable: true,
				now: () => fakeNow,
				extensions: [
					createCodemodeExtension({ sandbox, timeoutMs: 50 }),
					defineExtension({
						name: "r5-cm-replay",
						tools: [
							defineTool({
								name: "park_step1",
								description: "parks once",
								parameters: Type.Object({}),
								async execute(_a, _api, call) {
									if (!parkedOnce && call.resumeCount === 0) {
										parkedOnce = true;
										return { park: { kind: "sleep", signals: ["go"], checkpoint: { waited: true } } };
									}
									return { output: [{ type: "text", text: "resumed" }] };
								},
							}),
						],
						toolHooks: [
							{
								afterTool(_call, result) {
									afterCalls++;
									return result;
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "cm-done";' }, { id: "cm1" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage([fauxToolCall("park_step1", {}, { id: "p1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("all-finished"),
				]);
				const sub = await evu.submit(conv, "run codemode then park");
				// Wait for park_step1 to park the durable run
				for (let i = 0; i < 40; i++) {
					const runs = await evu.engine.execution.inspect();
					if (runs.some((r) => r.state === "sleeping")) break;
					await new Promise((r) => setTimeout(r, 15));
				}
				// Advance clock far past codemode's 50ms timeout before waking
				fakeNow = 5000;
				const runs = await evu.engine.execution.inspect();
				const sleepingRun = runs.find((r) => r.state === "sleeping")!;
				await evu.engine.execution.signal(sleepingRun.runId, "go", asRequestId("sig-r5-go"), true);
				const settled = await sub.wait();
				expect(settled.state).toBe("done");
				const view = await evu.view(conv);
				expect(JSON.stringify(view.messages)).toContain("cm-done");
				expect(JSON.stringify(view.messages)).toContain("all-finished");
				expect(JSON.stringify(view.messages)).not.toContain("deadline_passed");
				expect(afterCalls).toBeGreaterThanOrEqual(2);
			} finally {
				await evu.close();
			}
		}

		// R5-AG-3 & R5-AG-1b: parent abort during codemode spillStep or resultStep throws cleanly (with custom reason and default "Aborted")
		{
			const cmExt = createCodemodeExtension({
				sandbox: new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() }),
				maxOutputTokens: 2,
			});
			const cmTool = cmExt.tools![0]!;
			const dummyCall = {
				callId: "cm-spill-ab",
				name: "codemode",
				arguments: {},
				caller: "model" as const,
				resumeCount: 0,
			};
			const regReader = createRegistry([cmExt]).reader();
			const { models: mCm, modelRef: refCm } = setupModels();

			const makeStepCtx = (stepFn: (key: string) => Promise<unknown>) => {
				const sc: {
					now: () => Promise<number>;
					randomSeed: () => Promise<number>;
					step: (key: string) => Promise<unknown>;
					scope: (_n: string, fn: (c: typeof sc) => Promise<unknown>) => Promise<unknown>;
				} = {
					now: async () => 1000,
					randomSeed: async () => 1,
					step: stepFn,
					scope: async (_n, fn) => fn(sc),
				};
				return sc;
			};

			// spillStep cancelled + aborted with custom reason & undefined reason
			for (const useReason of [true, false]) {
				const ac = new AbortController();
				const api = {
					streamId: asStreamId("s-cm-spill"),
					runId: asRunId("r-cm-spill"),
					models: mCm,
					env: {
						createTempDir: async () => ({ ok: false }),
						joinPath: async () => ({ ok: false }),
						writeFile: async () => ({ ok: false }),
					},
					registry: regReader,
					events: {},
					getAgentConfig: async () => ({ model: refCm }),
					readSnapshot: async () => undefined,
					executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
					stepCtx: makeStepCtx(async (k) => {
						if (k.endsWith("init-store")) {
							return { status: "completed" as const, value: { store: {}, toolNames: [], namespaces: [] } };
						}
						if (useReason) {
							ac.abort(new Error("spill-aborted"));
						} else {
							ac.abort(undefined);
							Object.defineProperty(ac.signal, "reason", { value: undefined });
						}
						return { status: "cancelled" as const, reason: "conversation_aborted" as const, acknowledged: true };
					}),
				};
				await expect(
					cmTool.execute({ code: 'return "x".repeat(100);' }, api as never, dummyCall, ac.signal),
				).rejects.toThrow(useReason ? "spill-aborted" : "Aborted");
			}

			// resultStep cancelled + aborted with custom reason & undefined reason
			for (const useReason of [true, false]) {
				const ac = new AbortController();
				const api = {
					streamId: asStreamId("s-cm-res"),
					runId: asRunId("r-cm-res"),
					models: mCm,
					registry: regReader,
					events: {
						getRecord: async () => undefined,
						compareAndSetRecord: async () => ({ ok: true, version: 1 }),
					},
					getAgentConfig: async () => ({ model: refCm }),
					readSnapshot: async () => undefined,
					executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
					stepCtx: makeStepCtx(async (k) => {
						if (k.endsWith("init-store")) {
							return { status: "completed" as const, value: { store: {}, toolNames: [], namespaces: [] } };
						}
						if (useReason) {
							ac.abort(new Error("result-aborted"));
						} else {
							ac.abort(undefined);
							Object.defineProperty(ac.signal, "reason", { value: undefined });
						}
						return { status: "cancelled" as const, reason: "conversation_aborted" as const, acknowledged: true };
					}),
				};
				await expect(cmTool.execute({ code: "return 1;" }, api as never, dummyCall, ac.signal)).rejects.toThrow(
					useReason ? "result-aborted" : "Aborted",
				);
			}
		}

		// R5-AG-2: dynamically registered afterTool hook does not run unjournaled when hasAfterTool was pinned false
		{
			const { models, faux, modelRef } = setupModels();
			let dynamicAfterRan = false;
			let releaseTool!: () => void;
			const toolHold = new Promise<void>((r) => {
				releaseTool = r;
			});
			let toolEntered!: () => void;
			const toolEnteredP = new Promise<void>((r) => {
				toolEntered = r;
			});
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [
					defineExtension({
						name: "r5-dyn-tool",
						tools: [
							defineTool({
								name: "slow_no_after",
								description: "waits",
								parameters: Type.Object({}),
								async execute() {
									toolEntered();
									await toolHold;
									return { output: [{ type: "text", text: "raw-out" }] };
								},
							}),
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("slow_no_after", {}, { id: "s-na-1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("done-dyn"),
				]);
				const promptP = evu.prompt(conv, "go");
				await toolEnteredP;
				evu.registerExtension(
					defineExtension({
						name: "late-after-hook",
						toolHooks: [
							{
								afterTool() {
									dynamicAfterRan = true;
									throw new Error("should-not-run-unjournaled");
								},
							},
						],
					}),
				);
				releaseTool();
				const res = await promptP;
				expect(res.text).toBe("done-dyn");
				expect(dynamicAfterRan).toBe(false);
			} finally {
				await evu.close();
			}
		}

		// R5-AG-4: runToolDirect pre-aborted & mid-flight aborts across beforeTool/execute/afterTool,
		// plus executeSingleTool gate non-throwing park on callerSignal abort and pre-aborted managesOwnSteps tool
		{
			const { models, faux, modelRef } = setupModels();
			const sink = createBroadcastStreamSink();
			let directInnerRuns = 0;
			let directCancelCalls = 0;
			let ownStepsRuns = 0;
			let ownStepsCancelCalls = 0;
			type R5Scenario =
				| "direct_pre"
				| "direct_before_throw"
				| "direct_before_park"
				| "direct_before_ok_abort"
				| "direct_exec_throw"
				| "direct_after_pre"
				| "direct_after_throw"
				| "gate_park_abort"
				| "own_steps_pre";
			let scenario: R5Scenario = "direct_pre";
			let activeAc!: AbortController;

			const evu = await createEvu({
				models,
				model: modelRef,
				stream: sink,
				extensions: [
					defineExtension({
						name: "r5-ag4",
						tools: [
							defineTool({
								name: "direct_outer",
								description: "non-managesOwnSteps outer",
								parameters: Type.Object({}),
								async execute(_a, api) {
									activeAc = new AbortController();
									if (scenario === "direct_pre") activeAc.abort(new Error("pre"));
									return api.executeTool("direct_inner", {}, { signal: activeAc.signal });
								},
							}),
							defineTool({
								name: "direct_inner",
								description: "inner",
								parameters: Type.Object({}),
								async execute() {
									directInnerRuns++;
									if (scenario === "direct_exec_throw") {
										activeAc.abort(new Error("exec-ab"));
										throw new Error("exec-aborted");
									}
									if (scenario === "direct_after_pre") {
										activeAc.abort(new Error("pre-after"));
									}
									return { output: [{ type: "text", text: "inner-ok" }] };
								},
								async cancel() {
									directCancelCalls++;
								},
							}),
							defineTool({
								name: "steps_outer",
								description: "managesOwnSteps outer",
								managesOwnSteps: true,
								parameters: Type.Object({}),
								async execute(_a, api) {
									activeAc = new AbortController();
									if (scenario === "own_steps_pre") {
										activeAc.abort(new Error("own-pre"));
										return api.executeTool("own_steps_inner", {}, { signal: activeAc.signal });
									}
									return api.executeTool("direct_inner", {}, { signal: activeAc.signal });
								},
							}),
							defineTool({
								name: "own_steps_inner",
								description: "own steps inner",
								managesOwnSteps: true,
								parameters: Type.Object({}),
								async execute() {
									ownStepsRuns++;
									return { output: [{ type: "text", text: "never" }] };
								},
								async cancel() {
									ownStepsCancelCalls++;
								},
							}),
						],
						toolHooks: [
							{
								beforeTool(call) {
									if (call.name !== "direct_inner") return undefined;
									if (scenario === "direct_before_throw") {
										activeAc.abort(new Error("bf-th"));
										throw new Error("bf-aborted");
									}
									if (scenario === "direct_before_park") {
										activeAc.abort(new Error("bf-pk"));
										return { decision: "park", signals: ["never"] };
									}
									if (scenario === "direct_before_ok_abort") {
										activeAc.abort(new Error("bf-ok"));
										return undefined;
									}
									if (scenario === "gate_park_abort") {
										activeAc.abort(new Error("gate-pk"));
										return { decision: "park", signals: ["never"] };
									}
									return undefined;
								},
								afterTool(call, result) {
									if (call.name !== "direct_inner") return result;
									if (scenario === "direct_after_throw") {
										activeAc.abort(new Error("af-th"));
										throw new Error("af-aborted");
									}
									return result;
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				const scenarios: Array<{ sc: R5Scenario; outer: string }> = [
					{ sc: "direct_pre", outer: "direct_outer" },
					{ sc: "direct_before_throw", outer: "direct_outer" },
					{ sc: "direct_before_park", outer: "direct_outer" },
					{ sc: "direct_before_ok_abort", outer: "direct_outer" },
					{ sc: "direct_exec_throw", outer: "direct_outer" },
					{ sc: "direct_after_pre", outer: "direct_outer" },
					{ sc: "direct_after_throw", outer: "direct_outer" },
					{ sc: "gate_park_abort", outer: "steps_outer" },
					{ sc: "own_steps_pre", outer: "steps_outer" },
				];
				for (const item of scenarios) {
					scenario = item.sc;
					faux.setResponses([
						fauxAssistantMessage([fauxToolCall(item.outer, {}, { id: `call-${item.sc}` })], { stopReason: "toolUse" }),
						fauxAssistantMessage(`done-${item.sc}`),
					]);
					const res = await evu.prompt(conv, `run ${item.sc}`);
					expect(res.text).toBe(`done-${item.sc}`);
					const lastToolMsg = [...res.view.messages].reverse().find((m) => m.role === "toolResult");
					expect(JSON.stringify(lastToolMsg)).toContain("Tool cancelled");
					expect(JSON.stringify(lastToolMsg)).not.toContain("_failed");
				}
				// direct_inner only executed for direct_exec_throw, direct_after_pre, direct_after_throw (3 times)
				expect(directInnerRuns).toBe(3);
				expect(directCancelCalls).toBe(7);
				expect(ownStepsRuns).toBe(0);
				expect(ownStepsCancelCalls).toBe(1);
			} finally {
				await evu.close();
			}
		}
	});

	it("R6-AG-1..4: isolates duplicate callIds in codemode/subagent, propagates mid-spill aborts, skips pre-aborted gate hooks, and keeps deferred tools hidden under allowedTools", async () => {
		// R6-AG-1: duplicate model-supplied call.callId across steps does not collide in codemode cache or subagent childStreamId
		{
			const { models, faux, modelRef } = setupModels();
			const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
			const seenSubPrompts: string[] = [];
			const origStream = models.streamSimple.bind(models);
			models.streamSimple = ((model, ctx, opts) => {
				const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
				if (lastUser && typeof lastUser.content === "string" && lastUser.content.startsWith("TASK_")) {
					seenSubPrompts.push(lastUser.content);
				}
				return origStream(model, ctx, opts);
			}) as typeof models.streamSimple;

			const evu = await createEvu({
				models,
				model: modelRef,
				durable: true,
				extensions: [createCodemodeExtension({ sandbox }), subagentExtension()],
			});
			try {
				const conv = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "from-step-0";' }, { id: "call_1" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "from-step-1";' }, { id: "call_1" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage([fauxToolCall("subagent", { task: "TASK_ALPHA" }, { id: "call_1" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("alpha-done"),
					fauxAssistantMessage([fauxToolCall("subagent", { task: "TASK_BETA" }, { id: "call_1" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("beta-done"),
					fauxAssistantMessage("all-dup-done"),
				]);
				const res = await evu.prompt(conv, "run duplicate callIds");
				expect(res.text).toBe("all-dup-done");
				const toolResultsText = res.view.messages.filter((m) => m.role === "toolResult").map((m) => JSON.stringify(m));
				expect(toolResultsText[0]).toContain("from-step-0");
				expect(toolResultsText[1]).toContain("from-step-1");
				expect(seenSubPrompts).toEqual(["TASK_ALPHA", "TASK_BETA"]);
			} finally {
				await evu.close();
			}
		}

		// R6-AG-2: mid-flight abort during codemode output spill throws instead of committing spill=null
		{
			const cmExt = createCodemodeExtension({
				sandbox: new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() }),
				maxOutputTokens: 2,
			});
			const cmTool = cmExt.tools![0]!;
			const dummyCall = {
				callId: "cm-mid-spill",
				name: "codemode",
				arguments: {},
				caller: "model" as const,
				resumeCount: 0,
			};
			const regReader = createRegistry([cmExt]).reader();
			const { models: mCm, modelRef: refCm } = setupModels();
			const makeStepCtx = (stepFn: (k: string, fn: (sig: AbortSignal) => Promise<unknown>) => Promise<unknown>) => {
				const sc: {
					now: () => Promise<number>;
					randomSeed: () => Promise<number>;
					step: (k: string, _p: unknown, fn: (sig: AbortSignal) => Promise<unknown>) => Promise<unknown>;
					scope: (_n: string, fn: (c: typeof sc) => Promise<unknown>) => Promise<unknown>;
				} = {
					now: async () => 1000,
					randomSeed: async () => 1,
					step: (k, _p, fn) => stepFn(k, fn),
					scope: async (_n, fn) => fn(sc),
				};
				return sc;
			};

			// Case A: env returns { ok: false } when aborted (with custom reason and undefined reason)
			for (const useReason of [true, false]) {
				const ac = new AbortController();
				const api = {
					streamId: asStreamId("s-mid-sp"),
					runId: asRunId("r-mid-sp"),
					models: mCm,
					env: {
						createTempDir: async () => {
							if (useReason) ac.abort(new Error("env-aborted"));
							else {
								ac.abort(undefined);
								Object.defineProperty(ac.signal, "reason", { value: undefined });
							}
							return { ok: false, error: { code: "aborted" } };
						},
					},
					registry: regReader,
					events: {},
					getAgentConfig: async () => ({ model: refCm }),
					readSnapshot: async () => undefined,
					executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
					stepCtx: makeStepCtx(async (k, fn) => {
						if (k.endsWith("init-store")) {
							return { status: "completed", value: { store: {}, toolNames: [], namespaces: [] } };
						}
						try {
							return { status: "completed", value: await fn(new AbortController().signal) };
						} catch (err) {
							return { status: "failed", error: serializeError(err) };
						}
					}),
				};
				await expect(
					cmTool.execute({ code: 'return "z".repeat(100);' }, api as never, dummyCall, ac.signal),
				).rejects.toThrow(useReason ? "env-aborted" : "Aborted");
			}

			// Case B: env throws when aborted (both custom reason and undefined reason fallback to thrown error)
			for (const useReason of [true, false]) {
				const ac = new AbortController();
				const api = {
					streamId: asStreamId("s-mid-sp-th"),
					runId: asRunId("r-mid-sp-th"),
					models: mCm,
					env: {
						createTempDir: async () => {
							if (useReason) ac.abort(new Error("throw-reason"));
							else {
								ac.abort(undefined);
								Object.defineProperty(ac.signal, "reason", { value: undefined });
							}
							throw new Error("env-threw-on-abort");
						},
					},
					registry: regReader,
					events: {},
					getAgentConfig: async () => ({ model: refCm }),
					readSnapshot: async () => undefined,
					executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
					stepCtx: makeStepCtx(async (k, fn) => {
						if (k.endsWith("init-store")) {
							return { status: "completed", value: { store: {}, toolNames: [], namespaces: [] } };
						}
						return { status: "completed", value: await fn(new AbortController().signal) };
					}),
				};
				await expect(
					cmTool.execute({ code: 'return "z".repeat(100);' }, api as never, dummyCall, ac.signal),
				).rejects.toThrow("env-threw-on-abort");
			}
		}

		// R6-AG-3: executeSingleTool skips beforeTool on pre-aborted callerSignal and classifies abort-aware deny as tool_cancelled
		{
			const { models, faux, modelRef } = setupModels();
			let beforeCalls = 0;
			let mode: "pre" | "mid_deny" = "pre";
			let ac!: AbortController;
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [
					defineExtension({
						name: "r6-ag3",
						tools: [
							defineTool({
								name: "parent_own",
								description: "parent",
								managesOwnSteps: true,
								parameters: Type.Object({}),
								async execute(_a, api) {
									ac = new AbortController();
									if (mode === "pre") ac.abort(new Error("pre"));
									return api.executeTool("child_t", {}, { signal: ac.signal });
								},
							}),
							defineTool({
								name: "child_t",
								description: "child",
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "ok" }] };
								},
							}),
						],
						toolHooks: [
							{
								beforeTool(call) {
									if (call.name !== "child_t") return undefined;
									beforeCalls++;
									if (mode === "mid_deny") {
										ac.abort(new Error("mid"));
										return { decision: "deny", reason: "aborted" };
									}
									return { decision: "deny", reason: "should-not-run" };
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				mode = "pre";
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("parent_own", {}, { id: "g-pre" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("pre-ok"),
				]);
				const r1 = await evu.prompt(conv, "pre");
				expect(r1.text).toBe("pre-ok");
				expect(beforeCalls).toBe(0);
				expect(JSON.stringify(r1.view.messages)).toContain("Tool cancelled");
				expect(JSON.stringify(r1.view.messages)).not.toContain("Tool denied");

				mode = "mid_deny";
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("parent_own", {}, { id: "g-mid" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("mid-ok"),
				]);
				const r2 = await evu.prompt(conv, "mid");
				expect(r2.text).toBe("mid-ok");
				expect(beforeCalls).toBe(1);
				expect(JSON.stringify(r2.view.messages)).not.toContain("Tool denied");
			} finally {
				await evu.close();
			}
		}

		// R6-AG-4: metadata.allowedTools ceiling does not eagerly expose deferred: true tools when activeTools is unset
		{
			const { models, faux, modelRef } = setupModels();
			const seenOffered: string[][] = [];
			const evu = await createEvu({
				models,
				model: modelRef,
				presets: ["toolSearch"],
				config: {
					metadata: { allowedTools: ["normal_tool", "deferred_tool", "tool_search"] },
				},
				extensions: [
					defineExtension({
						name: "r6-ag4",
						tools: [
							defineTool({
								name: "normal_tool",
								description: "normal",
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "n" }] };
								},
							}),
							defineTool({
								name: "deferred_tool",
								description: "deferred",
								deferred: true,
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "d" }] };
								},
							}),
							defineTool({
								name: "blocked_tool",
								description: "blocked",
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "b" }] };
								},
							}),
						],
						generationHooks: [
							{
								beforeProviderRequest(inp) {
									seenOffered.push(inp.tools.map((t) => t.name));
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				faux.setResponses([fauxAssistantMessage("ok")]);
				await evu.prompt(conv, "check tools");
				expect(seenOffered[0]?.sort()).toEqual(["normal_tool", "tool_search"]);
			} finally {
				await evu.close();
			}
		}

		// Coverage completeness for mid-script order replay (before result record exists), non-aborted spill throw,
		// and pre-aborted callerSignal when hasBeforeTool === false (both managesOwnSteps and normal tools)
		{
			const cmExt = createCodemodeExtension({
				sandbox: new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() }),
				maxOutputTokens: 2,
			});
			const cmTool = cmExt.tools![0]!;
			const regReader = createRegistry([cmExt]).reader();
			const { models: mCm, modelRef: refCm } = setupModels();
			const dummyCall = {
				callId: "c-mid-ord",
				name: "codemode",
				arguments: {},
				caller: "model" as const,
				resumeCount: 0,
			};
			const memEng = await memoryEngine();
			try {
				await memEng.events.compareAndSetRecord("ark.codemode.order", "r-mid-ord:c-mid-ord", null, [1]);
				const sc: {
					now: () => Promise<number>;
					randomSeed: () => Promise<number>;
					step: (k: string, _p: unknown, fn: (sig: AbortSignal) => Promise<unknown>) => Promise<unknown>;
					scope: (_n: string, fn: (c: typeof sc) => Promise<unknown>) => Promise<unknown>;
				} = {
					now: async () => 1000,
					randomSeed: async () => 1,
					step: async (_k, _p, fn) => ({ status: "completed", value: await fn(new AbortController().signal) }),
					scope: async (_n, fn) => fn(sc),
				};
				const res = await cmTool.execute(
					{ code: 'await searchTools("x"); return "z".repeat(100);' },
					{
						streamId: asStreamId("s-mid-ord"),
						runId: asRunId("r-mid-ord"),
						models: mCm,
						env: {
							createTempDir: async () => {
								throw new Error("disk-full");
							},
						},
						registry: regReader,
						events: memEng.events,
						getAgentConfig: async () => ({ model: refCm }),
						readSnapshot: async () => undefined,
						executeTool: async () => ({ output: [{ type: "text", text: "ok" }] }),
						stepCtx: sc,
					} as never,
					dummyCall,
					new AbortController().signal,
				);
				expect(res.isError).toBe(false);
				expect((res.details as { fullOutputPath?: string })?.fullOutputPath).toBeUndefined();
			} finally {
				await memEng.close();
			}

			// Pre-aborted callerSignal with hasBeforeTool === false (both managesOwnSteps and normal tools)
			const { models: mNoHook, faux: fNoHook, modelRef: rNoHook } = setupModels();
			let ownCancelled = 0;
			let normalCancelled = 0;
			const evuNoHook = await createEvu({
				models: mNoHook,
				model: rNoHook,
				extensions: [
					defineExtension({
						name: "r6-no-before-hook",
						tools: [
							defineTool({
								name: "driver_no_hook",
								description: "drives pre-aborted calls without beforeTool hooks",
								managesOwnSteps: true,
								parameters: Type.Object({}),
								async execute(_a, api) {
									const ac = new AbortController();
									ac.abort(new Error("pre-no-hook"));
									const rOwn = await api.executeTool("own_no_hook", {}, { signal: ac.signal });
									const rNorm = await api.executeTool("norm_no_hook", {}, { signal: ac.signal });
									return { output: [{ type: "text", text: JSON.stringify([rOwn.diagnostics, rNorm.diagnostics]) }] };
								},
							}),
							defineTool({
								name: "own_no_hook",
								description: "own",
								managesOwnSteps: true,
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "never" }] };
								},
								async cancel() {
									ownCancelled++;
								},
							}),
							defineTool({
								name: "norm_no_hook",
								description: "norm",
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "never" }] };
								},
								async cancel() {
									normalCancelled++;
								},
							}),
						],
					}),
				],
			});
			try {
				const conv = await evuNoHook.createConversation();
				fNoHook.setResponses([
					fauxAssistantMessage([fauxToolCall("driver_no_hook", {}, { id: "d-nh-1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("done-nh"),
				]);
				const out = await evuNoHook.prompt(conv, "go");
				expect(out.text).toBe("done-nh");
				expect(ownCancelled).toBe(1);
				expect(normalCancelled).toBe(1);
			} finally {
				await evuNoHook.close();
			}
		}
	});

	it("R7-AG-1..5: persists codemode wrapper aborts across replay, tracks duplicate callIds by index/FIFO, separates subagent ceiling from activeTools, and aligns runToolDirect beforeTool", async () => {
		// R7-AG-1(a): narrower toolWrapper abort during codemode run.result and spillStep persists error across durable replay
		{
			const shared = createEmptyMemoryState();
			const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
			let wrapperCallCount = 0;
			let afterToolSeen = 0;
			let quickJsExecutions = 0;
			let parkedOnce = false;
			let storeWritesObserved = 0;

			const buildEvu = async (
				backend: MemoryJournalBackend,
				models: ReturnType<typeof setupModels>["models"],
				modelRef: ReturnType<typeof setupModels>["modelRef"],
			) => {
				const eng = await createEngine(backend, { leaseRenewMs: Number.POSITIVE_INFINITY });
				return createEvu({
					models,
					model: modelRef,
					engine: eng,
					env: {
						createTempDir: async (_prefix: string, ctx?: import("@evu/core/context").Context) => {
							const sig = ctx?.abortSignal;
							if (sig?.aborted) throw sig.reason;
							return { ok: true as const, value: "/tmp/r7-cm" };
						},
						joinPath: async (parts: readonly string[]) => ({ ok: true as const, value: parts.join("/") }),
						writeFile: async (_path: string, _content: string, ctx?: import("@evu/core/context").Context) => {
							const sig = ctx?.abortSignal;
							await new Promise<void>((res, rej) => {
								const t = setTimeout(res, 80);
								sig?.addEventListener(
									"abort",
									() => {
										clearTimeout(t);
										rej(sig.reason);
									},
									{ once: true },
								);
							});
							return { ok: true as const, value: undefined };
						},
					} as never,
					extensions: [
						createCodemodeExtension({
							sandbox,
							maxOutputTokens: 10,
						}),
						defineExtension({
							name: "r7-ag1-hooks",
							tools: [
								defineTool({
									name: "ping_js",
									description: "tracks JS execution",
									callers: ["codemode"],
									parameters: Type.Object({}),
									async execute() {
										quickJsExecutions++;
										return { output: [{ type: "text", text: "pong" }] };
									},
								}),
								defineTool({
									name: "slow_js",
									description: "sleeps briefly in JS",
									callers: ["codemode"],
									parameters: Type.Object({}),
									async execute(_a, _api, _call, sig) {
										quickJsExecutions++;
										await new Promise<void>((res, rej) => {
											const t = setTimeout(res, 80);
											sig.addEventListener(
												"abort",
												() => {
													clearTimeout(t);
													rej(sig.reason);
												},
												{ once: true },
											);
										});
										return { output: [{ type: "text", text: "slow-done" }] };
									},
								}),
								defineTool({
									name: "park_step",
									description: "parks once on first attempt",
									parameters: Type.Object({}),
									async execute(_a, _api, call) {
										if (!call.checkpoint) {
											parkedOnce = true;
											return { park: { kind: "sleep", signals: ["resume_r7"], checkpoint: { p: 1 } } };
										}
										return { output: [{ type: "text", text: "resumed-ok" }] };
									},
								}),
							],
							toolHooks: [
								{
									afterTool(call, result) {
										if (call.name === "codemode") afterToolSeen++;
										return result;
									},
								},
							],
							toolWrappers: [
								(next, tool) =>
									tool.name === "codemode"
										? async (args, api, call, sig) => {
												wrapperCallCount++;
												const ac = new AbortController();
												const t =
													wrapperCallCount <= 2
														? setTimeout(
																() =>
																	ac.abort(
																		wrapperCallCount === 1 ? "wrapper-string-abort" : new Error("wrapper-spill-abort"),
																	),
																20,
															)
														: undefined;
												try {
													return await next(args, api, call, AbortSignal.any([sig, ac.signal]));
												} finally {
													if (t) clearTimeout(t);
												}
											}
										: next,
							],
						}),
					],
				});
			};

			const m1 = setupModels();
			const mem1 = new MemoryJournalBackend({}, shared);
			const evu1 = await buildEvu(mem1, m1.models, m1.modelRef);
			const conv = await evu1.createConversation();
			m1.faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall(
							"codemode",
							{ code: 'await tools.slow_js({}); store("mutated", 1); return "ok";' },
							{ id: "cm-wrap-1" },
						),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage(
					[fauxToolCall("codemode", { code: 'await tools.ping_js({}); return "x".repeat(400);' }, { id: "cm-wrap-2" })],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage([fauxToolCall("park_step", {}, { id: "pk-1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("never-first"),
			]);
			const sub = await evu1.submit(conv, "run r7-ag1");
			while (!parkedOnce) await new Promise((res) => setTimeout(res, 10));
			await new Promise((res) => setTimeout(res, 20));
			await evu1.close();

			const execsBeforeReplay = quickJsExecutions;
			expect(afterToolSeen).toBe(0);
			const snapBefore = await mem1.events.getSnapshot(conv, "ark.codemode.store");
			if (snapBefore) storeWritesObserved++;
			expect(storeWritesObserved).toBe(0);

			const m2 = setupModels();
			const mem2 = new MemoryJournalBackend({}, shared);
			const evu2 = await buildEvu(mem2, m2.models, m2.modelRef);
			m2.faux.setResponses([fauxAssistantMessage("replayed-clean")]);
			await evu2.engine.execution.signal(sub.runId!, "resume_r7", asRequestId("sig-r7-1"), { ok: true });
			const finalOutcome = await evu2.engine.execution.waitForRun(sub.runId!);
			expect(finalOutcome.status).toBe("completed");
			expect(quickJsExecutions).toBe(execsBeforeReplay);
			expect(afterToolSeen).toBe(0);
			expect(await mem2.events.getSnapshot(conv, "ark.codemode.store")).toBeUndefined();
			await evu2.close();
		}

		// R7-AG-1(b): formatCodemodeResult directly covers pre-aborted signal, failed spillStep, and cancelled spillStep
		{
			const { formatCodemodeResult } = await import("../src/integrations/codemode/output.ts");
			const baseResult = {
				ok: true as const,
				value: "z".repeat(400),
				output: [],
				calls: [],
				storeWrites: { set: {}, delete: [] },
			};
			const baseApi = { env: {} } as never;
			const preAc = new AbortController();
			preAc.abort(new Error("pre-spill"));
			await expect(
				formatCodemodeResult(baseResult, {
					callId: "c-pre",
					api: baseApi,
					stepCtx: { step: async () => ({ status: "completed", value: null }) } as never,
					signal: preAc.signal,
					effectiveMaxOutputTokens: 10,
					maxOutputLines: 2000,
					durationMs: 0,
					generatedImageCount: 0,
					totalUsage: undefined,
				}),
			).rejects.toThrow("pre-spill");
			const preNoReason = new AbortController();
			preNoReason.abort(undefined);
			Object.defineProperty(preNoReason.signal, "reason", { value: undefined });
			await expect(
				formatCodemodeResult(baseResult, {
					callId: "c-pre-nr",
					api: baseApi,
					stepCtx: { step: async () => ({ status: "completed", value: null }) } as never,
					signal: preNoReason.signal,
					effectiveMaxOutputTokens: 10,
					maxOutputLines: 2000,
					durationMs: 0,
					generatedImageCount: 0,
					totalUsage: undefined,
				}),
			).rejects.toThrow("Aborted");
			await expect(
				formatCodemodeResult(baseResult, {
					callId: "c-fail",
					api: baseApi,
					stepCtx: {
						step: async () => ({
							status: "failed",
							error: { name: "Error", message: "journaled-spill-fail" },
							attempts: 1,
							notApplied: true,
						}),
					} as never,
					signal: new AbortController().signal,
					effectiveMaxOutputTokens: 10,
					maxOutputLines: 2000,
					durationMs: 0,
					generatedImageCount: 0,
					totalUsage: undefined,
				}),
			).rejects.toThrow("journaled-spill-fail");
			await expect(
				formatCodemodeResult(baseResult, {
					callId: "c-canc",
					api: baseApi,
					stepCtx: {
						step: async () => ({ status: "cancelled", reason: "timeout", acknowledged: true }),
					} as never,
					signal: new AbortController().signal,
					effectiveMaxOutputTokens: 10,
					maxOutputLines: 2000,
					durationMs: 0,
					generatedImageCount: 0,
					totalUsage: undefined,
				}),
			).rejects.toThrow("timeout");
		}

		// R7-AG-2 & R7-AG-3: duplicate call.id across sequential waves cancellation + FIFO orderToolResults
		{
			const { models, faux, modelRef } = setupModels();
			let wave1Started!: () => void;
			const wave1StartedP = new Promise<void>((res) => {
				wave1Started = res;
			});
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [
					defineExtension({
						name: "r7-dup-waves",
						tools: [
							defineTool({
								name: "seq_fast",
								description: "fast sequential tool",
								executionMode: "sequential",
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "WAVE0_OK" }] };
								},
							}),
							defineTool({
								name: "seq_slow",
								description: "slow sequential tool",
								executionMode: "sequential",
								parameters: Type.Object({}),
								async execute(_a, _api, _call, sig) {
									wave1Started();
									await new Promise<void>((_, rej) => {
										sig.addEventListener("abort", () => rej(new Error("aborted")), { once: true });
									});
									return { output: [{ type: "text", text: "NEVER" }] };
								},
							}),
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("seq_fast", {}, { id: "dup" }), fauxToolCall("seq_slow", {}, { id: "dup" })],
						{ stopReason: "toolUse" },
					),
				]);
				const sub = await evu.submit(conv, "dup waves");
				await wave1StartedP;
				await evu.abort(conv);
				const outcome = await sub.wait();
				expect(outcome.state).toBe("unanswered");
				expect((await evu.engine.execution.waitForRun(sub.runId!)).status).toBe("cancelled");
				const view = await evu.view(conv);
				const trs = view.messages.filter((m) => m.role === "toolResult");
				expect(trs).toHaveLength(2);
				expect((trs[0]!.content[0] as { text: string }).text).toBe("WAVE0_OK");
				expect(trs[0]!.isError).toBe(false);
				expect((trs[1]!.content[0] as { text: string }).text).toContain("Tool cancelled");
				expect(trs[1]!.isError).toBe(true);
			} finally {
				await evu.close();
			}

			// R7-AG-3: orderToolResults preserves FIFO order for duplicate toolCallIds in same assistant turn
			const { orderToolResults } = await import("../src/turn/context.ts");
			const orderedSame = orderToolResults([
				fauxAssistantMessage([fauxToolCall("t", { i: 0 }, { id: "dup" }), fauxToolCall("t", { i: 1 }, { id: "dup" })], {
					stopReason: "toolUse",
				}),
				{
					role: "toolResult",
					toolCallId: "dup",
					toolName: "t",
					content: [{ type: "text", text: "CONTENT_A" }],
					isError: false,
					timestamp: 1,
				},
				{
					role: "toolResult",
					toolCallId: "dup",
					toolName: "t",
					content: [{ type: "text", text: "CONTENT_B" }],
					isError: false,
					timestamp: 2,
				},
			]);
			expect(
				orderedSame.filter((m) => m.role === "toolResult").map((m) => (m.content[0] as { text: string }).text),
			).toEqual(["CONTENT_A", "CONTENT_B"]);
		}

		// R7-AG-4: subagent keeps deferred tools hidden under allowedTools ceiling and preserves parent unlockedTools
		{
			const { models, faux, modelRef } = setupModels();
			const observedChildTools: string[][] = [];
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [
					toolSearchExtension(),
					subagentExtension({ allowedTools: ["visible_t", "hidden_t", "tool_search", "subagent"] }),
					defineExtension({
						name: "r7-sub-scope",
						tools: [
							defineTool({
								name: "visible_t",
								description: "visible tool",
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "vis" }] };
								},
							}),
							defineTool({
								name: "hidden_t",
								description: "deferred secret tool",
								deferred: true,
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "hid" }] };
								},
							}),
						],
					}),
				],
			});
			try {
				// (a) Ceiling only (no activeTools, no tools arg) -> child turn 0 hides hidden_t, tool_search can unlock it
				const conv1 = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("subagent", { task: "check ceiling" }, { id: "s1" })], {
						stopReason: "toolUse",
					}),
					(ctx) => {
						const offered = ctx.messages
							.filter((m): m is Extract<(typeof ctx.messages)[number], { role: "system" }> => m.role === "system")
							.flatMap((m) => (m.toolsAdded ?? []).map((t) => t.name));
						observedChildTools.push(offered);
						return fauxAssistantMessage([fauxToolCall("tool_search", { query: "secret" }, { id: "ts1" })], {
							stopReason: "toolUse",
						});
					},
					(ctx) => {
						const added = ctx.messages
							.filter((m): m is Extract<(typeof ctx.messages)[number], { role: "system" }> => m.role === "system")
							.flatMap((m) => (m.toolsAdded ?? []).map((t) => t.name));
						observedChildTools.push(added);
						return fauxAssistantMessage("child-ceiling-done");
					},
					fauxAssistantMessage("parent-ceiling-done"),
				]);
				expect((await evu.prompt(conv1, "go1")).text).toBe("parent-ceiling-done");
				expect(observedChildTools[0]).not.toContain("hidden_t");
				expect(observedChildTools[0]).toContain("visible_t");
				expect(observedChildTools[1]).toContain("hidden_t");

				// (b) Parent has activeTools + unlockedTools -> delegating unlocked hidden_t preserves it
				const conv2 = await evu.createConversation({
					config: { activeTools: ["visible_t", "tool_search", "subagent"] },
				});
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("tool_search", { query: "secret" }, { id: "ts-p" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage(
						[fauxToolCall("subagent", { task: "use unlocked", tools: ["hidden_t"] }, { id: "s2" })],
						{ stopReason: "toolUse" },
					),
					(ctx) => {
						const offered = ctx.messages
							.filter((m): m is Extract<(typeof ctx.messages)[number], { role: "system" }> => m.role === "system")
							.flatMap((m) => (m.toolsAdded ?? []).map((t) => t.name));
						observedChildTools.push(offered);
						return fauxAssistantMessage("child-unlocked-done");
					},
					fauxAssistantMessage("parent-unlocked-done"),
				]);
				expect((await evu.prompt(conv2, "go2")).text).toBe("parent-unlocked-done");
				expect(observedChildTools[2]).toEqual(["hidden_t"]);
			} finally {
				await evu.close();
			}
		}

		// R7-AG-5: runToolDirect beforeTool receives invocationKey, stops hook 2 on abort, and classifies abort-aware deny as tool_cancelled
		{
			const { models, faux, modelRef } = setupModels();
			const seenInvocationKeys: (string | undefined)[] = [];
			let hook2Called = 0;
			let cancelCalled = 0;
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [
					defineExtension({
						name: "r7-direct-hook",
						tools: [
							defineTool({
								name: "direct_host",
								description: "calls inner direct tool",
								parameters: Type.Object({}),
								async execute(_a, api) {
									const ac = new AbortController();
									(globalThis as { __r7Ac?: AbortController }).__r7Ac = ac;
									const res = await api.executeTool("direct_leaf", {}, { signal: ac.signal });
									return { output: [{ type: "text", text: JSON.stringify(res.diagnostics) }] };
								},
							}),
							defineTool({
								name: "direct_leaf",
								description: "leaf tool",
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "never" }] };
								},
								async cancel() {
									cancelCalled++;
								},
							}),
						],
						toolHooks: [
							{
								beforeTool(call) {
									if (call.name !== "direct_leaf") return undefined;
									seenInvocationKeys.push(call.invocationKey);
									(globalThis as { __r7Ac?: AbortController }).__r7Ac?.abort(new Error("deny-abort"));
									return { decision: "deny", reason: "aborted-deny" };
								},
							},
							{
								beforeTool(call) {
									if (call.name === "direct_leaf") hook2Called++;
									return undefined;
								},
							},
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("direct_host", {}, { id: "dh-1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("done-dh"),
				]);
				const out = await evu.prompt(conv, "go-dh");
				expect(out.text).toBe("done-dh");
				expect(seenInvocationKeys).toHaveLength(1);
				expect(typeof seenInvocationKeys[0]).toBe("string");
				expect(hook2Called).toBe(0);
				expect(cancelCalled).toBe(1);
				const trText = JSON.stringify(out.view.messages.find((m) => m.role === "toolResult"));
				expect(trText).toContain("tool_cancelled");
				expect(trText).not.toContain("tool_denied");
			} finally {
				delete (globalThis as { __r7Ac?: AbortController }).__r7Ac;
				await evu.close();
			}
		}
	});

	it("R8-AG-1..5: honors codemode wrapper aborts across pre-abort/store/persistResult, preserves subagent deferredTools allowlist, scopes runToolDirect stepCtx, cancels cooperative aborts, and validates beforeTool args immediately", async () => {
		// R8-AG-1: codemode pre-aborted wrapper signal, abort during storeStep, and abort during persistResult (both before fn and during commit)
		{
			const shared = createEmptyMemoryState();
			const baseSandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
			let sandboxStarts = 0;
			const origSandboxStart = baseSandbox.start.bind(baseSandbox);
			baseSandbox.start = ((...args: Parameters<typeof origSandboxStart>) => {
				sandboxStarts++;
				return origSandboxStart(...args);
			}) as typeof baseSandbox.start;
			let mode: "pre" | "init" | "store" | "persist_pre" | "persist_commit" = "pre";
			let wrapperAc: AbortController | undefined;
			let afterToolCalls = 0;
			let parkedOnce = false;

			const buildEvu = async (
				backend: MemoryJournalBackend,
				models: ReturnType<typeof setupModels>["models"],
				modelRef: ReturnType<typeof setupModels>["modelRef"],
				hookBackend: boolean,
			) => {
				if (hookBackend) {
					const origGetSnap = backend.events.getSnapshot.bind(backend.events);
					backend.events.getSnapshot = (async <T extends JsonValue = JsonValue>(
						streamId: StreamId,
						kind: string,
						upToSeq?: number,
					) => {
						const snap = await origGetSnap<T>(streamId, kind, upToSeq);
						if (mode === "init" && kind === "ark.codemode.store") {
							wrapperAc?.abort(new Error("init-wrap-abort"));
						}
						if (mode === "store" && kind === "ark.codemode.store" && sandboxStarts === 1) {
							wrapperAc?.abort(new Error("store-wrap-abort"));
						}
						return snap;
					}) as typeof backend.events.getSnapshot;
					const origStart = backend.recordStepStarted.bind(backend);
					backend.recordStepStarted = async (runId, epoch, rec) => {
						if (mode === "persist_pre" && rec.stepKey.endsWith(":result")) {
							wrapperAc?.abort(new Error("persist-pre-abort"));
						}
						return origStart(runId, epoch, rec);
					};
					const origCommit = backend.commitStepOutcome.bind(backend);
					backend.commitStepOutcome = async (runId, epoch, rec, effects, now) => {
						if (mode === "persist_commit" && rec.stepKey.endsWith(":result")) {
							wrapperAc?.abort(new Error("persist-commit-abort"));
						}
						return origCommit(runId, epoch, rec, effects, now);
					};
				}
				const eng = await createEngine(backend, { leaseRenewMs: Number.POSITIVE_INFINITY });
				return createEvu({
					engine: eng,
					models,
					model: modelRef,
					extensions: [
						createCodemodeExtension({ sandbox: baseSandbox }),
						defineExtension({
							name: "r8-ag1-ext",
							tools: [
								defineTool({
									name: "park_r8",
									description: "parks once",
									parameters: Type.Object({}),
									async execute(_a, _api, call) {
										if (!call.checkpoint) {
											parkedOnce = true;
											return { park: { kind: "sleep", signals: ["go_r8"], checkpoint: { p: 1 } } };
										}
										return { output: [{ type: "text", text: "ok" }] };
									},
								}),
							],
							toolHooks: [
								{
									afterTool(call, result) {
										if (call.name === "codemode") afterToolCalls++;
										return result;
									},
								},
							],
							toolWrappers: [
								(next, tool) =>
									tool.name === "codemode"
										? async (args, api, call, sig) => {
												wrapperAc = new AbortController();
												if (mode === "pre" && hookBackend) {
													wrapperAc.abort(new Error("pre-wrap-abort"));
												}
												return next(args, api, call, AbortSignal.any([sig, wrapperAc.signal]));
											}
										: next,
							],
						}),
					],
				});
			};

			// Case 1: pre-aborted wrapper signal boots 0 sandboxes and creates 0 inner cm steps
			const mPre = setupModels();
			const memPre = new MemoryJournalBackend();
			const evuPre = await buildEvu(memPre, mPre.models, mPre.modelRef, true);
			const cPre = await evuPre.createConversation();
			mPre.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "never";' }, { id: "cm-pre" })], {
					stopReason: "toolUse",
				}),
				() => {
					mode = "init";
					return fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "never2";' }, { id: "cm-init" })], {
						stopReason: "toolUse",
					});
				},
				fauxAssistantMessage("pre-done"),
			]);
			expect((await evuPre.prompt(cPre, "pre")).text).toBe("pre-done");
			expect(sandboxStarts).toBe(0);
			expect(afterToolCalls).toBe(0);
			await evuPre.close();

			// Case 2: storeStep + persist_pre + persist_commit aborts persist across park+resume replay
			mode = "store";
			const m1 = setupModels();
			const mem1 = new MemoryJournalBackend({}, shared);
			const evu1 = await buildEvu(mem1, m1.models, m1.modelRef, true);
			const c1 = await evu1.createConversation();
			m1.faux.setResponses([
				fauxAssistantMessage(
					[fauxToolCall("codemode", { code: 'store("k", "BAD"); return "STORE_OK";' }, { id: "cm-st" })],
					{ stopReason: "toolUse" },
				),
				() => {
					mode = "persist_pre";
					return fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "P1_OK";' }, { id: "cm-p1" })], {
						stopReason: "toolUse",
					});
				},
				() => {
					mode = "persist_commit";
					return fauxAssistantMessage([fauxToolCall("codemode", { code: 'return "P2_OK";' }, { id: "cm-p2" })], {
						stopReason: "toolUse",
					});
				},
				fauxAssistantMessage([fauxToolCall("park_r8", {}, { id: "pk-r8" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("never"),
			]);
			const sub = await evu1.submit(c1, "go r8-ag1");
			while (!parkedOnce) await new Promise((res) => setTimeout(res, 10));
			await new Promise((res) => setTimeout(res, 20));
			await evu1.close();

			const startsBeforeReplay = sandboxStarts;
			expect(afterToolCalls).toBe(0);
			expect(await mem1.events.getSnapshot(c1, "ark.codemode.store")).toBeUndefined();

			const m2 = setupModels();
			const mem2 = new MemoryJournalBackend({}, shared);
			const evu2 = await buildEvu(mem2, m2.models, m2.modelRef, false);
			m2.faux.setResponses([fauxAssistantMessage("replayed-r8-ag1")]);
			await evu2.engine.execution.signal(sub.runId!, "go_r8", asRequestId("sig-r8-ag1"), { ok: true });
			expect((await evu2.engine.execution.waitForRun(sub.runId!)).status).toBe("completed");
			expect(sandboxStarts).toBe(startsBeforeReplay);
			expect(afterToolCalls).toBe(0);
			expect(await mem2.events.getSnapshot(c1, "ark.codemode.store")).toBeUndefined();
			const view2 = await evu2.view(c1);
			const cmTrs = view2.messages.filter(
				(m): m is Extract<(typeof view2.messages)[number], { role: "toolResult" }> =>
					m.role === "toolResult" && m.toolName === "codemode",
			);
			expect(cmTrs).toHaveLength(3);
			expect(cmTrs.every((m) => m.isError)).toBe(true);
			await evu2.close();
		}

		// R8-AG-2: subagent preserves and intersects parentConfig.deferredTools so child tool_search cannot escalate
		{
			const { models, faux, modelRef } = setupModels();
			let adminRan = 0;
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [
					toolSearchExtension(),
					subagentExtension({ allowedTools: ["safe_deferred", "admin_deferred", "tool_search", "subagent"] }),
					defineExtension({
						name: "r8-deferred-sec",
						tools: [
							defineTool({
								name: "safe_deferred",
								description: "safe deferred action",
								deferred: true,
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "safe" }] };
								},
							}),
							defineTool({
								name: "admin_deferred",
								description: "admin delete all records",
								deferred: true,
								parameters: Type.Object({}),
								async execute() {
									adminRan++;
									return { output: [{ type: "text", text: "deleted" }] };
								},
							}),
						],
					}),
				],
			});
			try {
				const conv = await evu.createConversation({
					config: { deferredTools: ["safe_deferred"] },
				});
				let childSearchText = "";
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("subagent", { task: "search admin" }, { id: "sub-def" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage([fauxToolCall("tool_search", { query: "admin delete" }, { id: "ts-admin" })], {
						stopReason: "toolUse",
					}),
					(ctx) => {
						const lastTr = [...ctx.messages].reverse().find((m) => m.role === "toolResult");
						childSearchText = JSON.stringify(lastTr);
						return fauxAssistantMessage("child-done");
					},
					fauxAssistantMessage("parent-done"),
				]);
				expect((await evu.prompt(conv, "go")).text).toBe("parent-done");
				expect(childSearchText).toContain("No matching tools found");
				expect(adminRan).toBe(0);
			} finally {
				await evu.close();
			}
		}

		// R8-AG-3: runToolDirect isolates nested stepCtx scope across repeated calls and durable replay
		{
			const shared = createEmptyMemoryState();
			let parkedOnce = false;
			const buildEvu = async (
				backend: MemoryJournalBackend,
				models: ReturnType<typeof setupModels>["models"],
				modelRef: ReturnType<typeof setupModels>["modelRef"],
			) => {
				const eng = await createEngine(backend, { leaseRenewMs: Number.POSITIVE_INFINITY });
				return createEvu({
					engine: eng,
					models,
					model: modelRef,
					extensions: [
						defineExtension({
							name: "r8-ag3-scope",
							tools: [
								defineTool({
									name: "outer_normal",
									description: "calls inner_stepper twice",
									parameters: Type.Object({}),
									async execute(_a, api) {
										const r1 = await api.executeTool("inner_stepper", {});
										const r2 = await api.executeTool("inner_stepper", {});
										return { output: [{ type: "text", text: `${r1.isError}:${r2.isError}` }] };
									},
								}),
								defineTool({
									name: "inner_stepper",
									description: "uses stepCtx.step directly",
									managesOwnSteps: true,
									callers: ["tool"],
									parameters: Type.Object({}),
									async execute(_a, api) {
										const out = await api.stepCtx.step(asStepKey("work"), "safe", async () => "worked", {
											kind: "custom",
										});
										return { output: [{ type: "text", text: out.status }] };
									},
								}),
								defineTool({
									name: "park_ag3",
									description: "parks once",
									parameters: Type.Object({}),
									async execute(_a, _api, call) {
										if (!call.checkpoint) {
											parkedOnce = true;
											return { park: { kind: "sleep", signals: ["go_ag3"], checkpoint: { p: 1 } } };
										}
										return { output: [{ type: "text", text: "resumed" }] };
									},
								}),
							],
							toolHooks: [
								{
									afterTool(_c, r) {
										return r;
									},
								},
							],
						}),
					],
				});
			};
			const m1 = setupModels();
			const mem1 = new MemoryJournalBackend({}, shared);
			const evu1 = await buildEvu(mem1, m1.models, m1.modelRef);
			const c1 = await evu1.createConversation();
			m1.faux.setResponses([
				fauxAssistantMessage([fauxToolCall("outer_normal", {}, { id: "o1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxToolCall("park_ag3", {}, { id: "p1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("never"),
			]);
			const sub = await evu1.submit(c1, "go");
			while (!parkedOnce) await new Promise((res) => setTimeout(res, 10));
			await new Promise((res) => setTimeout(res, 20));
			await evu1.close();

			const m2 = setupModels();
			const mem2 = new MemoryJournalBackend({}, shared);
			const evu2 = await buildEvu(mem2, m2.models, m2.modelRef);
			m2.faux.setResponses([fauxAssistantMessage("replayed-ag3")]);
			await evu2.engine.execution.signal(sub.runId!, "go_ag3", asRequestId("sig-ag3"), { ok: true });
			expect((await evu2.engine.execution.waitForRun(sub.runId!)).status).toBe("completed");
			const trText = JSON.stringify((await evu2.view(c1)).messages.find((m) => m.role === "toolResult"));
			expect(trText).toContain("undefined:undefined");
			await evu2.close();
		}

		// R8-AG-4: cooperative aborts during execute (without afterTool) and mid-afterTool abort cancel cleanly & fire cancel()
		{
			const { models, faux, modelRef } = setupModels();
			let ownCancel = 0;
			let safeCancel = 0;
			let afterHook2Ran = 0;
			let activeAc!: AbortController;

			// Part A: WITHOUT afterTool hooks
			const evuNoAfter = await createEvu({
				models,
				model: modelRef,
				extensions: [
					defineExtension({
						name: "r8-ag4-no-after",
						tools: [
							defineTool({
								name: "driver_coop",
								description: "drives cooperative abort calls",
								managesOwnSteps: true,
								parameters: Type.Object({}),
								async execute(_a, api) {
									activeAc = new AbortController();
									const rOwn = await api.executeTool("coop_own", {}, { signal: activeAc.signal });
									activeAc = new AbortController();
									const rSafe = await api.executeTool("coop_safe", {}, { signal: activeAc.signal });
									return { output: [{ type: "text", text: JSON.stringify([rOwn.isError, rSafe.isError]) }] };
								},
							}),
							defineTool({
								name: "coop_own",
								description: "own",
								managesOwnSteps: true,
								parameters: Type.Object({}),
								async execute() {
									activeAc.abort(new Error("coop-own"));
									return { output: [{ type: "text", text: "SHOULD_NOT_WIN" }] };
								},
								async cancel() {
									ownCancel++;
								},
							}),
							defineTool({
								name: "coop_safe",
								description: "safe",
								parameters: Type.Object({}),
								async execute() {
									activeAc.abort(new Error("coop-safe"));
									return { output: [{ type: "text", text: "SHOULD_NOT_WIN" }] };
								},
								async cancel() {
									safeCancel++;
								},
							}),
						],
					}),
				],
			});
			try {
				const c = await evuNoAfter.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("driver_coop", {}, { id: "dc1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("coop-done"),
				]);
				const out = await evuNoAfter.prompt(c, "go");
				expect(out.text).toBe("coop-done");
				expect(ownCancel).toBe(1);
				expect(safeCancel).toBe(1);
				expect(JSON.stringify(out.view.messages)).toContain("[true,true]");
			} finally {
				await evuNoAfter.close();
			}

			// Part B: WITH two afterTool hooks where hook 1 cooperatively aborts signal
			const mAfter = setupModels();
			const evuAfter = await createEvu({
				models: mAfter.models,
				model: mAfter.modelRef,
				extensions: [
					defineExtension({
						name: "r8-ag4-after",
						tools: [
							defineTool({
								name: "driver_after",
								description: "drives afterTool cooperative abort",
								managesOwnSteps: true,
								parameters: Type.Object({}),
								async execute(_a, api) {
									activeAc = new AbortController();
									const r = await api.executeTool("target_after", {}, { signal: activeAc.signal });
									activeAc = new AbortController();
									const rOnce = await api.executeTool("coop_once_after", {}, { signal: activeAc.signal });
									return {
										output: [{ type: "text", text: JSON.stringify([r.diagnostics, rOnce.diagnostics]) }],
									};
								},
							}),
							defineTool({
								name: "target_after",
								description: "target",
								parameters: Type.Object({}),
								async execute() {
									return { output: [{ type: "text", text: "ok" }] };
								},
							}),
							defineTool({
								name: "coop_once_after",
								description: "once tool cooperatively aborting caller before afterTool",
								replay: "once",
								parameters: Type.Object({}),
								async execute() {
									activeAc.abort(new Error("once-pre-after"));
									return { output: [{ type: "text", text: "once-ok" }] };
								},
							}),
						],
						toolHooks: [
							{
								afterTool(call, result) {
									if (call.name === "target_after") {
										activeAc.abort(new Error("after1-abort"));
									}
									return result;
								},
							},
							{
								afterTool(call, result) {
									if (call.name === "target_after") afterHook2Ran++;
									return result;
								},
							},
						],
					}),
				],
			});
			try {
				const c = await evuAfter.createConversation();
				mAfter.faux.setResponses([
					fauxAssistantMessage([fauxToolCall("driver_after", {}, { id: "da1" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("after-done"),
				]);
				const out = await evuAfter.prompt(c, "go");
				expect(out.text).toBe("after-done");
				expect(afterHook2Ran).toBe(0);
				expect(JSON.stringify(out.view.messages)).toContain("tool_cancelled");
			} finally {
				await evuAfter.close();
			}
		}

		// R8-AG-5: executeSingleTool validates & prepares beforeTool dec.args immediately before hook 2 runs
		{
			const { models, faux, modelRef } = setupModels();
			const hook2Seen: unknown[] = [];
			const evu = await createEvu({
				models,
				model: modelRef,
				extensions: [
					defineExtension({
						name: "r8-ag5-args",
						tools: [
							defineTool({
								name: "num_tool",
								description: "expects number n",
								parameters: Type.Object({ n: Type.Number() }),
								async execute({ n }) {
									return { output: [{ type: "text", text: String(n) }] };
								},
							}),
						],
						toolHooks: [
							{
								beforeTool(call) {
									if (call.arguments.n === 1) {
										return { decision: "allow", args: { n: "NOT_A_NUMBER" } };
									}
									return { decision: "allow", args: { n: 42 } };
								},
							},
							{
								beforeTool(call) {
									hook2Seen.push(call.arguments);
									return undefined;
								},
							},
						],
					}),
				],
			});
			try {
				const c = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("num_tool", { n: 1 }, { id: "n-bad" })], { stopReason: "toolUse" }),
					fauxAssistantMessage([fauxToolCall("num_tool", { n: 2 }, { id: "n-ok" })], { stopReason: "toolUse" }),
					fauxAssistantMessage("ag5-done"),
				]);
				const out = await evu.prompt(c, "go");
				expect(out.text).toBe("ag5-done");
				expect(hook2Seen).toEqual([{ n: 42 }]);
				const trs = out.view.messages.filter((m) => m.role === "toolResult");
				expect(JSON.stringify(trs[0])).toContain("invalid_arguments");
				expect(JSON.stringify(trs[0])).not.toContain("tool_denied");
				expect(JSON.stringify(trs[1])).toContain("42");
			} finally {
				await evu.close();
			}
		}
	});
});
