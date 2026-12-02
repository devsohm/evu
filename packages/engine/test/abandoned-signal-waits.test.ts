import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEmptyMemoryState,
	createEngine,
	type JournalBackend,
	MemoryJournalBackend,
	PreconditionFailedError,
	type RunHandler,
} from "../src/index.ts";
import { IndexedDbJournalBackend } from "../src/stores/indexeddb.ts";
import { openNodeJsonlJournalBackend } from "../src/stores/jsonl/node.ts";
import { PostgresJournalBackend } from "../src/stores/postgres/store.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";
import { createPgTestPool, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();
const storeNames = ["memory", "sqlite", "jsonl", "indexeddb", "postgres-sql"] as const;

async function createSignalStore(store: (typeof storeNames)[number]) {
	const now = () => 1000;
	const dir = await makeTempDir("evu-signal-commit-");
	const memory = createEmptyMemoryState();
	const indexedDB = new IDBFactory();
	const postgres = store === "postgres-sql" ? createPgTestPool() : undefined;
	function openBackend(): Promise<JournalBackend> {
		switch (store) {
			case "memory":
				return Promise.resolve(new MemoryJournalBackend({ now }, memory));
			case "sqlite":
				return openNodeSqliteJournalBackend(join(dir, "journal.sqlite"), { now });
			case "jsonl":
				return openNodeJsonlJournalBackend(join(dir, "journal"), { now });
			case "indexeddb":
				return IndexedDbJournalBackend.open("signal-commit", { indexedDB, now });
			case "postgres-sql":
				return PostgresJournalBackend.open(postgres!.pool, { now });
		}
	}
	return { now, openBackend, closeStore: () => postgres?.closeRaw() };
}

it("keeps a queued signal available when a parallel wait is abandoned during lookup", async () => {
	const backend = new MemoryJournalBackend();
	const engine = await createEngine(backend, { leaseRenewMs: Infinity });
	const runId = asRunId("abandoned-signal-wait");
	const abandoned = asStepKey("abandoned");
	const fallback = asStepKey("fallback");
	const lookupEntered = Promise.withResolvers<void>();
	const releaseLookup = Promise.withResolvers<void>();
	const abandonedFinished = Promise.withResolvers<void>();

	async function holdFirstLookup() {
		lookupEntered.resolve();
		await releaseLookup.promise;
	}

	const listInbox = backend.listInbox.bind(backend);
	let heldLookup = false;
	backend.listInbox = async (...args) => {
		if (!heldLookup && args[0] === "run" && args[1] === runId) {
			heldLookup = true;
			await holdFirstLookup();
		}
		return listInbox(...args);
	};
	const consumeSignal = backend.consumeSignal.bind(backend);
	backend.consumeSignal = async (...args) => {
		if (args[2] === abandoned) await holdFirstLookup();
		return consumeSignal(...args);
	};

	try {
		engine.execution.registerHandler({
			name: "wait",
			version: 1,
			async run(ctx) {
				try {
					await ctx.all([
						async () => {
							try {
								return await ctx.waitForSignal(abandoned, "ready");
							} finally {
								abandonedFinished.resolve();
							}
						},
						async () => {
							await lookupEntered.promise;
							throw new Error("abandon the parallel wait");
						},
					]);
				} catch (error) {
					if (!(error instanceof Error) || error.message !== "abandon the parallel wait") throw error;
				}
				releaseLookup.resolve();
				await abandonedFinished.promise;
				return ctx.waitForSignal(fallback, "ready", 0);
			},
		});
		await engine.execution.startRun({
			streamId: asStreamId("abandoned-signal-wait"),
			requestId: asRequestId("start"),
			runId,
			handler: "wait",
			input: null,
			pinned: null,
			startSeq: 0,
		});
		expect(await engine.execution.signal(runId, "ready", asRequestId("ready"), "hello")).toBe("delivered");
		await engine.execution.resume();
		await expect(engine.execution.waitForRun(runId, AbortSignal.timeout(2000))).resolves.toEqual({
			status: "completed",
			value: { status: "signaled", value: "hello" },
		});
		expect(await engine.inspect.getJournal(runId)).toMatchObject([
			{ stepKey: fallback, status: "completed", value: { status: "signaled", value: "hello" } },
		]);
		expect(await engine.execution.listInbox("run", runId)).toMatchObject([
			{ state: "delivered", deliveredStepKey: fallback, payload: "hello" },
		]);
	} finally {
		releaseLookup.resolve();
		await engine.close();
	}
});

it("replays a pending signal after a crash before its wait commit", async () => {
	const backend = new MemoryJournalBackend();
	const firstEngine = await createEngine(backend, { leaseRenewMs: Infinity });
	const runId = asRunId("interrupted-signal-commit");
	const stepKey = asStepKey("reply");
	const beforeCommit = Promise.withResolvers<void>();
	const commitStepOutcome = backend.commitStepOutcome.bind(backend);
	let interrupted = false;
	backend.commitStepOutcome = async (...args) => {
		if (!interrupted && args[2].stepKey === stepKey && args[2].status === "completed") {
			interrupted = true;
			firstEngine.abortForCrashTest();
			beforeCommit.resolve();
			throw new Error("crashed before recording the wait outcome");
		}
		return commitStepOutcome(...args);
	};
	const handler: RunHandler = {
		name: "wait",
		version: 1,
		async run(ctx) {
			return ctx.waitForSignal(stepKey, "ready");
		},
	};
	try {
		firstEngine.execution.registerHandler(handler);
		await firstEngine.execution.startRun({
			streamId: asStreamId("interrupted-signal-commit"),
			requestId: asRequestId("start"),
			runId,
			handler: handler.name,
			input: null,
			pinned: null,
			startSeq: 0,
		});
		await firstEngine.execution.signal(runId, "ready", asRequestId("ready"), "hello");
		await firstEngine.execution.resume();
		await beforeCommit.promise;
		expect(await backend.listInbox("run", runId)).toMatchObject([{ state: "pending", payload: "hello" }]);
		expect(await backend.getJournal(runId)).toEqual([]);

		const reopened = await createEngine(backend, { leaseRenewMs: Infinity });
		try {
			reopened.execution.registerHandler(handler);
			await reopened.execution.resume();
			await expect(reopened.execution.waitForRun(runId, AbortSignal.timeout(2000))).resolves.toEqual({
				status: "completed",
				value: { status: "signaled", value: "hello" },
			});
			expect(await backend.listInbox("run", runId)).toMatchObject([
				{ state: "delivered", deliveredStepKey: stepKey, payload: "hello" },
			]);
			expect(await backend.getJournal(runId)).toMatchObject([{ stepKey, status: "completed" }]);
		} finally {
			await reopened.close();
		}
	} finally {
		await firstEngine.close();
	}
});

it.each(storeNames)("%s commits a queued receipt with its wait and reopens the expired name", async (store) => {
	const { now, openBackend, closeStore } = await createSignalStore(store);
	const backend = await openBackend();
	const engine = await createEngine(backend, { leaseRenewMs: Infinity });
	const runId = asRunId("reopen-expired-signal-name");
	try {
		engine.execution.registerHandler({
			name: "wait",
			version: 1,
			async run(ctx) {
				const wait = await ctx.waitForSignal(asStepKey("later"), "ready", 0);
				const next = await engine.execution.signal(runId, "ready", asRequestId("next"), "next");
				return { wait, next };
			},
		});
		await engine.execution.startRun({
			streamId: asStreamId("reopen-expired-signal-name"),
			requestId: asRequestId("start"),
			runId,
			handler: "wait",
			input: null,
			pinned: null,
			startSeq: 0,
		});
		expect(await engine.execution.signal(runId, "ready", asRequestId("ready"), "queued")).toBe("delivered");
		const claim = (await backend.claimRun(runId, "prior-worker", 100, now()))!;
		await backend.expireSignal(runId, claim.leaseEpoch, asStepKey("previous"), "ready", now());
		await backend.releaseRun?.(runId, claim.leaseEpoch, now());
		await engine.execution.resume();

		await expect(engine.execution.waitForRun(runId, AbortSignal.timeout(2000))).resolves.toEqual({
			status: "completed",
			value: { wait: { status: "signaled", value: "queued" }, next: "delivered" },
		});

		await engine.close();
		const reopened = await openBackend();
		try {
			const [settled, pending] = await reopened.listInbox("run", runId);
			expect(settled).toMatchObject({ state: "delivered", deliveredStepKey: asStepKey("later"), payload: "queued" });
			expect(pending).toMatchObject({ state: "pending", payload: "next" });
			expect(await reopened.getJournal(runId)).toMatchObject([
				{
					stepKey: asStepKey("later"),
					value: { status: "signaled", value: "queued" },
					effects: [{ kind: "inbox.deliver", ids: [settled!.id] }],
				},
			]);
		} finally {
			await reopened.close?.();
		}
	} finally {
		await engine.close();
		closeStore();
	}
});

it.each(storeNames)("%s preserves a receipt at the consumption cutoff through reopen", async (store) => {
	const { now, openBackend, closeStore } = await createSignalStore(store);
	const runId = asRunId("legacy-consumption-cutoff");
	const stepKey = asStepKey("expired-wait");
	let backend = await openBackend();
	try {
		await backend.startRun(
			{
				streamId: asStreamId("legacy-consumption-cutoff"),
				requestId: asRequestId("start"),
				runId,
				handler: "wait",
				input: null,
				pinned: null,
				startSeq: 0,
			},
			now(),
		);
		const { leaseEpoch } = (await backend.claimRun(runId, "worker", 100, now()))!;
		expect(await backend.deliverSignal(runId, "ready", asRequestId("at-cutoff"), "queued", now())).toBe("delivered");
		await backend.expireSignal(runId, leaseEpoch, stepKey, "ready", now());
		expect(await backend.consumeSignal(runId, leaseEpoch, stepKey, "ready", now(), now())).toEqual({
			status: "pending",
		});

		await backend.close?.();
		backend = await openBackend();
		const [receipt] = await backend.listInbox("run", runId);
		expect(receipt).toMatchObject({ state: "pending", signalReceivedAt: now(), payload: "queued" });
		expect(await backend.deliverSignal(runId, "ready", asRequestId("after-cutoff"), "late", now() + 1)).toBe("closed");
		expect(await backend.consumeSignal(runId, leaseEpoch, stepKey, "ready", now() + 1, now() + 1)).toEqual({
			status: "signaled",
			name: "ready",
			value: "queued",
			inboxId: receipt!.id,
		});
	} finally {
		await backend.close?.();
		closeStore();
	}
});

it("propagates a wait commit precondition failure while the receipt is still pending", async () => {
	const backend = new MemoryJournalBackend();
	const engine = await createEngine(backend, { leaseRenewMs: Infinity });
	const runId = asRunId("rejected-signal-commit");
	const rejected = asStepKey("rejected");
	const fallback = asStepKey("fallback");
	const failure = new PreconditionFailedError("wait commit rejected");
	const commit = backend.commitStepOutcome.bind(backend);
	let rejectedOnce = false;
	backend.commitStepOutcome = async (...args) => {
		if (!rejectedOnce && args[2].stepKey === rejected) {
			rejectedOnce = true;
			throw failure;
		}
		return commit(...args);
	};
	try {
		engine.execution.registerHandler({
			name: "wait",
			version: 1,
			async run(ctx) {
				await expect(ctx.waitForSignal(rejected, "ready", 0)).rejects.toBe(failure);
				return ctx.waitForSignal(fallback, "ready", 0);
			},
		});
		await engine.execution.startRun({
			streamId: asStreamId("rejected-signal-commit"),
			requestId: asRequestId("start"),
			runId,
			handler: "wait",
			input: null,
			pinned: null,
			startSeq: 0,
		});
		await engine.execution.signal(runId, "ready", asRequestId("ready"), "hello");
		await engine.execution.resume();
		await expect(engine.execution.waitForRun(runId, AbortSignal.timeout(2000))).resolves.toEqual({
			status: "completed",
			value: { status: "signaled", value: "hello" },
		});
		expect(await backend.getJournal(runId)).toMatchObject([{ stepKey: fallback, status: "completed" }]);
		expect(await backend.listInbox("run", runId)).toMatchObject([{ state: "delivered", deliveredStepKey: fallback }]);
	} finally {
		await engine.close();
	}
});

it("retries when two parallel waits read the same pending signal", async () => {
	const backend = new MemoryJournalBackend();
	const engine = await createEngine(backend, { leaseRenewMs: Infinity });
	const runId = asRunId("concurrent-wait-lookups");
	const listInbox = backend.listInbox.bind(backend);
	const readBoth = Promise.withResolvers<void>();
	let initialReads = 0;
	backend.listInbox = async (...args) => {
		const rows = await listInbox(...args);
		if (args[0] === "run" && args[1] === runId && initialReads < 2) {
			if (++initialReads === 2) readBoth.resolve();
			await readBoth.promise;
		}
		return rows;
	};

	try {
		engine.execution.registerHandler({
			name: "wait",
			version: 1,
			async run(ctx) {
				return [
					...(await ctx.all([
						() => ctx.waitForSignal(asStepKey("a"), "ready", 0),
						() => ctx.waitForSignal(asStepKey("b"), "ready", 0),
					])),
				];
			},
		});
		await engine.execution.startRun({
			streamId: asStreamId("concurrent-wait-lookups"),
			requestId: asRequestId("start"),
			runId,
			handler: "wait",
			input: null,
			pinned: null,
			startSeq: 0,
		});
		await engine.execution.signal(runId, "ready", asRequestId("first"), "first");
		await engine.execution.signal(runId, "ready", asRequestId("second"), "second");
		await engine.execution.resume();

		await expect(engine.execution.waitForRun(runId, AbortSignal.timeout(2000))).resolves.toEqual({
			status: "completed",
			value: expect.arrayContaining([
				{ status: "signaled", value: "first" },
				{ status: "signaled", value: "second" },
			]),
		});
		const delivered = await engine.execution.listInbox("run", runId, "delivered");
		expect(new Set(delivered.map((row) => row.deliveredStepKey))).toEqual(new Set([asStepKey("a"), asStepKey("b")]));
	} finally {
		readBoth.resolve();
		await engine.close();
	}
});
