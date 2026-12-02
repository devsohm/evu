import { spawn } from "node:child_process";
import { appendFile, chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { FileError, type FileSystem } from "@evu/env";
import { NodeExecutionEnv } from "@evu/env/node";
import { describe, expect, it } from "vitest";
import { createDocStore, defineDocFamily, diffJsonPatch } from "../src/docs.ts";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createCheckpointingStreamSink,
	createEngine,
	createMemoryStreamSink,
	memoryEngine,
} from "../src/index.ts";
import { compactJournalFrames, type JournalFrame } from "../src/stores/journal-frames.ts";
import { openNodeJsonlJournalBackend, openNodeJsonlReader, openNodeJsonlStore } from "../src/stores/jsonl/node.ts";
import { JsonlJournalReader, openJsonlReader } from "../src/stores/jsonl/reader.ts";
import {
	JsonlJournalBackend,
	JsonlJournalCorruptionError,
	JsonlJournalLockedError,
	JsonlJournalReadOnlyError,
	jsonlBackend,
	jsonlStore,
} from "../src/stores/jsonl/store.ts";
import { useTempDir } from "./helpers/fakes.ts";
import { NODE_FIXTURE_TEST_TIMEOUT_MS, spawnNodeFixture } from "./helpers/node-process.ts";

const { tempDirs } = useTempDir();

