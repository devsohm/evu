import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { expect, it } from "vitest";
import {
	MemoryJournalBackend,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	type JournalBackend,
} from "../src/index.ts";
import { indexedDbBackend } from "../src/stores/indexeddb.ts";
import { openNodeJsonlJournalBackend, openNodeJsonlReader } from "../src/stores/jsonl/node.ts";
import { postgresBackend } from "../src/stores/postgres/store.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";
import { createPgTestPool, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();
const runId = asRunId("root-metadata");
const entry = {
	stepKey: asStepKey("root"),
	scope: "",
	ordinalInScope: 0,
	stepKind: "custom",
	policy: "safe",
	handlerVersion: 1,
	startedAt: 1000,
} satisfies Parameters<JournalBackend["recordStepStarted"]>[2];

async function start(backend: JournalBackend): Promise<number> {
	await backend.startRun(
		{
			runId,
			streamId: asStreamId("root-metadata"),
			requestId: asRequestId("start"),
			handler: "root",
			input: null,
			pinned: null,
			startSeq: 0,
		},
		1000,
	);
	const run = await backend.claimRun(runId, "owner", 10_000, 1000);
	if (run === undefined) throw new Error("Expected the metadata run to be claimed");
	return run.leaseEpoch;
}

const factories: readonly { name: string; open(): Promise<{ backend: JournalBackend; close?(): Promise<void> }> }[] = [
	{ name: "Memory", open: async () => ({ backend: new MemoryJournalBackend() }) },
	{
		name: "physical SQLite",
		open: async () => {
			const backend = await openNodeSqliteJournalBackend(
				join(await makeTempDir("evu-root-metadata-"), "journal.sqlite"),
			);
			return { backend, close: () => backend.close() };
		},
	},
	{
		name: "PostgreSQL SQL fixture",
		open: async () => {
			const fixture = createPgTestPool();
			const backend = await postgresBackend(fixture.pool, { now: () => 1000 });
			return {
				backend,
				close: async () => {
					await backend.close();
					fixture.closeRaw();
				},
			};
		},
	},
];

for (const factory of factories) {
	it(`${factory.name} retains root ownership across legitimate transitions without reassigning its version`, async () => {
		const harness = await factory.open();
		const backend = harness.backend;
		try {
			const epoch = await start(backend);
			expect(
				(await backend.recordStepStarted(runId, epoch, { ...entry, rootRevisitVersion: 1 })).rootRevisitVersion,
			).toBe(1);
			expect(
				(await backend.commitStepOutcome(runId, epoch, { ...entry, status: "parked" }, [], 1000)).rootRevisitVersion,
			).toBe(1);
			expect((await backend.recordStepStarted(runId, epoch, { ...entry, handlerVersion: 2 })).rootRevisitVersion).toBe(
				1,
			);
			expect(
				(
					await backend.commitStepOutcome(
						runId,
						epoch,
						{ ...entry, handlerVersion: 2, status: "parked", rootRevisitVersion: Number.MAX_SAFE_INTEGER },
						[],
						1000,
					)
				).rootRevisitVersion,
			).toBe(Number.MAX_SAFE_INTEGER);
			expect((await backend.recordStepStarted(runId, epoch, { ...entry, handlerVersion: 2 })).rootRevisitVersion).toBe(
				Number.MAX_SAFE_INTEGER,
			);
			const completed = await backend.commitStepOutcome(
				runId,
				epoch,
				{ ...entry, handlerVersion: 2, status: "completed", value: 1 },
				[],
				1000,
			);
			expect(completed.rootRevisitVersion).toBe(Number.MAX_SAFE_INTEGER);
			expect(
				await backend.commitStepOutcome(
					runId,
					epoch,
					{ ...entry, handlerVersion: 2, status: "completed", rootRevisitVersion: 99 },
					[],
					1000,
				),
			).toEqual(completed);
			expect(await backend.recordStepStarted(runId, epoch, { ...entry, rootRevisitVersion: 99 })).toEqual(completed);
			const legacy = { ...entry, stepKey: asStepKey("legacy"), ordinalInScope: 1 };
			await backend.recordStepStarted(runId, epoch, legacy);
			await backend.commitStepOutcome(runId, epoch, { ...legacy, status: "completed", value: 2 }, [], 1000);
			expect(
				(await backend.getJournal(runId)).find((row) => row.stepKey === legacy.stepKey)?.rootRevisitVersion,
			).toBeUndefined();
		} finally {
			await harness.close?.();
		}
	});
}

it("a physical SQLite journal gains nullable root ownership idempotently without backfilling old rows", async () => {
	const path = join(await makeTempDir("evu-root-upgrade-"), "journal.sqlite");
	let backend = await openNodeSqliteJournalBackend(path);
	try {
		const epoch = await start(backend);
		await backend.commitStepOutcome(runId, epoch, { ...entry, status: "completed", value: 1 }, [], 1000);
		await backend.db.exec("ALTER TABLE ark_journal DROP COLUMN root_revisit_version");
		const reader = await openNodeSqliteJournalBackend(path, { mode: "read-only" });
		try {
			expect((await reader.getJournal(runId))[0]?.rootRevisitVersion).toBeUndefined();
		} finally {
			await reader.close();
		}
		await backend.close();
		backend = await openNodeSqliteJournalBackend(path);
		expect((await backend.getJournal(runId))[0]?.rootRevisitVersion).toBeUndefined();
		expect(await backend.db.get("SELECT root_revisit_version FROM ark_journal")).toEqual({
			root_revisit_version: null,
		});
		await backend.recordStepStarted(runId, epoch, {
			...entry,
			stepKey: asStepKey("new"),
			ordinalInScope: 1,
			rootRevisitVersion: 1,
		});
		await backend.close();
		backend = await openNodeSqliteJournalBackend(path);
		expect((await backend.getJournal(runId)).find((row) => row.stepKey === "new")?.rootRevisitVersion).toBe(1);
		expect(
			(await backend.db.all<{ name: string; notnull: number }>("PRAGMA table_info(ark_journal)")).filter(
				(row) => row.name === "root_revisit_version",
			),
		).toEqual([expect.objectContaining({ notnull: 0 })]);
	} finally {
		await backend.close();
	}
});

it("the PostgreSQL schema upgrade preserves unknown historical rows and marked new rows (SQL fixture)", async () => {
	const fixture = createPgTestPool();
	try {
		let backend = await postgresBackend(fixture.pool, { now: () => 1000 });
		const epoch = await start(backend);
		await backend.commitStepOutcome(runId, epoch, { ...entry, status: "completed", value: 1 }, [], 1000);
		await fixture.pool.query("ALTER TABLE ark_journal DROP COLUMN root_revisit_version");
		backend = await postgresBackend(fixture.pool, { now: () => 1000 });
		expect((await backend.getJournal(runId))[0]?.rootRevisitVersion).toBeUndefined();
		expect((await fixture.pool.query("SELECT root_revisit_version FROM ark_journal")).rows).toEqual([
			{ root_revisit_version: null },
		]);
		await backend.recordStepStarted(runId, epoch, {
			...entry,
			stepKey: asStepKey("new"),
			ordinalInScope: 1,
			rootRevisitVersion: Number.MAX_SAFE_INTEGER,
		});
		backend = await postgresBackend(fixture.pool, { now: () => 1000 });
		expect((await backend.getJournal(runId)).find((row) => row.stepKey === "new")?.rootRevisitVersion).toBe(
			Number.MAX_SAFE_INTEGER,
		);
	} finally {
		fixture.closeRaw();
	}
});

for (const kind of ["JSONL", "IndexedDB"] as const) {
	it(`${kind} retains start-only and committed root ownership through compaction and reopen`, async () => {
		const directory = await makeTempDir("evu-root-frames-");
		const factory = new IDBFactory();
		const open = () =>
			kind === "JSONL"
				? openNodeJsonlJournalBackend(directory)
				: indexedDbBackend("root-metadata", { indexedDB: factory });
		let backend = await open();
		try {
			const epoch = await start(backend);
			await backend.recordStepStarted(runId, epoch, { ...entry, rootRevisitVersion: 1 });
			await backend.commitStepOutcome(runId, epoch, { ...entry, status: "completed", value: 1 }, [], 1000);
			const committed = { ...entry, stepKey: asStepKey("committed"), ordinalInScope: 1, rootRevisitVersion: 1 };
			await backend.recordStepStarted(runId, epoch, committed);
			await backend.commitStepOutcome(runId, epoch, { ...committed, status: "completed", value: 2 }, [], 1000);
			const legacy = { ...entry, stepKey: asStepKey("legacy"), ordinalInScope: 2 };
			await backend.recordStepStarted(runId, epoch, legacy);
			await backend.commitStepOutcome(runId, epoch, { ...legacy, status: "completed", value: 3 }, [], 1000);
			await backend.compact();
			await backend.close();
			backend = await open();
			const journal = await backend.getJournal(runId);
			expect(journal.find((row) => row.stepKey === "root")?.rootRevisitVersion).toBe(1);
			expect(journal.find((row) => row.stepKey === "committed")?.rootRevisitVersion).toBe(1);
			expect(journal.find((row) => row.stepKey === "legacy")?.rootRevisitVersion).toBeUndefined();
			if (kind === "JSONL") {
				const reader = await openNodeJsonlReader(directory);
				try {
					expect((await reader.getJournal(runId)).find((row) => row.stepKey === "root")?.rootRevisitVersion).toBe(1);
				} finally {
					await reader.close();
				}
			}
		} finally {
			await backend.close();
		}
	});
}
