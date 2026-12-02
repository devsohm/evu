import { join } from "node:path";
import { fauxAssistantMessage } from "@evu/ai";
import type { RunId, StreamId } from "@evu/engine";
import { describe, expect, it } from "vitest";
import {
	createAssistantEvent,
	createEvu,
	createUserEvent,
	defineExtension,
	readSubmissionRecord,
	SUBMISSIONS_NAMESPACE,
	type EvuSubmissionOptions,
} from "../src/index.ts";
import { setupModels, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("prompt answer selection", () => {
	it.each([false, true])("recovers a legacy answer across notes and a later request (durable=%s)", async (durable) => {
		const { models, faux, modelRef } = setupModels();
		const storage = join(await makeTempDir("evu-legacy-answer-"), "history.sqlite");
		let targetStream: StreamId | undefined;
		let foreignRunId: RunId | undefined;
		const finalRequest = Promise.withResolvers<void>();
		const releaseFinal = Promise.withResolvers<void>();
		faux.setResponses([
			fauxAssistantMessage("foreign answer"),
			fauxAssistantMessage("initial draft"),
			async () => {
				finalRequest.resolve();
				await releaseFinal.promise;
				return fauxAssistantMessage("original final answer");
			},
			fauxAssistantMessage("later answer"),
		]);
		let evu = await createEvu({
			storage,
			durable,
			models,
			model: modelRef,
			extensions: [
				defineExtension({
					name: "legacy-review",
					generationHooks: [
						{
							onYield({ step }, api) {
								if (api.streamId !== targetStream || foreignRunId === undefined || step > 1) return undefined;
								if (step === 0) {
									return {
										extraEvents: [
											createUserEvent("display note", 1, { displayOnly: true, submissionId: "display-note" }),
											createUserEvent("review context", 2),
										],
										continue: true,
									};
								}
								return {
									extraEvents: [
										createAssistantEvent(fauxAssistantMessage("foreign answer"), 0, foreignRunId),
										createAssistantEvent(
											fauxAssistantMessage("provider failure", {
												stopReason: "error",
												errorMessage: "imported failure",
											}),
											0,
										),
										createAssistantEvent(fauxAssistantMessage("partial answer", { stopReason: "aborted" }), 0),
										createAssistantEvent(
											fauxAssistantMessage("pending answer", {
												stopReason: "deferred",
												deferred: { id: "imported-job", provider: "faux", modelId: "faux-1", api: "faux" },
											}),
											0,
										),
									],
								};
							},
						},
					],
				}),
			],
		});
		try {
			const foreign = await evu.prompt(await evu.createConversation(), "foreign question");
			foreignRunId = foreign.submission.runId;
			expect(foreignRunId).toBeDefined();
			targetStream = await evu.createConversation();
			const options = { requestId: "legacy-original" };
			const pendingOriginal = evu.prompt(targetStream, "original question", options);
			await finalRequest.promise;
			const later = await evu.submit(targetStream, "later question", { requestId: "later", whenBusy: "followUp" });
			releaseFinal.resolve();
			const [original, laterRecord] = await Promise.all([pendingOriginal, later.wait()]);
			expect(original.text).toBe("original final answer");
			expect(laterRecord).toMatchObject({ state: "done", runId: original.submission.runId });
			const saved = await readSubmissionRecord(evu.engine, original.submission.id);
			if (!saved) throw new Error("Completed submission must have a stored receipt");
			const { answerSeq: _, ...legacy } = saved.record;
			expect(saved.record.answerSeq).toBeDefined();
			expect(
				(await evu.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, original.submission.id, saved.version, legacy)).ok,
			).toBe(true);
			await evu.close();

			evu = await createEvu({ storage, durable, models, model: modelRef });
			expect((await readSubmissionRecord(evu.engine, original.submission.id))?.record.answerSeq).toBeUndefined();
			const callsBeforeRetry = faux.state.callCount;
			const retry = await evu.prompt(targetStream, "original question", options);
			expect(retry.submission.deduplicated).toBe(true);
			expect(retry.text).toBe("original final answer");
			expect(faux.state.callCount).toBe(callsBeforeRetry);
		} finally {
			releaseFinal.resolve();
			await evu.close();
		}
	});

	it.each([false, true])("returns the original answer after a custom follow-up (durable=%s)", async (durable) => {
		const { models, faux, modelRef } = setupModels();
		const firstRequest = Promise.withResolvers<void>();
		const releaseFirst = Promise.withResolvers<void>();
		faux.setResponses([
			async () => {
				firstRequest.resolve();
				await releaseFirst.promise;
				return fauxAssistantMessage("first answer");
			},
			fauxAssistantMessage("follow-up answer"),
			fauxAssistantMessage("compacted history"),
		]);
		const evu = await createEvu({
			durable,
			models,
			model: modelRef,
			config: { compaction: { keepRecentTokens: 0 } },
		});
		try {
			const conversation = await evu.createConversation();
			const firstOptions = { requestId: "first" };
			const first = await evu.submit(conversation, "first question", firstOptions);
			await firstRequest.promise;
			const followUpOptions: EvuSubmissionOptions = {
				requestId: "follow-up",
				whenBusy: "followUp",
				entry: {
					type: "fixture.question",
					schemaVersion: 1,
					payload: {
						data: { label: "follow-up" },
						model: [{ role: "user", content: "follow-up question", timestamp: 1 }],
					},
				},
			};
			const followUp = await evu.submit(conversation, "follow-up question", followUpOptions);
			releaseFirst.resolve();
			const [firstRecord, followUpRecord] = await Promise.all([first.wait(), followUp.wait()]);
			expect(firstRecord).toMatchObject({ state: "done", runId: followUpRecord.runId });
			expect(followUpRecord.state).toBe("done");
			expect(firstRecord.answerSeq).toBeLessThan(followUpRecord.answerSeq!);
			const retry = await evu.prompt(conversation, "first question", firstOptions);
			expect(retry.submission.deduplicated).toBe(true);
			expect(retry.text).toBe("first answer");

			await evu.waitForIdle(conversation);
			const compaction = await evu.compact(conversation);
			expect(await compaction.join()).toMatchObject({ status: "completed", value: { compacted: true } });
			const afterCompaction = await evu.prompt(conversation, "first question", firstOptions);
			expect(afterCompaction.view.events.some((event) => event.seq === firstRecord.answerSeq)).toBe(true);
			const assistants = afterCompaction.view.messages.filter((message) => message.role === "assistant");
			expect(assistants.flatMap((message) => message.content)).toEqual([{ type: "text", text: "follow-up answer" }]);
			expect(afterCompaction.text).toBe("first answer");

			const saved = (await readSubmissionRecord(evu.engine, followUp.id))!;
			const { answerSeq: _, ...legacy } = saved.record;
			const written = await evu.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, followUp.id, saved.version, legacy);
			expect(written.ok).toBe(true);
			const legacyRetry = await evu.prompt(conversation, "follow-up question", followUpOptions);
			expect(legacyRetry.submission.deduplicated).toBe(true);
			expect(legacyRetry.text).toBe("follow-up answer");
		} finally {
			releaseFirst.resolve();
			await evu.close();
		}
	});
});
