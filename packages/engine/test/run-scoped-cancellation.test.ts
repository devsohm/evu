import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createEngine,
	type JournalBackend,
	LeaseLostError,
	MemoryJournalBackend,
} from "../src/index.ts";
import { indexedDbBackend } from "../src/stores/indexeddb.ts";
import { openNodeJsonlJournalBackend } from "../src/stores/jsonl/node.ts";
import { postgresBackend } from "../src/stores/postgres/store.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";
import { createPgTestPool, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

it.each(["memory", "sqlite", "postgres", "jsonl", "indexeddb"] as const)(
	"%s rejects an old run's cancellation and accepts it from the current lease",
	async (storage) => {
		const pg = storage === "postgres" ? createPgTestPool() : undefined;
		const indexedDB = new IDBFactory();
		let reopen: (() => Promise<JournalBackend>) | undefined;
		let backend: JournalBackend | undefined;
		try {
			switch (storage) {
				case "memory":
					backend = new MemoryJournalBackend();
					break;
				case "sqlite":
					backend = await openNodeSqliteJournalBackend(":memory:");
					break;
				case "postgres":
					backend = await postgresBackend(pg!.pool, { now: () => 1100 });
					break;
				case "jsonl": {
					const directory = await makeTempDir("evu-cancel-lease-");
					reopen = () => openNodeJsonlJournalBackend(directory);
					backend = await reopen();
					break;
				}
				case "indexeddb":
					reopen = () => indexedDbBackend("cancel-current-lease", { indexedDB });
					backend = await reopen();
					break;
			}
			const parent = asRunId("parent");
			const child = asRunId("child");
			const start = {
				handler: "run",
				input: null,
				pinned: null,
				startSeq: 0,
			};
			await backend.startRun(
				{ ...start, runId: parent, streamId: asStreamId(parent), requestId: asRequestId(parent) },
				1000,
			);
			const former = await backend.claimRun(parent, "first", 50, 1000);
			await backend.startRun(
				{ ...start, runId: child, streamId: asStreamId(child), requestId: asRequestId(child), parentRunId: parent },
				1001,
			);
			const current = await backend.claimRun(parent, "second", 50, 1100);
			const firstLease = { runId: parent, leaseEpoch: former!.leaseEpoch };
			const currentLease = { runId: parent, leaseEpoch: current!.leaseEpoch };
			expect(currentLease.leaseEpoch).toBeGreaterThan(firstLease.leaseEpoch);
			await expect(backend.cancelRunFrom!(firstLease, child, "timeout", 1100)).rejects.toBeInstanceOf(LeaseLostError);
			expect((await backend.getRun(child))?.state).toBe("pending");
			expect(await backend.cancelRunFrom!(currentLease, child, "timeout", 1100)).toEqual([child]);
			if (reopen) {
				await backend.close?.();
				backend = await reopen();
			}
			expect((await backend.getRun(child))?.outcome).toEqual({ status: "cancelled", reason: "timeout" });
		} finally {
			await backend?.close?.();
			pg?.closeRaw();
		}
	},
);

it.each([
	{ multiNode: false, stale: false },
	{ multiNode: false, stale: true },
	{ multiNode: true, stale: false },
])(
	"checks the lease of a backend without scoped cancel support (multiNode=$multiNode, stale=$stale)",
	async ({ multiNode, stale }) => {
		const backend = new MemoryJournalBackend();
		Object.defineProperty(backend, "cancelRunFrom", { value: undefined });
		const runId = asRunId("parent");
		let testStaleLease = stale;
		let presentStaleLease = false;
		const getRun = backend.getRun.bind(backend);
		backend.getRun = async (id) => {
			const current = await getRun(id);
			if (presentStaleLease && id === runId && current) {
				presentStaleLease = false;
				return { ...current, leaseEpoch: current.leaseEpoch + 1 };
			}
			return current;
		};
		const engine = await createEngine(backend, { multiNode });
		try {
			engine.execution.registerHandler({
				name: "child",
				version: 1,
				run: (ctx) => ctx.waitForSignal(asStepKey("block"), "end"),
			});
			engine.execution.registerHandler({
				name: "parent",
				version: 1,
				async run(ctx) {
					const child = await ctx.spawnChild(asStepKey("child"), "child", null);
					if (testStaleLease) {
						testStaleLease = false;
						presentStaleLease = true;
						await expect(child.cancel("run_cancelled")).rejects.toBeInstanceOf(LeaseLostError);
						const persisted = await backend.getRun(child.runId);
						expect(persisted?.outcome, JSON.stringify(persisted)).toBeUndefined();
					}
					await child.cancel("timeout");
					const result = await child.join();
					return result.status === "cancelled" ? result.reason : result.status;
				},
			});
			await engine.execution.startRun({
				runId,
				streamId: asStreamId("parent"),
				requestId: asRequestId("parent"),
				handler: "parent",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await engine.execution.resume();
			const outcome = await engine.execution.waitForRun(runId);
			expect(outcome, JSON.stringify(outcome)).toMatchObject(
				multiNode
					? { status: "failed", error: { message: expect.stringContaining("lease-scoped run cancellation") } }
					: { status: "completed", value: "timeout" },
			);
		} finally {
			await engine.close();
		}
	},
);
