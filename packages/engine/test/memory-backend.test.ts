import { describe, expect, it } from "vitest";
import {
	type CommitEffect,
	ExpectedHeadMismatchError,
	InvalidCommitEffectError,
	LeaseLostError,
	MemoryJournalBackend,
	PreconditionFailedError,
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	assertValidEffectsForPolicy,
	memoryEngine,
} from "../src/index.ts";

describe("@evu/engine MemoryJournalBackend state transitions and invariants", () => {
	it("keeps nested journal errors detached from callers", async () => {
		const engine = await memoryEngine();
		const runId = asRunId("detached-error");
		try {
			engine.execution.registerHandler({
				name: "failing-step",
				version: 1,
				async run(ctx) {
					const outcome = await ctx.step(
						asStepKey("fail"),
						"safe",
						async () => {
							throw new Error("outer", { cause: new Error("inner") });
						},
						{ kind: "custom" },
					);
					if (outcome.status !== "failed") throw new Error("Expected the step to fail");
					Object.assign(outcome.error.cause!, { message: "modified after the step" });
					return null;
				},
			});
			await engine.execution.startRun({
				streamId: asStreamId("detached-error-stream"),
				runId,
				requestId: asRequestId("detached-error-request"),
				handler: "failing-step",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			expect(await engine.execution.waitForRun(runId)).toMatchObject({ status: "completed" });
			const [row] = await engine.inspect.getJournal(runId);
			expect(row!.error?.cause?.message).toBe("inner");
			Object.assign(row!.error!.cause!, { message: "modified after reading" });
			expect((await engine.inspect.getJournal(runId))[0]!.error?.cause?.message).toBe("inner");
		} finally {
			await engine.close();
		}
	});

	it("C5: fork-of-fork narrows maxSeq with Math.min for both events and snapshots", async () => {
		const backend = new MemoryJournalBackend();
		const g = asStreamId("grandparent");
		const p = asStreamId("parent");
		const c = asStreamId("child");
		await backend.events.createStream(g);
		await backend.events.append(
			g,
			Array.from({ length: 10 }, (_, i) => ({
				type: i % 2 === 0 ? "even" : "odd",
				payload: `g${i + 1}`,
				schemaVersion: 1,
			})),
		);
		await backend.events.putSnapshot(g, "s", 4, "g4");
		await backend.events.putSnapshot(g, "s", 4, "g4-updated");
		await backend.events.putSnapshot(g, "s", 7, "g7");
		await backend.events.createStream(p, { fork: { parentId: g, forkSeq: 8 } });
		await backend.events.append(p, [{ type: "even", payload: "p9", schemaVersion: 1 }]);
		await backend.events.putSnapshot(p, "s", 9, "p9");
		await backend.events.createStream(c, { fork: { parentId: p, forkSeq: 5 } });
		await backend.events.append(c, [{ type: "even", payload: "c6", schemaVersion: 1 }]);

		const childEvents = await backend.events.read(c);
		expect(childEvents.map((e) => [e.seq, e.payload])).toEqual([
			[1, "g1"],
			[2, "g2"],
			[3, "g3"],
			[4, "g4"],
			[5, "g5"],
			[6, "c6"],
		]);
		expect(await backend.events.getSnapshot(c, "s")).toEqual({ seq: 4, value: "g4-updated" });
		expect(await backend.events.getSnapshot(c, "s", 3)).toBeUndefined();
		expect(await backend.events.getSnapshot(p, "s", 8)).toEqual({ seq: 7, value: "g7" });

		// Stream creation validation & read filters
		expect(await backend.events.getStream(asStreamId("missing"))).toBeUndefined();
		expect(await backend.events.read(asStreamId("missing"))).toEqual([]);
		await expect(
			backend.events.createStream(asStreamId("bad1"), { fork: { parentId: asStreamId("nope"), forkSeq: 0 } }),
		).rejects.toThrow();
		await expect(
			backend.events.createStream(asStreamId("bad2"), { fork: { parentId: g, forkSeq: 99 } }),
		).rejects.toThrow(RangeError);
		await expect(backend.events.createStream(c, { fork: { parentId: g, forkSeq: 5 } })).rejects.toThrow(
			PreconditionFailedError,
		);
		expect((await backend.events.createStream(c, { fork: { parentId: p, forkSeq: 5 } })).streamId).toBe(c);
		expect(
			(await backend.events.read(c, { afterSeq: 2, upToSeq: 5, types: ["even"], limit: 1 })).map((e) => e.seq),
		).toEqual([3]);
		expect((await backend.events.findLast(c, { types: ["odd"], upToSeq: 5 }))?.seq).toBe(4);
		expect((await backend.events.findLast(g))?.seq).toBe(10);
	});

	it("M1, M2, M3: record CAS tombstones prevent ABA, code-unit sorting, empty and idempotent appends", async () => {
		const backend = new MemoryJournalBackend();
		expect(await backend.events.compareAndSetRecord("ns", "missing", null, null)).toEqual({
			ok: false,
			currentVersion: null,
		});
		expect(await backend.events.compareAndSetRecord("ns", "k", null, "v1")).toEqual({ ok: true, version: 1 });
		expect(await backend.events.compareAndSetRecord("ns", "k", 1, null)).toEqual({ ok: true, version: 2 });
		expect(await backend.events.getRecord("ns", "k")).toBeUndefined();
		expect(await backend.events.compareAndSetRecord("ns", "k", 1, "stale")).toEqual({
			ok: false,
			currentVersion: null,
		});
		// Recreate must bump monotonic version past tombstone (3, never 1)
		expect(await backend.events.compareAndSetRecord("ns", "k", null, "v3")).toEqual({ ok: true, version: 3 });
		expect(await backend.events.compareAndSetRecord("ns", "k", 1, "aba")).toEqual({ ok: false, currentVersion: 3 });

		await backend.events.compareAndSetRecord("ns", "B", null, 1);
		await backend.events.compareAndSetRecord("ns", "a", null, 2);
		await backend.events.compareAndSetRecord("ns", "pre/1", null, 3);
		await backend.events.compareAndSetRecord("other", "x", null, 4);
		const listed = await backend.events.listRecords("ns");
		expect(listed.map((r) => r.key)).toEqual(["B", "a", "k", "pre/1"]);
		expect((await backend.events.listRecords("ns", { prefix: "pre/", limit: 1 })).map((r) => r.key)).toEqual(["pre/1"]);
		expect((await backend.events.listRecords("ns", { limit: 2 })).map((r) => r.key)).toEqual(["B", "a"]);

		// Empty append & idempotency digest/headSeq checks
		const s = asStreamId("s-emp");
		await backend.events.createStream(s);
		expect(await backend.events.append(s, [])).toEqual({ firstSeq: 1, lastSeq: 0, headSeq: 0 });
		const idemp = { runId: asRunId("r1"), stepKey: asStepKey("k1"), effectIdx: 0 };
		const first = await backend.events.append(s, [{ type: "e", payload: 1, schemaVersion: 1, meta: { m: 1 } }], {
			idempotency: idemp,
		});
		expect(first).toEqual({ firstSeq: 1, lastSeq: 1, headSeq: 1 });
		await backend.events.append(s, [{ type: "e", payload: 2, schemaVersion: 1 }]);
		// Retrying idempotent append returns original range + REAL current headSeq (2)
		expect(
			await backend.events.append(s, [{ type: "e", payload: 1, schemaVersion: 1, meta: { m: 1 } }], {
				idempotency: idemp,
			}),
		).toEqual({
			firstSeq: 1,
			lastSeq: 1,
			headSeq: 2,
		});
		// Conflicting payload or streamId fails
		await expect(
			backend.events.append(s, [{ type: "e", payload: 999, schemaVersion: 1 }], { idempotency: idemp }),
		).rejects.toThrow(PreconditionFailedError);
		await expect(
			backend.events.append(s, [{ type: "e", payload: 3, schemaVersion: 1 }], { expectedHeadSeq: 0 }),
		).rejects.toThrow(ExpectedHeadMismatchError);
	});

	it.each(["new", "existing"] as const)(
		"rejects an invalid event batch without changing stream history when the stream is %s",
		async (state) => {
			const { events } = new MemoryJournalBackend();
			const streamId = asStreamId("atomic-append");
			const draft = { type: "item", schemaVersion: 1 };
			if (state === "existing") await events.append(streamId, [{ ...draft, payload: "recorded" }]);
			const history = await events.read(streamId);
			const stream = await events.getStream(streamId);
			const expectedHeadSeq = history.length;

			await expect(
				events.append(
					streamId,
					[
						{ ...draft, payload: "discarded" },
						{ ...draft, payload: NaN },
					],
					{ expectedHeadSeq },
				),
			).rejects.toThrow("non-finite");
			expect(await events.read(streamId)).toEqual(history);
			expect(await events.getStream(streamId)).toEqual(stream);

			const seq = expectedHeadSeq + 1;
			expect(await events.append(streamId, [{ ...draft, payload: "retry" }], { expectedHeadSeq })).toEqual({
				firstSeq: seq,
				lastSeq: seq,
				headSeq: seq,
			});
			expect(
				(await events.read(streamId, { afterSeq: expectedHeadSeq })).map(({ seq, payload }) => ({ seq, payload })),
			).toEqual([{ seq, payload: "retry" }]);
		},
	);

	it.each(["snapshot", "record", "outcome"] as const)(
		"keeps journal commit effects unpublished when %s JSON is invalid",
		async (invalid) => {
			const backend = new MemoryJournalBackend();
			const streamId = asStreamId("journal-atomic-append");
			const runId = asRunId("journal-atomic-run");
			await backend.startRun(
				{
					streamId,
					runId,
					requestId: asRequestId("request"),
					handler: "handler",
					input: null,
					pinned: null,
					startSeq: 0,
				},
				100,
			);
			const claimed = (await backend.claimRun(runId, "worker", 5000, 100))!;
			const entry = {
				stepKey: asStepKey("step"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: null,
				handlerVersion: 1,
				startedAt: 100,
				completedAt: 100,
			} as const;
			const draft = { type: "item", schemaVersion: 1 };
			const effects: CommitEffect[] = [
				{ kind: "append", streamId, expectedHeadSeq: 0, events: [{ ...draft, payload: "discarded" }] },
			];
			if (invalid === "snapshot") effects.push({ kind: "snapshot", streamId, snapshotKind: "state", value: NaN });
			if (invalid === "record")
				effects.push({ kind: "record.cas", namespace: "state", key: "key", expectedVersion: null, value: NaN });

			await expect(
				backend.commitStepOutcome(
					runId,
					claimed.leaseEpoch,
					invalid === "outcome" ? { ...entry, value: NaN } : entry,
					effects,
					100,
				),
			).rejects.toThrow("non-finite");
			expect(await backend.events.read(streamId)).toEqual([]);
			expect(await backend.getJournal(runId)).toEqual([]);

			const retry: CommitEffect[] = [
				{ kind: "append", streamId, expectedHeadSeq: 0, events: [{ ...draft, payload: "retry" }] },
			];
			const committed = await backend.commitStepOutcome(runId, claimed.leaseEpoch, entry, retry, 101);
			expect(committed.appendRanges).toEqual([{ streamId, firstSeq: 1, lastSeq: 1 }]);
			expect(await backend.commitStepOutcome(runId, claimed.leaseEpoch, entry, retry, 101)).toEqual(committed);
			expect((await backend.events.read(streamId)).map(({ seq, payload }) => ({ seq, payload }))).toEqual([
				{ seq: 1, payload: "retry" },
			]);
		},
	);

	it("C4, H10, M18: simulated atomic commit validation, policy checks, and lease ordering", async () => {
		const backend = new MemoryJournalBackend();
		const s = asStreamId("s-atom");
		const s2 = asStreamId("s-atom-2");
		await backend.events.createStream(s);
		await backend.events.createStream(s2);
		const r = asRunId("r-atom");
		await backend.startRun(
			{ streamId: s, runId: r, requestId: asRequestId("req"), handler: "h", input: null, pinned: null, startSeq: 0 },
			100,
		);
		const claimed = (await backend.claimRun(r, "w1", 5000, 100))!;

		// M18: LeaseLostError checked BEFORE InvalidCommitEffectError
		await expect(
			backend.commitStepOutcome(
				r,
				claimed.leaseEpoch + 99,
				{
					stepKey: asStepKey("k"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "tool",
					policy: "once",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 100,
					completedAt: 100,
				},
				[{ kind: "inbox.deliver", ids: [] }],
				100,
			),
		).rejects.toThrow(LeaseLostError);

		// H10: once rejects inbox.deliver, expectedHeadSeq, and record.cas (including expectedVersion: null)
		expect(() => assertValidEffectsForPolicy("once", [{ kind: "inbox.deliver", ids: [] }])).toThrow(
			InvalidCommitEffectError,
		);
		expect(() =>
			assertValidEffectsForPolicy("once", [
				{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: 1 },
			]),
		).toThrow(InvalidCommitEffectError);

		// C4: Two appends with same expectedHeadSeq fail atomically without landing first
		await expect(
			backend.commitStepOutcome(
				r,
				claimed.leaseEpoch,
				{
					stepKey: asStepKey("dup-head"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 100,
					completedAt: 100,
				},
				[
					{ kind: "append", streamId: s, expectedHeadSeq: 0, events: [{ type: "a", payload: 1, schemaVersion: 1 }] },
					{ kind: "append", streamId: s, expectedHeadSeq: 0, events: [{ type: "b", payload: 2, schemaVersion: 1 }] },
				],
				100,
			),
		).rejects.toThrow(ExpectedHeadMismatchError);
		expect(await backend.events.read(s)).toEqual([]);

		// C4: inbox.withdraw then inbox.deliver on same id fails atomically
		const adm = await backend.submitInbox(
			{ streamId: s, requestId: asRequestId("in1"), kind: "input", payload: "hi" },
			100,
		);
		expect(adm.status).toBe("admitted");
		const inboxId = adm.status === "admitted" ? adm.inboxId : asInboxId("x");
		await expect(
			backend.commitStepOutcome(
				r,
				claimed.leaseEpoch,
				{
					stepKey: asStepKey("wd-del"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 100,
					completedAt: 100,
				},
				[
					{ kind: "inbox.withdraw", ids: [inboxId], reason: "cancel" },
					{ kind: "inbox.deliver", ids: [inboxId] },
				],
				100,
			),
		).rejects.toThrow(PreconditionFailedError);
		expect((await backend.listInbox("stream", s, "pending")).length).toBe(1);

		// C4: Two record.cas on same key / deleting non-existent fails atomically
		await expect(
			backend.commitStepOutcome(
				r,
				claimed.leaseEpoch,
				{
					stepKey: asStepKey("cas-del"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 100,
					completedAt: 100,
				},
				[{ kind: "record.cas", namespace: "ns", key: "none", expectedVersion: null, value: null }],
				100,
			),
		).rejects.toThrow(PreconditionFailedError);
		await expect(
			backend.commitStepOutcome(
				r,
				claimed.leaseEpoch,
				{
					stepKey: asStepKey("cas-2"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 100,
					completedAt: 100,
				},
				[
					{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: "a" },
					{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: "b" },
				],
				100,
			),
		).rejects.toThrow(PreconditionFailedError);
		expect(await backend.events.getRecord("ns", "k")).toBeUndefined();

		// C4: conflicting child.start in batch or existing run fails
		await expect(
			backend.commitStepOutcome(
				r,
				claimed.leaseEpoch,
				{
					stepKey: asStepKey("child-dup"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 100,
					completedAt: 100,
				},
				[
					{
						kind: "child.start",
						spec: {
							streamId: s,
							runId: r,
							requestId: asRequestId("other"),
							handler: "h",
							input: null,
							pinned: null,
							startSeq: 0,
						},
					},
				],
				100,
			),
		).rejects.toThrow(PreconditionFailedError);
		await expect(
			backend.commitStepOutcome(
				r,
				claimed.leaseEpoch,
				{
					stepKey: asStepKey("child-dup2"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 100,
					completedAt: 100,
				},
				[
					{
						kind: "child.start",
						spec: {
							streamId: s,
							runId: asRunId("c-same"),
							requestId: asRequestId("req1"),
							handler: "h",
							input: null,
							pinned: null,
							startSeq: 0,
						},
					},
					{
						kind: "child.start",
						spec: {
							streamId: s,
							runId: asRunId("c-same"),
							requestId: asRequestId("req2"),
							handler: "h",
							input: null,
							pinned: null,
							startSeq: 0,
						},
					},
				],
				100,
			),
		).rejects.toThrow(PreconditionFailedError);

		// Valid batch with empty append + real append on other stream + snapshot + record.cas + inbox.deliver + signal + withdraw
		const adm2 = await backend.submitInbox(
			{ streamId: s, requestId: asRequestId("in2"), kind: "input", payload: "w" },
			100,
		);
		const inboxId2 = adm2.status === "admitted" ? adm2.inboxId : asInboxId("x2");
		const committed = await backend.commitStepOutcome(
			r,
			claimed.leaseEpoch,
			{
				stepKey: asStepKey("good"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: "done",
				handlerVersion: 1,
				startedAt: 100,
				completedAt: 100,
			},
			[
				{ kind: "append", streamId: s2, expectedHeadSeq: 0, events: [] },
				{ kind: "append", streamId: s2, expectedHeadSeq: 0, events: [{ type: "x", payload: 1, schemaVersion: 1 }] },
				{ kind: "snapshot", streamId: s2, snapshotKind: "snap", value: { ok: true } },
				{ kind: "record.cas", namespace: "ns", key: "k", expectedVersion: null, value: "v1" },
				{ kind: "inbox.deliver", ids: [inboxId] },
				{ kind: "inbox.withdraw", ids: [inboxId2], reason: "drop" },
				{ kind: "signal", runId: r, name: "ping", requestId: asRequestId("s-eff"), payload: 1 },
			],
			100,
		);
		expect(committed.appendRanges).toEqual([{ streamId: s2, firstSeq: 1, lastSeq: 1 }]);
		expect(committed.headSeq).toBe(1);

		// Idempotent repeat of same completed step at same epoch returns existing record without re-applying
		const repeat = await backend.commitStepOutcome(
			r,
			claimed.leaseEpoch,
			{
				stepKey: asStepKey("good"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: "done",
				handlerVersion: 1,
				startedAt: 100,
				completedAt: 100,
			},
			[],
			100,
		);
		expect(repeat.value).toBe("done");

		// Pre-seeded eventIdempotency skips expectedHeadSeq on retry (C4) and rejects conflicting digest (M3)
		await backend.events.append(s, [{ type: "ev", payload: "a", schemaVersion: 1 }], {
			idempotency: { runId: r, stepKey: asStepKey("retry-idemp"), effectIdx: 0 },
		});
		const retried = await backend.commitStepOutcome(
			r,
			claimed.leaseEpoch,
			{
				stepKey: asStepKey("retry-idemp"),
				scope: "",
				ordinalInScope: 1,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: "ok",
				handlerVersion: 1,
				startedAt: 100,
				completedAt: 100,
			},
			[{ kind: "append", streamId: s, expectedHeadSeq: 0, events: [{ type: "ev", payload: "a", schemaVersion: 1 }] }],
			100,
		);
		expect(retried.status).toBe("completed");
		await expect(
			backend.commitStepOutcome(
				r,
				claimed.leaseEpoch,
				{
					stepKey: asStepKey("retry-idemp-conflict"),
					scope: "",
					ordinalInScope: 2,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: "ok",
					handlerVersion: 1,
					startedAt: 100,
					completedAt: 100,
				},
				[{ kind: "append", streamId: s, events: [{ type: "ev", payload: "a", schemaVersion: 1 }] }],
				100,
			),
		).resolves.toBeDefined();
		await backend.events.append(s, [{ type: "ev", payload: "x", schemaVersion: 1 }], {
			idempotency: { runId: r, stepKey: asStepKey("conflict-k"), effectIdx: 0 },
		});
		await expect(
			backend.commitStepOutcome(
				r,
				claimed.leaseEpoch,
				{
					stepKey: asStepKey("conflict-k"),
					scope: "",
					ordinalInScope: 3,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: "ok",
					handlerVersion: 1,
					startedAt: 100,
					completedAt: 100,
				},
				[{ kind: "append", streamId: s, events: [{ type: "ev", payload: "DIFF", schemaVersion: 1 }] }],
				100,
			),
		).rejects.toThrow(PreconditionFailedError);

		// recordStepStarted does not overwrite completed row
		const preserved = await backend.recordStepStarted(r, claimed.leaseEpoch, {
			stepKey: asStepKey("good"),
			scope: "",
			ordinalInScope: 0,
			stepKind: "custom",
			policy: "safe",
			handlerVersion: 1,
			startedAt: 200,
		});
		expect(preserved.status).toBe("completed");
	});

	it("C3, H6-H9, M15, M19: signal idempotency, per-step expiry, multi-node reopen, transient rejections, id collisions", async () => {
		const backend = new MemoryJournalBackend();
		const s = asStreamId("s-misc");
		// M15: idle rejection is NOT cached forever
		expect(
			await backend.submitInbox(
				{ streamId: s, requestId: asRequestId("r-idle"), kind: "input", whenIdle: "reject", payload: 1 },
				10,
			),
		).toEqual({ status: "rejected", reason: "idle" });

		// Occupy generated id names to exercise collision loop
		await backend.startRun(
			{
				streamId: s,
				runId: asRunId("__ark_run_2"),
				requestId: asRequestId("pre-run"),
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			10,
		);
		// Same runId with different requestId throws (H7); same streamId+requestId deduplicates
		await expect(
			backend.startRun(
				{
					streamId: s,
					runId: asRunId("__ark_run_2"),
					requestId: asRequestId("other"),
					handler: "h",
					input: null,
					pinned: null,
					startSeq: 0,
				},
				10,
			),
		).rejects.toThrow(PreconditionFailedError);
		expect(
			await backend.startRun(
				{
					streamId: s,
					runId: asRunId("__ark_run_2"),
					requestId: asRequestId("pre-run"),
					handler: "h",
					input: null,
					pinned: null,
					startSeq: 0,
				},
				10,
			),
		).toEqual({ runId: asRunId("__ark_run_2"), deduplicated: true });

		// Now stream is busy -> busy rejection is NOT cached forever
		expect(
			await backend.submitInbox(
				{ streamId: s, requestId: asRequestId("r-busy"), kind: "input", whenBusy: "reject", payload: 1 },
				10,
			),
		).toEqual({ status: "rejected", reason: "busy" });
		// Admitted with payload conflict check
		const okAdmit = await backend.submitInbox(
			{
				streamId: s,
				requestId: asRequestId("r-ok"),
				kind: "input",
				whenBusy: "steer",
				onAbort: "keep",
				afterFailedRun: "keep",
				payload: { x: 1 },
			},
			10,
		);
		expect(okAdmit.status).toBe("admitted");
		expect(
			await backend.submitInbox({ streamId: s, requestId: asRequestId("r-ok"), kind: "input", payload: { x: 2 } }, 10),
		).toEqual({ status: "rejected", reason: "request_id_conflict" });

		// Signal validation & M19 & C3 & H8
		const r = asRunId("__ark_run_2");
		expect(await backend.deliverSignal(r, "", asRequestId("a"), 1, 10)).toBe("invalid");
		expect(await backend.deliverSignal(asRunId("missing"), "n", asRequestId("a"), 1, 10)).toBe("not_found");
		expect(await backend.deliverSignal(r, "sigA", asRequestId("sr1"), { v: 1 }, 10)).toBe("delivered");
		expect(await backend.deliverSignal(r, "sigB", asRequestId("sr1"), { v: 1 }, 10)).toBe("invalid");

		const claimed = (await backend.claimRun(r, "owner-A", 5000, 10))!;
		// C3: consumeSignal idempotently returns already-delivered signal for same stepKey
		const c1 = await backend.consumeSignal(r, claimed.leaseEpoch, asStepKey("w1"), "sigA", 10);
		const c2 = await backend.consumeSignal(r, claimed.leaseEpoch, asStepKey("w1"), "sigA", 10);
		expect(c1).toEqual(c2);

		// H8: expireSignal closes sigA until a NEW stepKey consumes/waits for sigA
		await backend.expireSignal(r, claimed.leaseEpoch, asStepKey("w1"), "sigA", 10);
		expect(await backend.deliverSignal(r, "sigA", asRequestId("sr2"), 2, 10)).toBe("closed");
		expect(await backend.consumeSignal(r, claimed.leaseEpoch, asStepKey("w2"), "sigA", 10)).toEqual({
			status: "pending",
		});
		expect(await backend.deliverSignal(r, "sigA", asRequestId("sr3"), 3, 10)).toBe("delivered");

		// H9: multi-node reopen with different ownerId leaves live lease running, while expired lease is recovered
		await backend.reopen(100, "owner-B");
		expect((await backend.getRun(r))?.state).toBe("running");
		await backend.reopen(10_000, "owner-B");
		expect((await backend.getRun(r))?.state).toBe("pending");

		// listRuns filters
		expect((await backend.listRuns({ streamId: s, states: ["pending"] })).length).toBe(1);
		expect((await backend.listRuns({ parentRunId: asRunId("none") })).length).toBe(0);
		expect(await backend.getJournal(asRunId("none"))).toEqual([]);
		expect(await backend.claimRun(asRunId("none"), "w", 100, 10)).toBeUndefined();
		expect(await backend.renewLease(asRunId("none"), "w", 1, 100, 10)).toBe(false);
		expect(await backend.drainCompletingRun(asRunId("none"), 10)).toBe(false);
		expect(await backend.resolveFault(asRunId("none"), "retry", 10)).toEqual([]);
		await backend.releaseRun(asRunId("none"), 1, 10);
	});

	it("covers remaining MemoryJournalBackend state transitions and edge branches", async () => {
		const backend = new MemoryJournalBackend();
		const s = asStreamId("s-b1");
		const s2 = asStreamId("s-b2");
		await backend.events.createStream(s, { metadata: { tag: "x" } });
		await backend.events.createStream(s2);
		await backend.events.putSnapshot(s, "k", 2, "newer");
		await backend.events.putSnapshot(s, "k", 1, "older");
		expect(await backend.events.getSnapshot(s, "k")).toEqual({ seq: 2, value: "newer" });

		// Collision loops in nextGeneratedInboxId & nextGeneratedRunId
		const state = backend.state;
		state.inbox.set(asInboxId("__ark_inbox_1"), {
			id: asInboxId("__ark_inbox_1"),
			targetKind: "stream",
			targetId: s,
			requestId: asRequestId("pre"),
			kind: "write",
			payload: null,
			policy: {},
			state: "delivered",
			ordinal: 0,
		});
		await backend.startRun(
			{
				streamId: s2,
				runId: asRunId("__ark_run_3"),
				requestId: asRequestId("r-pre"),
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			1,
		);
		const adm = await backend.submitInbox(
			{
				streamId: s,
				requestId: asRequestId("cont-1"),
				kind: "continue",
				payload: null,
				notify: { runId: asRunId("__ark_run_3"), name: "done" },
				startHandler: { handler: "h", input: null, pinned: null, abandonOnRestart: true, restartLimit: 2 },
			},
			1,
		);
		expect(adm.status).toBe("admitted");
		const admRunId = adm.status === "admitted" ? adm.runId! : asRunId("x");

		// Stream write submission when busy
		const wAdm = await backend.submitInbox(
			{ streamId: s, requestId: asRequestId("w-1"), kind: "write", payload: 1 },
			1,
		);
		expect(wAdm.status).toBe("admitted");

		// Test claimRun returns undefined for invalid states / live lease / unready suspended / busy writer
		const claimed = (await backend.claimRun(admRunId, "w1", 5000, 10))!;
		expect(await backend.claimRun(admRunId, "w2", 5000, 20)).toBeUndefined();
		await backend.addRunPatch(admRunId, claimed.leaseEpoch, "p1");
		await backend.addRunPatch(admRunId, claimed.leaseEpoch, "p1");

		// Withdraw non-pending inbox id is a no-op
		await backend.commitStepOutcome(
			admRunId,
			claimed.leaseEpoch,
			{
				stepKey: asStepKey("wd-noop"),
				scope: "",
				ordinalInScope: 0,
				stepKind: "custom",
				policy: "safe",
				status: "completed",
				value: null,
				handlerVersion: 1,
				startedAt: 10,
				completedAt: 10,
			},
			[{ kind: "inbox.withdraw", ids: [asInboxId("__ark_inbox_1")], reason: "already delivered" }],
			10,
		);

		// Cancel running run then reopen -> settles cancelled (and test reopen on sleeping gate)
		await backend.cancelRun(admRunId, "timeout", 15);
		await backend.reopen(20);
		expect((await backend.getRun(admRunId))?.state).toBe("terminal");
		expect(await backend.claimRun(admRunId, "w1", 5000, 20)).toBeUndefined();
		expect(await backend.countActiveRuns()).toBe(1);

		// Parked gate woken by reopen & signal arrival & expiredSignal reopened by newer waitMeta waiter
		const r2 = asRunId("__ark_run_3");
		const c2 = (await backend.claimRun(r2, "w1", 5000, 20))!;
		await backend.expireSignal(r2, c2.leaseEpoch, asStepKey("old-step"), "sigX", 20);
		await backend.suspendRun(
			r2,
			c2.leaseEpoch,
			"sleeping",
			1000,
			{
				signals: [{ stepKey: asStepKey("new-step"), name: "sigX" }],
				gates: [{ stepKey: asStepKey("g"), signals: ["gSig"], signalCursor: 0, registryVersion: 0 }],
			},
			20,
		);
		// Unready sleeping cannot be claimed
		expect(await backend.claimRun(r2, "w1", 5000, 25)).toBeUndefined();
		// Newer waiter in waitMeta reopens expired signal and wakes sleeping run!
		expect(await backend.deliverSignal(r2, "sigX", asRequestId("sx-1"), "v1", 25)).toBe("delivered");
		expect(await backend.deliverSignal(r2, "sigX", asRequestId("sx-2"), "v2", 26)).toBe("delivered");
		const c2b = (await backend.claimRun(r2, "w1", 5000, 26))!;
		// Two pending signals -> consumeSignal picks earliest ordinal (v1)
		expect(await backend.consumeSignal(r2, c2b.leaseEpoch, asStepKey("new-step"), "sigX", 26)).toMatchObject({
			status: "signaled",
			value: "v1",
		});
		// Re-park with gate & reopen wakes it
		await backend.expireSignal(r2, c2b.leaseEpoch, asStepKey("old-g"), "gSig", 26);
		await backend.suspendRun(
			r2,
			c2b.leaseEpoch,
			"sleeping",
			2000,
			{ gates: [{ stepKey: asStepKey("new-g"), signals: ["gSig"], signalCursor: 0, registryVersion: 0 }] },
			26,
		);
		expect(await backend.deliverSignal(r2, "gSig", asRequestId("gs-1"), 1, 27)).toBe("delivered");
		const c2c = (await backend.claimRun(r2, "w1", 5000, 27))!;
		await backend.suspendRun(
			r2,
			c2c.leaseEpoch,
			"sleeping",
			3000,
			{ gates: [{ stepKey: asStepKey("g2"), signals: ["other"], signalCursor: 999, registryVersion: 0 }] },
			27,
		);
		await backend.reopen(28);
		expect((await backend.getRun(r2))?.state).toBe("pending");

		// Children waits (any, failFast, empty, missing), completing drain=false, diamond cancel cascade, resolveFault abandon, cancelStream bg skip
		const sParent = asStreamId("s-par-b");
		const sOwned = asStreamId("s-owned-b");
		const rP = asRunId("rp");
		const rC1 = asRunId("rc1");
		const rC2 = asRunId("rc2");
		const rBg = asRunId("rbg");
		await backend.startRun(
			{
				streamId: sParent,
				runId: rP,
				requestId: asRequestId("rp"),
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			30,
		);
		await backend.startRun(
			{
				streamId: sOwned,
				runId: rC1,
				requestId: asRequestId("rc1"),
				parentRunId: rP,
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			30,
		);
		await backend.startRun(
			{
				streamId: sOwned,
				runId: rC2,
				requestId: asRequestId("rc2"),
				parentRunId: rP,
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			30,
		);
		await backend.startRun(
			{
				streamId: sParent,
				runId: rBg,
				requestId: asRequestId("rbg"),
				parentRunId: rP,
				isBackground: true,
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			30,
		);

		const cp = (await backend.claimRun(rP, "w1", 5000, 30))!;
		// Suspend waiting on empty runIds -> immediately ready!
		await backend.suspendRun(
			rP,
			cp.leaseEpoch,
			"waiting",
			undefined,
			{ children: [{ stepKey: asStepKey("wc0"), runIds: [], policy: "allSettled" }] },
			30,
		);
		expect((await backend.getRun(rP))?.state).toBe("pending");
		// Suspend waiting on missing child with policy "any" -> immediately ready!
		const cp2 = (await backend.claimRun(rP, "w1", 5000, 31))!;
		await backend.suspendRun(
			rP,
			cp2.leaseEpoch,
			"waiting",
			undefined,
			{ children: [{ stepKey: asStepKey("wc1"), runIds: [asRunId("ghost")], policy: "any" }] },
			31,
		);
		expect((await backend.getRun(rP))?.state).toBe("pending");
		// Suspend waiting on rC1+rC2 with policy "failFast", fail rC1 -> wakes!
		const cp3 = (await backend.claimRun(rP, "w1", 5000, 32))!;
		await backend.suspendRun(
			rP,
			cp3.leaseEpoch,
			"waiting",
			5000,
			{ children: [{ stepKey: asStepKey("wc2"), runIds: [rC1, rC2], policy: "failFast" }] },
			32,
		);
		expect(await backend.getNextWakeAt(32)).toBe(5000);
		const cc1 = (await backend.claimRun(rC1, "w1", 5000, 33))!;
		await backend.completeRun(rC1, cc1.leaseEpoch, { status: "failed", error: { name: "E", message: "boom" } }, 33);
		expect((await backend.findRunnableRuns(34)).some((x) => x.runId === rP)).toBe(true);
		const cp4 = (await backend.claimRun(rP, "w1", 5000, 34))!;
		// Claim rC2 so it is running; complete rP -> enters completing, drain returns false until rC2 finishes
		const cc2 = (await backend.claimRun(rC2, "w1", 5000, 34))!;
		const comp = await backend.completeRun(rP, cp4.leaseEpoch, { status: "completed", value: "ok" }, 35);
		expect(comp.state).toBe("completing");
		expect(await backend.drainCompletingRun(rP, 35)).toBe(false);
		expect(await backend.deliverSignal(rP, "late", asRequestId("sl"), 1, 35)).toBe("closed");

		// cancelStream without background skips rBg; cancelRun with cascadeBackground cancels rBg + diamond visited on sOwned
		await backend.cancelStream(sParent, "conversation_aborted", 36, { background: false });
		expect((await backend.getRun(rBg))?.state).toBe("pending");
		// Fault a new parent with a live running child, then resolveFault("abandon") -> cascades!
		const rF = asRunId("rf");
		const rFc = asRunId("rfc");
		await backend.startRun(
			{
				streamId: asStreamId("sf"),
				runId: rF,
				requestId: asRequestId("rf"),
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			40,
		);
		await backend.startRun(
			{
				streamId: asStreamId("sf-c"),
				runId: rFc,
				requestId: asRequestId("rfc"),
				parentRunId: rF,
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			40,
		);
		const cf = (await backend.claimRun(rF, "w1", 5000, 40))!;
		const cfc = (await backend.claimRun(rFc, "w1", 5000, 40))!;
		await backend.faultRun(rF, cf.leaseEpoch, { name: "E", message: "f" }, 41);
		const abandoned = await backend.resolveFault(rF, "abandon", 42);
		expect(abandoned).toContain(rFc);
		await backend.completeRun(rFc, cfc.leaseEpoch, { status: "cancelled", reason: "run_cancelled" }, 43);
		expect(await backend.drainCompletingRun(rF, 43)).toBe(true);

		// Cancel waiting parent while foreground child is running -> parent becomes completing (not terminal)
		const rW = asRunId("rw");
		const rWc = asRunId("rwc");
		const sW = asStreamId("sw");
		const sWc = asStreamId("swc");
		await backend.startRun(
			{ streamId: sW, runId: rW, requestId: asRequestId("rw"), handler: "h", input: null, pinned: null, startSeq: 0 },
			50,
		);
		await backend.startRun(
			{
				streamId: sWc,
				runId: rWc,
				requestId: asRequestId("rwc"),
				parentRunId: rW,
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			50,
		);
		// Also create an independent background run on owned child stream sWc
		const rWcBg = asRunId("rwc-bg");
		await backend.startRun(
			{
				streamId: sWc,
				runId: rWcBg,
				requestId: asRequestId("rwcbg"),
				isBackground: true,
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			50,
		);
		const cw = (await backend.claimRun(rW, "w1", 5000, 50))!;
		await backend.suspendRun(
			rW,
			cw.leaseEpoch,
			"waiting",
			undefined,
			{ children: [{ stepKey: asStepKey("j"), runIds: [rWc], policy: "allSettled" }] },
			50,
		);
		await backend.claimRun(rWc, "w1", 5000, 50);
		const aff = await backend.cancelRun(rW, "run_cancelled", 51, { cascadeBackground: false });
		expect(aff).toContain(rW);
		expect(aff).toContain(rWc);
		expect((await backend.getRun(rW))?.state).toBe("completing");
		expect((await backend.getRun(rWcBg))?.state).toBe("pending");
		await backend.cancelRun(rW, "run_cancelled", 52, { cascadeBackground: true });
		expect((await backend.getRun(rWcBg))?.state).toBe("terminal");

		// Two streams in listRuns filter (hit streamId mismatch & state mismatch)
		expect((await backend.listRuns({ streamId: sW, states: ["terminal"] })).length).toBe(0);
		// Two sleeping runs with different wakeAt so getNextWakeAt exercises both < and >=
		const rS1 = asRunId("rs1");
		const rS2 = asRunId("rs2");
		await backend.startRun(
			{
				streamId: asStreamId("ss1"),
				runId: rS1,
				requestId: asRequestId("rs1"),
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			60,
		);
		await backend.startRun(
			{
				streamId: asStreamId("ss2"),
				runId: rS2,
				requestId: asRequestId("rs2"),
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			60,
		);
		const cs1 = (await backend.claimRun(rS1, "w1", 5000, 60))!;
		const cs2 = (await backend.claimRun(rS2, "w1", 5000, 60))!;
		await backend.suspendRun(rS1, cs1.leaseEpoch, "sleeping", 3000, {}, 60);
		await backend.suspendRun(rS2, cs2.leaseEpoch, "sleeping", 2000, {}, 60);
		expect(await backend.getNextWakeAt(60)).toBe(2000);
		// Complete cc2 cleanup
		await backend.completeRun(rC2, cc2.leaseEpoch, { status: "completed", value: null }, 61);
		expect(await backend.drainCompletingRun(rP, 61)).toBe(true);

		// ENG-1a: canonicalJson serializes undefined array elements as null
		const { canonicalJson } = await import("../src/effects.ts");
		expect(canonicalJson([1, undefined, { b: 2, a: undefined }])).toBe('[1,null,{"b":2}]');

		// ENG-13: cancelRun on pending run with ABORT_HOOK_PATCH preserves pending state for abort hook execution
		const rPendAh = asRunId("r-pend-ah-mem");
		await backend.startRun(
			{
				streamId: asStreamId("ss-pend-ah"),
				runId: rPendAh,
				requestId: asRequestId("q-pend-ah"),
				handler: "h",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			70,
		);
		const cPendAh = (await backend.claimRun(rPendAh, "w1", 5000, 70))!;
		await backend.addRunPatch(rPendAh, cPendAh.leaseEpoch, "ark:abort_hook");
		await backend.releaseRun(rPendAh, cPendAh.leaseEpoch, 71);
		expect((await backend.getRun(rPendAh))?.state).toBe("pending");
		await backend.cancelRun(rPendAh, "run_cancelled", 72);
		const afterPendCancel = await backend.getRun(rPendAh);
		expect(afterPendCancel?.state).toBe("pending");
		expect(afterPendCancel?.cancelRequested).toBe(true);
		expect(afterPendCancel?.cancelReason).toBe("run_cancelled");

		// Check storage limits and stream owner conflicts.
		const sOwnedMem = asStreamId("s-mem-owned");
		await backend.events.createStream(sOwnedMem, { ownerRunId: asRunId("own-a") });
		await expect(backend.events.createStream(sOwnedMem, { ownerRunId: asRunId("own-b") })).rejects.toThrow(
			PreconditionFailedError,
		);
		await expect(backend.events.read(sOwnedMem, { limit: -1 })).rejects.toThrow(RangeError);
		await expect(backend.events.read(sOwnedMem, { limit: Number.NaN })).rejects.toThrow(RangeError);
		await expect(backend.events.listRecords("ns", { limit: 1.5 })).rejects.toThrow(RangeError);
		await expect(backend.events.listStreams!({ limit: -1 })).rejects.toThrow(RangeError);
	});
});