describe("@evu/engine/jsonl store, reader, compaction, and crash recovery", () => {
	it("H11, C2, C4, C7, H5, M18-M22, L1: JSONL relative path, raw byte offsets, corruption vs torn tail, poisoning, readOnly, and no-op filtering", async () => {
		const dir = await mkdtemp(join(tmpdir(), "evu-jsonl-edge-"));
		try {
			// H11: relative path resolves once against process.cwd() (never dir/dir!)
			const relDir = relative(process.cwd(), join(dir, "rel-sub"));
			const bRel = await openNodeJsonlJournalBackend(relDir, { fsync: true });
			const s = asStreamId("s1");
			await bRel.events.createStream(s);
			// M19: mutating draft object after enqueue does not alter persisted payload
			const mutable = [{ type: "m", payload: { tag: "orig" }, schemaVersion: 1 }];
			const appendP = bRel.events.append(s, mutable);
			(mutable[0]!.payload as { tag: string }).tag = "mutated";
			await appendP;
			// M20: non-JSON values (NaN, BigInt, circular) rejected before mutating memory!
			await expect(bRel.events.append(s, [{ type: "bad", payload: Number.NaN, schemaVersion: 1 }])).rejects.toThrow(
				TypeError,
			);
			await expect(
				bRel.events.append(s, [{ type: "bad", payload: 1n as unknown as number, schemaVersion: 1 }]),
			).rejects.toThrow(TypeError);
			const cyc: Record<string, unknown> = {};
			cyc.self = cyc;
			await expect(bRel.events.append(s, [{ type: "bad", payload: cyc as never, schemaVersion: 1 }])).rejects.toThrow(
				TypeError,
			);

			// Exercise all forwarding methods + L1 no-op skips
			expect((await bRel.events.getStream(s))?.streamId).toBe(s);
			await bRel.events.putSnapshot(s, "k", 1, "v");
			expect((await bRel.events.findLast(s))?.payload).toEqual({ tag: "orig" });
			expect(await bRel.events.compareAndSetRecord("ns", "k", null, "v1")).toEqual({ ok: true, version: 1 });
			expect(await bRel.events.compareAndSetRecord("ns", "k", null, "no")).toEqual({ ok: false, currentVersion: 1 });
			expect((await bRel.events.getRecord("ns", "k"))?.value).toBe("v1");
			expect((await bRel.events.listRecords("ns")).length).toBe(1);
			const r = asRunId("r1");
			await bRel.startRun(
				{ streamId: s, runId: r, requestId: asRequestId("q1"), handler: "h", input: {}, pinned: {}, startSeq: 0 },
				10,
			);
			const cl = (await bRel.claimRun(r, "w", 5000, 10))!;
			expect(await bRel.claimRun(r, "w2", 5000, 10)).toBeUndefined();
			expect(await bRel.renewLease(r, "w", cl.leaseEpoch, 5000, 15)).toBe(true);
			expect(await bRel.renewLease(r, "wrong", cl.leaseEpoch, 5000, 15)).toBe(false);
			await bRel.addRunPatch(r, cl.leaseEpoch, "p1");
			expect(await bRel.drainCompletingRun(r, 15)).toBe(false);
			expect(await bRel.deliverSignal(asRunId("no"), "x", asRequestId("x"), 1, 15)).toBe("not_found");
			expect(await bRel.consumeSignal(r, cl.leaseEpoch, asStepKey("k"), "x", 15)).toEqual({ status: "pending" });
			expect(await bRel.cancelRun(asRunId("no"), "run_cancelled", 15)).toEqual([]);
			expect(await bRel.cancelRun(asRunId("no"), "run_cancelled", 15, { cascadeBackground: true })).toEqual([]);
			await bRel.cancelStream(s, "conversation_aborted", 16, { background: true });
			await bRel.reopen(18, "w");
			await bRel.releaseRun(r, cl.leaseEpoch, 20);
			expect(await bRel.getRegistryVersion()).toBe(0);
			expect(await bRel.getJournal(r)).toEqual([]);
			expect((await bRel.listRuns()).length).toBe(1);
			expect((await bRel.findRunnableRuns(20)).length).toBe(0);
			expect(await bRel.getNextWakeAt(20)).toBeUndefined();
			expect(await bRel.countActiveRuns()).toBe(0);
			await bRel.close();
			// H5: post-close mutations rejected
			await expect(bRel.events.createStream(asStreamId("after"))).rejects.toThrow(/closed/);

			// Read-only mode + blank lines + UTF-8 multibyte + torn tail with fsync=true (C7, M21, M22)
			const mainFile = join(dir, "rel-sub", "main.jsonl");
			await appendFile(mainFile, "\n");
			await appendFile(
				mainFile,
				'{"v":1,"ok":true,"frame":{"op":"append","streamId":"s1","events":[{"type":"u","payload":"é🚀","schemaVersion":1}],"now":30}}\n',
			);
			await appendFile(mainFile, '{"torn":true');

			const ro = await openNodeJsonlJournalBackend(relDir, { readOnly: true });
			await ro.reopen(50);
			expect((await ro.events.read(s)).length).toBe(2);
			await expect(ro.events.createStream(asStreamId("ro-fail"))).rejects.toThrow(JsonlJournalReadOnlyError);
			await ro.close();

			// Reopen read-write with fsync: true truncates torn tail & fsyncs; then also test fsync: false truncate!
			const rw = await openNodeJsonlJournalBackend(relDir, { fsync: true });
			expect((await rw.events.read(s)).length).toBe(2);
			await rw.close();
			expect((await readFile(mainFile, "utf8")).endsWith("\n")).toBe(true);
			await appendFile(mainFile, '{"torn2');
			const rwNoSync = await openNodeJsonlJournalBackend(relDir, { fsync: false });
			await rwNoSync.close();

			// openNodeJsonlStore + jsonlBackend + jsonlStore helpers
			const ns = await openNodeJsonlStore(join(dir, "store-dir"));
			await ns.createStream(asStreamId("ns1"));
			await ns.close();
			const env = new NodeExecutionEnv({ cwd: dir });
			const jb = await jsonlBackend(join(dir, "jb-dir"), env);
			await jb.close();
			const js = await jsonlStore(join(dir, "js-dir"), env);
			await js.createStream(asStreamId("js1"));
			await js.close();

			// C7: corrupt COMPLETE line throws even when file also has NO trailing newline!
			const corruptDir = join(dir, "corrupt1");
			await openNodeJsonlJournalBackend(corruptDir).then((x) => x.close());
			await writeFile(join(corruptDir, "main.jsonl"), "NOT_JSON\ntorn-tail-without-nl");
			await expect(openNodeJsonlJournalBackend(corruptDir)).rejects.toThrow(JsonlJournalCorruptionError);

			// Invalid envelope
			const badEnvDir = join(dir, "corrupt2");
			await openNodeJsonlJournalBackend(badEnvDir).then((x) => x.close());
			await writeFile(join(badEnvDir, "main.jsonl"), '{"v":2,"ok":true}\n');
			await expect(openNodeJsonlJournalBackend(badEnvDir)).rejects.toThrow(JsonlJournalCorruptionError);

			// M18: unknown op throws JsonlJournalCorruptionError
			const badOpDir = join(dir, "corrupt3");
			await openNodeJsonlJournalBackend(badOpDir).then((x) => x.close());
			await writeFile(join(badOpDir, "main.jsonl"), '{"v":1,"ok":true,"frame":{"op":"futureOp","now":1}}\n');
			await expect(openNodeJsonlJournalBackend(badOpDir)).rejects.toThrow(JsonlJournalCorruptionError);

			// Empty file recovery
			const emptyDir = join(dir, "empty-jsonl");
			await openNodeJsonlJournalBackend(emptyDir).then((x) => x.close());
			await writeFile(join(emptyDir, "main.jsonl"), "");
			const bEmp = await openNodeJsonlJournalBackend(emptyDir);
			await bEmp.close();

			// C2: persist failure (appendFile / flushFile) poisons backend & truncates cleanly, plus FileSystem error branches
			const baseFs = new NodeExecutionEnv({ cwd: dir });
			let failStep: string | undefined;
			const mockFs: FileSystem = Object.assign(Object.create(baseFs) as FileSystem, {
				absolutePath: async (p: string, c: Parameters<FileSystem["absolutePath"]>[1]) =>
					failStep === "abs"
						? { ok: false as const, error: new FileError("unknown", "abs fail", p) }
						: baseFs.absolutePath(p, c),
				createDir: async (
					p: string,
					o: Parameters<FileSystem["createDir"]>[1],
					c: Parameters<FileSystem["createDir"]>[2],
				) =>
					failStep === "mkdir"
						? { ok: false as const, error: new FileError("unknown", "mkdir fail", p) }
						: baseFs.createDir(p, o, c),
				joinPath: async (parts: string[], c: Parameters<FileSystem["joinPath"]>[1]) =>
					failStep === "join"
						? { ok: false as const, error: new FileError("unknown", "join fail", "") }
						: baseFs.joinPath(parts, c),
				exists: async (p: string, c: Parameters<FileSystem["exists"]>[1]) =>
					failStep === "exists"
						? { ok: false as const, error: new FileError("unknown", "exists fail", p) }
						: baseFs.exists(p, c),
				readBinaryFile: async (p: string, c: Parameters<FileSystem["readBinaryFile"]>[1]) =>
					failStep === "read"
						? { ok: false as const, error: new FileError("unknown", "read fail", p) }
						: baseFs.readBinaryFile(p, c),
				truncateFile: async (p: string, sz: number, c: Parameters<FileSystem["truncateFile"]>[2]) =>
					failStep === "trunc"
						? { ok: false as const, error: new FileError("unknown", "trunc fail", p) }
						: baseFs.truncateFile(p, sz, c),
				appendFile: async (p: string, data: string | Uint8Array, c: Parameters<FileSystem["appendFile"]>[2]) =>
					failStep === "append"
						? { ok: false as const, error: new FileError("unknown", "append fail", p) }
						: baseFs.appendFile(p, data, c),
				flushFile: async (p: string, c: Parameters<FileSystem["flushFile"]>[1]) =>
					failStep === "flush"
						? { ok: false as const, error: new FileError("unknown", "flush fail", p) }
						: baseFs.flushFile(p, c),
			});

			const mockDir = join(dir, "mock-fs");
			failStep = "abs";
			await expect(JsonlJournalBackend.open(mockDir, mockFs)).rejects.toThrow(/abs fail/);
			failStep = "mkdir";
			await expect(JsonlJournalBackend.open(mockDir, mockFs)).rejects.toThrow(/mkdir fail/);
			failStep = "join";
			await expect(JsonlJournalBackend.open(mockDir, mockFs)).rejects.toThrow(/join fail/);
			failStep = "exists";
			await expect(JsonlJournalBackend.open(mockDir, mockFs)).rejects.toThrow(/exists fail/);
			failStep = undefined;
			const okB = await JsonlJournalBackend.open(mockDir, mockFs, { fsync: true });
			await okB.events.createStream(asStreamId("m1"));
			// Fail append -> poisons backend (and queues a second op that hits #poisoned!)
			failStep = "append";
			const p1 = okB.events.append(asStreamId("m1"), [{ type: "e", payload: 1, schemaVersion: 1 }]);
			const p2 = okB.events.append(asStreamId("m1"), [{ type: "e", payload: 2, schemaVersion: 1 }]);
			await expect(p1).rejects.toThrow(/append fail/);
			await expect(p2).rejects.toThrow(/poisoned|closed/);

			// Fail flush -> poisons backend
			failStep = undefined;
			const okB2 = await JsonlJournalBackend.open(mockDir, mockFs, { fsync: true });
			failStep = "flush";
			await expect(okB2.events.append(asStreamId("m1"), [{ type: "e", payload: 1, schemaVersion: 1 }])).rejects.toThrow(
				/flush fail/,
			);

			// Fail read / truncate / torn-tail flush on recover
			failStep = "read";
			await expect(JsonlJournalBackend.open(mockDir, mockFs)).rejects.toThrow(/read fail/);
			failStep = undefined;
			await appendFile(join(mockDir, "main.jsonl"), '{"torn');
			failStep = "trunc";
			await expect(JsonlJournalBackend.open(mockDir, mockFs)).rejects.toThrow(/trunc fail/);
			failStep = "flush";
			await expect(JsonlJournalBackend.open(mockDir, mockFs, { fsync: true })).rejects.toThrow(/flush fail/);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("reads live commits incrementally, tolerates torn tails, tails live events, and rejects corrupt mid-file frames", async () => {
		const dir = await mkdtemp(join(tmpdir(), "evu-jsonl-reader-"));
		tempDirs.push(dir);

		// Reader opens cleanly even before main.jsonl exists
		const reader = await openNodeJsonlReader(dir);
		const s1 = asStreamId("live-stream");
		expect(await reader.getStream(s1)).toBeUndefined();
		expect(await reader.refresh()).toBe(0);

		const writer = await openNodeJsonlJournalBackend(dir);
		const engine = await createEngine(writer);
		await engine.events.createStream(s1);
		await engine.events.append(s1, [{ type: "msg", payload: "one", schemaVersion: 1 }]);
		await engine.events.putSnapshot(s1, "state", 1, { count: 1 });
		await engine.events.compareAndSetRecord("ns", "k1", null, { v: 1 });
		engine.execution.registerHandler({
			name: "echo",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("s"), "safe", async () => "ok", { kind: "custom" });
				return "done";
			},
		});
		const r1 = asRunId("r-1");
		await engine.execution.startRun({
			streamId: s1,
			runId: r1,
			requestId: asRequestId("req-1"),
			handler: "echo",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await engine.execution.waitForRun(r1);

		expect(await reader.refresh()).toBeGreaterThan(0);
		expect(await reader.refresh()).toBe(0);
		expect((await reader.getStream(s1))?.streamId).toBe(s1);
		expect((await reader.readEvents(s1)).map((e) => e.payload)).toEqual(["one"]);
		expect((await reader.findLastEvent(s1))?.payload).toBe("one");
		expect(await reader.getSnapshot(s1, "state")).toEqual({ seq: 1, value: { count: 1 } });
		expect((await reader.getRecord("ns", "k1"))?.value).toEqual({ v: 1 });
		expect(await reader.listRecords("ns")).toHaveLength(1);
		expect((await reader.getRun(r1))?.state).toBe("terminal");
		expect(await reader.listRuns({ streamId: s1 })).toHaveLength(1);
		expect(await reader.getJournal(r1)).toHaveLength(1);

		// Live tail while writer appends concurrently
		const ac = new AbortController();
		const tailed: unknown[] = [];
		const tailPromise = (async () => {
			for await (const ev of reader.tail(s1, { afterSeq: 0, pollMs: 10, signal: ac.signal })) {
				tailed.push(ev.payload);
				if (tailed.length === 2) ac.abort();
			}
		})();
		await new Promise((r) => setTimeout(r, 25));
		await engine.events.append(s1, [{ type: "msg", payload: "two", schemaVersion: 1 }]);
		await tailPromise;
		expect(tailed).toEqual(["one", "two"]);

		// Tail with pre-aborted signal terminates immediately; default options path also covered
		const preAborted = new AbortController();
		preAborted.abort();
		const none: unknown[] = [];
		for await (const ev of reader.tail(s1, { signal: preAborted.signal })) none.push(ev);
		expect(none).toEqual([]);

		// Tail abort while waiting on poll timer
		const waitAc = new AbortController();
		const waitTail = (async () => {
			for await (const _ev of reader.tail(s1, { afterSeq: 2, pollMs: 5000, signal: waitAc.signal })) {
				// no-op
			}
		})();
		await new Promise((r) => setTimeout(r, 15));
		waitAc.abort();
		await waitTail;

		// Close writer, then simulate torn final line without newline and corrupt final line with newline
		await engine.close();
		await writer.close();
		const mainFile = join(dir, "main.jsonl");
		await appendFile(mainFile, '{"v":1,"ok":true,"frame":');
		expect(await reader.refresh()).toBe(0);

		const dir2 = await mkdtemp(join(tmpdir(), "evu-jsonl-reader-tail-"));
		tempDirs.push(dir2);
		await appendFile(join(dir2, "main.jsonl"), '{"v":1,"ok":false}\n');
		const r2 = await openNodeJsonlReader(dir2);
		expect(await r2.listRuns()).toEqual([]);
		await r2.close();

		// Mid-file corruption throws JsonlJournalCorruptionError
		const dir3 = await mkdtemp(join(tmpdir(), "evu-jsonl-reader-corrupt-"));
		tempDirs.push(dir3);
		await appendFile(join(dir3, "main.jsonl"), "not-json\nsecond-line\n");
		await expect(openNodeJsonlReader(dir3)).rejects.toThrow(JsonlJournalCorruptionError);

		// Unknown op replay failure wraps in JsonlJournalCorruptionError
		const dirBadOp = await mkdtemp(join(tmpdir(), "evu-jsonl-reader-badop-"));
		tempDirs.push(dirBadOp);
		await appendFile(join(dirBadOp, "main.jsonl"), '{"v":1,"ok":true,"frame":{"op":"bogus","now":1}}\n');
		await expect(openNodeJsonlReader(dirBadOp)).rejects.toThrow(JsonlJournalCorruptionError);

		// Closed reader rejects further reads
		await reader.close();
		expect(() => reader.getStream(s1)).toThrow("JSONL reader is closed");

		// FileSystem error paths on openJsonlReader
		const failFs = (which: "abs" | "join" | "exists" | "read"): FileSystem =>
			({
				absolutePath: async () =>
					which === "abs" ? { ok: false, error: new FileError("invalid", "abs fail") } : { ok: true, value: "/x" },
				joinPath: async () =>
					which === "join"
						? { ok: false, error: new FileError("invalid", "join fail") }
						: { ok: true, value: "/x/main.jsonl" },
				exists: async () =>
					which === "exists"
						? { ok: false, error: new FileError("unknown", "exists fail") }
						: { ok: true, value: true },
				readBinaryFile: async () => ({ ok: false, error: new FileError("unknown", "read fail") }),
			}) as unknown as FileSystem;

		await expect(openJsonlReader("/x", failFs("abs"))).rejects.toThrow("abs fail");
		await expect(openJsonlReader("/x", failFs("join"))).rejects.toThrow("join fail");
		await expect(openJsonlReader("/x", failFs("exists"))).rejects.toThrow("exists fail");
		await expect(openJsonlReader("/x", failFs("read"))).rejects.toThrow("read fail");

		// Also cover tail() stopping on close() mid-iteration
		const dir4 = await mkdtemp(join(tmpdir(), "evu-jsonl-reader-close-"));
		tempDirs.push(dir4);
		const w4 = await openNodeJsonlJournalBackend(dir4);
		const e4 = await createEngine(w4);
		await e4.events.createStream(s1);
		await e4.events.append(s1, [
			{ type: "msg", payload: "a", schemaVersion: 1 },
			{ type: "msg", payload: "b", schemaVersion: 1 },
		]);
		await e4.close();
		await w4.close();
		const r4 = await openNodeJsonlReader(dir4);
		const firstOnly: unknown[] = [];
		for await (const ev of r4.tail(s1)) {
			firstOnly.push(ev.payload);
			await r4.close();
		}
		expect(firstOnly).toEqual(["a"]);
	});

	it.each([
		{ batch: "buffered", afterSeq: 0, stop: "close" },
		{ batch: "empty", afterSeq: 1, stop: "close" },
		{ batch: "buffered", afterSeq: 0, stop: "abort" },
		{ batch: "empty", afterSeq: 1, stop: "abort" },
	])("stops the tail ($batch batch) when $stop races the event read", async ({ afterSeq, stop }) => {
		const dir = await mkdtemp(join(tmpdir(), "evu-jsonl-tail-stop-"));
		tempDirs.push(dir);
		const streamId = asStreamId("tail-stop");
		const writer = await openNodeJsonlJournalBackend(dir);
		try {
			await writer.events.append(streamId, [{ type: "msg", payload: "saved", schemaVersion: 1 }]);
		} finally {
			await writer.close();
		}
		const reader = await openNodeJsonlReader(dir);
		const cancellation = new AbortController();
		const tail = reader
			.tail(streamId, { afterSeq, pollMs: 10_000, signal: cancellation.signal })
			[Symbol.asyncIterator]();
		try {
			const next = tail.next();
			// The tail resumes from the shared refresh first, before this continuation stops it.
			await reader.refresh().then(() => {
				if (stop === "close") return reader.close();
				cancellation.abort();
			});
			expect(await Promise.race([next, setImmediate("still polling")])).toEqual({ done: true, value: undefined });
		} finally {
			await reader.close();
			cancellation.abort();
			await tail.return?.();
		}
	});

	it("compacts JSONL logs atomically and resets active JsonlJournalReader cleanly", async () => {
		const dir = await mkdtemp(join(tmpdir(), "evu-jsonl-compact-"));
		tempDirs.push(dir);
		const backend = await openNodeJsonlJournalBackend(dir, { fsync: true });
		expect(await backend.compact()).toEqual({ beforeBytes: 0, afterBytes: 0 });

		const s1 = asStreamId("c-stream");
		await backend.events.createStream(s1);
		await backend.events.append(s1, [{ type: "msg", payload: "hello", schemaVersion: 1 }]);
		for (let i = 0; i < 6; i++) {
			await backend.events.putSnapshot(s1, "state", 1, { step: i, pad: "x".repeat(50) });
		}
		const r1 = await backend.events.compareAndSetRecord("cfg", "a", null, { v: 1 });
		if (r1.ok) await backend.events.compareAndSetRecord("cfg", "a", r1.version, { v: 2 });
		const del = await backend.events.compareAndSetRecord("cfg", "drop", null, { v: 1 });
		if (del.ok) await backend.events.compareAndSetRecord("cfg", "drop", del.version, null);

		const reader = await openNodeJsonlReader(dir);
		expect(await reader.getSnapshot(s1, "state")).toEqual({ seq: 1, value: { step: 5, pad: "x".repeat(50) } });

		const stats = await backend.compact();
		expect(stats.afterBytes).toBeLessThan(stats.beforeBytes);

		// Reader detects compacted smaller file and re-reads cleanly
		expect(await reader.refresh()).toBeGreaterThan(0);
		expect(await reader.getSnapshot(s1, "state")).toEqual({ seq: 1, value: { step: 5, pad: "x".repeat(50) } });
		expect((await reader.getRecord("cfg", "a"))?.value).toEqual({ v: 2 });
		expect(await reader.getRecord("cfg", "drop")).toBeUndefined();
		await reader.close();

		// Reopen writer verifies full compacted log durability
		await backend.close();
		const reopened = await openNodeJsonlJournalBackend(dir);
		expect(await reopened.events.getSnapshot(s1, "state")).toEqual({ seq: 1, value: { step: 5, pad: "x".repeat(50) } });
		expect((await reopened.events.getRecord("cfg", "a"))?.value).toEqual({ v: 2 });

		// Read-only and closed backends reject compact()
		const ro = await openNodeJsonlJournalBackend(dir, { readOnly: true });
		await expect(ro.compact()).rejects.toThrow(JsonlJournalReadOnlyError);
		await ro.close();
		await reopened.close();
		await expect(reopened.compact()).rejects.toThrow("closed");

		// Compact error propagation for read/write/flush/rename failures
		const makeFs = (failOn: "read" | "write" | "flush" | "rename", removed: string[]): FileSystem => {
			let data = new Uint8Array();
			return {
				absolutePath: async (p: string) => ({ ok: true, value: p }),
				createDir: async () => ({ ok: true, value: undefined }),
				joinPath: async (parts: string[]) => ({ ok: true, value: parts.join("/") }),
				exists: async () => ({ ok: true, value: data.byteLength > 0 }),
				readBinaryFile: async () =>
					failOn === "read" ? { ok: false, error: new FileError("unknown", "read boom") } : { ok: true, value: data },
				appendFile: async (_p: string, bytes: Uint8Array) => {
					const next = new Uint8Array(data.byteLength + bytes.byteLength);
					next.set(data);
					next.set(bytes, data.byteLength);
					data = next;
					return { ok: true, value: undefined };
				},
				writeFile: async () =>
					failOn === "write"
						? { ok: false, error: new FileError("unknown", "write boom") }
						: { ok: true, value: undefined },
				flushFile: async (p: string) =>
					failOn === "flush" && p.endsWith(".tmp")
						? { ok: false, error: new FileError("unknown", "flush boom") }
						: { ok: true, value: undefined },
				renameFile: async () =>
					failOn === "rename"
						? { ok: false, error: new FileError("unknown", "rename boom") }
						: { ok: true, value: undefined },
				remove: async (p: string) => {
					removed.push(p);
					return { ok: true, value: undefined };
				},
				truncateFile: async () => ({ ok: true, value: undefined }),
			} as unknown as FileSystem;
		};

		for (const [which, msg] of [
			["read", "read boom"],
			["write", "write boom"],
			["flush", "flush boom"],
			["rename", "rename boom"],
		] as const) {
			const removed: string[] = [];
			const b = await jsonlBackend("/c", makeFs(which, removed), { fsync: which === "flush" });
			await b.events.createStream(s1);
			await expect(b.compact()).rejects.toThrow(msg);
			if (which !== "read") {
				expect(removed).toContain("/c/main.jsonl.tmp");
			}
			await b.close();
		}
	});

	it("covers remaining docs, stream-sink, and JSONL compact/reader branches", async () => {
		// 1. docs: defineDocFamily with migrate, diffJsonPatch equal objects & same-length different arrays, multiple watchers
		const Fam = defineDocFamily({
			kind: "mig-fam",
			version: 2,
			initial: (k: string) => ({ k, arr: [1, 2], nested: { ok: true } }),
			migrate: (raw) => raw as { k: string; arr: number[]; nested: { ok: boolean } },
		});
		expect(Fam.migrate).toBeTypeOf("function");
		expect(diffJsonPatch([1, 2], [1, 3])).toEqual([{ op: "replace", path: "/1", value: 3 }]);
		expect(diffJsonPatch({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2 } })).toEqual([]);

		const mem = await memoryEngine();
		const s = asStreamId("multi-watch");
		await mem.events.createStream(s);
		const docs = createDocStore(mem.events);
		const seen1: number[] = [];
		const seen2: number[] = [];
		const unsub1 = docs.watchDoc(s, Fam, "x", (e) => seen1.push(e.seq));
		const unsub2 = docs.watchDoc(s, Fam, "x", (e) => seen2.push(e.seq));
		await docs.mutate(s, Fam, "x", (d) => {
			d.arr[1] = 9;
		});
		unsub1();
		await docs.mutate(s, Fam, "x", (d) => {
			d.arr[1] = 10;
		});
		unsub2();
		expect(seen1).toHaveLength(1);
		expect(seen2).toHaveLength(2);

		// 2. stream-sink: default options object & default flushIntervalMs
		const defaultSink = createCheckpointingStreamSink(createMemoryStreamSink(), mem.events);
		defaultSink.emit(s, { type: "text_delta", text: "hi" });
		await defaultSink.close();
		await mem.close();

		// 3. JSONL compact with commitStepOutcome (both record.cas and append effects) + queued close during compact
		const dir = await mkdtemp(join(tmpdir(), "evu-jsonl-step-compact-"));
		tempDirs.push(dir);
		const backend = await openNodeJsonlJournalBackend(dir);
		const eng = await createEngine(backend);
		await eng.events.createStream(s);
		await eng.events.compareAndSetRecord("step-ns", "ref-key", null, { n: 1 });
		eng.execution.registerHandler({
			name: "step-with-effects",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("fx"), "safe", async () => "ok", {
					kind: "custom",
					commit: () => [
						{ kind: "append", streamId: s, events: [{ type: "ev", schemaVersion: 1, payload: 1 }] },
						{ kind: "record.cas", namespace: "step-ns", key: "ref-key", expectedVersion: 1, value: { n: 2 } },
					],
				});
				return "done";
			},
		});
		const runId = asRunId("run-fx");
		await eng.execution.startRun({
			streamId: s,
			runId,
			requestId: asRequestId("req-fx"),
			handler: "step-with-effects",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await eng.execution.resume();
		expect((await eng.execution.waitForRun(runId)).status).toBe("completed");
		await backend.compact();

		// Queue compact behind an in-flight append then close immediately so inner compact sees closed
		const slowFs: FileSystem = {
			absolutePath: async (p: string) => ({ ok: true, value: p }),
			createDir: async () => ({ ok: true, value: undefined }),
			joinPath: async (parts: string[]) => ({ ok: true, value: parts.join("/") }),
			exists: async () => ({ ok: true, value: false }),
			readBinaryFile: async () => ({ ok: false, error: new FileError("not_found", "missing") }),
			appendFile: async () => {
				await new Promise((r) => setTimeout(r, 25));
				return { ok: true, value: undefined };
			},
			writeFile: async () => ({ ok: true, value: undefined }),
			flushFile: async () => ({ ok: true, value: undefined }),
			renameFile: async () => ({ ok: true, value: undefined }),
			truncateFile: async () => ({ ok: true, value: undefined }),
		} as unknown as FileSystem;
		const closingBackend = await jsonlBackend("/slow", slowFs);
		const inflightCreate = closingBackend.events.createStream(s);
		const queuedCompact = closingBackend.compact();
		const closePromise = closingBackend.close();
		await inflightCreate;
		await expect(queuedCompact).rejects.toThrow("closed");
		await closePromise;

		// 4. JsonlJournalReader.open default ctx + abort during refresh in tail()
		const readerNoCtx = await JsonlJournalReader.open(dir, slowFs);
		await readerNoCtx.close();

		const abortDuringRefresh = new AbortController();
		const abortFs: FileSystem = {
			absolutePath: async (p: string) => ({ ok: true, value: p }),
			createDir: async () => ({ ok: true, value: undefined }),
			joinPath: async (parts: string[]) => ({ ok: true, value: parts.join("/") }),
			exists: async () => {
				abortDuringRefresh.abort();
				return { ok: true, value: false };
			},
			readBinaryFile: async () => ({ ok: false, error: new FileError("not_found", "missing") }),
		} as unknown as FileSystem;
		const rAbort = await openJsonlReader("/abort-tail", abortFs);
		const ac2 = new AbortController();
		const abortFs2: FileSystem = {
			...abortFs,
			exists: async () => {
				if (startedTail) ac2.abort();
				return { ok: true, value: false };
			},
		} as unknown as FileSystem;
		let startedTail = false;
		const rAbort2 = await openJsonlReader("/abort-tail2", abortFs2);
		startedTail = true;
		const tailed: unknown[] = [];
		for await (const ev of rAbort2.tail(s, { signal: ac2.signal })) tailed.push(ev);
		expect(tailed).toEqual([]);
		await rAbort.close();
		await rAbort2.close();
		await eng.close();
		await backend.close();
	});

	it("preserves implicit stream creation when compactJournalFrames supersedes an early putSnapshot before a fork", () => {
		const sA = asStreamId("snap-parent");
		const sB = asStreamId("snap-child");
		const frames: JournalFrame[] = [
			{ op: "putSnapshot", streamId: sA, kind: "k", seq: 0, value: 1, now: 1 },
			{ op: "createStream", id: sB, options: { fork: { parentId: sA, forkSeq: 0 } }, now: 2 },
			{ op: "putSnapshot", streamId: sA, kind: "k", seq: 0, value: 2, now: 3 },
			{
				op: "submitInbox",
				draft: { streamId: asStreamId("s-ib"), requestId: asRequestId("r1"), kind: "input", payload: 1 },
				now: 4,
			},
			{
				op: "startRun",
				spec: {
					streamId: asStreamId("s-run"),
					runId: asRunId("r1"),
					requestId: asRequestId("rq"),
					handler: "h",
					input: 1,
					pinned: {},
					startSeq: 0,
				},
				now: 5,
			},
			{
				op: "commitStepOutcome",
				runId: asRunId("r1"),
				leaseEpoch: 1,
				entry: {
					stepKey: asStepKey("s"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: 1,
					handlerVersion: 1,
					startedAt: 1,
					completedAt: 2,
				},
				effects: [
					{ kind: "append", streamId: asStreamId("s-eff"), events: [] },
					{
						kind: "child.start",
						spec: {
							streamId: asStreamId("s-child-eff"),
							runId: asRunId("r2"),
							requestId: asRequestId("rq2"),
							handler: "h",
							input: 1,
							pinned: {},
							startSeq: 0,
						},
					},
				],
				now: 6,
			},
		];
		const compacted = compactJournalFrames(frames, new Map());
		expect(compacted[0]).toEqual({ op: "createStream", id: sA, now: 1 });
		expect(compacted[1]?.op).toBe("createStream");
		expect(compacted[2]?.op).toBe("putSnapshot");
	});

	it("enforces single-writer exclusivity in-process and across OS processes with stale-lock recovery", async () => {
		const dir = await mkdtemp(join(tmpdir(), "evu-jsonl-lock-"));
		tempDirs.push(dir);

		// Same-process duplicate open is rejected while read-only handles and live readers still work
		const w1 = await openNodeJsonlJournalBackend(dir);
		expect(await w1.events.compareAndSetRecord("ns", "k", null, "from-w1")).toEqual({ ok: true, version: 1 });
		await expect(openNodeJsonlJournalBackend(dir)).rejects.toThrow(JsonlJournalLockedError);
		const ro = await openNodeJsonlJournalBackend(dir, { readOnly: true });
		expect((await ro.events.getRecord("ns", "k"))?.value).toBe("from-w1");
		await ro.close();
		const liveReader = await openNodeJsonlReader(dir);
		expect((await liveReader.getRecord("ns", "k"))?.value).toBe("from-w1");
		await liveReader.close();
		await w1.close();
		await w1.close();

		// Partial mock FileSystem (without id/canonicalPath) and failing canonicalPath also enforce in-process single-writer locking
		const memFs: FileSystem = {
			absolutePath: async (p: string) => ({ ok: true, value: p }),
			createDir: async () => ({ ok: true, value: undefined }),
			joinPath: async (parts: string[]) => ({ ok: true, value: parts.join("/") }),
			exists: async () => ({ ok: true, value: false }),
			readBinaryFile: async () => ({ ok: false, error: new FileError("not_found", "missing") }),
			appendFile: async () => ({ ok: true, value: undefined }),
		} as unknown as FileSystem;
		const m1 = await jsonlBackend("/mem-lock", memFs);
		await expect(jsonlBackend("/mem-lock", memFs)).rejects.toThrow(JsonlJournalLockedError);
		await m1.close();

		const noCanonFs: FileSystem = {
			...memFs,
			id: "mem:no-canon",
			canonicalPath: async () => ({ ok: false, error: new FileError("not_supported", "unsupported") }),
		} as unknown as FileSystem;
		const nc1 = await jsonlBackend("/nc-lock", noCanonFs);
		await expect(jsonlBackend("/nc-lock", noCanonFs)).rejects.toThrow(JsonlJournalLockedError);
		await nc1.close();

		// Stale lockfiles (dead PID, invalid PID, or malformed JSON) are reclaimed cleanly on open
		const staleDir = await mkdtemp(join(tmpdir(), "evu-jsonl-stale-"));
		tempDirs.push(staleDir);
		await writeFile(join(staleDir, ".writer.lock"), JSON.stringify({ pid: 999_999_999, createdAt: 1 }));
		const reclaimed1 = await openNodeJsonlJournalBackend(staleDir);
		await reclaimed1.close();

		await writeFile(join(staleDir, ".writer.lock"), JSON.stringify({ pid: 0 }));
		const reclaimedZero = await openNodeJsonlJournalBackend(staleDir);
		await reclaimedZero.close();

		await writeFile(join(staleDir, ".writer.lock"), JSON.stringify({}));
		const reclaimedEmpty = await openNodeJsonlJournalBackend(staleDir);
		await reclaimedEmpty.close();

		await writeFile(join(staleDir, ".writer.lock"), "not-valid-json");
		const reclaimed2 = await openNodeJsonlJournalBackend(staleDir);
		await reclaimed2.close();

		// Unremovable lock collision (e.g. .writer.lock is a directory) rejects on retry with JsonlJournalLockedError
		const dirLock = await mkdtemp(join(tmpdir(), "evu-jsonl-dirlock-"));
		tempDirs.push(dirLock);
		await mkdir(join(dirLock, ".writer.lock"));
		await expect(openNodeJsonlJournalBackend(dirLock)).rejects.toThrow(JsonlJournalLockedError);

		// Pass 8: lock release verifies token ownership before unlinking .writer.lock
		const tokDir = await mkdtemp(join(tmpdir(), "evu-jsonl-tok-"));
		tempDirs.push(tokDir);
		const bTok1 = await openNodeJsonlJournalBackend(tokDir);
		const foreignLock = JSON.stringify({ pid: process.pid, token: "other-owner", createdAt: Date.now() });
		await writeFile(join(tokDir, ".writer.lock"), foreignLock);
		await bTok1.close();
		expect(await readFile(join(tokDir, ".writer.lock"), "utf8")).toBe(foreignLock);
		await rm(join(tokDir, ".writer.lock"), { force: true });

		const bTok2 = await openNodeJsonlJournalBackend(tokDir);
		await rm(join(tokDir, ".writer.lock"), { force: true });
		await bTok2.close();

		// Container PID reuse / PID 1 crash recovery: stale .writer.lock with our own PID and foreign/missing token, or non-positive PID, is safely reclaimed
		const pidReuseDir = await mkdtemp(join(tmpdir(), "evu-jsonl-pid-reuse-"));
		tempDirs.push(pidReuseDir);
		await writeFile(
			join(pidReuseDir, ".writer.lock"),
			JSON.stringify({ pid: process.pid, token: "crashed-previous-incarnation", createdAt: Date.now() }),
		);
		const bReused = await openNodeJsonlJournalBackend(pidReuseDir);
		await bReused.close();
		await writeFile(join(pidReuseDir, ".writer.lock"), JSON.stringify({ pid: process.pid, createdAt: Date.now() }));
		const bReusedNoTok = await openNodeJsonlJournalBackend(pidReuseDir);
		await bReusedNoTok.close();
		await writeFile(join(pidReuseDir, ".writer.lock"), JSON.stringify({ pid: 0, token: "bad-pid", createdAt: 1 }));
		const bZeroPid = await openNodeJsonlJournalBackend(pidReuseDir);
		await bZeroPid.close();

		// Legacy live external .writer.lock (different live process PID without .writer.lock.db) is still respected as locked
		const legacyDir = await mkdtemp(join(tmpdir(), "evu-jsonl-legacy-live-"));
		tempDirs.push(legacyDir);
		const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 10000)"], { stdio: "ignore" });
		const sleeperClosed = new Promise<void>((resolve) => {
			sleeper.once("close", () => resolve());
			sleeper.once("error", () => resolve());
		});
		try {
			expect(sleeper.pid).toBeDefined();
			await writeFile(join(legacyDir, ".writer.lock"), JSON.stringify({ pid: sleeper.pid, createdAt: Date.now() }));
			await expect(openNodeJsonlJournalBackend(legacyDir)).rejects.toThrow(JsonlJournalLockedError);
		} finally {
			if (sleeper.exitCode === null && sleeper.signalCode === null) {
				sleeper.kill("SIGKILL");
			}
			await sleeperClosed;
			await rm(join(legacyDir, ".writer.lock"), { force: true });
		}

		// Non-busy SQLite error during kernel lock acquisition and non-EEXIST error after kernel lock acquisition propagate cleanly
		if (process.platform !== "win32" && process.getuid?.() !== 0) {
			const roAfterKernelDir = await mkdtemp(join(tmpdir(), "evu-jsonl-ro-after-kernel-"));
			tempDirs.push(roAfterKernelDir);
			const seedK = await openNodeJsonlJournalBackend(roAfterKernelDir);
			await seedK.close();
			await chmod(roAfterKernelDir, 0o555);
			try {
				await expect(openNodeJsonlJournalBackend(roAfterKernelDir)).rejects.toThrow();
			} finally {
				await chmod(roAfterKernelDir, 0o755);
			}
			const afterRo = await openNodeJsonlJournalBackend(roAfterKernelDir);
			await afterRo.close();

			const kernelHostDir = await mkdtemp(join(tmpdir(), "evu-jsonl-kernel-host-"));
			const roLinkDir = await mkdtemp(join(tmpdir(), "evu-jsonl-ro-link-"));
			tempDirs.push(kernelHostDir, roLinkDir);
			const hostSeed = await openNodeJsonlJournalBackend(kernelHostDir);
			await hostSeed.close();
			await symlink(join(kernelHostDir, ".writer.lock.db"), join(roLinkDir, ".writer.lock.db"));
			await chmod(roLinkDir, 0o555);
			try {
				await expect(openNodeJsonlJournalBackend(roLinkDir)).rejects.toThrow(/EACCES|permission denied/i);
			} finally {
				await chmod(roLinkDir, 0o755);
			}
			const hostReopen = await openNodeJsonlJournalBackend(kernelHostDir);
			await hostReopen.close();
		}
	});

	it("recovers the committed journal after an OS writer crashes", {
		timeout: NODE_FIXTURE_TEST_TIMEOUT_MS,
	}, async () => {
		// Live OS process holding the lock rejects peer process, and SIGKILL leaves a stale lock that recovers cleanly
		const procDir = await mkdtemp(join(tmpdir(), "evu-jsonl-proc-"));
		tempDirs.push(procDir);
		const jsonlNodeEntry = new URL("../src/stores/jsonl/node.ts", import.meta.url).href;
		const child = spawnNodeFixture(
			"JSONL live writer",
			`
import { openNodeJsonlJournalBackend } from ${JSON.stringify(jsonlNodeEntry)};
const backend = await openNodeJsonlJournalBackend(${JSON.stringify(procDir)});
await backend.events.compareAndSetRecord("ns", "k", null, "from-child");
setInterval(() => {}, 10_000);
process.stdout.write("LOCKED\\n");
`,
		);

		try {
			expect(await child.nextLine("lock acquisition")).toBe("LOCKED");
			expect(child.child.exitCode).toBeNull();
			expect(child.child.signalCode).toBeNull();

			await expect(openNodeJsonlJournalBackend(procDir)).rejects.toThrow(JsonlJournalLockedError);
			expect(child.child.exitCode).toBeNull();
			expect(child.child.signalCode).toBeNull();

			// Hard SIGKILL simulates crash; next writer reclaims stale lock and sees committed data
			await child.stop();

			const recovered = await openNodeJsonlJournalBackend(procDir);
			try {
				expect(await recovered.events.getRecord("ns", "k")).toMatchObject({ value: "from-child", version: 1 });
			} finally {
				await recovered.close();
			}

			// DA2-6: JsonlJournalReader.tail validates pollMs and afterSeq
			const tailReader = await openNodeJsonlReader(procDir);
			try {
				const sTail = asStreamId("tail-bounds");
				await expect(
					(async () => {
						for await (const _ of tailReader.tail(sTail, { pollMs: -1 })) {
							break;
						}
					})(),
				).rejects.toThrow(RangeError);
				await expect(
					(async () => {
						for await (const _ of tailReader.tail(sTail, { pollMs: Number.NaN })) {
							break;
						}
					})(),
				).rejects.toThrow(RangeError);
				await expect(
					(async () => {
						for await (const _ of tailReader.tail(sTail, { afterSeq: -1 })) {
							break;
						}
					})(),
				).rejects.toThrow(RangeError);
				await expect(
					(async () => {
						for await (const _ of tailReader.tail(sTail, { afterSeq: Number.NaN })) {
							break;
						}
					})(),
				).rejects.toThrow(RangeError);
			} finally {
				await tailReader.close();
			}
		} finally {
			await child.stop();
		}
	});

	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"propagates native read-only directory errors without classifying them as locked",
		async () => {
			const directory = await mkdtemp(join(tmpdir(), "evu-jsonl-rodir-"));
			tempDirs.push(directory);
			await chmod(directory, 0o555);
			try {
				await expect(
					openNodeJsonlJournalBackend(directory).then((backend) => backend.close()),
				).rejects.not.toBeInstanceOf(JsonlJournalLockedError);
			} finally {
				await chmod(directory, 0o755);
			}
			const backend = await openNodeJsonlJournalBackend(directory);
			await backend.close();
		},
	);

	it.skipIf(process.platform === "win32")(
		"retains in-process ownership after the open kernel lock file is unlinked",
		async () => {
			const directory = await mkdtemp(join(tmpdir(), "evu-jsonl-del-kernel-"));
			tempDirs.push(directory);
			const backend = await openNodeJsonlJournalBackend(directory);
			try {
				await rm(join(directory, ".writer.lock.db"), { force: true });
				await expect(openNodeJsonlJournalBackend(directory)).rejects.toThrow(JsonlJournalLockedError);
			} finally {
				await backend.close();
			}
		},
	);

	it("acquires the writer lock while another SQLite connection reads the lock database", async () => {
		const dir = await mkdtemp(join(tmpdir(), "evu-jsonl-lock-reader-"));
		tempDirs.push(dir);
		const reader = new DatabaseSync(join(dir, ".writer.lock.db"));
		reader.exec("BEGIN; SELECT name FROM sqlite_schema");
		try {
			const writer = await openNodeJsonlJournalBackend(dir);
			try {
				await expect(openNodeJsonlJournalBackend(dir)).rejects.toBeInstanceOf(JsonlJournalLockedError);
				expect(await writer.events.compareAndSetRecord("ns", "written", null, 1)).toMatchObject({ ok: true });
			} finally {
				await writer.close();
			}
			const next = await openNodeJsonlJournalBackend(dir);
			try {
				expect((await next.events.getRecord("ns", "written"))?.value).toBe(1);
			} finally {
				await next.close();
			}
		} finally {
			reader.close();
		}
	});

	it.each([1, 2, 3, 4])(
		"allows strictly one writer across concurrent OS processes restarting after a stale .writer.lock (round %i)",
		async (round) => {
			const jsonlNodeEntry = new URL("../src/stores/jsonl/node.ts", import.meta.url).href;
			const directory = await mkdtemp(join(tmpdir(), `evu-jsonl-stale-race-${round}-`));
			tempDirs.push(directory);
			await writeFile(
				join(directory, ".writer.lock"),
				JSON.stringify({ pid: 999_999_999, token: "dead-prev", createdAt: 1 }),
			);
			const children = Array.from({ length: 4 }, (_, index) =>
				spawnNodeFixture(
					`JSONL peer ${index + 1}`,
					`
import { openNodeJsonlJournalBackend } from ${JSON.stringify(jsonlNodeEntry)};
process.stdin.resume();
const go = new Promise((resolve) => process.stdin.once("data", resolve));
process.stdout.write("READY\\n");
await go;
try {
	const backend = await openNodeJsonlJournalBackend(${JSON.stringify(directory)});
	try {
		const result = await backend.events.compareAndSetRecord("ns", "winner", null, "w-${index}");
		const release = new Promise((resolve) => process.stdin.once("end", resolve));
		process.stdout.write("OK:" + JSON.stringify({ index: ${index}, ok: result.ok }) + "\\n");
		await release;
	} finally {
		await backend.close();
	}
} catch (error) {
	if (error.name === "JsonlJournalLockedError") process.stdout.write("ERR:" + error.name + "\\n");
	else throw error;
}
`,
				),
			);
			try {
				expect(await Promise.all(children.map((peer) => peer.nextLine("readiness")))).toEqual(Array(4).fill("READY"));
				for (const peer of children) peer.child.stdin.write("GO\n");
				const results = await Promise.all(children.map((peer) => peer.nextLine("lock result")));
				const winners = results
					.filter((line) => line.startsWith("OK:"))
					.map((line) => JSON.parse(line.slice(3)) as { index: number; ok: boolean });
				expect(winners, results.join("\n")).toHaveLength(1);
				expect(results.filter((line) => line === "ERR:JsonlJournalLockedError")).toHaveLength(3);
				expect(winners[0]!.ok).toBe(true);
				for (const peer of children) peer.child.stdin.end();
				await Promise.all(children.map((peer) => peer.waitForExit()));

				const check = await openNodeJsonlJournalBackend(directory, { readOnly: true });
				try {
					expect((await check.events.getRecord("ns", "winner"))?.value).toBe(`w-${winners[0]!.index}`);
				} finally {
					await check.close();
				}
			} finally {
				await Promise.all(children.map((peer) => peer.stop()));
			}
		},
		NODE_FIXTURE_TEST_TIMEOUT_MS,
	);
});
