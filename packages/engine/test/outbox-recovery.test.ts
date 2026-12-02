import { describe, expect, it } from "vitest";
import {
	ExpectedHeadMismatchError,
	PreconditionFailedError,
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEffectsOutbox,
	createMemoryOutboxStore,
	memoryStore,
	type CommitEffect,
} from "../src/index.ts";

const runId = asRunId("outbox-recovery");
const streamId = asStreamId("outbox-recovery");
const stepKey = asStepKey("effects");
const append: CommitEffect = {
	kind: "append",
	streamId,
	events: [{ type: "committed", payload: 1, schemaVersion: 1 }],
	expectedHeadSeq: 0,
};
const createRecord: CommitEffect = {
	kind: "record.cas",
	namespace: "ns",
	key: "chain",
	expectedVersion: null,
	value: 1,
};
const updateRecord: CommitEffect = { ...createRecord, expectedVersion: 1, value: 2 };
const unsupported: readonly CommitEffect[] = [
	{ kind: "inbox.deliver", ids: [asInboxId("deliver")] },
	{ kind: "inbox.withdraw", ids: [asInboxId("withdraw")], reason: "cancelled" },
	{ kind: "signal", runId, name: "go", requestId: asRequestId("signal"), payload: 1 },
	{
		kind: "child.start",
		spec: {
			runId: asRunId("child"),
			streamId,
			requestId: asRequestId("child"),
			handler: "child",
			input: null,
			pinned: null,
			startSeq: 0,
		},
	},
];

