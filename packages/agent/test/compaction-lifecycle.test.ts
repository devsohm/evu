import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@evu/ai";
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@evu/codemode";
import type { JsonValue } from "@evu/core/json";
import {
	MemoryJournalBackend,
	PreconditionFailedError,
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEngine,
	memoryEngine,
	type EvuEngine,
} from "@evu/engine";
import {
	COMPACTION_HANDLER,
	COMPACTION_STATE_NAMESPACE,
	COMPACTION_USAGE_SNAPSHOT_KIND,
	CompactionEntry,
	buildPlacementEffects,
	createEvu,
	createCompactionHandler,
	createRegistry,
	createUserEvent,
	defineExtension,
	resolveCompactionPolicy,
	selectCompactionCut,
	submitToStream,
	type ContextView,
	type ToolApi,
	updateSubmissionState,
} from "../src/index.ts";
import { createCodemodeExtension, createCodemodeTool } from "../src/integrations/codemode.ts";
import { estimateViewContextTokens } from "../src/turn/compaction.ts";
import { setupModels, makeFakeStepCtx } from "./helpers/fakes.ts";

describe("@evu/agent compaction policy, cuts, stale-commit guards, and token estimates", () => {
	it.each([false, true])(
		"keeps the winning compaction when its receipt arrives at commit (durable=%s)",
		async (durable) => {
			const { models, faux, modelRef } = setupModels();
			faux.setResponses([fauxAssistantMessage("old summary"), fauxAssistantMessage("winning summary")]);
			const evu = await createEvu({
				models,
				model: modelRef,
				durable,
				config: { compaction: { keepRecentTokens: 10 } },
			});
			try {
				const streamId = await evu.createConversation();
				await evu.events.append(streamId, [createUserEvent("earlier ".repeat(40), 1), createUserEvent("recent", 2)]);
				const getRecord = evu.events.getRecord.bind(evu.events);
				let competed = false;
				evu.events.getRecord = async (namespace, key) => {
					if (!competed && namespace === COMPACTION_STATE_NAMESPACE && key === streamId) {
						competed = true;
						const winning = await evu.compact(streamId, { background: true });
						await expect(winning.join(AbortSignal.timeout(1_000))).resolves.toMatchObject({
							status: "completed",
							value: { compacted: true, summary: "winning summary" },
						});
					}
					return getRecord(namespace, key);
				};
				const old = await evu.compact(streamId, { background: true });
				await expect(old.join(AbortSignal.timeout(1_500))).resolves.toEqual({
					status: "completed",
					value: { compacted: false },
				});
				expect(competed).toBe(true);
				const summaries = (await evu.events.read(streamId)).filter(CompactionEntry.is).map(CompactionEntry.decode);
				expect(summaries.map(({ data }) => data.summary)).toEqual(["winning summary"]);
				expect(await evu.events.getRecord(COMPACTION_STATE_NAMESPACE, streamId)).toMatchObject({ version: 1 });
				expect(await evu.events.getSnapshot(streamId, COMPACTION_USAGE_SNAPSHOT_KIND)).toMatchObject({
					seq: 3,
					value: { requests: 1 },
				});
			} finally {
				await evu.close();
			}
		},
	);

	it("clamps policy values, avoids cutting inside toolResult, and serializes rich message blocks", async () => {
		const { models, faux, modelRef } = setupModels(500);
		const model = models.getModel("faux", "faux-1")!;
		const policy = resolveCompactionPolicy(model, {
			reserveTokens: 0,
			keepRecentTokens: 1000,
			backgroundThresholdRatio: 0.95,
			blockingThresholdRatio: 0.8,
		});
		expect(policy.reserveTokens).toBe(1);
		expect(policy.keepRecentTokens).toBe(250);
		expect(policy.backgroundThresholdRatio).toBe(0.8);
		expect(policy.blockingThresholdRatio).toBe(0.8);

		const badRatios = resolveCompactionPolicy(undefined, {
			backgroundThresholdRatio: -1,
			blockingThresholdRatio: Number.NaN,
		});
		expect(badRatios.blockingThresholdRatio).toBe(0.9);
		expect(badRatios.backgroundThresholdRatio).toBe(0.78);

		expect(selectCompactionCut({ entries: [], contributions: [], messages: [] }, 10)).toBeUndefined();
		// ToolResult entry shifts cut backward; if cut reaches 0 returns undefined
		const s = asStreamId("c-cut");
		const viewToolOnly = {
			entries: [
				{ streamId: s, seq: 1, type: "a", schemaVersion: 1, payload: {}, committedAt: 1 },
				{ streamId: s, seq: 2, type: "b", schemaVersion: 1, payload: {}, committedAt: 2 },
			],
			contributions: [
				[
					{
						role: "assistant" as const,
						content: [fauxToolCall("t", {}, { id: "c1" })],
						stopReason: "toolUse" as const,
						api: "faux" as const,
						provider: "faux",
						model: "faux-1",
						usage: {
							input: 0,
							output: 0,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 0,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						timestamp: 1,
					},
				],
				[
					{
						role: "toolResult" as const,
						toolCallId: "c1",
						toolName: "t",
						content: [{ type: "text" as const, text: "r".repeat(200) }],
						isError: true,
						timestamp: 2,
					},
				],
			],
			messages: [],
		};
		expect(selectCompactionCut(viewToolOnly, 10)).toBeUndefined();

		// Full summarization with rich messages (image user, thinking + toolCall assistant, image + error toolResult, instructions, retryable error)
		faux.setResponses([
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "rate_limit_exceeded 429" }),
			fauxAssistantMessage("## Goal\nRich summary with all message types."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { retryBaseMs: 1, thinkingLevel: "low", compaction: { keepRecentTokens: 10 } },
		});
		try {
			const conv = await evu.createConversation();
			await evu.events.append(conv, [
				{
					type: "ark.system",
					schemaVersion: 1,
					payload: { data: {}, model: [{ role: "system", content: "sys", timestamp: 1 }] },
				},
				createUserEvent(
					[
						{ type: "text", text: "look " + "a".repeat(200) },
						{ type: "image", data: "AA==", mimeType: "image/png" },
					],
					2,
				),
				{
					type: "ark.assistant",
					schemaVersion: 1,
					payload: {
						data: { step: 0 },
						model: [
							fauxAssistantMessage(
								[
									{ type: "thinking", thinking: "secret thought" },
									fauxToolCall("scan", { p: 1 }, { id: "tc1" }),
									{ type: "text", text: "calling scan" },
								],
								{ stopReason: "toolUse" },
							),
						],
					} as unknown as JsonValue,
				},
				{
					type: "ark.tool_result",
					schemaVersion: 1,
					payload: {
						data: { callId: "tc1", toolName: "scan", isError: true },
						model: [
							{
								role: "toolResult",
								toolCallId: "tc1",
								toolName: "scan",
								content: [
									{ type: "text", text: "err" },
									{ type: "image", data: "AA==", mimeType: "image/jpeg" },
								],
								isError: true,
								timestamp: 3,
							},
						],
					},
				},
				createUserEvent("latest question " + "b".repeat(100), 4),
			]);
			const job = await evu.compact(conv, { instructions: "preserve error codes" });
			const out = await job.join();
			expect(out.status).toBe("completed");
			if (out.status === "completed") {
				expect((out.value as { compacted: boolean }).compacted).toBe(true);
			}
		} finally {
			await evu.close();
		}
	});

	it("rejects truncated/empty summaries, missing model, honors later-hook decline, and skips stale concurrent compaction", async () => {
		const { models, faux, modelRef } = setupModels(4000);
		// Test 1: length-truncated summary fails instead of corrupting history
		faux.setResponses([
			fauxAssistantMessage("partial...", { stopReason: "length" }),
			fauxAssistantMessage("   "),
			fauxAssistantMessage("", { stopReason: "error", errorMessage: "invalid_api_key" }),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { maxRetries: 1, compaction: { keepRecentTokens: 10 } },
		});
		try {
			const conv = await evu.createConversation();
			await evu.events.append(conv, [
				createUserEvent("first " + "x".repeat(200), 1),
				createUserEvent("second " + "y".repeat(200), 2),
			]);
			const oLen = await (await evu.compact(conv)).join();
			expect(oLen.status).toBe("failed");
			const oEmpty = await (await evu.compact(conv)).join();
			expect(oEmpty.status).toBe("failed");
			const oErr = await (await evu.compact(conv)).join();
			expect(oErr.status).toBe("failed");

			// beforeCompact: first returns summary, second returns decline -> decline wins! Also exercise hookApi.appendEvents & spawnChild
			evu.engine.execution.registerHandler({
				name: "noop.child",
				version: 1,
				async run() {
					return "ok";
				},
			});
			// First hook returning a decision wins (decline first short-circuits later summary hook)
			let secondHookCalled = false;
			evu.registerExtension(
				defineExtension({
					name: "comp-hooks",
					compactionHooks: [
						{
							async beforeCompact(_input, api) {
								await api.getAgentConfig();
								await api.appendEvents([createUserEvent("hook note", 5, { displayOnly: true })]);
								const c = await api.spawnChild("noop.child", {});
								await c.join();
								return { kind: "decline" };
							},
						},
						{
							beforeCompact() {
								secondHookCalled = true;
								return { kind: "summary", summary: "s2" };
							},
						},
					],
				}),
			);
			const oDec = await (await evu.compact(conv)).join();
			expect(oDec.status).toBe("completed");
			if (oDec.status === "completed") {
				expect((oDec.value as { declined?: boolean }).declined).toBe(true);
			}
			expect(secondHookCalled).toBe(false);
			evu.unregisterExtension("comp-hooks");

			// Stale compaction guard: another compaction commits while beforeCompact is running
			evu.registerExtension(
				defineExtension({
					name: "stale-guard",
					compactionHooks: [
						{
							async beforeCompact(input, api) {
								await api.appendEvents([
									{
										type: "ark.compaction",
										schemaVersion: 1,
										payload: {
											data: { reason: "manual", summary: "winner", firstKeptSeq: input.firstKeptSeq + 1 },
											model: [{ role: "user", content: "winner", timestamp: 9 }],
											headSeq: input.firstKeptSeq + 1,
										},
									},
								]);
								return { kind: "summary", summary: "stale summary" };
							},
						},
					],
				}),
			);
			const oStale = await (await evu.compact(conv)).join();
			expect(oStale.status).toBe("completed");
			if (oStale.status === "completed") {
				expect((oStale.value as { compacted: boolean }).compacted).toBe(false);
			}
			evu.unregisterExtension("stale-guard");

			// Too few entries returns compacted: false
			const smallConv = await evu.createConversation();
			const oSmall = await (await evu.compact(smallConv)).join();
			expect(oSmall).toEqual({ status: "completed", value: { compacted: false } });
		} finally {
			await evu.close();
		}

		// Missing model fails compaction
		const engine = await memoryEngine();
		try {
			const reg = createRegistry();
			engine.execution.registerHandler(
				createCompactionHandler({
					engine,
					models,
					registry: reg,
					defaultConfig: { compaction: { keepRecentTokens: 10 } },
					now: () => 1,
				}),
			);
			const s = asStreamId("no-model-c");
			await engine.events.createStream(s);
			await engine.events.append(s, [createUserEvent("a".repeat(200), 1), createUserEvent("b".repeat(200), 2)]);
			const r = await engine.execution.startRun({
				streamId: s,
				runId: asRunId("c-nomodel"),
				requestId: asRequestId("c-nomodel"),
				handler: COMPACTION_HANDLER,
				input: { streamId: s, reason: "manual" },
				pinned: {},
				startSeq: 2,
			});
			const out = await engine.execution.waitForRun(r.runId);
			expect(out.status).toBe("failed");
		} finally {
			await engine.close();
		}
	});

	it("covers remaining submissions and compaction branches", async () => {
		const engine = await memoryEngine();
		const conv = asStreamId("sub-100");
		await engine.events.createStream(conv);
		try {
			// updateSubmissionState on terminal record with new metadata fields (inboxId, runId, placedSeq)
			await engine.events.compareAndSetRecord("ark.submissions", "sub-term", null, {
				id: "sub-term",
				streamId: conv,
				requestId: "r-t",
				kind: "input",
				state: "done",
				onAbort: "withdraw",
				afterFailedRun: "keep",
				createdAt: 1,
				updatedAt: 1,
			});
			const u1 = await updateSubmissionState(engine, "sub-term", { inboxId: asInboxId("ib1"), updatedAt: 2 });
			expect(u1?.inboxId).toBe("ib1");
			const u2 = await updateSubmissionState(engine, "sub-term", { runId: asRunId("r1"), updatedAt: 3 });
			expect(u2?.runId).toBe("r1");
			const u3 = await updateSubmissionState(engine, "sub-term", { placedSeq: 5, updatedAt: 4 });
			expect(u3?.placedSeq).toBe(5);

			// buildPlacementEffects: empty items, missing submissionId, write with undefined content, notify without submissionId
			expect((await buildPlacementEffects(engine, conv, [], asRunId("r"), 1)).effects).toEqual([]);
			const writeNoSub = await buildPlacementEffects(
				engine,
				conv,
				[
					{
						id: asInboxId("ib-w"),
						targetKind: "stream",
						targetId: conv,
						kind: "write",
						mode: "steer",
						requestId: asRequestId("rw"),
						payload: {},
						policy: { notify: { runId: asRunId("r"), name: "n" } },
						state: "pending",
						ordinal: 1,
					},
				],
				asRunId("r"),
				1,
			);
			expect(writeNoSub.hasModelContent).toBe(false);

			// submitToStream: write with undefined content, non-Error throw from submit, request_id_conflict, external-dedup canonical ID
			const wUndef = await submitToStream(engine, conv, undefined, { kind: "write", metadata: { m: 1 } }, () => 1);
			expect((await wUndef.status())?.state).toBe("done");

			const strThrowEng: EvuEngine = {
				...engine,
				execution: {
					...engine.execution,
					submit: async () => {
						throw "string_err";
					},
				},
			};
			await expect(submitToStream(strThrowEng, conv, "x", { metadata: { a: 1 } }, () => 1)).rejects.toBe("string_err");

			// request_id_conflict does not release claim
			const conflictEng: EvuEngine = {
				...engine,
				execution: {
					...engine.execution,
					submit: async () => ({ status: "rejected", reason: "request_id_conflict" }),
				},
			};
			await expect(submitToStream(conflictEng, conv, "x", { requestId: "c-req" }, () => 1)).rejects.toThrow(
				"request_id_conflict",
			);

			// External engine deduplication returning an inboxId whose payload has a different submissionId
			engine.execution.registerHandler({
				name: "ark.agent_turn",
				version: 1,
				async run(ctx) {
					await ctx.waitForSignal(asStepKey("hold"), "go");
					return { steps: 0 };
				},
			});
			const rawAdmit = await engine.execution.submit({
				streamId: conv,
				requestId: asRequestId("ext-canon"),
				kind: "input",
				payload: { submissionId: "canonical-sub-id", content: "hi" },
				startHandler: { handler: "ark.agent_turn", input: { streamId: conv }, pinned: {}, startSeq: 0 },
			});
			expect(rawAdmit.status).toBe("admitted");
			const dedupEng: EvuEngine = {
				...engine,
				execution: {
					...engine.execution,
					submit: async () => ({
						status: "admitted",
						inboxId: rawAdmit.status === "admitted" ? rawAdmit.inboxId : asInboxId("x"),
						runId: rawAdmit.status === "admitted" ? rawAdmit.runId : undefined,
						deduplicated: true,
					}),
				},
			};
			const canonHandle = await submitToStream(dedupEng, conv, "hi", { requestId: "ext-canon" }, () => 1);
			expect(canonHandle.id).toBe("canonical-sub-id");
			// wait() on non-existent submission throws "not found"
			await expect(canonHandle.wait()).rejects.toThrow("not found");
			// abort() on non-existent submission returns "settled"
			expect(await canonHandle.abort()).toBe("settled");

			// Cancel hold run
			if (rawAdmit.status === "admitted" && rawAdmit.runId) {
				await engine.execution.cancel(rawAdmit.runId, "run_cancelled");
			}

			// wait() when inbox item is STILL pending (onAbort: "keep") -> enters sleepAbortable and aborts with undefined reason
			const keepSub = await submitToStream(engine, conv, "keep-me", { whenIdle: "start", onAbort: "keep" }, () => 1);
			if (keepSub.runId) await engine.execution.cancel(keepSub.runId, "run_cancelled");
			const acNoReason = new AbortController();
			setTimeout(() => acNoReason.abort(undefined), 15);
			// Make signal.reason undefined explicitly
			Object.defineProperty(acNoReason.signal, "reason", { get: () => undefined });
			await expect(keepSub.wait(acNoReason.signal)).rejects.toThrow("Aborted");
			await expect(keepSub.wait(acNoReason.signal)).rejects.toThrow("Aborted");

			await engine.events.compareAndSetRecord("ark.submissions", "sub-cas-placed", null, {
				id: "sub-cas-placed",
				streamId: conv,
				requestId: "rp",
				kind: "input",
				state: "queued",
				onAbort: "withdraw",
				afterFailedRun: "keep",
				createdAt: 1,
				updatedAt: 1,
			});
			let reads = 0;
			const casRaceSubId = `sub:${JSON.stringify([conv, "req-cas-p"])}`;
			const casRaceEng: EvuEngine = {
				...engine,
				events: {
					...engine.events,
					getRecord: (async (ns: string, k: string) => {
						if (ns === "ark.submissions" && k === casRaceSubId) {
							reads++;
							return {
								namespace: ns,
								key: k,
								version: 1,
								updatedAt: 1,
								value: {
									id: k,
									streamId: conv,
									requestId: "req-cas-p",
									kind: "input",
									state: reads > 9 ? "placed" : "queued",
									onAbort: "withdraw",
									afterFailedRun: "keep",
									createdAt: 1,
									updatedAt: 1,
								},
							};
						}
						return engine.events.getRecord(ns, k);
					}) as EvuEngine["events"]["getRecord"],
					compareAndSetRecord: async () => ({ ok: false, currentVersion: 99 }),
				},
			};
			const hRaceP = await submitToStream(casRaceEng, conv, "x", { requestId: "req-cas-p" }, () => 1);
			expect(await hRaceP.abort()).toBe("already_placed");

			reads = -100;
			await expect(hRaceP.abort()).rejects.toThrow(/concurrent contention; retry abort\(\)/);

			// continue() rejects while busy, then succeeds once idle when last message has stopReason: "toolUse"
			await engine.events.append(conv, [
				{
					type: "ark.assistant",
					schemaVersion: 1,
					payload: {
						data: { step: 0 },
						model: [fauxAssistantMessage([fauxToolCall("t", {}, { id: "c1" })], { stopReason: "toolUse" })],
					} as unknown as JsonValue,
				},
			]);
			await expect(submitToStream(engine, conv, undefined, { kind: "continue" }, () => 1)).rejects.toThrow(/busy/);
			for (const r of await engine.execution.inspect()) {
				if (r.streamId === conv && r.state !== "terminal") {
					await engine.execution.cancel(r.runId, "run_cancelled");
					await engine.execution.waitForRun(r.runId);
				}
			}
			const contOk = await submitToStream(engine, conv, undefined, { kind: "continue" }, () => 1);
			expect(contOk.id).toBeDefined();
			if (contOk.runId) await engine.execution.cancel(contOk.runId, "run_cancelled");
		} finally {
			await engine.close();
		}

		// Compaction edge cases: thinking-only assistant, non-error toolResult, model.maxTokens===0, errorMessage===undefined,
		// empty compactionHook object, hookApi.spawnChild().cancel(), step failures/cancellations, cut <= 0
		const { models, faux, modelRef } = setupModels({ maxTokens: 0 });
		faux.setResponses([
			fauxAssistantMessage("## Goal\nClean summary."),
			fauxAssistantMessage("", { stopReason: "error" }),
		]);
		const evuC = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { maxRetries: 1, compaction: { keepRecentTokens: 10 } },
			extensions: [
				defineExtension({
					name: "comp-edge",
					handlers: [
						{
							name: "cancel.child",
							version: 1,
							async run(ctx) {
								await ctx.waitForSignal(asStepKey("w"), "never");
								return true;
							},
						},
					],
					compactionHooks: [
						{},
						{
							async beforeCompact(_in, api) {
								const c = await api.spawnChild("cancel.child", {});
								await c.cancel("run_cancelled");
								await c.join();
								return undefined;
							},
						},
					],
				}),
			],
		});
		try {
			const c = await evuC.createConversation();
			await evuC.events.append(c, [
				{
					type: "ark.assistant",
					schemaVersion: 1,
					payload: {
						data: { step: 0 },
						model: [fauxAssistantMessage([{ type: "thinking", thinking: "only" }])],
					} as unknown as JsonValue,
				},
				{
					type: "ark.tool_result",
					schemaVersion: 1,
					payload: {
						data: { callId: "x", toolName: "t", isError: false },
						model: [
							{
								role: "toolResult",
								toolCallId: "x",
								toolName: "t",
								content: [{ type: "text", text: "ok " + "a".repeat(200) }],
								isError: false,
								timestamp: 1,
							},
						],
					},
				},
				createUserEvent("latest " + "b".repeat(200), 2),
			]);
			const r1 = await (await evuC.compact(c)).join();
			expect(r1.status).toBe("completed");
			// Second compact hits error with undefined errorMessage -> fallback message
			await evuC.events.append(c, [createUserEvent("more " + "c".repeat(200), 3)]);
			const r2 = await (await evuC.compact(c)).join();
			expect(r2.status).toBe("failed");
		} finally {
			await evuC.close();
		}

		// Compaction step cancelled / failed / cut<=0 / pinnedCut<0 direct handler unit test
		const compHandler = createCompactionHandler({
			engine: await memoryEngine(),
			models,
			registry: createRegistry(),
			defaultConfig: { model: modelRef, compaction: { keepRecentTokens: 10 } },
			now: () => 1,
		});
		const fakeCtx = (outcomes: Record<string, unknown>) =>
			({
				runId: asRunId("r"),
				streamId: asStreamId("s"),
				startSeq: 0,
				pinned: {},
				signal: new AbortController().signal,
				step: async (key: string) => outcomes[key] ?? { status: "completed", value: {} },
			}) as never;
		await expect(
			compHandler.run(fakeCtx({ "compact:select": { status: "cancelled", reason: "x" } }), {
				streamId: asStreamId("s"),
				reason: "manual",
			}),
		).rejects.toThrow("Compaction cancelled");
		expect(
			await compHandler.run(
				fakeCtx({
					"compact:select": { status: "completed", value: { hasCut: true, firstKeptSeq: 99, tailSeq: 100 } },
				}),
				{ streamId: asStreamId("s"), reason: "manual" },
			),
		).toEqual({ compacted: false });
		// hookStep cancelled + summarize step failed + commit with no appendRanges
		const mEng2 = await memoryEngine();
		const s2 = asStreamId("c-direct");
		await mEng2.events.createStream(s2);
		await mEng2.events.append(s2, [createUserEvent("a".repeat(200), 1), createUserEvent("b".repeat(200), 2)]);
		const ch2 = createCompactionHandler({
			engine: mEng2,
			models,
			registry: createRegistry(),
			defaultConfig: { model: modelRef, maxRetries: 1, compaction: { keepRecentTokens: 10 } },
			now: () => 1,
		});
		await expect(
			ch2.run(
				fakeCtx({
					"compact:select": { status: "completed", value: { hasCut: true, firstKeptSeq: 2, tailSeq: 2 } },
					"compact:before": { status: "cancelled", reason: "x" },
				}),
				{ streamId: s2, reason: "manual" },
			),
		).rejects.toThrow("Compaction cancelled");
		await expect(
			ch2.run(
				fakeCtx({
					"compact:select": { status: "completed", value: { hasCut: true, firstKeptSeq: 2, tailSeq: 2 } },
					"compact:before": { status: "completed", value: { kind: "summarize" } },
					"compact:summarize:1": { status: "failed", error: { name: "E", message: "boom" } },
				}),
				{ streamId: s2, reason: "manual" },
			),
		).rejects.toThrow("Compaction summarization failed");
		expect(
			await ch2.run(
				fakeCtx({
					"compact:select": { status: "completed", value: { hasCut: true, firstKeptSeq: 2, tailSeq: 2 } },
					"compact:before": { status: "completed", value: { kind: "summary", summary: "ok" } },
					"compact:commit": { status: "completed", value: { skipped: false } },
				}),
				{ streamId: s2, reason: "manual" },
			),
		).toEqual({ compacted: true, summary: "ok", firstKeptSeq: 2 });
		await mEng2.close();
	});

	it("covers estimateViewContextTokens zero-usage fallback, compaction PreconditionFailedError catch/rethrow, and codemode remaining deadline timeout", async () => {
		const { models, faux, modelRef } = setupModels(2000);
		const zeroUsageMsg: AssistantMessage = {
			...fauxAssistantMessage("zero"),
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const viewZero: ContextView = {
			entries: [
				{
					streamId: asStreamId("s"),
					seq: 1,
					type: "ark.assistant",
					schemaVersion: 1,
					payload: {},
					committedAt: 1,
				},
			],
			contributions: [[zeroUsageMsg]],
			messages: [zeroUsageMsg],
		};
		expect(estimateViewContextTokens(viewZero)).toBeGreaterThan(0);

		const eng = await createEngine(new MemoryJournalBackend());
		try {
			const s = asStreamId("cmp-precond");
			await eng.events.createStream(s);
			await eng.events.append(s, [
				createUserEvent("u1 ".repeat(30), 1),
				createUserEvent("u2 ".repeat(30), 2),
				createUserEvent("u3 ".repeat(30), 3),
			]);
			faux.setResponses([fauxAssistantMessage("summary 1"), fauxAssistantMessage("summary 2")]);
			const handler = createCompactionHandler({
				engine: eng,
				models,
				registry: createRegistry(),
				defaultConfig: { model: modelRef, compaction: { enabled: true, keepRecentTokens: 10 } },
				now: () => 10,
			});
			const resPrecond = await handler.run(
				makeFakeStepCtx({
					step: async (key) => {
						if (key === "compact:commit") throw new PreconditionFailedError("cas_race");
						return undefined;
					},
				}),
				{ streamId: s, reason: "manual" },
			);
			expect(resPrecond).toEqual({ compacted: false });

			await expect(
				handler.run(
					makeFakeStepCtx({
						step: async (key) => {
							if (key === "compact:commit") throw new Error("unexpected_commit_boom");
							return undefined;
						},
					}),
					{ streamId: s, reason: "manual" },
				),
			).rejects.toThrow("unexpected_commit_boom");

			const sandbox = new InlineCodemodeSandbox({ wasm: await loadQuickJSWasm() });
			const cmTool = createCodemodeTool({ sandbox, timeoutMs: 500 });
			const fakeApi: ToolApi = {
				streamId: s,
				runId: asRunId("r-cm"),
				models,
				registry: createRegistry().reader(),
				events: eng.events,
				stepCtx: makeFakeStepCtx(),
				getAgentConfig: async () => ({ model: modelRef }),
				emitOutput() {},
				emitDetails() {},
				async executeTool() {
					return {};
				},
				async spawnChild() {
					throw new Error("unused");
				},
				async waitChildren() {
					return { status: "settled", ended: [] };
				},
				readSnapshot: async () => undefined,
				putSnapshot: async () => {},
				getRecord: async () => undefined,
				compareAndSetRecord: async () => ({ ok: true, version: 1 }),
				conversation: () => {
					throw new Error("unused");
				},
				retainedOutput: () => ({
					text: "",
					truncated: false,
					totalBytes: 0,
					keptBytes: 0,
					droppedBytes: 0,
					totalLines: 0,
					keptLines: 0,
					droppedLines: 0,
					mode: "tail",
					maxBytes: 0,
					maxLines: 0,
				}),
				diagnostic: () => {},
			};
			const timedOutNoClock = await cmTool.execute(
				{ code: "return 1;", timeoutMs: 100 },
				fakeApi,
				{ callId: "cm-dead", name: "codemode", arguments: {}, caller: "model", resumeCount: 0 },
				new AbortController().signal,
			);
			expect(timedOutNoClock.isError).toBe(true);
			expect(timedOutNoClock.diagnostics?.[0]?.code).toBe("script_timeout");

			const evu = await createEvu({
				models,
				model: modelRef,
				durable: true,
				extensions: [
					createCodemodeExtension({
						sandbox,
						models: { allowedModels: [{ provider: "faux", modelId: "faux-2" }] },
					}),
				],
			});
			try {
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: 'return await completeModel({ prompt: "hi" });' }, { id: "cm-allow" })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("done"),
				]);
				const c = await evu.createConversation();
				const r = await evu.prompt(c, "check default allowedModels");
				expect(r.text).toBe("done");
				const tr = r.view.messages.find((m) => m.role === "toolResult");
				expect(tr && tr.role === "toolResult" && tr.isError).toBe(true);
			} finally {
				await evu.close();
			}

			const evuNoModels = await createEvu({
				models,
				model: modelRef,
				durable: true,
				extensions: [
					createCodemodeExtension({
						sandbox,
						globals: { customPing: (x) => `pong:${String(x)}` },
					}),
				],
			});
			try {
				faux.setResponses([
					fauxAssistantMessage(
						[fauxToolCall("codemode", { code: 'return await customPing("ok");' }, { id: "cm-custom-no-models" })],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("done-custom"),
				]);
				const c = await evuNoModels.createConversation();
				const r = await evuNoModels.prompt(c, "call custom global without models");
				expect(r.text).toBe("done-custom");
				const tr = r.view.messages.find((m) => m.role === "toolResult");
				expect(tr && tr.role === "toolResult" && !tr.isError).toBe(true);
				expect(JSON.stringify(tr)).toContain("pong:ok");
			} finally {
				await evuNoModels.close();
			}
		} finally {
			await eng.close();
		}
	});
});
