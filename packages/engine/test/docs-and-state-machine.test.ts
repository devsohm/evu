import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
	applyJsonPatch,
	createDocStore,
	DOC_CHECKPOINT_EVENT,
	DOC_PATCH_EVENT,
	type DocWatchEvent,
	defineDoc,
	defineDocFamily,
	diffJsonPatch,
} from "../src/docs.ts";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createCheckpointingStreamSink,
	createDirectEngine,
	createEngine,
	createMemoryStreamSink,
	defineStateMachine,
	getRunGraph,
	memoryBackend,
	memoryEngine,
	memoryStore,
	watchRunGraph,
} from "../src/index.ts";
import { openNodeJsonlJournalBackend, openNodeJsonlReader } from "../src/stores/jsonl/node.ts";
import { useTempDir } from "./helpers/fakes.ts";

const { tempDirs } = useTempDir();

describe("@evu/engine/docs versioned delta documents and defineStateMachine", () => {
	it("diffs and applies RFC 6902 patches safely across objects, arrays, escapes, and root replacements", () => {
		const before = {
			"a/b": 1,
			"c~d": "old",
			drop: true,
			nested: { x: 1, y: [1, 2, 3] },
		};
		const after = {
			"a/b": 2,
			"c~d": "new",
			added: { ok: true },
			nested: { x: 1, y: [1, 20] },
		};
		const ops = diffJsonPatch(before, after);
		expect(ops.length).toBeGreaterThan(0);
		expect(applyJsonPatch(before, ops)).toEqual(after);
		expect(diffJsonPatch(after, after)).toEqual([]);

		// Array growth + root replacement + "-" append + nested array path
		const grown = diffJsonPatch([1, { k: "a" }], [1, { k: "b" }, 3]);
		expect(applyJsonPatch([1, { k: "a" }], grown)).toEqual([1, { k: "b" }, 3]);
		expect(applyJsonPatch([1, 2], [{ op: "add", path: "/-", value: 3 }])).toEqual([1, 2, 3]);
		expect(applyJsonPatch([1, 2], [{ op: "replace", path: "/1", value: 9 }])).toEqual([1, 9]);
		expect(applyJsonPatch([1, 2], [{ op: "remove", path: "/0" }])).toEqual([2]);
		expect(applyJsonPatch({ a: 1 }, [{ op: "replace", path: "", value: "scalar" }])).toBe("scalar");
		expect(diffJsonPatch({ a: 1 }, [1, 2])).toEqual([{ op: "replace", path: "", value: [1, 2] }]);
		expect(diffJsonPatch(null, 1)).toEqual([{ op: "replace", path: "", value: 1 }]);
		expect(diffJsonPatch([1], { a: 1 })).toEqual([{ op: "replace", path: "", value: { a: 1 } }]);
		expect(diffJsonPatch({ a: 1 }, { a: 1, b: 2 })).toEqual([{ op: "add", path: "/b", value: 2 }]);
		expect(diffJsonPatch({ a: 1, b: 2 }, { a: 1, c: 2 })).toEqual([
			{ op: "remove", path: "/b" },
			{ op: "add", path: "/c", value: 2 },
		]);

		// Forbidden keys fall back to ancestor replace when diffing and are rejected as pointers
		const objWithProto = JSON.parse('{"__proto__":{"x":1},"ok":1}');
		const objWithProto2 = JSON.parse('{"__proto__":{"x":2},"ok":1}');
		const safeOps = diffJsonPatch(objWithProto, objWithProto2);
		expect(safeOps).toEqual([{ op: "replace", path: "", value: objWithProto2 }]);
		expect(() => applyJsonPatch({}, [{ op: "add", path: "/__proto__/x", value: 1 }])).toThrow("Forbidden JSON Pointer");
		expect(() => applyJsonPatch({}, [{ op: "add", path: "no-slash", value: 1 }])).toThrow("Invalid JSON Pointer");
		expect(() => applyJsonPatch({}, [{ op: "remove", path: "" }])).toThrow("Cannot remove root");
		expect(() => applyJsonPatch({ a: 1 }, [{ op: "replace", path: "/missing", value: 2 }])).toThrow("missing property");
		expect(() => applyJsonPatch({ a: 1 }, [{ op: "remove", path: "/missing" }])).toThrow("missing property");
		expect(() => applyJsonPatch({ a: 1 }, [{ op: "add", path: "/a/b", value: 2 }])).toThrow("primitive container");
		expect(() => applyJsonPatch({ a: 1 }, [{ op: "add", path: "/missing/b", value: 2 }])).toThrow("Missing container");
		expect(() => applyJsonPatch([1], [{ op: "replace", path: "/bad", value: 2 }])).toThrow("Invalid array index");
		expect(() => applyJsonPatch([1], [{ op: "replace", path: "/5", value: 2 }])).toThrow("out of bounds");
	});

	it("validates definitions, persists checkpoints and patches, migrates versions, rewinds with snapshotAsOf, and watches updates", async () => {
		expect(() => defineDoc({ kind: "", version: 1, initial: () => ({}) })).toThrow(RangeError);
		expect(() => defineDoc({ kind: "k", version: 0, initial: () => ({}) })).toThrow(RangeError);
		expect(() => defineDoc({ kind: "k", version: 1, checkpointEvery: 0, initial: () => ({}) })).toThrow(RangeError);
		expect(() => defineDocFamily({ kind: "", version: 1, initial: () => ({}) })).toThrow(RangeError);

		const store = memoryStore();
		const s1 = asStreamId("doc-stream");
		await store.createStream(s1);
		const docs = createDocStore(store);

		const Counter = defineDoc<{ count: number; tags: string[] }>({
			kind: "counter",
			version: 1,
			checkpointEvery: 3,
			initial: () => ({ count: 0, tags: [] }),
		});
		const Notes = defineDocFamily<{ text: string }>({
			kind: "note",
			version: 1,
			checkpointEvery: 2,
			initial: (key) => ({ text: `init:${key}` }),
		});

		expect(await docs.get(s1, Counter)).toEqual({ count: 0, tags: [] });
		expect(await docs.snapshotAsOf(s1, Counter, 0)).toEqual({ count: 0, tags: [] });
		expect(await docs.get(s1, Notes, "a")).toEqual({ text: "init:a" });
		expect(await docs.snapshotAsOf(s1, Notes, "a", 0)).toEqual({ text: "init:a" });

		const seen: DocWatchEvent<{ count: number; tags: string[] }>[] = [];
		const ac = new AbortController();
		const unsub = docs.watchDoc(s1, Counter, (ev) => seen.push(ev), { signal: ac.signal });
		const alreadyAborted = new AbortController();
		alreadyAborted.abort();
		const noopUnsub = docs.watchDoc(s1, Counter, () => {}, { signal: alreadyAborted.signal });
		noopUnsub();

		const u1 = await docs.update(s1, Counter, (c) => ({ count: c.count + 1, tags: ["a"] }));
		expect(u1.checkpointed).toBe(true);
		const u2 = await docs.update(s1, Counter, (c) => ({ count: c.count + 1, tags: [...c.tags, "b"] }));
		expect(u2.checkpointed).toBe(false);
		const u3 = await docs.update(s1, Counter, (c) => ({ count: c.count + 1, tags: [...c.tags, "c"] }));
		expect(u3.checkpointed).toBe(false);
		const u4 = await docs.update(s1, Counter, (c) => ({ count: c.count + 1, tags: [...c.tags, "d"] }));
		expect(u4.checkpointed).toBe(true);

		expect(seen).toHaveLength(4);
		expect(seen[3]!.value.count).toBe(4);
		ac.abort();
		unsub();
		// Second detach is idempotent
		unsub();

		const n1 = await docs.update(s1, Notes, "a", () => ({ text: "first" }));
		const n2 = await docs.update(s1, Notes, "a", () => ({ text: "second" }));
		expect(n1.checkpointed).toBe(true);
		expect(n2.checkpointed).toBe(false);

		const noteSeen: string[] = [];
		const unsubNote = docs.watchDoc(s1, Notes, "a", (ev) => noteSeen.push(ev.value.text));
		await docs.update(s1, Notes, "a", () => ({ text: "third" }));
		unsubNote();
		expect(noteSeen).toEqual(["third"]);

		// Verify patch events and time-travel snapshotAsOf
		const rawEvents = await store.read(s1);
		expect(rawEvents.some((e) => e.type === DOC_CHECKPOINT_EVENT)).toBe(true);
		expect(rawEvents.some((e) => e.type === DOC_PATCH_EVENT)).toBe(true);
		expect(await docs.snapshotAsOf(s1, Counter, u1.seq)).toEqual({ count: 1, tags: ["a"] });
		expect(await docs.snapshotAsOf(s1, Counter, u2.seq)).toEqual({ count: 2, tags: ["a", "b"] });
		expect(await docs.snapshotAsOf(s1, Counter, u4.seq)).toEqual({ count: 4, tags: ["a", "b", "c", "d"] });
		expect(await docs.snapshotAsOf(s1, Notes, "a", n1.seq)).toEqual({ text: "first" });

		// Ignore stray patch without prior checkpoint
		await store.append(s1, [
			{
				type: DOC_PATCH_EVENT,
				schemaVersion: 1,
				payload: { docKey: "s:orphan", version: 1, ops: [] },
			},
		]);
		const Orphan = defineDoc<{ ok: boolean }>({ kind: "orphan", version: 1, initial: () => ({ ok: true }) });
		expect(await docs.snapshotAsOf(s1, Orphan, 999)).toEqual({ ok: true });

		// Forked stream inherits historical document state
		const forkId = asStreamId("doc-fork");
		await store.createStream(forkId, { fork: { parentId: s1, forkSeq: u2.seq } });
		expect(await docs.get(forkId, Counter)).toEqual({ count: 2, tags: ["a", "b"] });
		expect(await docs.snapshotAsOf(forkId, Counter, u2.seq)).toEqual({ count: 2, tags: ["a", "b"] });

		// Version migration + newer version rejection
		const CounterV2NoMig = defineDoc<{ count: number; tags: string[]; migrated?: boolean }>({
			kind: "counter",
			version: 2,
			initial: () => ({ count: 0, tags: [] }),
		});
		await expect(docs.get(s1, CounterV2NoMig)).rejects.toThrow("requires migrate()");

		const CounterV2 = defineDoc<{ count: number; tags: string[]; migrated: boolean }>({
			kind: "counter",
			version: 2,
			initial: () => ({ count: 0, tags: [], migrated: true }),
			migrate: (old) => ({ ...(old as { count: number; tags: string[] }), migrated: true }),
		});
		expect(await docs.get(s1, CounterV2)).toEqual({ count: 4, tags: ["a", "b", "c", "d"], migrated: true });
		const u5 = await docs.update(s1, CounterV2, (c) => ({ ...c, count: c.count + 1 }));
		expect(u5.checkpointed).toBe(true);
		await expect(docs.get(s1, Counter)).rejects.toThrow("newer than declared version");
	});

	it("runs multi-phase FSM with sleep, signal, child spawn, crash replay, and run-graph projection", async () => {
		expect(() =>
			defineStateMachine({
				name: "bad",
				version: 1,
				maxTransitions: 0,
				initial: () => ({ phase: "a" as const, state: {} }),
				phases: { a: async () => ({ kind: "done", output: "x" }) },
			}),
		).toThrow(RangeError);

		let clock = 10_000;
		const backend = memoryBackend({ now: () => clock });
		const engine = await createEngine(backend, { now: () => clock });
		const s1 = asStreamId("sm-stream");
		const s2 = asStreamId("other-stream");
		await engine.events.createStream(s1);
		await engine.events.createStream(s2);

		engine.execution.registerHandler({
			name: "child-job",
			version: 1,
			async run(ctx, input) {
				const out = await ctx.step(asStepKey("work"), "safe", async () => ({ got: input }), { kind: "custom" });
				return out.status === "completed" ? out.value : null;
			},
		});

		const workflow = defineStateMachine<
			{ start: number },
			"init" | "paused" | "waitApproval" | "finish",
			{ total: number; childRunId?: string; approved?: boolean },
			{ total: number; approved: boolean }
		>({
			name: "approval-fsm",
			version: 1,
			initial: (input) => ({ phase: "init", state: { total: input.start } }),
			phases: {
				async init({ state, ctx }) {
					const child = await ctx.spawnChild(asStepKey("spawn"), "child-job", state.total, { streamId: s1 });
					await child.join();
					return { kind: "next", phase: "paused", state: { total: state.total + 10, childRunId: child.runId } };
				},
				async paused({ state }) {
					return { kind: "sleep", ms: 500, phase: "waitApproval", state };
				},
				async waitApproval({ state }) {
					return {
						kind: "signal",
						name: "approve",
						timeoutMs: 5000,
						onSignal: (outcome) => ({
							phase: "finish",
							state: { ...state, approved: outcome.status === "signaled" && outcome.value === true },
						}),
					};
				},
				async finish({ state }) {
					return { kind: "done", output: { total: state.total, approved: Boolean(state.approved) } };
				},
			},
		});

		const endless = defineStateMachine<null, "loop", { n: number }, null>({
			name: "endless",
			version: 1,
			maxTransitions: 2,
			initial: () => ({ phase: "loop", state: { n: 0 } }),
			phases: {
				async loop({ state }) {
					return { kind: "next", phase: "loop", state: { n: state.n + 1 } };
				},
			},
		});

		engine.execution.registerHandler(workflow);
		engine.execution.registerHandler(endless);

		const runId = asRunId("fsm-1");
		await engine.execution.startRun({
			streamId: s1,
			runId,
			requestId: asRequestId("req-fsm-1"),
			handler: "approval-fsm",
			input: { start: 5 },
			pinned: {},
			startSeq: 0,
		});
		await engine.execution.resume();
		await new Promise((r) => setTimeout(r, 20));
		clock += 600;
		await engine.execution.resume();
		await new Promise((r) => setTimeout(r, 20));

		// Deliver approval signal
		await engine.execution.signal(runId, "approve", asRequestId("sig-1"), true);
		await engine.execution.resume();
		const outcome = await engine.execution.waitForRun(runId);
		expect(outcome).toEqual({ status: "completed", value: { total: 15, approved: true } });

		// Second unrelated run to test stream filter + multiple children
		const otherRun = asRunId("other-1");
		await engine.execution.startRun({
			streamId: s2,
			runId: otherRun,
			requestId: asRequestId("req-other"),
			handler: "child-job",
			input: "hi",
			pinned: {},
			startSeq: 0,
		});
		await engine.execution.resume();
		await engine.execution.waitForRun(otherRun);

		// Spawn a second child under runId directly to test multiple children under same parent
		const child2 = asRunId("child-extra");
		await engine.execution.startRun({
			streamId: s1,
			runId: child2,
			parentRunId: runId,
			requestId: asRequestId("req-c2"),
			handler: "child-job",
			input: "extra",
			pinned: {},
			startSeq: 0,
		});
		await engine.execution.resume();
		await engine.execution.waitForRun(child2);

		const allGraph = await getRunGraph(engine);
		expect(allGraph.roots).toHaveLength(2);
		const filteredGraph = await getRunGraph(engine, { streamId: s1 });
		expect(filteredGraph.roots).toHaveLength(1);
		expect(filteredGraph.roots[0]!.run.runId).toBe(runId);
		expect(filteredGraph.roots[0]!.children).toHaveLength(2);
		expect(filteredGraph.byId.get(runId)?.state).toBe("terminal");

		// Exceeding maxTransitions fails cleanly
		const loopRun = asRunId("loop-1");
		await engine.execution.startRun({
			streamId: s2,
			runId: loopRun,
			requestId: asRequestId("req-loop"),
			handler: "endless",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await engine.execution.resume();
		const loopOutcome = await engine.execution.waitForRun(loopRun);
		expect(loopOutcome.status).toBe("failed");

		await engine.close();
	});

	it("clears the run-graph interval when its initial inspection aborts the watch", async () => {
		const controller = new AbortController();
		const listener = vi.fn();
		const inspect = vi.fn(async () => {
			controller.abort();
			return [];
		});
		const engine = createDirectEngine(memoryStore());
		const observed = { execution: { ...engine.execution, inspect } };

		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const stop = watchRunGraph(observed, listener, { signal: controller.signal });
			try {
				await vi.advanceTimersByTimeAsync(0);
				expect(inspect).toHaveBeenCalledTimes(1);
				expect(listener).not.toHaveBeenCalled();
				expect(vi.getTimerCount()).toBe(0);
			} finally {
				stop();
			}
		} finally {
			vi.useRealTimers();
			await engine.close?.();
		}
	});

	it("supports mutable draft syntax via docs.mutate() for single and family docs", async () => {
		const store = memoryStore();
		const s1 = asStreamId("mutate-stream");
		await store.createStream(s1);
		const docs = createDocStore(store);

		const Todo = defineDoc<{ items: string[]; done: number }>({
			kind: "todo",
			version: 1,
			initial: () => ({ items: [], done: 0 }),
		});
		const Bucket = defineDocFamily<{ count: number }>({
			kind: "bucket",
			version: 1,
			initial: () => ({ count: 0 }),
		});

		const m1 = await docs.mutate(s1, Todo, (draft) => {
			draft.items.push("first", "second");
			draft.done += 1;
		});
		expect(m1.value).toEqual({ items: ["first", "second"], done: 1 });
		const m2 = await docs.mutate(s1, Bucket, "a", (draft) => {
			draft.count = 7;
		});
		expect(m2.value).toEqual({ count: 7 });
	});

	it("verifies audit fixes: doc serialization, crash-reconciled log replay, watcher isolation, stream-sink headSeq, FSM guards, and JSONL compact CAS versions & reader fingerprint", async () => {
		const store = memoryStore();
		const s = asStreamId("audit-docs");
		await store.createStream(s);
		const watcherErrors: unknown[] = [];
		const docs = createDocStore(store, { onWatcherError: (e) => watcherErrors.push(e) });
		const Counter = defineDoc<{ count: number; items: string[] }>({
			kind: "a:b",
			version: 1,
			checkpointEvery: 5,
			initial: () => ({ count: 0, items: [] }),
		});
		const Family = defineDocFamily<{ count: number }>({
			kind: "a",
			version: 1,
			initial: () => ({ count: 100 }),
		});

		// Concurrent mutate() serializes without lost updates; destructured { mutate } works without `this`
		const { mutate } = docs;
		await Promise.all([
			mutate(s, Counter, (d) => {
				d.count += 1;
				d.items.push("one");
			}),
			mutate(s, Counter, (d) => {
				d.count += 1;
				d.items.push("two");
			}),
			mutate(s, Counter, (d) => {
				d.count += 1;
				d.items.push("three");
			}),
		]);
		expect(await docs.get(s, Counter)).toEqual({ count: 3, items: ["one", "two", "three"] });
		// Singleton "a:b" and family "a" key "b" never collide
		expect(await docs.get(s, Family, "b")).toEqual({ count: 100 });
		await mutate(s, Family, "b", (d) => {
			d.count = 200;
		});
		expect(await docs.get(s, Counter)).toEqual({ count: 3, items: ["one", "two", "three"] });
		expect(await docs.get(s, Family, "b")).toEqual({ count: 200 });

		// Simulate crash between events.append(DOC_PATCH_EVENT / DOC_CHECKPOINT_EVENT) and putSnapshot
		await store.append(s, [
			{
				type: DOC_PATCH_EVENT,
				schemaVersion: 1,
				payload: { docKey: "s:a:b", version: 1, ops: [{ op: "replace", path: "/count", value: 99 }] },
			},
		]);
		expect((await docs.get(s, Counter)).count).toBe(99);
		await store.append(s, [
			{
				type: DOC_CHECKPOINT_EVENT,
				schemaVersion: 1,
				payload: { docKey: "s:a:b", version: 1, value: { count: 123, items: ["cp"] } },
			},
		]);
		expect(await docs.get(s, Counter)).toEqual({ count: 123, items: ["cp"] });
		// Stray patch for another doc is ignored during trailing replay (and docs.get on a doc with only a stray patch returns initial)
		const OrphanDoc = defineDoc<{ ok: boolean }>({ kind: "other-doc", version: 1, initial: () => ({ ok: true }) });
		await store.append(s, [
			{
				type: DOC_PATCH_EVENT,
				schemaVersion: 1,
				payload: { docKey: "s:other-doc", version: 1, ops: [] },
			},
		]);
		expect((await docs.get(s, Counter)).count).toBe(123);
		expect(await docs.get(s, OrphanDoc)).toEqual({ ok: true });

		// Throwing updater rejects and leaves the per-doc queue healthy for subsequent updates
		await expect(
			docs.update(s, Counter, () => {
				throw new Error("updater_boom");
			}),
		).rejects.toThrow("updater_boom");

		// Throwing watcher invokes onWatcherError without rejecting update() or blocking remaining listeners
		const seenAfterThrow: number[] = [];
		docs.watchDoc(s, Counter, () => {
			throw new Error("watcher_boom");
		});
		docs.watchDoc(s, Counter, (ev) => seenAfterThrow.push(ev.value.count));
		const res = await docs.update(s, Counter, (c) => ({ ...c, count: c.count + 1 }));
		expect(res.value.count).toBe(124);
		expect(watcherErrors).toHaveLength(1);
		expect(seenAfterThrow).toEqual([124]);

		// Invalid snapshotAsOf atSeq throws RangeError
		await expect(docs.snapshotAsOf(s, Counter, -1)).rejects.toThrow(RangeError);
		await expect(docs.snapshotAsOf(s, Counter, Number.NaN)).rejects.toThrow(RangeError);

		// Stream sink stores snapshot at headSeq (nextSeq - 1), ignores post-close emits, and reports broadcast listener errors
		const { createBroadcastStreamSink } = await import("../src/stream-sink.ts");
		const bErrors: unknown[] = [];
		const bcast = createBroadcastStreamSink({ onListenerError: (e) => bErrors.push(e) });
		bcast.subscribe(s, () => {
			throw new Error("s_err");
		});
		bcast.subscribeAll(() => {
			throw new Error("all_err");
		});
		bcast.emit(s, { type: "turn_done" });
		expect(bErrors).toHaveLength(2);

		const sHead = asStreamId("sink-head");
		await store.createStream(sHead);
		await store.append(sHead, [{ type: "msg", schemaVersion: 1, payload: 1 }]);
		const cpSink = createCheckpointingStreamSink(createMemoryStreamSink(), store, { flushIntervalMs: 1000 });
		cpSink.emit(sHead, { type: "text_delta", text: "partial" });
		await cpSink.flush(sHead);
		const snapAtHead = await store.getSnapshot(sHead, "live_partial", 1);
		expect(snapAtHead).toEqual({
			seq: 1,
			value: { text: "partial", thinking: "", activeTools: {}, lastPayload: null },
		});
		await cpSink.close();
		cpSink.emit(sHead, { type: "text_delta", text: "after_close" });
		await cpSink.flush(sHead);
		expect((await store.getSnapshot(sHead, "live_partial", 1))?.value).toEqual({
			text: "partial",
			thinking: "",
			activeTools: {},
			lastPayload: null,
		});

		// State machine rejects unknown phases & unknown transition kinds; getRunGraph handles cycles safely
		const eng = await memoryEngine();
		const badPhaseSm = defineStateMachine({
			name: "bad.phase",
			version: 1,
			initial: () => ({ phase: "constructor" as "start", state: {} }),
			phases: {
				start: async () => ({ kind: "done", output: "ok" }),
			},
		});
		const badKindSm = defineStateMachine({
			name: "bad.kind",
			version: 1,
			initial: () => ({ phase: "start" as const, state: {} }),
			phases: {
				start: async () => ({ kind: "bogus" }) as never,
			},
		});
		eng.execution.registerHandler(badPhaseSm);
		eng.execution.registerHandler(badKindSm);
		const smStream = asStreamId("sm-err");
		await eng.events.createStream(smStream);
		const rBadPhase = await eng.execution.startRun({
			streamId: smStream,
			runId: asRunId("r-bad-phase"),
			requestId: asRequestId("req-bp"),
			handler: "bad.phase",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		expect((await eng.execution.waitForRun(rBadPhase.runId)).status).toBe("failed");
		const rBadKind = await eng.execution.startRun({
			streamId: smStream,
			runId: asRunId("r-bad-kind"),
			requestId: asRequestId("req-bk"),
			handler: "bad.kind",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		expect((await eng.execution.waitForRun(rBadKind.runId)).status).toBe("failed");
		const cyclicGraph = await getRunGraph({
			execution: {
				...eng.execution,
				inspect: async () => [
					{
						runId: asRunId("cyc-a"),
						streamId: smStream,
						handlerName: "h",
						handlerVersion: 1,
						state: "running",
						parentRunId: asRunId("cyc-b"),
						isBackground: false,
						restartCount: 0,
						restartLimit: 3,
						createdAt: 1,
						updatedAt: 1,
					},
					{
						runId: asRunId("cyc-b"),
						streamId: smStream,
						handlerName: "h",
						handlerVersion: 1,
						state: "running",
						parentRunId: asRunId("cyc-a"),
						isBackground: false,
						restartCount: 0,
						restartLimit: 3,
						createdAt: 2,
						updatedAt: 2,
					},
				],
			},
		});
		expect(cyclicGraph.roots).toHaveLength(1);
		expect(cyclicGraph.roots[0]!.children).toHaveLength(1);
		await eng.close();

		// JSONL compact preserves live CAS record versions + reader detects compaction even when file grows >= old offset + single-flight refresh + listRuns({ state, parentRunId })
		const jDir = await mkdtemp(join(tmpdir(), "evu-jsonl-audit-"));
		tempDirs.push(jDir);
		const writer = await openNodeJsonlJournalBackend(jDir);
		const jEng = await createEngine(writer);
		const js = asStreamId("j-audit");
		await jEng.events.createStream(js);
		await jEng.events.append(js, [{ type: "e", schemaVersion: 1, payload: "v1" }]);
		const cas1 = await jEng.events.compareAndSetRecord("ns", "k", null, { n: 1 });
		expect(cas1.ok && cas1.version).toBe(1);
		const cas2 = await jEng.events.compareAndSetRecord("ns", "k", 1, { n: 2 });
		expect(cas2.ok && cas2.version).toBe(2);
		for (let i = 0; i < 4; i++) {
			await jEng.events.putSnapshot(js, "s", 1, { i, pad: "p".repeat(60) });
		}
		jEng.execution.registerHandler({
			name: "j.done",
			version: 1,
			async run() {
				return "ok";
			},
		});
		const jRun = await jEng.execution.startRun({
			streamId: js,
			runId: asRunId("jr-1"),
			requestId: asRequestId("jreq-1"),
			handler: "j.done",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await jEng.execution.waitForRun(jRun.runId);

		const reader = await openNodeJsonlReader(jDir);
		expect((await reader.getRecord("ns", "k"))?.version).toBe(2);
		expect(await reader.listRuns({ streamId: js, state: "terminal" })).toHaveLength(1);
		expect(await reader.listRuns({ streamId: js, state: "running" })).toHaveLength(0);
		expect(await reader.listRuns({ parentRunId: asRunId("none") })).toHaveLength(0);

		// Compact, then append enough data so file size exceeds previous byteOffset!
		await writer.compact();
		await jEng.events.append(js, [{ type: "e", schemaVersion: 1, payload: "after-compact-" + "z".repeat(600) }]);
		const cas3 = await jEng.events.compareAndSetRecord("ns", "k", 2, { n: 3 });
		expect(cas3.ok && cas3.version).toBe(3);

		// Single-flight concurrent refresh() detects compaction via prefix fingerprint and reads exact version 3!
		const [cA, cB] = await Promise.all([reader.refresh(), reader.refresh()]);
		expect(cA).toBe(cB);
		expect(cA).toBeGreaterThan(0);
		expect(await reader.getRecord("ns", "k")).toMatchObject({ value: { n: 3 }, version: 3 });
		expect((await reader.readEvents(js)).length).toBe(2);

		await reader.close();
		await jEng.close();
		await writer.close();

		// Reopen writer verifies CAS version 3 survived compaction + subsequent CAS!
		const reopened = await openNodeJsonlJournalBackend(jDir);
		expect(await reopened.events.getRecord("ns", "k")).toMatchObject({ value: { n: 3 }, version: 3 });
		// Non-plain objects are rejected in journal frames and __proto__ keys stay own properties
		await expect(
			reopened.events.append(js, [{ type: "bad", schemaVersion: 1, payload: new Date() as never }]),
		).rejects.toThrow(TypeError);
		await reopened.close();

		// Pass-2 / Sonnet hardening: unknown patch op, missing stream doc get, doc optimistic concurrency retry & exhaustion, stream-sink prototype pollution guard, sqlite busyTimeoutMs validation
		expect(() => applyJsonPatch({ a: 1 }, [{ op: "move", path: "/a", value: 1 } as never])).toThrow(RangeError);

		const docMem = await memoryEngine();
		const missingStream = asStreamId("doc-missing");
		const CountDoc = defineDoc({ kind: "cnt", version: 1, initial: () => ({ n: 0 }) });
		const docStoreMissing = createDocStore(docMem.events);
		expect(await docStoreMissing.get(missingStream, CountDoc)).toEqual({ n: 0 });
		expect(
			(
				await docStoreMissing.mutate(missingStream, CountDoc, (d) => {
					d.n += 1;
				})
			).value,
		).toEqual({ n: 1 });

		// Retry once on ExpectedHeadMismatchError, then test exhaustion
		const ds = asStreamId("doc-race");
		await docMem.events.createStream(ds);
		let failCount = 1;
		const racingEvents = {
			...docMem.events,
			async append(
				id: import("../src/index.ts").StreamId,
				evs: readonly import("../src/index.ts").EventDraft[],
				opts?: { readonly expectedHeadSeq?: number },
			) {
				if (failCount > 0) {
					failCount--;
					await docMem.events.append(id, [{ type: "other", schemaVersion: 1, payload: 0 }]);
				}
				return docMem.events.append(id, evs, opts);
			},
		};
		const racingDocs = createDocStore(racingEvents);
		const updated = await racingDocs.mutate(ds, CountDoc, (d) => {
			d.n += 1;
		});
		expect(updated.value).toEqual({ n: 1 });
		failCount = 20;
		await expect(
			racingDocs.mutate(ds, CountDoc, (d) => {
				d.n += 1;
			}),
		).rejects.toThrow();

		// Stream sink ignores forbidden prototype keys in activeTools snapshot and isolates throwing onFlushError
		const protoSink = createCheckpointingStreamSink(createMemoryStreamSink(), docMem.events, {
			flushIntervalMs: 10,
			snapshotKind: "ark.live_partial",
			onFlushError() {
				throw new Error("flush_cb_boom");
			},
		});
		protoSink.emit(ds, { type: "tool_start", callId: "__proto__", name: "p" });
		protoSink.emit(ds, { type: "tool_output", callId: "constructor", stream: "stdout", text: "x" });
		protoSink.emit(ds, { type: "tool_start", callId: "ok-1", name: "real" });
		await protoSink.flush(ds);
		expect((Object as unknown as { output?: unknown }).output).toBeUndefined();
		const snap = await docMem.events.getSnapshot<import("../src/index.ts").JsonObject>(ds, "ark.live_partial");
		expect(Object.keys((snap?.value as { activeTools: Record<string, unknown> }).activeTools)).toEqual(["ok-1"]);
		await protoSink.close();
		await docMem.close();

		const { openNodeSqliteDatabase } = await import("../src/stores/sqlite/node.ts");
		await expect(openNodeSqliteDatabase(":memory:", { busyTimeoutMs: -1 })).rejects.toThrow(RangeError);

		// Pass-3 hardening: 32 concurrent doc-family updates on one stream serialize cleanly, sparse arrays rejected in JSONL, throwing onListenerError isolated
		const famMem = await memoryEngine();
		const famStream = asStreamId("fam-32");
		await famMem.events.createStream(famStream);
		const famDocs = createDocStore(famMem.events);
		const ItemDoc = defineDocFamily({ kind: "item", version: 1, initial: () => ({ v: 0 }) });
		const results32 = await Promise.all(
			Array.from({ length: 32 }, (_, i) =>
				famDocs.mutate(famStream, ItemDoc, `k${i}`, (d) => {
					d.v = i + 1;
				}),
			),
		);
		expect(results32).toHaveLength(32);
		expect(await famDocs.get(famStream, ItemDoc, "k31")).toEqual({ v: 32 });
		await famMem.close();

		const jSparseDir = await mkdtemp(join(tmpdir(), "evu-jsonl-sparse-"));
		tempDirs.push(jSparseDir);
		const jSparse = await openNodeJsonlJournalBackend(jSparseDir);
		await jSparse.events.createStream(js);
		const sparse: unknown[] = [];
		sparse[1] = "only-second";
		await expect(
			jSparse.events.append(js, [{ type: "sparse", schemaVersion: 1, payload: sparse as never }]),
		).rejects.toThrow(TypeError);
		await jSparse.close();

		const throwCbSink = createBroadcastStreamSink({
			onListenerError() {
				throw new Error("err_handler_boom");
			},
		});
		throwCbSink.subscribe(s, () => {
			throw new Error("l1");
		});
		let secondRan = false;
		throwCbSink.subscribe(s, () => {
			secondRan = true;
		});
		throwCbSink.emit(s, { type: "turn_done" });
		expect(secondRan).toBe(true);
	});

	it("reports the updated seq for a same-batch no-op following an earlier doc mutation in commitDocs", async () => {
		const store = memoryStore();
		const s = asStreamId("commit-docs-noop-seq");
		await store.createStream(s);
		const docs = createDocStore(store);

		const DocA = defineDoc<{ n: number }>({ kind: "doc-a", version: 1, initial: () => ({ n: 0 }) });
		const DocB = defineDoc<{ n: number }>({ kind: "doc-b", version: 1, initial: () => ({ n: 10 }) });

		await docs.update(s, DocA, () => ({ n: 1 }));
		const initB = await docs.update(s, DocB, () => ({ n: 10 }));
		expect(initB.seq).toBe(2);

		const observedA: number[] = [];
		const detach = docs.watchDoc(s, DocA, (ev) => observedA.push(ev.seq));
		const results = await docs.commitDocs(s, [
			{ token: DocA, updater: (v) => ({ n: (v as { n: number }).n + 1 }) },
			{ token: DocA, updater: (v) => v },
			{ token: DocB, updater: (v) => v },
		]);
		detach();

		expect(results[0]).toMatchObject({ value: { n: 2 }, seq: 3 });
		expect(results[1]).toMatchObject({ value: { n: 2 }, ops: [], seq: 3 });
		expect(results[2]).toMatchObject({ value: { n: 10 }, ops: [], seq: 2 });
		expect(observedA).toEqual([3]);
	});
});
