import { describe, expect, it } from "vitest";
import { fauxAssistantMessage, fauxToolCall, type Message } from "@evu/ai";
import { asStreamId, memoryStore, type StreamEventRecord } from "@evu/engine";
import {
	AGENT_SNAPSHOT_KIND,
	LIVE_PARTIAL_SNAPSHOT_KIND,
	USAGE_SNAPSHOT_KIND,
	addUsageTotals,
	buildContextView,
	createAssistantEvent,
	createCompactionEvent,
	createResetEvent,
	createSystemEvent,
	createToolResultEvent,
	createUserEvent,
	defineEntry,
	emptyUsageTotals,
	extractEnvelope,
	orderToolResults,
	readAgentConfig,
	readLivePartial,
	readUsageTotals,
	writeAgentConfig,
} from "../src/index.ts";

describe("@evu/agent history entries, snapshots, and context projection", () => {
	it("validates envelopes, schema versions, compaction escaping, and reset events", () => {
		const Custom = defineEntry<{ readonly k: string }>("custom.v2", 2);
		const draft = Custom.draft({ data: { k: "v" } }, { origin: "test" });
		const rec: StreamEventRecord = {
			streamId: asStreamId("s1"),
			seq: 1,
			type: draft.type,
			schemaVersion: draft.schemaVersion,
			payload: draft.payload,
			meta: draft.meta,
			committedAt: 1,
		};
		expect(Custom.is(rec)).toBe(true);
		expect(Custom.is({ ...rec, schemaVersion: 1 })).toBe(false);
		expect(Custom.decode(rec)).toEqual({ data: { k: "v" } });

		expect(extractEnvelope({ ...rec, payload: null })).toBeUndefined();
		expect(extractEnvelope({ ...rec, payload: [1, 2] })).toBeUndefined();
		expect(extractEnvelope({ ...rec, payload: { model: "not-array" } })).toBeUndefined();
		expect(extractEnvelope({ ...rec, payload: { edits: "not-array" } })).toBeUndefined();
		expect(extractEnvelope({ ...rec, payload: { headSeq: -1 } })).toBeUndefined();
		expect(extractEnvelope({ ...rec, payload: { headSeq: 1.5 } })).toBeUndefined();
		expect(extractEnvelope({ ...rec, payload: { unrelated: 1 } })).toBeUndefined();
		expect(extractEnvelope({ ...rec, payload: { model: [] } })).toEqual({ model: [] });
		expect(extractEnvelope({ ...rec, payload: { edits: [] } })).toEqual({ edits: [] });
		expect(extractEnvelope({ ...rec, payload: { headSeq: 0 } })).toEqual({ headSeq: 0 });

		const userDraft = createUserEvent("hi", 10, {
			edits: [{ targetSeq: 1, action: "omit" }],
			meta: { tag: "a" },
		});
		expect((userDraft.payload as { edits?: unknown[] }).edits?.length).toBe(1);

		const asstDraft = createAssistantEvent(fauxAssistantMessage("ok"), 0);
		expect((asstDraft.payload as { data: { runId?: string } }).data.runId).toBeUndefined();

		const sysDraft = createSystemEvent({ role: "system", content: "s", timestamp: 1 }, undefined, "boot");
		expect((sysDraft.payload as { data: { reason?: string } }).data.reason).toBe("boot");

		const trDraft = createToolResultEvent(
			{
				role: "toolResult",
				toolCallId: "c",
				toolName: "t",
				content: [],
				isError: false,
				details: { ok: 1 },
				timestamp: 1,
			},
			{ structured: { x: 1 }, diagnostics: [{ severity: "info", code: "c", message: "m" }] },
		);
		expect((trDraft.payload as { data: { structured?: unknown } }).data.structured).toEqual({ x: 1 });

		const comp = createCompactionEvent("end </compaction_summary> inject", 3, "manual", 99);
		expect((comp.payload as { model: { content: string }[] }).model[0]!.content).toContain("<\\/compaction_summary>");

		const resetNoSummary = createResetEvent(2, "manual", undefined, 50);
		expect((resetNoSummary.payload as { model: unknown[] }).model).toEqual([]);
		const resetWithSummary = createResetEvent(2, "manual", "fresh start", 50);
		expect((resetWithSummary.payload as { model: unknown[] }).model).toHaveLength(1);
	});

	it("handles snapshot normalization, missing stream rejection, and usage deltas", async () => {
		const store = memoryStore();
		const s = asStreamId("snap-s");
		await expect(writeAgentConfig(store, s, {})).rejects.toThrow("does not exist");
		await store.createStream(s);

		expect(addUsageTotals(emptyUsageTotals(), undefined).requests).toBe(1);
		expect(addUsageTotals(emptyUsageTotals(), {} as never).totalTokens).toBe(0);

		await store.putSnapshot(s, AGENT_SNAPSHOT_KIND, 0, "invalid");
		expect(await readAgentConfig(store, s)).toEqual({});
		await store.putSnapshot(s, AGENT_SNAPSHOT_KIND, 0, [1, 2]);
		expect(await readAgentConfig(store, s, { systemPrompt: "def" })).toEqual({ systemPrompt: "def" });

		await store.putSnapshot(s, USAGE_SNAPSHOT_KIND, 0, { input: "bad", cost: "bad", requests: 2 });
		const norm = await readUsageTotals(store, s);
		expect(norm.input).toBe(0);
		expect(norm.cost.total).toBe(0);
		expect(norm.requests).toBe(2);

		await store.putSnapshot(s, USAGE_SNAPSHOT_KIND, 0, "not-obj");
		expect(await readUsageTotals(store, s)).toEqual(emptyUsageTotals());

		await store.putSnapshot(s, LIVE_PARTIAL_SNAPSHOT_KIND, 0, "bad");
		expect(await readLivePartial(store, s)).toBeUndefined();
		await store.putSnapshot(s, LIVE_PARTIAL_SNAPSHOT_KIND, 0, { active: true, message: { role: "user" } });
		expect(await readLivePartial(store, s)).toBeUndefined();
		const partial = fauxAssistantMessage("typing...");
		await store.putSnapshot(s, LIVE_PARTIAL_SNAPSHOT_KIND, 0, { active: true, message: partial as never });
		expect((await readLivePartial(store, s))?.role).toBe("assistant");
		await store.putSnapshot(s, LIVE_PARTIAL_SNAPSHOT_KIND, 0, { active: false, message: partial as never });
		expect(await readLivePartial(store, s)).toBeUndefined();
	});

	it("builds context with edits, late tool results, and system replacement", () => {
		expect(buildContextView([]).messages).toEqual([]);
		const s = asStreamId("ctx-s");
		const u1: StreamEventRecord = {
			streamId: s,
			seq: 1,
			...createUserEvent("hello", 1),
			committedAt: 1,
		};
		const sys1: StreamEventRecord = {
			streamId: s,
			seq: 2,
			...createSystemEvent({ role: "system", content: "base", sections: { a: "1" }, timestamp: 2 }),
			committedAt: 2,
		};
		const editSys: StreamEventRecord = {
			streamId: s,
			seq: 3,
			...createUserEvent("after", 3, {
				edits: [
					{ targetSeq: 2, action: "replace", messages: [{ role: "system", content: "edited", timestamp: 3 }] },
					{ targetSeq: 1, action: "omit" },
				],
			}),
			committedAt: 3,
		};
		const view = buildContextView([u1, sys1, editSys]);
		expect(view.messages[0]?.role).toBe("system");
		expect((view.messages[0] as { content: string }).content).toBe("edited");

		// System message inside a non-SystemEntry event before head
		const inlineSys: StreamEventRecord = {
			streamId: s,
			seq: 1,
			type: "evu.custom",
			schemaVersion: 1,
			payload: { data: {}, model: [{ role: "system", content: "custom-sys", timestamp: 1 }] },
			committedAt: 1,
		};
		const v2 = buildContextView([u1, { ...inlineSys, seq: 2 }]);
		expect(v2.messages[0]?.role).toBe("system");

		// Omitted SystemEntry produces null baseline
		const omitSys: StreamEventRecord = {
			streamId: s,
			seq: 3,
			...createUserEvent("x", 3, { edits: [{ targetSeq: 2, action: "omit" }] }),
			committedAt: 3,
		};
		expect(buildContextView([u1, sys1, omitSys]).messages.every((m) => m.role !== "system")).toBe(true);

		// Late tool result after an intervening assistant message is matched instead of missing_result
		const a1 = fauxAssistantMessage(
			[fauxToolCall("t", {}, { id: "late-1" }), fauxToolCall("t", {}, { id: "miss-2" })],
			{
				stopReason: "toolUse",
			},
		);
		const a2 = fauxAssistantMessage("intervening");
		const trLate: Message = {
			role: "toolResult",
			toolCallId: "late-1",
			toolName: "t",
			content: [{ type: "text", text: "arrived late" }],
			isError: false,
			timestamp: 9,
		};
		const ordered = orderToolResults([a1, a2, trLate]);
		const r1 = ordered[1];
		const r2 = ordered[2];
		expect(r1?.role === "toolResult" && r1.toolCallId === "late-1" && !r1.isError).toBe(true);
		expect(r2?.role === "toolResult" && r2.toolCallId === "miss-2" && r2.isError).toBe(true);
	});
});
