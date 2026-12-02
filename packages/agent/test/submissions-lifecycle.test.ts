import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import {
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	memoryEngine,
	PreconditionFailedError,
	type EvuEngine,
	type StepContext,
} from "@evu/engine";
import { InMemoryTelemetryContext } from "@evu/telemetry";
import { createAssistantEvent, createToolResultEvent } from "../src/history/entries.ts";
import {
	SUBMISSIONS_NAMESPACE,
	SubmissionRejectedError,
	buildPlacementEffects,
	createEvu,
	createCompactionHandler,
	createRegistry,
	createUserEvent,
	readSubmissionRecord,
	resolveCompactionPolicy,
	selectCompactionCut,
	submitToStream,
	updateSubmissionState,
} from "../src/index.ts";
import { claimSubmissionForPlacement } from "../src/turn/submissions.ts";
import { setupModels, setupFaux } from "./helpers/fakes.ts";

describe("@evu/agent submission lifecycle, CAS races, deduplication, and abort", () => {
	it("covers requestId claim dedup, stale_head on write, notify, rejections, abort CAS, and wait edge cases", async () => {
		const { models, faux, modelRef } = setupModels();
		let releaseModel!: () => void;
		const holdModel = new Promise<void>((r) => {
			releaseModel = r;
		});
		const modelStarted = Promise.withResolvers<void>();
		faux.setResponses([
			async () => {
				modelStarted.resolve();
				await holdModel;
				return fauxAssistantMessage("done 1");
			},
			fauxAssistantMessage("done 2"),
		]);

		const evu = await createEvu({ models, model: modelRef, durable: true });
		try {
			const conv = await evu.createConversation();
			await expect(evu.submit(asStreamId("missing"), "hi")).rejects.toThrow("does not exist");
			await expect(readSubmissionRecord(evu.engine, "nope")).resolves.toBeUndefined();
			await expect(updateSubmissionState(evu.engine, "nope", { updatedAt: 1 })).resolves.toBeUndefined();

			// Write with notify signal and concurrent duplicate requestId
			evu.engine.execution.registerHandler({
				name: "waiter",
				version: 1,
				async run(ctx) {
					return await ctx.waitForSignal(asStepKey("sig"), "noted");
				},
			});
			const waiter = await evu.engine.execution.startRun({
				streamId: conv,
				runId: asRunId("waiter-1"),
				requestId: asRequestId("waiter-req-1"),
				handler: "waiter",
				input: {},
				pinned: {},
				startSeq: 0,
				isBackground: true,
			});
			await new Promise((r) => setTimeout(r, 20));
			const [w1, w2] = await Promise.all([
				evu.submit(conv, "banner", {
					kind: "write",
					requestId: "write-dedup",
					notify: { runId: waiter.runId, name: "noted" },
				}),
				evu.submit(conv, "banner", { kind: "write", requestId: "write-dedup" }),
			]);
			expect(w1.deduplicated !== w2.deduplicated).toBe(true);
			const waiterOut = await evu.engine.execution.waitForRun(waiter.runId);
			expect(waiterOut.status).toBe("completed");

			// Write with expectedHeadSeq race throwing ExpectedHeadMismatchError -> stale_head + claim released
			const origAppend = evu.engine.events.append.bind(evu.engine.events);
			let raceOnce = true;
			evu.engine.events.append = async (sid, drafts, opts) => {
				if (raceOnce) {
					raceOnce = false;
					await origAppend(sid, [createUserEvent("racer", 1, { displayOnly: true })]);
				}
				return origAppend(sid, drafts, opts);
			};
			const headNow = (await evu.view(conv)).atSeq;
			await expect(
				evu.submit(conv, "raced-write", { kind: "write", requestId: "write-race", expectedHeadSeq: headNow }),
			).rejects.toThrow(SubmissionRejectedError);
			evu.engine.events.append = origAppend;
			// Claim was released, so retrying with same requestId succeeds
			const retriedWrite = await evu.submit(conv, "raced-write", { kind: "write", requestId: "write-race" });
			expect(retriedWrite.deduplicated).toBe(false);

			// whenIdle: "reject" rejects on idle stream
			await expect(evu.submit(conv, "idle-rej", { whenIdle: "reject" })).rejects.toThrow(SubmissionRejectedError);

			// Start an active turn
			const s1 = await evu.submit(conv, "first");
			await modelStarted.promise;

			// whenBusy: "reject" rejects while busy
			await expect(evu.submit(conv, "busy-rej", { whenBusy: "reject" })).rejects.toThrow(SubmissionRejectedError);

			// Queue a followUp and abort it BEFORE placement
			const s2 = await evu.submit(conv, "abort-me", { whenBusy: "followUp" });
			expect(await s2.abort()).toBe("aborted");
			expect(await s2.abort()).toBe("settled");

			// Placed submission cannot be aborted
			expect(await s1.abort()).toBe("already_placed");

			// Queue another followUp and wait with abort signal
			const s3 = await evu.submit(conv, "follow-wait", {
				whenBusy: "followUp",
				notify: { runId: waiter.runId, name: "placed_sig" },
			});
			const ac = new AbortController();
			setTimeout(() => ac.abort(new Error("user_wait_abort")), 15);
			await expect(s3.wait(ac.signal)).rejects.toThrow("user_wait_abort");

			// Already aborted signal fails immediately
			await expect(s3.wait(ac.signal)).rejects.toThrow("user_wait_abort");

			releaseModel();
			expect((await s1.wait()).state).toBe("done");
			expect((await s3.wait()).state).toBe("done");

			// Terminal submission cannot be downgraded or have reason overwritten
			const doneBefore = (await s1.status())!;
			const afterUpdate = await updateSubmissionState(evu.engine, s1.id, {
				state: "unanswered",
				reason: "should_not_apply",
				updatedAt: 999999,
			});
			expect(afterUpdate?.state).toBe("done");
			expect(afterUpdate?.reason).toBe(doneBefore.reason);
			const afterMetaOnly = await updateSubmissionState(evu.engine, s1.id, { updatedAt: 999999 });
			expect(afterMetaOnly?.updatedAt).toBe(doneBefore.updatedAt);

			// Invalid non-terminal downgrade (placed -> queued) is ignored
			await evu.engine.events.compareAndSetRecord("ark.submissions", "sub-placed", null, {
				id: "sub-placed",
				streamId: conv,
				requestId: "r-p",
				kind: "input",
				state: "placed",
				onAbort: "withdraw",
				afterFailedRun: "keep",
				createdAt: 1,
				updatedAt: 1,
			});
			const noDowngrade = await updateSubmissionState(evu.engine, "sub-placed", { state: "queued", updatedAt: 2 });
			expect(noDowngrade?.state).toBe("placed");

			// buildPlacementEffects with continue & notify
			const effectsRes = await buildPlacementEffects(
				evu.engine,
				conv,
				[
					{
						id: "ib:1" as never,
						targetKind: "stream",
						targetId: conv,
						kind: "continue",
						mode: "followUp",
						requestId: asRequestId("rc1"),
						payload: { submissionId: "sub-c" },
						policy: { notify: { runId: waiter.runId, name: "ping" } },
						state: "pending",
						ordinal: 1,
					},
				],
				asRunId("r1"),
				10,
			);
			expect(effectsRes.hasModelContent).toBe(true);
			expect(effectsRes.effects.some((e) => e.kind === "signal")).toBe(true);
		} finally {
			await evu.close();
		}
	});

	it("handles submit error rollback, engine-level deduplication, orphaned terminal run wait, and CAS exhaustion", async () => {
		const engine = await memoryEngine();
		const conv = asStreamId("sub-edge");
		await engine.events.createStream(conv);
		try {
			// Engine submit throws -> releases claim and marks submission unanswered
			const throwingEngine: EvuEngine = {
				...engine,
				execution: {
					...engine.execution,
					submit: async () => {
						throw new Error("submit_boom");
					},
				},
			};
			await expect(submitToStream(throwingEngine, conv, "hi", { requestId: "err-req" }, () => 1)).rejects.toThrow(
				"submit_boom",
			);
			// Non-ExpectedHeadMismatchError on write releases claim and rethrows
			const writeThrowEngine: EvuEngine = {
				...engine,
				events: {
					...engine.events,
					append: async () => {
						throw new Error("disk_full");
					},
				},
			};
			await expect(
				submitToStream(writeThrowEngine, conv, "note", { kind: "write", requestId: "w-err" }, () => 1),
			).rejects.toThrow("disk_full");

			// Engine-level deduplication when :req record was absent resolves canonical submissionId
			engine.execution.registerHandler({
				name: "ark.agent_turn",
				version: 1,
				async run(ctx) {
					const items = await engine.execution.listInbox("stream", conv, "pending");
					if (items.length > 0) {
						await ctx.step(asStepKey("withdraw_orphan"), "safe", async () => true, {
							kind: "inbox",
							commit: () => [{ kind: "inbox.withdraw", ids: items.map((i) => i.id), reason: "orphan" }],
						});
					}
					return { steps: 0 };
				},
			});
			const h1 = await submitToStream(engine, conv, "orig", { requestId: "eng-dup" }, () => 1);
			// Delete submission record to simulate crash/external inbox item with same requestId
			const subRec = await engine.events.getRecord("ark.submissions", h1.id);
			if (subRec) await engine.events.compareAndSetRecord("ark.submissions", h1.id, subRec.version, null);
			const h2 = await submitToStream(engine, conv, "orig", { requestId: "eng-dup" }, () => 2);
			expect(h2.deduplicated).toBe(true);
			expect(h2.id).toBe(h1.id);

			// Terminal run where inbox item was withdrawn -> wait() settles as unanswered instead of hanging
			const settled = await h1.wait();
			expect(settled.state).toBe("unanswered");
			expect(settled.reason).toBe("run_ended");

			// CAS always-fail exercises 8-attempt fallback in updateSubmissionState and abort()
			const casFailEngine: EvuEngine = {
				...engine,
				events: {
					...engine.events,
					compareAndSetRecord: async () => ({ ok: false, currentVersion: 99 }),
				},
			};
			await engine.events.compareAndSetRecord("ark.submissions", "sub-cas", null, {
				id: "sub-cas",
				streamId: conv,
				requestId: "r-cas",
				kind: "input",
				state: "queued",
				onAbort: "withdraw",
				afterFailedRun: "keep",
				createdAt: 1,
				updatedAt: 1,
			});
			expect((await updateSubmissionState(casFailEngine, "sub-cas", { state: "placed", updatedAt: 2 }))?.state).toBe(
				"queued",
			);
		} finally {
			await engine.close();
		}
	});

	it("covers compaction and submissions remaining edge branches", async () => {
		const { models, faux, model, modelRef } = setupFaux();

		// 1. resolveCompactionPolicy modelOverrides (provider/id & id) and backgroundTokens
		const p1 = resolveCompactionPolicy(
			model,
			{ backgroundTokens: 500, modelOverrides: { [model.id]: { reserveTokens: 1000 } } },
			{ modelOverrides: { [`${model.provider}/${model.id}`]: { keepRecentTokens: 250 } } },
		);
		expect(p1.reserveTokens).toBe(1000);
		expect(p1.keepRecentTokens).toBe(250);
		expect(p1.backgroundTokens).toBe(500);
		const p2 = resolveCompactionPolicy(model, { backgroundTokens: -1 }, {});
		expect(p2.backgroundTokens).toBeUndefined();

		// 2. selectCompactionCut returns undefined when slice contains ONLY system messages
		const onlySysView = {
			entries: [
				{ seq: 1, type: "ark.system", schemaVersion: 1, payload: {}, timestamp: 1 },
				{ seq: 2, type: "ark.user", schemaVersion: 1, payload: {}, timestamp: 2 },
			],
			contributions: [
				[{ role: "system" as const, content: "s".repeat(200), timestamp: 1 }],
				[{ role: "user" as const, content: "u", timestamp: 2 }],
			],
			messages: [
				{ role: "system" as const, content: "s".repeat(200), timestamp: 1 },
				{ role: "user" as const, content: "u", timestamp: 2 },
			],
		};
		expect(selectCompactionCut(onlySysView as never, 1)).toBeUndefined();

		// 3. compaction handler: resolveEnv, telemetry, streamOptions, >2000 char toolResult truncation,
		// retryEnabled:false, toolCall summary rejection, step failures/cancels, retry sleep, commit CAS PreconditionFailedError & other error
		const eng = await memoryEngine();
		const s = asStreamId("s-comp-edges");
		await eng.events.createStream(s);
		await eng.events.append(s, [
			createUserEvent("u1 ".repeat(100), 1),
			createAssistantEvent(fauxAssistantMessage([fauxToolCall("t", {}, { id: "c1" })], { stopReason: "toolUse" }), 0),
			createToolResultEvent({
				role: "toolResult",
				toolCallId: "c1",
				toolName: "t",
				content: [{ type: "text", text: "z".repeat(2500) }],
				isError: false,
				timestamp: 2,
			}),
			createUserEvent("u2", 3),
		]);
		const tel = new InMemoryTelemetryContext();
		const reg = createRegistry();
		const compHandler = createCompactionHandler({
			engine: eng,
			models,
			registry: reg,
			resolveEnv: async () => undefined,
			telemetry: tel,
			defaultConfig: {
				model: modelRef,
				retryEnabled: false,
				streamOptions: { temperature: 0.1 },
				compaction: { keepRecentTokens: 5 },
			},
			now: () => 100,
		});

		const makeFakeCtx = (steps: Record<string, unknown>, aborted = false) => {
			const ac = new AbortController();
			if (aborted) ac.abort();
			return {
				runId: asRunId("r-fake"),
				streamId: s,
				startSeq: 0,
				pinned: {},
				signal: ac.signal,
				async step(key: string, _p: unknown, fn: (sig: AbortSignal) => Promise<JsonValue>) {
					if (key in steps) {
						const v = steps[key];
						return typeof v === "function" ? (v as () => unknown)() : v;
					}
					const value = await fn(ac.signal);
					return { status: "completed", value };
				},
				async sleep() {},
			} as unknown as StepContext;
		};

		// select failed
		await expect(
			compHandler.run(
				makeFakeCtx({ "compact:select": { status: "failed", error: { name: "E", message: "sel_fail" } } }),
				{
					streamId: s,
					reason: "manual",
				},
			),
		).rejects.toThrow("sel_fail");
		// before failed
		await expect(
			compHandler.run(
				makeFakeCtx({ "compact:before": { status: "failed", error: { name: "E", message: "bef_fail" } } }),
				{
					streamId: s,
					reason: "manual",
				},
			),
		).rejects.toThrow("bef_fail");
		// summarize cancelled
		await expect(
			compHandler.run(makeFakeCtx({ "compact:summarize:1": { status: "cancelled", reason: "run_cancelled" } }, true), {
				streamId: s,
				reason: "manual",
			}),
		).rejects.toThrow();
		// summarize returns toolCall -> rejects
		faux.setResponses([fauxAssistantMessage([fauxToolCall("bad", {})], { stopReason: "toolUse" })]);
		await expect(compHandler.run(makeFakeCtx({}), { streamId: s, reason: "manual" })).rejects.toThrow(
			"unexpected tool calls",
		);
		// summarize retry sleep (maxRetries: 2, attempt 1 fails, attempt 2 succeeds -> with telemetry & truncated toolResult)
		const compRetry = createCompactionHandler({
			engine: eng,
			models,
			registry: reg,
			telemetry: tel,
			defaultConfig: { model: modelRef, maxRetries: 2, retryBaseMs: 1, compaction: { keepRecentTokens: 5 } },
			now: () => 100,
		});
		faux.setResponses([fauxAssistantMessage("## Goal\nCompacted!")]);
		const okComp = await compRetry.run(
			makeFakeCtx({ "compact:summarize:1": { status: "failed", error: { name: "E", message: "temp" } } }),
			{ streamId: s, reason: "manual" },
		);
		expect(okComp).toMatchObject({ compacted: true });
		// commit cancelled, PreconditionFailedError -> compacted:false, other error -> throw
		faux.setResponses([fauxAssistantMessage("sum1"), fauxAssistantMessage("sum2"), fauxAssistantMessage("sum3")]);
		await expect(
			compHandler.run(makeFakeCtx({ "compact:commit": { status: "cancelled", reason: "run_cancelled" } }), {
				streamId: s,
				reason: "manual",
			}),
		).rejects.toThrow("Compaction cancelled");
		expect(
			await compHandler.run(
				makeFakeCtx({
					"compact:commit": { status: "failed", error: { name: "PreconditionFailedError", message: "cas" } },
				}),
				{ streamId: s, reason: "manual" },
			),
		).toEqual({ compacted: false });
		await expect(
			compHandler.run(
				makeFakeCtx({ "compact:commit": { status: "failed", error: { name: "Error", message: "disk_err" } } }),
				{ streamId: s, reason: "manual" },
			),
		).rejects.toThrow("disk_err");

		// 4. submissions.ts remaining branches
		const sSub = asStreamId("s-sub-edges");
		await eng.events.createStream(sSub);

		await eng.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, "sub-ab", null, {
			id: "sub-ab",
			streamId: sSub,
			requestId: "r1",
			kind: "input",
			state: "unanswered",
			onAbort: "withdraw",
			afterFailedRun: "keep",
			createdAt: 1,
			updatedAt: 1,
		});
		expect(
			await claimSubmissionForPlacement(eng, "sub-ab", {
				state: "placed",
				runId: asRunId("r"),
				inboxId: asInboxId("i"),
				updatedAt: 2,
			}),
		).toBe("aborted");

		await eng.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, "sub-pl", null, {
			id: "sub-pl",
			streamId: sSub,
			requestId: "r2",
			kind: "input",
			state: "placed",
			onAbort: "withdraw",
			afterFailedRun: "keep",
			createdAt: 1,
			updatedAt: 1,
		});
		expect(
			await claimSubmissionForPlacement(eng, "sub-pl", {
				state: "placed",
				runId: asRunId("r"),
				inboxId: asInboxId("i"),
				updatedAt: 2,
			}),
		).toBe("already_placed");

		for (const finalState of ["unanswered", "queued", "placed", "done"] as const) {
			let calls = 0;
			const casExhaustEng: EvuEngine = {
				...eng,
				events: {
					...eng.events,
					getRecord: (async () => {
						calls++;
						return {
							namespace: SUBMISSIONS_NAMESPACE,
							key: "sub-ex",
							version: 1,
							updatedAt: 1,
							value: {
								id: "sub-ex",
								streamId: sSub,
								requestId: "rx",
								kind: "input",
								state: calls > 8 ? finalState : "queued",
								onAbort: "withdraw",
								afterFailedRun: "keep",
								createdAt: 1,
								updatedAt: 1,
							},
						};
					}) as unknown as EvuEngine["events"]["getRecord"],
					compareAndSetRecord: async () => ({ ok: false, currentVersion: 99 }),
				},
			};
			const claim = claimSubmissionForPlacement(casExhaustEng, "sub-ex", {
				state: "placed",
				runId: asRunId("r"),
				inboxId: asInboxId("i"),
				updatedAt: 2,
			});
			if (finalState === "queued") {
				await expect(claim).rejects.toThrow(PreconditionFailedError);
			} else {
				await expect(claim).resolves.toBe(finalState === "unanswered" ? "aborted" : "already_placed");
			}
		}

		// submitToStream: array in metadata (canonicalJson line 25), entry on input, duplicate requestId conflict,
		// resolveDuplicateRecord poll exhaustion (both resolved on final read & still unresolved)
		eng.execution.registerHandler({
			name: "ark.agent_turn",
			version: 1,
			async run() {
				return "ok";
			},
		});
		const subEntry = await submitToStream(
			eng,
			sSub,
			undefined,
			{
				requestId: "req-arr",
				metadata: { tags: ["a", "b"] },
				entry: {
					type: "custom.note",
					schemaVersion: 1,
					payload: {
						data: { content: "custom entry" },
						model: [{ role: "user", content: "custom entry", timestamp: 1 }],
					},
				},
			},
			() => 1,
		);
		await expect(submitToStream(eng, sSub, "different", { requestId: "req-arr" }, () => 1)).rejects.toThrow(
			"request_id_conflict",
		);
		expect(subEntry.id).toBeDefined();

		// Poll exhaustion in resolveDuplicateRecord: stays queued without inboxId for 40 polls -> resolves on final read
		let pollReads = 0;
		const pollEng: EvuEngine = {
			...eng,
			events: {
				...eng.events,
				getRecord: (async (ns: string, k: string) => {
					if (ns === SUBMISSIONS_NAMESPACE) {
						pollReads++;
						return {
							namespace: ns,
							key: k,
							version: 1,
							updatedAt: 1,
							value: {
								id: k,
								streamId: sSub,
								requestId: "req-poll-ok",
								kind: "input",
								state: pollReads > 40 ? "done" : "queued",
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
		};
		const dupPoll = await submitToStream(pollEng, sSub, "x", { requestId: "req-poll-ok" }, () => 1);
		expect(dupPoll.deduplicated).toBe(true);

		// Poll exhaustion returning undefined -> proceeds to CAS claim (then succeeds on fresh key)
		let pollReads2 = 0;
		const pollEng2: EvuEngine = {
			...eng,
			events: {
				...eng.events,
				getRecord: (async (ns: string, k: string) => {
					if (ns === SUBMISSIONS_NAMESPACE) {
						pollReads2++;
						if (pollReads2 <= 41) {
							return {
								namespace: ns,
								key: k,
								version: 1,
								updatedAt: 1,
								value: {
									id: k,
									streamId: sSub,
									requestId: "req-poll-none",
									kind: "input",
									state: "queued",
									onAbort: "withdraw",
									afterFailedRun: "keep",
									createdAt: 1,
									updatedAt: 1,
								},
							};
						}
					}
					return eng.events.getRecord(ns, k);
				}) as unknown as EvuEngine["events"]["getRecord"],
			},
		};
		const freshAfterPoll = await submitToStream(pollEng2, sSub, "x", { requestId: "req-poll-none" }, () => 1);
		expect(freshAfterPoll.id).toBeDefined();

		// wait() when inboxId === undefined && state === "queued" + sleepAbortable pre-aborted & mid-sleep abort + continue with pending input
		const sWait = asStreamId("s-wait-edge");
		await eng.events.createStream(sWait);
		await eng.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, "sub-no-inbox", null, {
			id: "sub-no-inbox",
			streamId: sWait,
			requestId: "rni",
			kind: "input",
			state: "queued",
			onAbort: "withdraw",
			afterFailedRun: "keep",
			createdAt: 1,
			updatedAt: 1,
		});
		const subNoInboxHandle = await submitToStream(
			{
				...eng,
				events: {
					...eng.events,
					getRecord: (async (ns: string, k: string) => {
						if (ns === SUBMISSIONS_NAMESPACE) {
							return {
								namespace: ns,
								key: k,
								version: 1,
								updatedAt: 1,
								value: {
									id: k,
									streamId: sWait,
									requestId: "rni",
									kind: "input",
									state: "queued",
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
			},
			sWait,
			"x",
			{ requestId: "rni", whenIdle: "reject" },
			() => 1,
		).catch(() => undefined);
		void subNoInboxHandle;

		// Directly exercise handle.wait() with queued & inboxId === undefined (hits line 509-511 + sleepAbortable abort)
		const stubWaitEng: EvuEngine = {
			...eng,
			events: {
				...eng.events,
				getRecord: (async () => ({
					namespace: SUBMISSIONS_NAMESPACE,
					key: `sub:${JSON.stringify([sWait, "req-w"])}`,
					version: 1,
					updatedAt: 1,
					value: {
						id: `sub:${JSON.stringify([sWait, "req-w"])}`,
						streamId: sWait,
						requestId: "req-w",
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
				...eng.execution,
				submit: async () => ({ status: "admitted", inboxId: asInboxId("ib"), deduplicated: false }),
				inspect: async () => [],
			},
		};
		const wHandle = await submitToStream(stubWaitEng, sWait, "hi", { requestId: "req-w" }, () => 1);
		const acW = new AbortController();
		setTimeout(() => acW.abort("stop_wait"), 15);
		await expect(wHandle.wait(acW.signal)).rejects.toBe("stop_wait");
		// abort() when inboxId === undefined skips withdrawInbox
		expect(await wHandle.abort()).toBe("aborted");

		// continue() succeeds when pending inbox has an input even though stream has no user message yet
		const sPendCont = asStreamId("s-pend-cont");
		await eng.events.createStream(sPendCont);
		await eng.execution.submit({
			streamId: sPendCont,
			requestId: asRequestId("p-in"),
			kind: "input",
			payload: { content: "queued" },
		});
		const contFromPending = await submitToStream(eng, sPendCont, undefined, { kind: "continue" }, () => 1);
		expect(contFromPending.id).toBeDefined();

		await eng.close();
	});
});
