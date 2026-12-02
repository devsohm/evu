import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { asStreamId, createEngine } from "@evu/engine";
import { createDocStore, defineDoc } from "@evu/engine/docs";
import { openNodeJsonlJournalBackend, openNodeJsonlReader } from "@evu/engine/jsonl/node";
import { openNodeSqliteJournalBackend } from "@evu/engine/sqlite/node";

const dir = await mkdtemp(join(tmpdir(), "evu-example-02-"));

const BoardDoc = defineDoc({
	kind: "kanban.board",
	version: 1,
	checkpointEvery: 2,
	initial: () => ({ title: "Roadmap", tasks: [] }),
});

try {
	const dbPath = join(dir, "state.sqlite");
	const streamId = asStreamId("project-1");

	const watchedSeqs = [];
	let r1;
	let r2;
	let r3;
	const engine1 = await createEngine(await openNodeSqliteJournalBackend(dbPath));
	let unwatch;
	try {
		await engine1.events.createStream(streamId);
		const docs1 = createDocStore(engine1.events);

		unwatch = docs1.watchDoc(streamId, BoardDoc, (ev) => watchedSeqs.push(ev.seq));
		r1 = await docs1.mutate(streamId, BoardDoc, (draft) => {
			draft.tasks.push({ id: "t1", done: false });
		});
		r2 = await docs1.mutate(streamId, BoardDoc, (draft) => {
			draft.tasks[0].done = true;
			draft.tasks.push({ id: "t2", done: false });
		});
		r3 = await docs1.mutate(streamId, BoardDoc, (draft) => {
			draft.tasks[1].done = true;
		});
		assert.deepEqual(watchedSeqs, [r1.seq, r2.seq, r3.seq]);
		assert.equal(r1.checkpointed, true);
		assert.equal(r2.checkpointed, false);
		assert.equal(r3.checkpointed, true);
	} finally {
		unwatch?.();
		await engine1.close();
	}

	let latest;
	let historical;
	const engine2 = await createEngine(await openNodeSqliteJournalBackend(dbPath));
	try {
		const docs2 = createDocStore(engine2.events);
		latest = await docs2.get(streamId, BoardDoc);
		historical = await docs2.snapshotAsOf(streamId, BoardDoc, r1.seq);
		assert.equal(latest.tasks.length, 2);
		assert.equal(latest.tasks[0].done, true);
		assert.equal(latest.tasks[1].done, true);
		assert.equal(historical.tasks.length, 1);
		assert.equal(historical.tasks[0].done, false);
	} finally {
		await engine2.close();
	}

	const jsonlDir = join(dir, "jsonl");
	const jsonlBackend = await openNodeJsonlJournalBackend(jsonlDir);
	const jsonlEngine = await createEngine(jsonlBackend);
	let reader;
	let compacted;
	try {
		const auditStream = asStreamId("audit-log");
		await jsonlEngine.events.createStream(auditStream);
		await jsonlEngine.events.append(auditStream, [{ type: "note", schemaVersion: 1, payload: { step: 1 } }]);
		for (let i = 0; i < 4; i++) {
			await jsonlEngine.events.putSnapshot(auditStream, "summary", 1, { revision: i, pad: "x".repeat(64) });
		}
		reader = await openNodeJsonlReader(jsonlDir);
		compacted = await jsonlBackend.compact();
		await reader.refresh();
		assert.equal((await reader.readEvents(auditStream)).length, 1);
		assert.equal(compacted.afterBytes < compacted.beforeBytes, true);
	} finally {
		await reader?.close();
		await jsonlEngine.close();
	}

	console.log(
		JSON.stringify({
			example: "02-durable-sqlite-and-docs",
			watchedSeqs,
			latestSeq: r3.seq,
			historicalTaskCount: historical.tasks.length,
			latestTaskCount: latest.tasks.length,
			jsonlCompacted: compacted,
		}),
	);
} finally {
	await rm(dir, { recursive: true, force: true });
}
