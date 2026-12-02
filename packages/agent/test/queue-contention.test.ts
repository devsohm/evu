import { fauxAssistantMessage, fauxToolCall, Type } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import { createDirectEngine, createEngine, memoryEngine, memoryStore, MemoryJournalBackend } from "@evu/engine";
import { describe, expect, it } from "vitest";
import { createEvu, defineExtension, defineTool, SUBMISSIONS_NAMESPACE } from "../src/index.ts";
import { setupModels } from "./helpers/fakes.ts";

describe("submission placement and abort contention", () => {
	it.each([
		{ durable: false, abort: true, finalState: "queued" },
		{ durable: true, abort: true, finalState: "queued" },
		{ durable: false, abort: false, finalState: "queued" },
		{ durable: true, abort: false, finalState: "queued" },
		{ durable: true, abort: false, finalState: "missing" },
		{ durable: true, abort: false, finalState: "owned" },
	])(
		"retries contested placement without admitting accepted aborts (durable=$durable, abort=$abort, final=$finalState)",
		async ({ durable, abort, finalState }) => {
			const engine = durable ? await memoryEngine() : createDirectEngine(memoryStore());
			const { models, faux, modelRef } = setupModels();
			const toolEntered = Promise.withResolvers<void>();
			const releaseTool = Promise.withResolvers<void>();
			const finalReadCaptured = Promise.withResolvers<void>();
			const releaseFinalRead = Promise.withResolvers<void>();
			const providerRequests: string[] = [];
			const streamSimple = models.streamSimple.bind(models);
			models.streamSimple = (model, context, options) => {
				providerRequests.push(JSON.stringify(context.messages));
				return streamSimple(model, context, options);
			};
			const getRecord = engine.events.getRecord.bind(engine.events);
			const compareAndSetRecord = engine.events.compareAndSetRecord.bind(engine.events);
			let targetId: string | undefined;
			let placementConflicts = 0;
			let capturedFinalRead = false;
			engine.events.getRecord = async <T extends JsonValue>(namespace: string, key: string) => {
				const record = await getRecord<T>(namespace, key);
				if (namespace === SUBMISSIONS_NAMESPACE && key === targetId && placementConflicts === 8 && !capturedFinalRead) {
					capturedFinalRead = true;
					finalReadCaptured.resolve();
					await releaseFinalRead.promise;
				}
				return record;
			};
			engine.events.compareAndSetRecord = async (namespace, key, expectedVersion, value) => {
				if (
					namespace === SUBMISSIONS_NAMESPACE &&
					key === targetId &&
					placementConflicts < 8 &&
					value !== null &&
					typeof value === "object" &&
					!Array.isArray(value) &&
					value.state === "placed"
				) {
					placementConflicts++;
					const current = await getRecord<Record<string, JsonValue>>(namespace, key);
					if (!current) throw new Error("Missing queued submission");
					const competingValue =
						placementConflicts === 8 && finalState === "missing"
							? null
							: placementConflicts === 8 && finalState === "owned"
								? value
								: { ...current.value, updatedAt: placementConflicts };
					const competingWrite = await compareAndSetRecord(namespace, key, current.version, competingValue);
					if (!competingWrite.ok) throw new Error("Competing submission update did not commit");
				}
				return compareAndSetRecord(namespace, key, expectedVersion, value);
			};
			const evu = await createEvu({
				engine,
				models,
				model: modelRef,
				extensions: [
					defineExtension({
						name: "hold-queue",
						tools: [
							defineTool({
								name: "hold",
								description: "Holds the current turn while a follow-up is queued",
								parameters: Type.Object({}),
								async execute() {
									toolEntered.resolve();
									await releaseTool.promise;
									return { output: [{ type: "text", text: "released" }] };
								},
							}),
						],
					}),
				],
			});
			try {
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage("first answer"),
					fauxAssistantMessage("next answer"),
				]);
				const conversation = await evu.createConversation();
				const first = await evu.submit(conversation, "first request");
				await toolEntered.promise;
				const content = abort ? "ACCEPTED_ABORT_MUST_STAY_HIDDEN" : "PLACE_CONTENDED_INPUT_ONCE";
				const followUp = await evu.submit(conversation, content, {
					requestId: "cancelled-follow-up",
					whenBusy: "followUp",
				});
				const admittedInbox = (await engine.execution.listInbox("stream", conversation, "pending")).find(
					(item) => item.requestId === followUp.requestId,
				);
				expect(admittedInbox).toBeDefined();
				targetId = followUp.id;
				releaseTool.resolve();
				await finalReadCaptured.promise;
				expect(placementConflicts).toBe(8);
				const beforePlacement = await followUp.status();
				if (finalState === "missing") {
					expect(beforePlacement).toBeUndefined();
				} else {
					expect(beforePlacement?.state).toBe(finalState === "owned" ? "placed" : "queued");
					if (finalState === "owned") {
						expect(beforePlacement?.runId).toBe(first.runId);
						expect(beforePlacement?.inboxId).toBe(admittedInbox?.id);
						expect(await followUp.abort()).toBe("already_placed");
					}
				}
				if (abort) expect(await followUp.abort()).toBe("aborted");
				releaseFinalRead.resolve();
				await evu.waitForIdle(conversation);
				expect((await first.status())?.state).toBe("done");
				if (finalState === "missing") {
					expect(await followUp.status()).toBeUndefined();
				} else {
					const duplicate = await evu.submit(conversation, content, {
						requestId: "cancelled-follow-up",
					});
					expect(duplicate.deduplicated).toBe(true);
					expect((await duplicate.status())?.state).toBe(abort ? "unanswered" : "done");
				}
				if (abort) {
					await evu.prompt(conversation, "new request after accepted abort");
					expect(providerRequests.join("\n")).not.toContain(content);
					expect(JSON.stringify(await evu.events.read(conversation))).not.toContain(content);
				} else {
					expect(providerRequests).toHaveLength(3);
					expect(providerRequests.at(-1)).toContain(content);
					expect(
						(await evu.view(conversation)).messages.filter(
							(message) => message.role === "user" && message.content === content,
						),
					).toHaveLength(1);
				}
			} finally {
				releaseTool.resolve();
				releaseFinalRead.resolve();
				await evu.close();
				await engine.close?.();
			}
		},
	);

	it("recovers a won placement claim while keeping a persisted accepted abort out of provider requests", async () => {
		const backend = new MemoryJournalBackend();
		const engine = await createEngine(backend);
		const { models, faux, modelRef } = setupModels();
		const claimCommitted = Promise.withResolvers<void>();
		const releaseClaim = Promise.withResolvers<void>();
		const providerRequests: string[] = [];
		const streamSimple = models.streamSimple.bind(models);
		models.streamSimple = (model, context, options) => {
			providerRequests.push(JSON.stringify(context.messages));
			return streamSimple(model, context, options);
		};
		const compareAndSetRecord = engine.events.compareAndSetRecord.bind(engine.events);
		let heldClaim = false;
		engine.events.compareAndSetRecord = async (namespace, key, expectedVersion, value) => {
			const result = await compareAndSetRecord(namespace, key, expectedVersion, value);
			if (
				result.ok &&
				namespace === SUBMISSIONS_NAMESPACE &&
				!heldClaim &&
				value !== null &&
				typeof value === "object" &&
				!Array.isArray(value) &&
				value.state === "placed"
			) {
				heldClaim = true;
				claimCommitted.resolve();
				await releaseClaim.promise;
			}
			return result;
		};
		const evu = await createEvu({ engine, models, model: modelRef });
		try {
			const conversation = await evu.createConversation();
			const claimed = await evu.submit(conversation, "CLAIMED_INPUT_ONCE", { requestId: "claimed-before-crash" });
			await claimCommitted.promise;
			expect(await claimed.abort()).toBe("already_placed");
			const cancelled = await evu.submit(conversation, "PERSISTED_ABORT_MUST_STAY_HIDDEN", { whenBusy: "followUp" });
			expect(await cancelled.abort()).toBe("aborted");
			expect(providerRequests).toHaveLength(0);
			engine.abortForCrashTest();
			releaseClaim.resolve();
			await evu.close();
			await engine.close();

			const reopenedEngine = await createEngine(backend);
			faux.setResponses([fauxAssistantMessage("recovered answer"), fauxAssistantMessage("next answer")]);
			const reopened = await createEvu({ engine: reopenedEngine, models, model: modelRef });
			try {
				await reopenedEngine.execution.waitForRun(claimed.runId!);
				const duplicate = await reopened.submit(conversation, "CLAIMED_INPUT_ONCE", {
					requestId: "claimed-before-crash",
				});
				expect(duplicate.deduplicated).toBe(true);
				expect((await duplicate.status())?.state).toBe("done");
				const cancelledHandle = await reopened.submission(cancelled.id);
				expect((await cancelledHandle?.status())?.state).toBe("unanswered");
				await reopened.prompt(conversation, "request after recovery");
				expect(providerRequests).toHaveLength(2);
				expect(providerRequests.join("\n")).not.toContain("PERSISTED_ABORT_MUST_STAY_HIDDEN");
				expect(
					(await reopened.view(conversation)).messages.filter(
						(message) => message.role === "user" && message.content === "CLAIMED_INPUT_ONCE",
					),
				).toHaveLength(1);
			} finally {
				await reopened.close();
				await reopenedEngine.close();
			}
		} finally {
			releaseClaim.resolve();
			await evu.close();
			await engine.close();
		}
	});

	it("bounds placement retries without exposing an unclaimed input and leaves it abortable", async () => {
		const engine = await memoryEngine();
		const { models, faux, modelRef } = setupModels();
		const compareAndSetRecord = engine.events.compareAndSetRecord.bind(engine.events);
		let placementConflicts = 0;
		engine.events.compareAndSetRecord = async (namespace, key, expectedVersion, value) => {
			if (
				namespace === SUBMISSIONS_NAMESPACE &&
				value !== null &&
				typeof value === "object" &&
				!Array.isArray(value) &&
				value.state === "placed"
			) {
				placementConflicts++;
				const current = await engine.events.getRecord<Record<string, JsonValue>>(namespace, key);
				if (!current) throw new Error("Missing queued submission");
				const competingWrite = await compareAndSetRecord(namespace, key, current.version, {
					...current.value,
					updatedAt: placementConflicts,
				});
				if (!competingWrite.ok) throw new Error("Competing submission update did not commit");
			}
			return compareAndSetRecord(namespace, key, expectedVersion, value);
		};
		const evu = await createEvu({ engine, models, model: modelRef });
		try {
			faux.setResponses([fauxAssistantMessage("must not be requested")]);
			const conversation = await evu.createConversation();
			const unclaimed = await evu.submit(conversation, "CONTENDED_INPUT_MUST_STAY_HIDDEN");
			await engine.execution.waitForRun(unclaimed.runId!);
			expect(placementConflicts).toBe(72);
			expect(faux.state.callCount).toBe(0);
			expect((await unclaimed.status())?.state).toBe("queued");
			expect(await unclaimed.abort()).toBe("aborted");
			expect(JSON.stringify(await evu.events.read(conversation))).not.toContain("CONTENDED_INPUT_MUST_STAY_HIDDEN");
		} finally {
			await evu.close();
			await engine.close();
		}
	});
});
