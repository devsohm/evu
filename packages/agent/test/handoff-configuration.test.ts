import { fauxAssistantMessage, fauxToolCall, Type } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import { asStreamId, createDirectEngine, createEngine, type EventStore, type StreamId } from "@evu/engine";
import { openNodeSqliteJournalBackend } from "@evu/engine/sqlite/node";
import { describe, expect, it } from "vitest";
import {
	AGENT_SNAPSHOT_KIND,
	COMPACTION_STATE_NAMESPACE,
	createEvu,
	defineTool,
	ResetEntry,
	type EvuInstance,
} from "../src/index.ts";
import { setupModels, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("configuration during tool handoff", () => {
	it.each([
		{ durable: false, reset: false, withConfig: true },
		{ durable: false, reset: true, withConfig: true },
		{ durable: true, reset: false, withConfig: true },
		{ durable: true, reset: true, withConfig: true },
		{ durable: true, reset: true, withConfig: false },
	])(
		"preserves a concurrent patch (durable=$durable, reset=$reset, saved config=$withConfig)",
		async ({ durable, reset, withConfig }) => {
			const storage = `${await makeTempDir("evu-handoff-config-")}/sessions.sqlite`;
			const backend = await openNodeSqliteJournalBackend(storage);
			const engine = durable
				? await createEngine(backend, { multiNode: true, closeBackendOnClose: false })
				: createDirectEngine(backend.events);
			const original = engine.events;
			const observed = Promise.withResolvers<string | undefined>();
			const release = Promise.withResolvers<void>();
			const { models, modelRef, faux } = setupModels();
			let toolReturned = false;
			let captured = false;
			const events: EventStore = {
				...original,
				async getSnapshot<T extends JsonValue>(streamId: StreamId, kind: string, upToSeq?: number) {
					const snapshot = await original.getSnapshot<T>(streamId, kind, upToSeq);
					if (toolReturned && !captured && kind === AGENT_SNAPSHOT_KIND) {
						captured = true;
						const value = snapshot?.value as { readonly cwd: string } | undefined;
						observed.resolve(value?.cwd);
						await release.promise;
					}
					return snapshot;
				},
			};
			const handoff = defineTool({
				name: "handoff",
				description: "Changes the next model prompt",
				parameters: Type.Object({}),
				replay: "safe",
				async execute() {
					toolReturned = true;
					return {
						control: {
							handoff: { systemPrompt: "handoff prompt", ...(reset ? { resetHandoff: "carry onward" } : {}) },
						},
					};
				},
			});
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("handoff", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("complete"),
			]);
			let first: EvuInstance | undefined;
			let second: EvuInstance | undefined;
			try {
				first = await createEvu({
					engine: { ...engine, events },
					models,
					model: modelRef,
					extensions: [{ name: "handoff", tools: [handoff] }],
				});
				second = await createEvu({ storage, durable, multiNode: durable });
				const stream = asStreamId("handoff-config");
				if (withConfig) await first.createConversation({ id: stream, config: { cwd: "/initial" } });
				else await first.events.createStream(stream);
				const submission = await first.submit(stream, "handoff");
				expect(await observed.promise).toBe(withConfig ? "/initial" : undefined);
				await second.configure(stream, { cwd: "/external" });
				expect(await second.getConfig(stream)).toMatchObject({ cwd: "/external" });
				release.resolve();
				expect(await submission.wait(AbortSignal.timeout(1000))).toMatchObject({ state: "done" });
				expect(await second.getConfig(stream)).toMatchObject({ cwd: "/external", systemPrompt: "handoff prompt" });
				if (durable) {
					const journal = await engine.inspect!.getJournal(submission.runId!);
					expect(journal).toContainEqual(
						expect.objectContaining({
							stepKey: "step:0:handoff",
							status: "failed",
							error: expect.objectContaining({ code: "ark:commit_precondition_failed" }),
						}),
					);
					expect(journal).toContainEqual(
						expect.objectContaining({ stepKey: "step:0:handoff:retry:1", status: "completed" }),
					);
				}
				if (reset) {
					const resets = (await second.events.read(stream)).filter(ResetEntry.is);
					expect(resets).toHaveLength(1);
					expect(await second.events.getRecord(COMPACTION_STATE_NAMESPACE, stream)).toMatchObject({
						value: { resetSeq: resets[0]!.seq },
						version: 1,
					});
				}
			} finally {
				release.resolve();
				await first?.close();
				await second?.close();
				await engine.close?.();
				await backend.close();
			}
		},
	);
});
