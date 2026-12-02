import { describe, expect, it } from "vitest";
import { createDocStore, defineDoc } from "../src/docs.ts";
import { compareCodeUnit } from "../src/effects.ts";
import {
	DuplicateStepKeyError,
	ExpectedHeadMismatchError,
	InvalidCommitEffectError,
	LeaseLostError,
	NotAppliedError,
	PreconditionFailedError,
	ReplayDivergenceError,
	RunSuspendedError,
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	composeMiddleware,
	createBroadcastStreamSink,
	createCheckpointingStreamSink,
	createEffectsOutbox,
	createMemoryOutboxStore,
	createMemoryStreamSink,
	hasTransactionalAdmit,
	isNonEmptyString,
	memoryEngine,
	memoryStore,
	serializeError,
	serializedErrorToJson,
	type EvuEngine,
} from "../src/index.ts";

describe("@evu/engine errors, middleware, and stream sinks", () => {
	it("serializes errors safely including cycles, non-JSON values, and error classes", () => {
		const root = new Error("root");
		const circular: Error & { code?: string; cause?: unknown } = new Error("outer");
		circular.name = "";
		circular.code = "E_OUTER";
		circular.cause = root;
		(root as { cause?: unknown }).cause = circular;
		const ser = serializeError(circular);
		expect(ser.name).toBe("Error");
		expect(ser.code).toBe("E_OUTER");
		expect(ser.cause?.cause?.name).toBe("Error");
		expect(ser.cause?.cause?.message).toContain("[Circular]");
		expect(memoryStore({ now: () => 1 })).toBeDefined();

		const nameless = new Error("no-name");
		nameless.name = "";
		nameless.stack = undefined;
		const serNameless = serializeError(nameless);
		expect(serNameless.name).toBe("Error");
		expect(serNameless.stack).toBeUndefined();
		expect(serializedErrorToJson(serNameless)).toEqual({ name: "Error", message: "no-name" });
		expect(serializedErrorToJson(ser)).toMatchObject({ name: "Error", message: "outer", code: "E_OUTER" });

		expect(serializeError("plain string")).toEqual({ name: "Error", message: "plain string" });
		expect(serializeError({ a: 1 })).toEqual({ name: "Error", message: '{"a":1}' });
		expect(serializeError(undefined)).toEqual({ name: "Error", message: "undefined" });
		expect(serializeError(123n)).toEqual({ name: "Error", message: "123" });

		expect(new NotAppliedError("m", "custom", root).cause).toBe(root);
		expect(new NotAppliedError("m").code).toBe("not_applied");
		expect(new ReplayDivergenceError("r1", "div", "k1").stepKey).toBe("k1");
		expect(new LeaseLostError("r1", 2).message).toContain("epoch 2");
		expect(new LeaseLostError("r1", 2, "custom").message).toBe("custom");
		expect(new RunSuspendedError("r1").message).toContain("r1");
		expect(new RunSuspendedError("r1", "custom").message).toBe("custom");
		expect(new ExpectedHeadMismatchError("s1", 1, 2).actual).toBe(2);
		expect(new InvalidCommitEffectError("bad").code).toBe("invalid_commit_effect");
		expect(new PreconditionFailedError("pre").code).toBe("precondition_failed");
		expect(new DuplicateStepKeyError("r1", "k1").stepKey).toBe("k1");

		expect(isNonEmptyString("ok")).toBe(true);
		expect(isNonEmptyString("")).toBe(false);
		expect(isNonEmptyString(42)).toBe(false);
		expect(() => asStreamId("")).toThrow(RangeError);
		expect(() => asRunId("")).toThrow(RangeError);
		expect(() => asStepKey("")).toThrow(RangeError);
		expect(() => asInboxId("")).toThrow(RangeError);
		expect(() => asRequestId("")).toThrow(RangeError);
		expect(hasTransactionalAdmit({} as EvuEngine)).toBe(false);
		expect(hasTransactionalAdmit({ admitInTransaction: () => {} } as unknown as EvuEngine)).toBe(false);
		expect(
			hasTransactionalAdmit({ admitInTransaction: () => {}, notifyCommitted: () => {} } as unknown as EvuEngine),
		).toBe(true);
	});

	it("composes multiple middlewares and isolates observer errors", async () => {
		expect(composeMiddleware([])).toEqual({});
		const order: string[] = [];
		const composed = composeMiddleware([
			{
				wrapStep: async (next, meta, sig) => {
					order.push(`pre1:${meta.key}`);
					const val = await next(sig);
					order.push(`post1:${meta.key}`);
					return val;
				},
				onRunStart: () => {
					order.push("start1");
					throw new Error("boom start");
				},
				onRunEnd: () => {
					order.push("end1");
					throw new Error("boom end");
				},
			},
			{
				onRunStart: () => {
					order.push("start2");
				},
				onRunEnd: () => {
					order.push("end2");
				},
			},
			{
				wrapStep: async (next, _meta, sig) => {
					order.push("wrap3");
					return next(sig);
				},
			},
		]);
		const res = await composed.wrapStep!(
			async () => "ok",
			{ runId: asRunId("r"), key: asStepKey("k"), kind: "custom", policy: "safe" },
			new AbortController().signal,
		);
		expect(res).toBe("ok");
		composed.onRunStart!({} as never);
		composed.onRunEnd!({} as never, { status: "completed", value: null });
		expect(order).toEqual(["pre1:k", "wrap3", "post1:k", "start1", "start2", "end1", "end2"]);
	});

	it("isolates throwing listeners and prevents stale unsubscribe bugs in stream sinks", () => {
		const s = asStreamId("s1");
		const mem = createMemoryStreamSink();
		mem.emit(s, { type: "turn_done" });
		const snap = mem.events;
		expect(snap).toHaveLength(1);
		(snap as unknown[]).push({ streamId: s, event: { type: "turn_done" } });
		expect(mem.events).toHaveLength(1);

		const b = createBroadcastStreamSink();
		const got: string[] = [];
		const unsub1 = b.subscribe(s, () => {
			throw new Error("listener fail");
		});
		unsub1();
		const unsub2 = b.subscribe(s, (e) => got.push(`s:${e.type}`));
		const unsub3 = b.subscribe(s, (e) => got.push(`s2:${e.type}`));
		// Calling stale unsub1 again must NOT delete unsub2's subscription set.
		unsub1();
		const unsubAll1 = b.subscribeAll(() => {
			throw new Error("all fail");
		});
		const unsubAll2 = b.subscribeAll((sid, e) => got.push(`all:${sid}:${e.type}`));
		b.emit(s, { type: "turn_done" });
		expect(got).toEqual(["s:turn_done", "s2:turn_done", "all:s1:turn_done"]);
		unsub2();
		unsub3();
		unsubAll1();
		unsubAll2();
		b.emit(s, { type: "turn_done" });
		expect(got).toEqual(["s:turn_done", "s2:turn_done", "all:s1:turn_done"]);
	});

	it("creates memoryEngine with createEngine cleanly", async () => {
		const eng = await memoryEngine();
		expect(await eng.execution.inspect()).toEqual([]);
		await eng.close();
	});

	it("forwards streaming events immediately and writes throttled partial checkpoints", async () => {
		const store = memoryStore();
		const s1 = asStreamId("stream-cp");
		const missing = asStreamId("missing-stream");
		await store.createStream(s1);
		const inner = createMemoryStreamSink();

		expect(() => createCheckpointingStreamSink(inner, store, { flushIntervalMs: -1 })).toThrow(RangeError);

		const flushErrors: unknown[] = [];
		const sink = createCheckpointingStreamSink(inner, store, {
			flushIntervalMs: 15,
			onFlushError: (err) => flushErrors.push(err),
		});

		sink.emit(s1, { type: "text_delta", text: "Hello " });
		sink.emit(s1, { type: "text_delta", text: "world" });
		sink.emit(s1, { type: "thinking_delta", text: "plan" });
		sink.emit(s1, { type: "tool_start", callId: "c1", name: "bash" });
		sink.emit(s1, { type: "tool_output", callId: "c1", stream: "stdout", text: "ok" });
		sink.emit(s1, { type: "tool_output", callId: "c2", stream: "stderr", text: "orphan" });
		sink.emit(s1, { type: "tool_end", callId: "c1", status: "completed" });
		sink.emit(s1, { type: "tool_end", callId: "missing", status: "failed" });
		sink.emit(s1, { type: "live_update", payload: { pct: 50 } });
		sink.emit(s1, { type: "tool_details", callId: "c1", details: { ok: true } });
		expect(inner.eventsFor(s1)).toHaveLength(10);

		await new Promise((r) => setTimeout(r, 35));
		const snap = await store.getSnapshot(s1, "live_partial");
		expect(snap?.value).toEqual({
			text: "Hello world",
			thinking: "plan",
			activeTools: {
				c1: { name: "bash", output: "ok", status: "completed" },
				c2: { name: "", output: "orphan", status: "running" },
			},
			lastPayload: { pct: 50 },
		});

		// Flush for missing stream is a safe no-op; flush clean stream is a no-op
		sink.emit(missing, { type: "text_delta", text: "x" });
		await sink.flush(missing);
		await sink.flush(s1);
		await sink.flush();

		// turn_done clears and flushes
		sink.emit(s1, { type: "turn_done" });
		await sink.flush();
		expect((await store.getSnapshot(s1, "live_partial"))?.value).toEqual({
			text: "",
			thinking: "",
			activeTools: {},
			lastPayload: null,
		});

		// Flush error invokes onFlushError without crashing
		const failingSink = createCheckpointingStreamSink(
			inner,
			{
				getStream: async () => {
					throw new Error("db offline");
				},
				putSnapshot: async () => {},
			},
			{ flushIntervalMs: 1000, onFlushError: (err) => flushErrors.push(err) },
		);
		failingSink.emit(s1, { type: "text_delta", text: "err" });
		await failingSink.close();
		expect(flushErrors).toHaveLength(1);

		await sink.close();
	});

	it("covers docs no-op update, outbox canonical arrays + tie-break sort, and checkpointing stream sink drop()", async () => {
		const store = memoryStore();
		const s = asStreamId("doc-noop");
		await store.createStream(s);
		const docs = createDocStore(store);
		const docToken = defineDoc<{ count: number }>({ kind: "counter", version: 1, initial: () => ({ count: 0 }) });
		const first = await docs.update(s, docToken, (cur) => ({ count: cur.count + 1 }));
		expect(first.seq).toBe(1);
		const noop = await docs.update(s, docToken, (cur) => cur);
		expect(noop.ops).toEqual([]);
		expect(noop.seq).toBe(1);

		const outboxStore = createMemoryOutboxStore();
		const r1 = asRunId("r-ob");
		await outboxStore.recordCompletedStep({
			runId: r1,
			stepKey: asStepKey("b"),
			ordinal: 1,
			effects: [],
		});
		await outboxStore.recordCompletedStep({
			runId: r1,
			stepKey: asStepKey("a"),
			ordinal: 1,
			effects: [],
		});
		const pending = await outboxStore.listPendingSteps(r1);
		expect(pending.map((p) => p.stepKey)).toEqual([asStepKey("a"), asStepKey("b")]);

		const outbox = createEffectsOutbox({ events: store, store: outboxStore });
		await outbox.applyEffects(r1, s, asStepKey("arr-step"), [
			{ kind: "append", streamId: s, events: [{ type: "arr", schemaVersion: 1, payload: [1, { a: [2, 3] }] }] },
		]);
		expect(compareCodeUnit("a", "a")).toBe(0);

		const baseSink = createMemoryStreamSink();
		const cpSink = createCheckpointingStreamSink(baseSink, store, { flushIntervalMs: 500 });
		cpSink.drop(asStreamId("no-timer"));
		cpSink.emit(s, { type: "text_delta", text: "first" });
		cpSink.emit(s, { type: "text_delta", text: "second-scheduled" });
		cpSink.drop(s);
		cpSink.emit(s, { type: "text_delta", text: "after-drop" });
		await cpSink.flush(s);
		expect((await store.getSnapshot(s, "live_partial"))?.value).toEqual({
			text: "after-drop",
			thinking: "",
			activeTools: {},
			lastPayload: null,
		});
		await cpSink.close();
	});
});