describe("standalone effects outbox recovery", () => {
	for (const effect of unsupported) {
		for (const entry of ["recordAndApply", "applyEffects"] as const) {
			it(`rejects unsupported ${effect.kind} before append through ${entry}`, async () => {
				const events = memoryStore();
				const outbox = createEffectsOutbox({ events });
				const effects = [append, effect];
				await expect(
					entry === "recordAndApply"
						? outbox.recordAndApply(runId, streamId, stepKey, 0, effects)
						: outbox.applyEffects(runId, streamId, stepKey, effects),
				).rejects.toThrow(PreconditionFailedError);
				expect(await events.read(streamId)).toEqual([]);
				expect(await outbox.store.listPendingSteps(runId)).toEqual([]);
			});
		}
	}

	it("keeps pending inbox work when replay has no callback and resumes after supplying it", async () => {
		const events = memoryStore();
		const store = createMemoryOutboxStore();
		const effects: readonly CommitEffect[] = [append, { kind: "inbox.deliver", ids: [asInboxId("inbox")] }];
		await store.recordCompletedStep({ runId, stepKey, ordinal: 0, effects });
		const missingHandler = createEffectsOutbox({ events, store });
		await expect(missingHandler.flushReopenBarrier(runId, streamId)).rejects.toThrow(PreconditionFailedError);
		expect(await events.read(streamId)).toEqual([]);
		expect(await store.listPendingSteps(runId)).toHaveLength(1);
		const delivered: string[] = [];
		const recovered = createEffectsOutbox({
			events,
			store,
			async applyInboxEffect(effect) {
				delivered.push(...effect.ids);
			},
		});
		expect(await recovered.flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await recovered.flushReopenBarrier(runId, streamId)).toBe(0);
		expect(delivered).toEqual(["inbox"]);
		expect((await events.read(streamId)).map((event) => event.payload)).toEqual([1]);
	});

	it("retains a successful append when a later CAS fails and replays without duplicating it", async () => {
		const events = memoryStore();
		const outbox = createEffectsOutbox({ events });
		await expect(
			outbox.recordAndApply(runId, streamId, stepKey, 0, [
				append,
				{ kind: "record.cas", namespace: "ns", key: "later", expectedVersion: 1, value: 2 },
			]),
		).rejects.toThrow(PreconditionFailedError);
		expect(await outbox.store.listPendingSteps(runId)).toHaveLength(1);
		await expect(outbox.flushReopenBarrier(runId, streamId)).rejects.toThrow(PreconditionFailedError);
		expect((await events.read(streamId)).map((event) => event.payload)).toEqual([1]);
		expect(await events.compareAndSetRecord("ns", "later", null, 1)).toEqual({ ok: true, version: 1 });
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(0);
		expect((await events.read(streamId)).map((event) => event.payload)).toEqual([1]);
		expect(await events.getRecord("ns", "later")).toMatchObject({ version: 2, value: 2 });
	});

	it("preserves an earlier CAS across another recordAndApply failure and idempotent replay", async () => {
		const events = memoryStore();
		const outbox = createEffectsOutbox({ events });
		const effects: readonly CommitEffect[] = [
			{ kind: "record.cas", namespace: "ns", key: "first", expectedVersion: null, value: 1 },
			{ kind: "record.cas", namespace: "ns", key: "later", expectedVersion: 1, value: 2 },
		];
		await expect(outbox.recordAndApply(runId, streamId, stepKey, 0, effects)).rejects.toThrow(PreconditionFailedError);
		expect(await events.getRecord("ns", "first")).toMatchObject({ version: 1, value: 1 });
		await expect(outbox.recordAndApply(runId, streamId, stepKey, 0, effects)).rejects.toThrow(PreconditionFailedError);
		expect(await outbox.store.listPendingSteps(runId)).toHaveLength(1);
		await events.compareAndSetRecord("ns", "later", null, 1);
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(0);
		expect(await events.getRecord("ns", "first")).toMatchObject({ version: 1, value: 1 });
		expect(await events.getRecord("ns", "later")).toMatchObject({ version: 2, value: 2 });
	});

	it("does not rerun CAS for an already applied step after reopening", async () => {
		const events = memoryStore();
		const outbox = createEffectsOutbox({ events });
		const effects = [createRecord];
		await outbox.recordAndApply(runId, streamId, stepKey, 0, effects);
		const reopened = createEffectsOutbox({ events, store: outbox.store });
		await expect(reopened.recordAndApply(runId, streamId, stepKey, 0, effects)).resolves.toEqual({ appendRanges: [] });
		expect(await events.getRecord("ns", "chain")).toMatchObject({ version: 1, value: 1 });
		await events.compareAndSetRecord("ns", "chain", 1, null);
		await expect(reopened.recordAndApply(runId, streamId, stepKey, 0, effects)).resolves.toEqual({ appendRanges: [] });
		expect(await events.getRecord("ns", "chain")).toBeUndefined();
	});

	it("retains the applied receipt when two outboxes record the same CAS step concurrently", async () => {
		const events = memoryStore();
		const store = createMemoryOutboxStore();
		const first = createEffectsOutbox({ events, store });
		const second = createEffectsOutbox({ events, store });
		const results = await Promise.allSettled([
			first.recordAndApply(runId, streamId, stepKey, 0, [createRecord]),
			second.recordAndApply(runId, streamId, stepKey, 0, [createRecord]),
		]);
		const reopened = createEffectsOutbox({ events, store });
		await expect(reopened.recordAndApply(runId, streamId, stepKey, 0, [createRecord])).resolves.toEqual({
			appendRanges: [],
		});
		expect(results).toEqual([
			{ status: "fulfilled", value: { appendRanges: [] } },
			{ status: "fulfilled", value: { appendRanges: [] } },
		]);
		expect(await events.getRecord("ns", "chain")).toMatchObject({ version: 1, value: 1 });
		expect(await events.compareAndSetRecord("ns", "chain", 1, null)).toEqual({ ok: true, version: 2 });
		await reopened.recordAndApply(runId, streamId, stepKey, 0, [createRecord]);
		expect(await events.getRecord("ns", "chain")).toBeUndefined();
	});

	it("does not replay an inbox effect while its original recorded application is finishing", async () => {
		const store = createMemoryOutboxStore();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let effectsApplied = 0;
		const options = {
			events: memoryStore(),
			store,
			async applyInboxEffect() {
				effectsApplied++;
				entered.resolve();
				await release.promise;
			},
		};
		const applying = createEffectsOutbox(options).recordAndApply(runId, streamId, stepKey, 0, [
			{ kind: "inbox.deliver", ids: [asInboxId("inbox")] },
		]);
		await entered.promise;
		const reopening = createEffectsOutbox(options).flushReopenBarrier(runId, streamId);
		release.resolve();
		expect(await Promise.all([applying, reopening])).toEqual([{ appendRanges: [] }, 0]);
		expect(effectsApplied).toBe(1);
	});

	it("keeps a pending receipt when overlapping recovery calls cannot verify its CAS", async () => {
		const events = memoryStore();
		const store = createMemoryOutboxStore();
		await events.compareAndSetRecord("ns", "chain", null, "other writer");
		await store.recordCompletedStep({ runId, stepKey, ordinal: 0, effects: [createRecord] });
		const first = createEffectsOutbox({ events, store });
		const second = createEffectsOutbox({ events, store });
		const results = await Promise.allSettled([
			first.recordAndApply(runId, streamId, stepKey, 0, [createRecord]),
			second.flushReopenBarrier(runId, streamId),
		]);
		expect(results).toEqual([
			{ status: "rejected", reason: expect.any(PreconditionFailedError) },
			{ status: "rejected", reason: expect.any(PreconditionFailedError) },
		]);
		expect(await store.listPendingSteps(runId)).toMatchObject([{ effects: [createRecord], applied: false }]);
		expect(await events.getRecord("ns", "chain")).toMatchObject({ version: 1, value: "other writer" });
	});

	it("recovers a same-record CAS chain from a legacy store after losing the step acknowledgement", async () => {
		const events = memoryStore();
		const memory = createMemoryOutboxStore();
		const effects = [createRecord, append, updateRecord, { ...updateRecord, expectedVersion: 2, value: 3 }];
		const store = {
			recordCompletedStep: memory.recordCompletedStep,
			listPendingSteps: memory.listPendingSteps,
			async markStepApplied() {
				throw new Error("lost step acknowledgement");
			},
		};
		const interrupted = createEffectsOutbox({ events, store });
		await expect(interrupted.recordAndApply(runId, streamId, stepKey, 0, effects)).rejects.toThrow(
			"lost step acknowledgement",
		);
		expect(await events.getRecord("ns", "chain")).toMatchObject({ version: 3, value: 3 });
		const reopened = createEffectsOutbox({ events, store: { ...store, markStepApplied: memory.markStepApplied } });
		expect(await reopened.flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await reopened.flushReopenBarrier(runId, streamId)).toBe(0);
		expect(await events.getRecord("ns", "chain")).toMatchObject({ version: 3, value: 3 });
		expect((await events.read(streamId)).map((event) => event.payload)).toEqual([1]);
	});

	it("keeps the recorded effects when retrying a pending CAS step", async () => {
		const events = memoryStore();
		const store = createMemoryOutboxStore();
		await store.recordCompletedStep({ runId, stepKey, ordinal: 0, effects: [createRecord, updateRecord] });
		await events.compareAndSetRecord("ns", "chain", null, 1);
		const outbox = createEffectsOutbox({ events, store });
		await outbox.recordAndApply(runId, streamId, stepKey, 0, [{ ...createRecord, key: "unrecorded" }]);
		expect(await events.getRecord("ns", "unrecorded")).toBeUndefined();
		expect(await events.getRecord("ns", "chain")).toMatchObject({ version: 2, value: 2 });
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(0);
	});

	it("does not recreate a record deleted before the step acknowledgement was lost", async () => {
		const events = memoryStore();
		const store = createMemoryOutboxStore();
		const interrupted = createEffectsOutbox({
			events,
			store: {
				...store,
				async markStepApplied() {
					throw new Error("lost step acknowledgement");
				},
			},
		});
		await expect(
			interrupted.recordAndApply(runId, streamId, stepKey, 0, [createRecord, { ...updateRecord, value: null }]),
		).rejects.toThrow("lost step acknowledgement");
		expect(await events.getRecord("ns", "chain")).toBeUndefined();
		expect(await createEffectsOutbox({ events, store }).flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await events.getRecord("ns", "chain")).toBeUndefined();
		expect(await events.compareAndSetRecord("ns", "chain", null, 3)).toEqual({ ok: true, version: 3 });
	});

	it.each([
		{ interruption: "before the first CAS", recordCreated: false },
		{ interruption: "before the checkpoint", recordCreated: true },
		{ interruption: "after the checkpoint", recordCreated: true },
		{ interruption: "after deletion", recordCreated: false },
		{ interruption: "during step acknowledgement", recordCreated: false },
	])("recovers a legacy create-delete step interrupted $interruption", async ({ interruption, recordCreated }) => {
		const events = memoryStore();
		const memory = createMemoryOutboxStore();
		const store = {
			recordCompletedStep: memory.recordCompletedStep,
			listPendingSteps: memory.listPendingSteps,
			markStepApplied: memory.markStepApplied,
		};
		const failure = new Error("lost acknowledgement");
		const interrupted = createEffectsOutbox({
			events: {
				...events,
				async compareAndSetRecord(namespace, key, expectedVersion, value) {
					if (interruption === "before the first CAS") throw failure;
					const result = await events.compareAndSetRecord(namespace, key, expectedVersion, value);
					if (interruption === "after deletion" && value === null) throw failure;
					return result;
				},
				async putSnapshot(...args) {
					if (interruption === "before the checkpoint") throw failure;
					await events.putSnapshot(...args);
					if (interruption === "after the checkpoint") throw failure;
				},
			},
			store: {
				...store,
				async markStepApplied(runId, stepKey) {
					if (interruption === "during step acknowledgement") throw failure;
					await store.markStepApplied(runId, stepKey);
				},
			},
		});
		const effects = [createRecord, { ...updateRecord, value: null }];
		await expect(interrupted.recordAndApply(runId, streamId, stepKey, 0, effects)).rejects.toBe(failure);
		expect(await events.getRecord("ns", "chain")).toEqual(
			recordCreated ? { namespace: "ns", key: "chain", version: 1, value: 1 } : undefined,
		);
		expect(await store.listPendingSteps(runId)).toHaveLength(1);
		const reopened = createEffectsOutbox({ events, store });
		expect(await reopened.flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await reopened.flushReopenBarrier(runId, streamId)).toBe(0);
		expect(await events.read(streamId)).toEqual([]);
		expect(await events.getRecord("ns", "chain")).toBeUndefined();
		expect(await events.compareAndSetRecord("ns", "chain", null, 3)).toEqual({ ok: true, version: 3 });
	});

	it("recovers when CAS progress fails to persist before the next effect", async () => {
		const events = memoryStore();
		const store = createMemoryOutboxStore();
		const interrupted = createEffectsOutbox({
			events,
			store: {
				...store,
				async markCasApplied() {
					throw new Error("lost CAS progress");
				},
			},
		});
		await expect(
			interrupted.recordAndApply(runId, streamId, stepKey, 0, [createRecord, { ...updateRecord, value: null }]),
		).rejects.toThrow("lost CAS progress");
		expect(await events.getRecord("ns", "chain")).toMatchObject({ version: 1, value: 1 });
		expect(await createEffectsOutbox({ events, store }).flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await events.getRecord("ns", "chain")).toBeUndefined();
		expect(await events.compareAndSetRecord("ns", "chain", null, 3)).toEqual({ ok: true, version: 3 });
	});

	it("keeps later CAS progress when an earlier acknowledgement is retried", async () => {
		const events = memoryStore();
		const store = createMemoryOutboxStore();
		const interrupted = createEffectsOutbox({
			events,
			store: {
				...store,
				async markStepApplied() {
					throw new Error("lost step acknowledgement");
				},
			},
		});
		await expect(interrupted.recordAndApply(runId, streamId, stepKey, 0, [createRecord, updateRecord])).rejects.toThrow(
			"lost step acknowledgement",
		);
		await store.markCasApplied?.(runId, stepKey, 0);
		expect(await events.compareAndSetRecord("ns", "chain", 2, 4)).toEqual({ ok: true, version: 3 });
		expect(await createEffectsOutbox({ events, store }).flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await events.getRecord("ns", "chain")).toMatchObject({ version: 3, value: 4 });
	});

	it.each([
		{ next: { ...updateRecord, expectedVersion: 2, value: "different" }, version: 3 },
		{ next: { ...updateRecord, expectedVersion: 3 }, version: 4 },
	])("retains a legacy CAS chain on a genuine conflict at version $version", async ({ next, version }) => {
		const events = memoryStore();
		const store = createMemoryOutboxStore();
		await store.recordCompletedStep({
			runId,
			stepKey,
			ordinal: 0,
			effects: [{ ...updateRecord, value: 1 }, next],
		});
		await events.compareAndSetRecord("ns", "chain", null, 0);
		await events.compareAndSetRecord("ns", "chain", 1, 1);
		await events.compareAndSetRecord("ns", "chain", 2, 2);
		if (version === 4) await events.compareAndSetRecord("ns", "chain", 3, 2);
		const outbox = createEffectsOutbox({ events, store });
		await expect(outbox.flushReopenBarrier(runId, streamId)).rejects.toThrow(PreconditionFailedError);
		expect(await events.getRecord("ns", "chain")).toMatchObject({ version, value: 2 });
		expect(await store.listPendingSteps(runId)).toHaveLength(1);
	});

	it("removes a fresh step rejected by its first CAS precondition", async () => {
		const outbox = createEffectsOutbox({ events: memoryStore() });
		await expect(
			outbox.recordAndApply(runId, streamId, stepKey, 0, [
				{ kind: "record.cas", namespace: "ns", key: "first", expectedVersion: 1, value: 2 },
			]),
		).rejects.toThrow(PreconditionFailedError);
		expect(await outbox.store.listPendingSteps(runId)).toEqual([]);
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(0);
	});

	it("reopens pending work after the first inbox callback applies and throws a typed error", async () => {
		const events = memoryStore();
		const store = createMemoryOutboxStore();
		const failure = new PreconditionFailedError("inbox acknowledgement lost after delivery");
		let failAfterDelivery = true;
		const options = {
			events,
			store,
			async applyInboxEffect() {
				await events.compareAndSetRecord("inbox", "delivered", null, { runId, stepKey });
				if (failAfterDelivery) {
					failAfterDelivery = false;
					throw failure;
				}
			},
		};
		const outbox = createEffectsOutbox(options);
		await expect(
			outbox.recordAndApply(runId, streamId, stepKey, 0, [
				{ kind: "inbox.deliver", ids: [asInboxId("delivered")] },
				append,
			]),
		).rejects.toBe(failure);
		expect(await events.getRecord("inbox", "delivered")).toMatchObject({ version: 1, value: { runId, stepKey } });
		expect(await events.read(streamId)).toEqual([]);
		expect(await store.listPendingSteps(runId)).toHaveLength(1);
		const reopened = createEffectsOutbox(options);
		expect(await reopened.flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await reopened.flushReopenBarrier(runId, streamId)).toBe(0);
		expect(await events.getRecord("inbox", "delivered")).toMatchObject({ version: 1, value: { runId, stepKey } });
		expect((await events.read(streamId)).map((event) => event.payload)).toEqual([1]);
	});

	for (const effect of unsupported.filter((effect) => effect.kind === "signal" || effect.kind === "child.start")) {
		it(`retains the first ${effect.kind} callback when it applies and throws a typed error`, async () => {
			const events = memoryStore();
			let failAfterApply = true;
			async function apply() {
				await events.compareAndSetRecord("execution", "accepted", null, 1);
				if (failAfterApply) {
					failAfterApply = false;
					throw new PreconditionFailedError("execution acknowledgement lost after apply");
				}
			}
			const outbox = createEffectsOutbox({
				events,
				execution: {
					async signal() {
						await apply();
						return "duplicate";
					},
					async startRun(spec) {
						await apply();
						return { runId: spec.runId, deduplicated: true };
					},
				},
			});
			await expect(outbox.recordAndApply(runId, streamId, stepKey, 0, [effect])).rejects.toThrow(
				PreconditionFailedError,
			);
			expect(await events.getRecord("execution", "accepted")).toMatchObject({ version: 1, value: 1 });
			expect(await outbox.store.listPendingSteps(runId)).toHaveLength(1);
			expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(1);
			expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(0);
			expect(await events.getRecord("execution", "accepted")).toMatchObject({ version: 1, value: 1 });
		});
	}

	it("retains a first snapshot whose adapter applies and throws a typed error", async () => {
		const events = memoryStore();
		let failAfterApply = true;
		const outbox = createEffectsOutbox({
			events: {
				...events,
				async putSnapshot(...args) {
					await events.putSnapshot(...args);
					if (failAfterApply) {
						failAfterApply = false;
						throw new PreconditionFailedError("snapshot acknowledgement lost after apply");
					}
				},
			},
		});
		await expect(
			outbox.recordAndApply(runId, streamId, stepKey, 0, [
				{ kind: "snapshot", streamId, snapshotKind: "state", seq: 0, value: 1 },
			]),
		).rejects.toThrow(PreconditionFailedError);
		expect(await events.getSnapshot(streamId, "state")).toEqual({ seq: 0, value: 1 });
		expect(await outbox.store.listPendingSteps(runId)).toHaveLength(1);
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(0);
		expect(await events.getSnapshot(streamId, "state")).toEqual({ seq: 0, value: 1 });
	});

	it("retains a first CAS whose adapter applies and throws instead of returning a rejection", async () => {
		const events = memoryStore();
		let failAfterApply = true;
		const outbox = createEffectsOutbox({
			events: {
				...events,
				async compareAndSetRecord(...args) {
					const result = await events.compareAndSetRecord(...args);
					if (failAfterApply) {
						failAfterApply = false;
						throw new PreconditionFailedError("CAS acknowledgement lost after apply");
					}
					return result;
				},
			},
		});
		await expect(
			outbox.recordAndApply(runId, streamId, stepKey, 0, [
				{ kind: "record.cas", namespace: "ns", key: "first", expectedVersion: null, value: 1 },
			]),
		).rejects.toThrow(PreconditionFailedError);
		expect(await events.getRecord("ns", "first")).toMatchObject({ version: 1, value: 1 });
		expect(await outbox.store.listPendingSteps(runId)).toHaveLength(1);
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(0);
		expect(await events.getRecord("ns", "first")).toMatchObject({ version: 1, value: 1 });
	});

	it("removes a fresh step rejected by its first append precondition", async () => {
		const events = memoryStore();
		await events.append(streamId, [{ type: "prior", payload: 0, schemaVersion: 1 }]);
		const outbox = createEffectsOutbox({ events });
		await expect(outbox.recordAndApply(runId, streamId, stepKey, 0, [append])).rejects.toThrow(
			ExpectedHeadMismatchError,
		);
		expect(await outbox.store.listPendingSteps(runId)).toEqual([]);
		await expect(outbox.applyEffects(runId, streamId, asStepKey("direct-rejection"), [append])).rejects.toThrow(
			ExpectedHeadMismatchError,
		);
		expect((await events.read(streamId)).map((event) => event.payload)).toEqual([0]);
	});

	it("retains prior effects when a later append rejects its head precondition", async () => {
		const events = memoryStore();
		const outbox = createEffectsOutbox({ events });
		await expect(
			outbox.recordAndApply(runId, streamId, stepKey, 0, [
				append,
				{ kind: "append", streamId, events: [{ type: "later", payload: 2, schemaVersion: 1 }], expectedHeadSeq: 0 },
			]),
		).rejects.toThrow(ExpectedHeadMismatchError);
		expect(await outbox.store.listPendingSteps(runId)).toHaveLength(1);
		await expect(outbox.flushReopenBarrier(runId, streamId)).rejects.toThrow(ExpectedHeadMismatchError);
		expect(await outbox.store.listPendingSteps(runId)).toHaveLength(1);
		expect((await events.read(streamId)).map((event) => event.payload)).toEqual([1]);
	});

	it("retains an uncertain first append and recovers after the acknowledgement is lost", async () => {
		const events = memoryStore();
		let loseAcknowledgement = true;
		const outbox = createEffectsOutbox({
			events: {
				...events,
				async append(...args) {
					const result = await events.append(...args);
					if (loseAcknowledgement) {
						loseAcknowledgement = false;
						throw new Error("lost append acknowledgement");
					}
					return result;
				},
			},
		});
		await expect(outbox.recordAndApply(runId, streamId, stepKey, 0, [append])).rejects.toThrow(
			"lost append acknowledgement",
		);
		expect(await outbox.store.listPendingSteps(runId)).toHaveLength(1);
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(1);
		expect(await outbox.flushReopenBarrier(runId, streamId)).toBe(0);
		expect((await events.read(streamId)).map((event) => event.payload)).toEqual([1]);
	});
});
