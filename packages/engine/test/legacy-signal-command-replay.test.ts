import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	MemoryJournalBackend,
	type JournalBackend,
	type StepKey,
	type WaitMeta,
} from "../src/index.ts";
import { indexedDbBackend } from "../src/stores/indexeddb.ts";
import { applyJournalFrame, type JournalFrame } from "../src/stores/journal-frames.ts";
import { openNodeJsonlJournalBackend, openNodeJsonlReader } from "../src/stores/jsonl/node.ts";
import { useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();
const streamId = asStreamId("historical-signals");
const runId = asRunId("historical-run");
const standalone = asStepKey("standalone-wait");
const embedded = asStepKey("embedded-wait");
const waits = [standalone, embedded];

function waitEntry(stepKey: typeof standalone, ordinalInScope: number) {
	return {
		stepKey,
		scope: "",
		ordinalInScope,
		stepKind: "wait",
		policy: "safe",
		handlerVersion: 1,
		startedAt: 1000,
	} satisfies Omit<Parameters<JournalBackend["commitStepOutcome"]>[2], "status">;
}

function transcript(strict: boolean, buffered: boolean): readonly JournalFrame[] {
	// These commands were accepted before deadlines survived the sleeping -> running transition.
	// Keep this fixture independent of today's writer, which stamps new signal semantics.
	const frames: readonly JournalFrame[] = [
		{ op: "createStream", id: streamId, now: 1000 },
		{
			op: "startRun",
			spec: {
				streamId,
				runId,
				requestId: asRequestId("start"),
				handler: "historical",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			now: 1000,
		},
		{ op: "claimRun", runId, ownerId: "old-writer", leaseMs: 5000, now: 1000 },
		...waits.map(
			(stepKey, ordinalInScope): JournalFrame => ({
				op: "commitStepOutcome",
				runId,
				leaseEpoch: 1,
				entry: { ...waitEntry(stepKey, ordinalInScope), status: "parked", park: { name: stepKey, until: 1100 } },
				effects: [],
				now: 1000,
			}),
		),
		...(buffered
			? [
					{
						op: "commitStepOutcome",
						runId,
						leaseEpoch: 1,
						entry: {
							...waitEntry(asStepKey("open-gate"), 3),
							stepKind: "gate",
							status: "parked",
							park: { signals: waits, until: 1200 },
						},
						effects: [],
						now: 1000,
					} satisfies JournalFrame,
				]
			: []),
		{
			op: "suspendRun",
			runId,
			leaseEpoch: 1,
			nextState: "sleeping",
			wakeAt: 1100,
			waitMeta: { signals: waits.map((stepKey) => ({ stepKey, name: stepKey, until: 1100 })) },
			now: 1000,
		},
		{ op: "claimRun", runId, ownerId: "old-writer", leaseMs: 5000, now: 1101 },
		{
			op: "deliverSignal",
			runId,
			name: standalone,
			requestId: asRequestId("standalone-request"),
			payload: "standalone-value",
			now: 1102,
		},
		{
			op: "commitStepOutcome",
			runId,
			leaseEpoch: 2,
			entry: {
				stepKey: asStepKey("send-embedded"),
				scope: "",
				ordinalInScope: 2,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: "sent",
				handlerVersion: 1,
				startedAt: 1103,
				completedAt: 1103,
			},
			effects: [
				{
					kind: "signal",
					runId,
					name: embedded,
					requestId: asRequestId("embedded-request"),
					payload: "embedded-value",
				},
			],
			now: 1103,
		},
		...waits.flatMap((stepKey, ordinalInScope): JournalFrame[] => [
			{ op: "consumeSignal", runId, leaseEpoch: 2, stepKey, name: stepKey, now: 1104 + ordinalInScope },
			{
				op: "commitStepOutcome",
				runId,
				leaseEpoch: 2,
				entry: {
					...waitEntry(stepKey, ordinalInScope),
					status: "completed",
					value: strict
						? { status: "timed_out" }
						: {
								status: "signaled",
								name: stepKey,
								value: ordinalInScope === 0 ? "standalone-value" : "embedded-value",
								inboxId: `__ark_sig_${ordinalInScope + 1}`,
							},
					completedAt: 1104 + ordinalInScope,
				},
				effects: [],
				now: 1104 + ordinalInScope,
			},
		]),
		{
			op: "completeRun",
			runId,
			leaseEpoch: 2,
			outcome: { status: "completed", value: strict ? "timed-out" : "accepted-historically" },
			now: 1106,
		},
		{
			op: "submitInbox",
			draft: { streamId, requestId: asRequestId("following-request"), kind: "write", payload: "following-value" },
			now: 1107,
		},
	];
	if (!strict) return frames;
	return frames.map((frame) => {
		if (frame.op === "deliverSignal" || frame.op === "commitStepOutcome") return { ...frame, signalSemantics: 2 };
		if (frame.op === "consumeSignal") return { ...frame, before: 1100 };
		return frame;
	});
}

async function seedIndexedDb(factory: IDBFactory, name: string, frames: readonly JournalFrame[]): Promise<void> {
	const db = await new Promise<IDBDatabase>((resolve, reject) => {
		const request = factory.open(name, 1);
		request.onupgradeneeded = () =>
			request.result.createObjectStore("ark_frames", { keyPath: "seq", autoIncrement: true });
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => reject(request.error);
	});
	try {
		await new Promise<void>((resolve, reject) => {
			const transaction = db.transaction("ark_frames", "readwrite");
			for (const frame of frames) transaction.objectStore("ark_frames").add({ frame });
			transaction.oncomplete = () => resolve();
			transaction.onerror = () => reject(transaction.error);
			transaction.onabort = () => reject(transaction.error);
		});
	} finally {
		db.close();
	}
}

async function snapshot(backend: JournalBackend) {
	return {
		run: await backend.getRun(runId),
		journal: await backend.getJournal(runId),
		signals: await backend.listInbox("run", runId),
		following: await backend.listInbox("stream", streamId),
	};
}

async function assertHistoricalState(backend: JournalBackend, strict: boolean, buffered: boolean) {
	const state = await snapshot(backend);
	expect(state.run).toMatchObject({
		state: "terminal",
		leaseEpoch: 2,
		outcome: { status: "completed", value: strict ? "timed-out" : "accepted-historically" },
	});
	expect(state.run?.waitMeta).toBeUndefined();
	expect(state.signals).toEqual(
		strict && !buffered
			? []
			: waits.map((stepKey, index) => ({
					id: asInboxId(`__ark_sig_${index + 1}`),
					targetKind: "run",
					targetId: runId,
					requestId: asRequestId(index === 0 ? "standalone-request" : "embedded-request"),
					kind: "signal",
					name: stepKey,
					payload: index === 0 ? "standalone-value" : "embedded-value",
					policy: {},
					state: buffered ? "pending" : "delivered",
					ordinal: index + 1,
					...(buffered ? { signalReceivedAt: 1102 + index } : { deliveredRunId: runId, deliveredStepKey: stepKey }),
				})),
	);
	expect(state.following).toEqual([
		{
			id: asInboxId(`__ark_inbox_${strict && !buffered ? 1 : 3}`),
			targetKind: "stream",
			targetId: streamId,
			requestId: asRequestId("following-request"),
			kind: "write",
			mode: "followUp",
			payload: "following-value",
			policy: {},
			state: "pending",
			ordinal: strict && !buffered ? 1 : 3,
		},
	]);
	for (const stepKey of waits)
		expect(state.journal.find((entry) => entry.stepKey === stepKey)).toMatchObject({
			status: "completed",
			value: strict ? { status: "timed_out" } : { status: "signaled", name: stepKey },
		});
	return state;
}

describe("historical signal command replay", () => {
	const legacyWaits: readonly {
		label: string;
		waitMeta: WaitMeta;
		closedWait?: StepKey;
		admitted: boolean;
	}[] = [
		{
			label: "buffers a different signal",
			waitMeta: { signals: [{ stepKey: embedded, name: embedded, until: 1100 }] },
			admitted: true,
		},
		{
			label: "admits an untimed wait",
			waitMeta: { signals: [{ stepKey: standalone, name: standalone }] },
			admitted: true,
		},
		{
			label: "closes at the old deadline",
			waitMeta: { signals: [{ stepKey: standalone, name: standalone, until: 1100 }] },
			admitted: false,
		},
		{
			label: "admits for a later live gate",
			waitMeta: {
				signals: [{ stepKey: standalone, name: standalone, until: 1100 }],
				gates: [
					{ stepKey: asStepKey("unrelated-gate"), signals: [embedded] },
					{ stepKey: asStepKey("expired-gate"), signals: [standalone], until: 1100 },
					{ stepKey: asStepKey("open-gate"), signals: [standalone], until: 1101 },
				],
			},
			admitted: true,
		},
		{
			label: "admits for an untimed gate",
			waitMeta: {
				signals: [{ stepKey: standalone, name: standalone, until: 1100 }],
				gates: [{ stepKey: embedded, signals: [standalone] }],
			},
			admitted: true,
		},
		{
			label: "reopens the name for a newer wait",
			closedWait: standalone,
			waitMeta: {
				signals: [
					{ stepKey: asStepKey("unrelated-wait"), name: embedded, until: 1200 },
					{ stepKey: standalone, name: standalone, until: 1100 },
					{ stepKey: embedded, name: standalone, until: 1101 },
				],
			},
			admitted: true,
		},
		{
			label: "preserves closure for the same gate key",
			closedWait: standalone,
			waitMeta: {
				gates: [
					{ stepKey: embedded, signals: [embedded] },
					{ stepKey: standalone, signals: [standalone] },
				],
			},
			admitted: false,
		},
		{
			label: "reopens the name for a newer gate",
			closedWait: standalone,
			waitMeta: { gates: [{ stepKey: embedded, signals: [standalone] }] },
			admitted: true,
		},
	];
	it.each(legacyWaits)(
		"$label when replaying pre-upgrade commands before claim",
		async ({ waitMeta, closedWait, admitted }) => {
			const backend = new MemoryJournalBackend();
			const apply = (frame: JournalFrame) => applyJournalFrame(backend, frame, () => {});
			for (const frame of transcript(false, false).slice(0, 3)) await apply(frame);
			if (closedWait !== undefined) {
				await apply({ op: "expireSignal", runId, leaseEpoch: 1, stepKey: closedWait, name: standalone, now: 1050 });
			}
			await apply({
				op: "suspendRun",
				runId,
				leaseEpoch: 1,
				nextState: "waiting",
				wakeAt: undefined,
				waitMeta,
				now: 1050,
			});
			expect(
				await apply({
					op: "deliverSignal",
					runId,
					name: standalone,
					requestId: asRequestId("old-suspended-signal"),
					payload: "old-value",
					now: 1100,
				}),
			).toBe(admitted ? "delivered" : "closed");
			const receipts = await backend.listInbox("run", runId);
			expect(receipts.map(({ payload, signalReceivedAt }) => [payload, signalReceivedAt])).toEqual(
				admitted ? [["old-value", undefined]] : [],
			);
		},
	);

	it("ignores an opaque parked payload when admitting a signal alongside it", async () => {
		const backend = new MemoryJournalBackend();
		const apply = (frame: JournalFrame) => applyJournalFrame(backend, frame, () => {});
		for (const frame of transcript(false, false).slice(0, 3)) await apply(frame);
		await backend.commitStepOutcome(runId, 1, { ...waitEntry(standalone, 0), status: "parked", park: null }, [], 1000);
		expect(await backend.deliverSignal(runId, standalone, asRequestId("pending"), true, 1050)).toBe("delivered");
		expect(await backend.listInbox("run", runId)).toMatchObject([{ payload: true, signalReceivedAt: 1050 }]);
	});

	it.each([
		{ strict: false, buffered: false },
		{ strict: true, buffered: false },
		{ strict: true, buffered: true },
	])(
		"preserves JSONL decisions, receipt IDs and reader state through compaction (strict=$strict, buffered=$buffered)",
		async ({ strict, buffered }) => {
			const directory = await makeTempDir("evu-signal-replay-");
			const frames = transcript(strict, buffered);
			await writeFile(
				join(directory, "main.jsonl"),
				frames.map((frame) => JSON.stringify({ v: 1, ok: true, frame })).join("\n") + "\n",
			);
			const backend = await openNodeJsonlJournalBackend(directory, { now: () => 1200 });
			const reader = await openNodeJsonlReader(directory);
			let original: Awaited<ReturnType<typeof snapshot>>;
			try {
				original = await assertHistoricalState(backend, strict, buffered);
				expect(await reader.getRun(runId)).toEqual(original.run);
				expect(await reader.getJournal(runId)).toEqual(original.journal);
				await backend.compact();
				await reader.refresh();
				expect(await snapshot(backend)).toEqual(original);
				expect(await reader.getRun(runId)).toEqual(original.run);
				expect(await reader.getJournal(runId)).toEqual(original.journal);
			} finally {
				await reader.close();
				await backend.close();
			}
			const reopened = await openNodeJsonlJournalBackend(directory, { now: () => 1300 });
			try {
				expect(await assertHistoricalState(reopened, strict, buffered)).toEqual(original);
			} finally {
				await reopened.close();
			}
		},
	);

	it.each([
		{ strict: false, buffered: false },
		{ strict: true, buffered: false },
		{ strict: true, buffered: true },
	])(
		"preserves IndexedDB decisions and receipt IDs through compaction (strict=$strict, buffered=$buffered)",
		async ({ strict, buffered }) => {
			const factory = new IDBFactory();
			const name = `historical-signals-${strict}-${buffered}`;
			await seedIndexedDb(factory, name, transcript(strict, buffered));
			const backend = await indexedDbBackend(name, { indexedDB: factory, now: () => 1200 });
			let original: Awaited<ReturnType<typeof snapshot>>;
			try {
				original = await assertHistoricalState(backend, strict, buffered);
				await backend.compact();
				expect(await snapshot(backend)).toEqual(original);
			} finally {
				await backend.close();
			}
			const reopened = await indexedDbBackend(name, { indexedDB: factory, now: () => 1300 });
			try {
				expect(await assertHistoricalState(reopened, strict, buffered)).toEqual(original);
			} finally {
				await reopened.close();
			}
		},
	);
});
