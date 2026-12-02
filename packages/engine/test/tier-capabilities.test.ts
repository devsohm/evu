import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@evu/core/json";
import { InMemoryTelemetryContext, NOOP_TELEMETRY_CONTEXT } from "@evu/telemetry";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it, vi } from "vitest";
import { ENGINE_BENCHMARK_SCALES, runEngineBenchmark, seedEngineBenchmark } from "../src/conformance/index.ts";
import {
	applyJsonPatch,
	createDocStore,
	DOC_RETIRE_EVENT,
	type DocWatchEvent,
	defineDoc,
	defineDocFamily,
	diffJsonPatch,
	sessionDocStreamId,
	taskDocStreamId,
} from "../src/docs.ts";
import {
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createDirectEngine,
	createEngine,
	createEngineTelemetryMetrics,
	defineSignal,
	defineStateMachine,
	ENGINE_TELEMETRY_SCHEMA,
	type EventStore,
	ExpectedHeadMismatchError,
	getRunGraph,
	memoryBackend,
	memoryEngine,
	type RunHandler,
	memoryStore,
	PreconditionFailedError,
	type RunGraphDiff,
	recordSpanEvent,
	type SetTimer,
	type StepContext,
	waitForAnySignal,
	watchRunGraph,
} from "../src/index.ts";
import { IndexedDbJournalBackend, IndexedDbJournalReadOnlyError, indexedDbBackend } from "../src/stores/indexeddb.ts";
import { applyJournalFrame, compactJournalFrames, type JournalFrame } from "../src/stores/journal-frames.ts";
import { openNodeJsonlJournalBackend } from "../src/stores/jsonl/node.ts";
import { postgresBackend } from "../src/stores/postgres/store.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";
import { createPgTestPool, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("@evu/engine Tier 1-3 capabilities", () => {
	it("emits structured telemetry spans, events, and metrics in durable and direct engines", async () => {
		expect(ENGINE_TELEMETRY_SCHEMA.version).toBe(2);
		expect(createEngineTelemetryMetrics(undefined)).toBeUndefined();
		expect(createEngineTelemetryMetrics(NOOP_TELEMETRY_CONTEXT)).toBeDefined();
		expect(
			createEngineTelemetryMetrics({
				startSpan: async (_opts, cb) =>
					cb({ ...NOOP_TELEMETRY_CONTEXT, addEvent() {}, addLink() {}, setAttributes() {}, setStatus() {} }),
			}),
		).toBeUndefined();
		recordSpanEvent(undefined, "ignored");
		recordSpanEvent(NOOP_TELEMETRY_CONTEXT, "ignored");

		const telemetry = new InMemoryTelemetryContext();
		const backend = memoryBackend();
		const engine = await createEngine(backend, { telemetry });
		const s = asStreamId("tel-stream");
		await engine.events.createStream(s);

		let stepSpanSeen = false;
		engine.execution.registerHandler({
			name: "tel-handler",
			version: 1,
			async run(ctx) {
				const out = await ctx.step(
					asStepKey("s1"),
					"safe",
					async () => {
						stepSpanSeen = ctx.telemetry !== undefined && ctx.telemetry !== telemetry;
						return "ok";
					},
					{ kind: "custom" },
				);
				const sig = await ctx.waitForSignal(asStepKey("w1"), "go");
				const failStep = await ctx.step(
					asStepKey("s-fail"),
					"safe",
					async () => {
						throw new Error("step boom");
					},
					{ kind: "custom" },
				);
				await expect(
					ctx.step(asStepKey("s-conflict"), "safe", async () => "conflict", {
						kind: "custom",
						commit: () => [{ kind: "record.cas", namespace: "test", key: "record", expectedVersion: 1, value: 2 }],
					}),
				).rejects.toBeInstanceOf(PreconditionFailedError);
				return { out: out.status === "completed" ? out.value : null, sig, failStatus: failStep.status };
			},
		});
		engine.execution.registerHandler({
			name: "tel-fault",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("dup"), "safe", async () => 1, { kind: "custom" });
				await ctx.step(asStepKey("dup"), "safe", async () => 2, { kind: "custom" });
				return "never";
			},
		});

		await engine.execution.resume();
		const r1 = asRunId("tel-r1");
		await engine.execution.startRun({
			streamId: s,
			runId: r1,
			requestId: asRequestId("tel-req-1"),
			handler: "tel-handler",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await vi.waitFor(async () => expect((await engine.execution.getRun(r1))?.state).toBe("sleeping"));
		await engine.execution.signal(r1, "go", asRequestId("tel-go"), "yes");
		const outcome = await engine.execution.waitForRun(r1);
		expect(outcome.status).toBe("completed");
		expect(stepSpanSeen).toBe(true);

		const r2 = asRunId("tel-r2");
		await engine.execution.startRun({
			streamId: s,
			runId: r2,
			requestId: asRequestId("tel-req-2"),
			handler: "tel-fault",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await expect(engine.execution.waitForRun(r2)).rejects.toThrow(/faulted/);
		await engine.close();

		const spans = telemetry.getSpans();
		const metrics = telemetry.getMetrics();
		const spanNames = spans.map((sp) => sp.name);
		expect(spanNames).toContain("evu.engine.run");
		expect(spanNames).toContain("evu.engine.step");
		const runSpans = spans.filter((sp) => sp.name === "evu.engine.run");
		const events = runSpans.flatMap((sp) => sp.events);
		expect(events.map((e) => e.name)).toEqual(expect.arrayContaining(["run.suspend", "step.replay", "run.fault"]));
		expect(events.filter((e) => e.name === "step.commit").map((e) => e.attributes?.["evu.step_key"])).toEqual([
			"s1",
			"dup",
		]);
		const stepSpan = spans.find((sp) => sp.name === "evu.engine.step" && sp.attributes["evu.step_key"] === "s1");
		expect(stepSpan?.attributes["evu.step_kind"]).toBe("custom");
		expect(ENGINE_TELEMETRY_SCHEMA.spans["evu.engine.run"].events).toHaveProperty(["step.commit"]);
		expect(ENGINE_TELEMETRY_SCHEMA.spans["evu.engine.run"].events).toHaveProperty(["step.replay"]);
		expect(metrics.some((m) => m.name === "evu.engine.runs.active")).toBe(true);
		expect(metrics.some((m) => m.name === "evu.engine.step.duration")).toBe(true);
		expect(metrics.some((m) => m.name === "evu.engine.faults")).toBe(true);

		// Direct engine exposes ctx.telemetry inside steps too
		const directTel = new InMemoryTelemetryContext();
		const direct = createDirectEngine(memoryStore(), { telemetry: directTel });
		let directInnerTel = false;
		let directOuterTel = false;
		direct.execution.registerHandler({
			name: "d-tel",
			version: 1,
			async run(ctx) {
				directOuterTel = ctx.telemetry !== undefined && ctx.telemetry !== directTel;
				await ctx.step(
					asStepKey("d1"),
					"safe",
					async () => {
						directInnerTel = ctx.telemetry !== undefined && ctx.telemetry !== directTel;
						return "ok";
					},
					{ kind: "custom" },
				);
				return "done";
			},
		});
		const ds = asStreamId("d-tel-s");
		await direct.events.createStream(ds);
		const dr = asRunId("d-tel-r");
		await direct.execution.startRun({
			streamId: ds,
			runId: dr,
			requestId: asRequestId("d-tel-q"),
			handler: "d-tel",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		expect((await direct.execution.waitForRun(dr)).status).toBe("completed");
		expect(directOuterTel).toBe(true);
		expect(directInnerTel).toBe(true);
		const directStep = directTel.getSpans().find((sp) => sp.name === "evu.engine.step");
		expect(directStep?.attributes["evu.step_kind"]).toBe("custom");
		await direct.close?.();
	});

	it("supports defineSignal with validation & migration and waitForAnySignal across durable and direct engines", async () => {
		expect(() => defineSignal({ name: "", version: 1, validate: (v): v is string => typeof v === "string" })).toThrow(
			TypeError,
		);
		expect(() =>
			defineSignal({ name: "a/b", version: 1, validate: (v): v is string => typeof v === "string" }),
		).toThrow(TypeError);
		expect(() => defineSignal({ name: "ok", version: 0, validate: (v): v is string => typeof v === "string" })).toThrow(
			TypeError,
		);

		const ApprovalV2 = defineSignal<{ approved: boolean; by: string }>({
			name: "approval",
			version: 2,
			validate: (v): v is { approved: boolean; by: string } =>
				typeof v === "object" &&
				v !== null &&
				!Array.isArray(v) &&
				typeof (v as Record<string, unknown>).approved === "boolean" &&
				typeof (v as Record<string, unknown>).by === "string",
			migrate: (raw, fromVersion) => {
				if (fromVersion === 1 && typeof raw === "boolean") return { approved: raw, by: "legacy" };
				return { approved: false, by: "migrated" };
			},
		});
		const StrictV2 = defineSignal<{ ok: boolean }>({
			name: "strict",
			version: 2,
			validate: (v): v is { ok: boolean } =>
				typeof v === "object" &&
				v !== null &&
				!Array.isArray(v) &&
				typeof (v as Record<string, unknown>).ok === "boolean",
		});

		expect(() => ApprovalV2.encode({ approved: true, by: 123 as unknown as string })).toThrow(TypeError);
		expect(ApprovalV2.decode(true)).toEqual({ approved: true, by: "legacy" });
		expect(ApprovalV2.decode({ __arkSignalVersion: 2, payload: { approved: false, by: "alice" } })).toEqual({
			approved: false,
			by: "alice",
		});
		expect(() => StrictV2.decode(true)).toThrow(/version mismatch/);
		expect(() => ApprovalV2.decode({ __arkSignalVersion: 3, payload: { approved: true, by: "future" } })).toThrow(
			/newer than 2/,
		);
		expect(ApprovalV2.decode({ __arkSignalVersion: 0, payload: true })).toEqual({
			approved: false,
			by: "migrated",
		});
		expect(ApprovalV2.decode({ __arkSignalVersion: 1.5, payload: true })).toEqual({
			approved: false,
			by: "migrated",
		});
		const BadMigrator = defineSignal<string>({
			name: "badmig",
			version: 2,
			validate: (v): v is string => typeof v === "string",
			migrate: () => 42 as unknown as string,
		});
		expect(() => BadMigrator.decode("v1")).toThrow(TypeError);

		// waitForAnySignal fallback & validation on minimal StepContext without waitForSignals
		const fakeCtx = {
			waitForSignal: async (_k: unknown, _n: string) => ({ status: "signaled" as const, value: 7 }),
		} as unknown as StepContext;
		await expect(waitForAnySignal(fakeCtx, asStepKey("empty"), [])).rejects.toThrow(RangeError);
		expect(await waitForAnySignal(fakeCtx, asStepKey("one"), ["a"])).toEqual({
			status: "signaled",
			name: "a",
			value: 7,
		});
		const fakeTimeoutCtx = {
			waitForSignal: async () => ({ status: "timed_out" as const }),
		} as unknown as StepContext;
		expect(await waitForAnySignal(fakeTimeoutCtx, asStepKey("one-to"), ["a"])).toEqual({ status: "timed_out" });
		await expect(waitForAnySignal(fakeCtx, asStepKey("two"), ["a", "b"])).rejects.toThrow(
			/does not support multi-signal/,
		);

		// Durable engine: defineSignal + waitForAnySignal (park/deliver, duplicate names, timeout with overlapping multi-waiter, cancel, empty rejection)
		let clock = 10_000;
		const engine = await memoryEngine({ now: () => clock });
		const s = asStreamId("sig-stream");
		await engine.events.createStream(s);

		engine.execution.registerHandler({
			name: "sig-handler",
			version: 1,
			async run(ctx) {
				expect(ctx.telemetry).toBeUndefined();
				await expect(ctx.waitForSignals!(asStepKey("bad-empty"), [])).rejects.toThrow(RangeError);
				const first = await ApprovalV2.wait(ctx, asStepKey("appr"), 5000);
				const timed = await ApprovalV2.wait(ctx, asStepKey("appr-to"), 50);
				const multiNoTimeout = await waitForAnySignal(ctx, asStepKey("any-notime"), ["nt-a", "nt-b"]);
				const multi = await waitForAnySignal(ctx, asStepKey("any"), ["alpha", "beta", "alpha"], 5000);
				const multiTimeout = await ctx.all([
					() => waitForAnySignal(ctx, asStepKey("overlap-1"), ["shared", "x"], 20),
					() => waitForAnySignal(ctx, asStepKey("overlap-2"), ["shared", "y"], 1000),
				]);
				const bothExpired = await ctx.all([
					() => waitForAnySignal(ctx, asStepKey("both-1"), ["exp"], 10),
					() => waitForAnySignal(ctx, asStepKey("both-2"), ["exp"], 20),
				]);
				return {
					first,
					timed,
					multiNoTimeout,
					multi,
					multiTimeout: [...multiTimeout],
					bothExpired: [...bothExpired],
				};
			},
		});

		await engine.execution.resume();
		const r = asRunId("sig-r1");
		await engine.execution.startRun({
			streamId: s,
			runId: r,
			requestId: asRequestId("sig-q1"),
			handler: "sig-handler",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));
		expect(await ApprovalV2.deliver(engine.execution, r, asRequestId("d1"), { approved: true, by: "bob" })).toBe(
			"delivered",
		);
		await new Promise((res) => setTimeout(res, 30));
		clock += 100;
		await engine.execution.resume();
		await new Promise((res) => setTimeout(res, 30));
		expect(await engine.execution.signal(r, "nt-b", asRequestId("d-nt"), "no-to")).toBe("delivered");
		await new Promise((res) => setTimeout(res, 30));
		expect(await engine.execution.signal(r, "beta", asRequestId("d2"), { ok: 2 })).toBe("delivered");
		await new Promise((res) => setTimeout(res, 30));
		// Advance past overlap-1 timeout (20ms) while overlap-2 still open on "shared"
		clock += 50;
		await engine.execution.resume();
		await new Promise((res) => setTimeout(res, 30));
		// "shared" must NOT be expired because overlap-2 is still waiting on it!
		expect(await engine.execution.signal(r, "shared", asRequestId("d3"), "alive")).toBe("delivered");
		await new Promise((res) => setTimeout(res, 30));
		// Advance past BOTH both-1 (10ms) and both-2 (20ms) before resuming
		clock += 50;
		await engine.execution.resume();
		const out = await engine.execution.waitForRun(r);
		expect(out).toEqual({
			status: "completed",
			value: {
				first: { status: "signaled", value: { approved: true, by: "bob" } },
				timed: { status: "timed_out" },
				multiNoTimeout: { status: "signaled", name: "nt-b", value: "no-to" },
				multi: { status: "signaled", name: "beta", value: { ok: 2 } },
				multiTimeout: [{ status: "timed_out" }, { status: "signaled", name: "shared", value: "alive" }],
				bothExpired: [{ status: "timed_out" }, { status: "timed_out" }],
			},
		});
		await engine.close();

		// Direct engine: multi-signal wait (pre-queued, parked deliver, timeout, cancel, empty rejection)
		const direct = createDirectEngine(memoryStore());
		direct.execution.registerHandler({
			name: "d-sig",
			version: 1,
			async run(ctx) {
				await expect(ctx.waitForSignals!(asStepKey("empty"), [])).rejects.toThrow(RangeError);
				const parked = await waitForAnySignal(ctx, asStepKey("m1"), ["a", "b"]);
				const timedOut = await waitForAnySignal(ctx, asStepKey("m2"), ["c", "d"], 15);
				const cancelled = await waitForAnySignal(ctx, asStepKey("m3"), ["e", "f"]);
				return { parked, timedOut, cancelled };
			},
		});
		const ds = asStreamId("d-sig-s");
		await direct.events.createStream(ds);
		const dr = asRunId("d-sig-r");
		await direct.execution.startRun({
			streamId: ds,
			runId: dr,
			requestId: asRequestId("d-sig-q"),
			handler: "d-sig",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 15));
		await direct.execution.signal(dr, "b", asRequestId("ds1"), "from-b");
		await new Promise((res) => setTimeout(res, 40));
		await direct.execution.cancel(dr, "run_cancelled");
		expect(await direct.execution.waitForRun(dr)).toEqual({ status: "cancelled", reason: "run_cancelled" });

		// Direct engine pre-queued signal + concurrent waiter on same signal + abort before wait
		let dPreRes: unknown;
		direct.execution.registerHandler({
			name: "d-sig-pre",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("s"), 20);
				dPreRes = await waitForAnySignal(ctx, asStepKey("pre"), ["x", "y"]);
				const [t1, t2] = await ctx.all([
					() => waitForAnySignal(ctx, asStepKey("co1"), ["z"], 10),
					() => waitForAnySignal(ctx, asStepKey("co2"), ["z"], 500),
				]);
				return { dPreRes: dPreRes as JsonValue, t1, t2 };
			},
		});
		const dr2 = asRunId("d-sig-r2");
		await direct.execution.startRun({
			streamId: ds,
			runId: dr2,
			requestId: asRequestId("d-sig-q2"),
			handler: "d-sig-pre",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await direct.execution.signal(dr2, "y", asRequestId("ds-pre"), 99);
		await new Promise((res) => setTimeout(res, 50));
		await direct.execution.signal(dr2, "z", asRequestId("ds-z"), "ok");
		expect(await direct.execution.waitForRun(dr2)).toEqual({
			status: "completed",
			value: {
				dPreRes: { status: "signaled", name: "y", value: 99 },
				t1: { status: "timed_out" },
				t2: { status: "signaled", name: "z", value: "ok" },
			},
		});
		await direct.close?.();
	});

	it("detects wait-graph cycles with WaitCycleError in durable and direct engines without false positives on DAGs", async () => {
		// Durable engine
		const engine = await memoryEngine();
		const s = asStreamId("cycle-s");
		await engine.events.createStream(s);

		engine.execution.registerHandler({
			name: "self-wait",
			version: 1,
			async run(ctx) {
				await ctx.waitChildren(asStepKey("w"), [ctx.runId], "allSettled");
				return "never";
			},
		});
		engine.execution.registerHandler({
			name: "wait-target",
			version: 1,
			async run(ctx, input) {
				const target = input as { target: string };
				await ctx.waitChildren(asStepKey("w"), [asRunId(target.target)], "allSettled");
				return "done";
			},
		});
		engine.execution.registerHandler({
			name: "leaf",
			version: 1,
			async run(ctx) {
				await ctx.waitForSignal(asStepKey("go"), "go");
				return "leaf-ok";
			},
		});
		engine.execution.registerHandler({
			name: "diamond-top",
			version: 1,
			async run(ctx, input) {
				const ids = (input as string[]).map(asRunId);
				return (await ctx.waitChildren(asStepKey("w"), ids, "allSettled")) as unknown as string;
			},
		});

		await engine.execution.resume();
		const rSelf = asRunId("r-self");
		await engine.execution.startRun({
			streamId: s,
			runId: rSelf,
			requestId: asRequestId("q-self"),
			handler: "self-wait",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		const selfOut = await engine.execution.waitForRun(rSelf);
		expect(selfOut.status).toBe("failed");
		if (selfOut.status === "failed") {
			expect(selfOut.error.name).toBe("WaitCycleError");
			expect(selfOut.error.code).toBe("wait_cycle");
		}

		// 2-node parked cycle: B waits on signal, A waits on B (suspends), then B wakes and waits on A -> B fails with WaitCycleError
		const rA = asRunId("r-a");
		const rB = asRunId("r-b");
		engine.execution.registerHandler({
			name: "wait-after-signal",
			version: 1,
			async run(ctx, input) {
				await ctx.waitForSignal(asStepKey("go"), "go");
				const target = input as { target: string };
				await ctx.waitChildren(asStepKey("w"), [asRunId(target.target)], "allSettled");
				return "done";
			},
		});
		await engine.execution.startRun({
			streamId: s,
			runId: rB,
			requestId: asRequestId("qb"),
			handler: "wait-after-signal",
			input: { target: rA },
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await engine.execution.startRun({
			streamId: s,
			runId: rA,
			requestId: asRequestId("qa"),
			handler: "wait-target",
			input: { target: rB },
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await new Promise((r) => setTimeout(r, 35));
		await engine.execution.signal(rB, "go", asRequestId("go-b"), 1);
		const bOut = await engine.execution.waitForRun(rB);
		expect(bOut.status).toBe("failed");
		if (bOut.status === "failed") expect(bOut.error.code).toBe("wait_cycle");
		// Once B settles (failed), A unblocks and finishes!
		expect((await engine.execution.waitForRun(rA)).status).toBe("completed");

		// Active (not yet suspended) wait-target cycle via getActiveWaitTargets + Diamond DAG without cycle
		const rLeaf = asRunId("r-leaf");
		const rLeft = asRunId("r-left");
		const rRight = asRunId("r-right");
		const rTop = asRunId("r-top");
		await engine.execution.startRun({
			streamId: s,
			runId: rLeaf,
			requestId: asRequestId("qleaf"),
			handler: "leaf",
			input: null,
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await engine.execution.startRun({
			streamId: s,
			runId: rLeft,
			requestId: asRequestId("qleft"),
			handler: "wait-target",
			input: { target: rLeaf },
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await engine.execution.startRun({
			streamId: s,
			runId: rRight,
			requestId: asRequestId("qright"),
			handler: "wait-target",
			input: { target: rLeaf },
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await new Promise((r) => setTimeout(r, 30));
		await engine.execution.startRun({
			streamId: s,
			runId: rTop,
			requestId: asRequestId("qtop"),
			handler: "diamond-top",
			input: [rLeft, rRight],
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await new Promise((r) => setTimeout(r, 30));
		await engine.execution.signal(rLeaf, "go", asRequestId("go-leaf"), 1);
		expect((await engine.execution.waitForRun(rTop)).status).toBe("completed");

		// Exercise getActiveWaitTargets when a run has a non-children blocked wait + children wait active simultaneously
		let releaseActive!: () => void;
		const holdActive = new Promise<void>((r) => {
			releaseActive = r;
		});
		const rHold = asRunId("r-hold");
		const rPeer = asRunId("r-peer");
		engine.execution.registerHandler({
			name: "active-waiter",
			version: 1,
			async run(ctx) {
				return (await ctx.all<unknown>([
					() => ctx.waitForSignal(asStepKey("s"), "never"),
					() => ctx.waitChildren(asStepKey("c"), [rPeer], "allSettled"),
					() =>
						ctx.step(
							asStepKey("hold"),
							"safe",
							async () => {
								await holdActive;
								return "ok";
							},
							{ kind: "custom" },
						),
				])) as unknown as string;
			},
		});
		await engine.execution.startRun({
			streamId: s,
			runId: rPeer,
			requestId: asRequestId("qpeer"),
			handler: "wait-after-signal",
			input: { target: rHold },
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await engine.execution.startRun({
			streamId: s,
			runId: rHold,
			requestId: asRequestId("qhold"),
			handler: "active-waiter",
			input: null,
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await new Promise((r) => setTimeout(r, 30));
		await engine.execution.signal(rPeer, "go", asRequestId("go-peer"), 1);
		const peerOut = await engine.execution.waitForRun(rPeer);
		expect(peerOut.status).toBe("failed");
		if (peerOut.status === "failed") expect(peerOut.error.code).toBe("wait_cycle");
		releaseActive();
		await engine.execution.cancel(rHold, "run_cancelled");
		await engine.close();

		// Direct engine cycle detection + diamond DAG
		const direct = createDirectEngine(memoryStore());
		const ds = asStreamId("d-cycle-s");
		await direct.events.createStream(ds);
		direct.execution.registerHandler({
			name: "d-wait",
			version: 1,
			async run(ctx, input) {
				const targets = (input as string[]).map(asRunId);
				return (await ctx.waitChildren(asStepKey("w"), targets, "allSettled")) as unknown as string;
			},
		});
		direct.execution.registerHandler({
			name: "d-leaf",
			version: 1,
			async run(ctx) {
				await ctx.waitForSignal(asStepKey("g"), "go");
				return "ok";
			},
		});
		const d1 = asRunId("d1");
		const d2 = asRunId("d2");
		const dLeaf = asRunId("dleaf");
		const dL = asRunId("dl");
		const dR = asRunId("dr");
		const dTop = asRunId("dtop");
		await direct.execution.startRun({
			streamId: ds,
			runId: d1,
			requestId: asRequestId("dq1"),
			handler: "d-wait",
			input: [d2],
			pinned: {},
			startSeq: 0,
		});
		// Wait a tick for d1 to start waiting on missing d2 -> wait, make d2 exist first!
		const dA = asRunId("da");
		const dB = asRunId("db");
		let startBWait!: () => void;
		const bCanWait = new Promise<void>((r) => {
			startBWait = r;
		});
		direct.execution.registerHandler({
			name: "d-delayed-wait",
			version: 1,
			async run(ctx) {
				await bCanWait;
				await ctx.waitChildren(asStepKey("w"), [dA], "allSettled");
				return "never";
			},
		});
		await direct.execution.startRun({
			streamId: ds,
			runId: dB,
			requestId: asRequestId("dqb"),
			handler: "d-delayed-wait",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await direct.execution.startRun({
			streamId: ds,
			runId: dA,
			requestId: asRequestId("dqa"),
			handler: "d-wait",
			input: [dB],
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 15));
		startBWait();
		const dBOut = await direct.execution.waitForRun(dB);
		expect(dBOut.status).toBe("failed");
		if (dBOut.status === "failed") expect(dBOut.error.code).toBe("wait_cycle");
		expect((await direct.execution.waitForRun(dA)).status).toBe("completed");
		// Diamond DAG in direct engine (visited branch hit!)
		await direct.execution.startRun({
			streamId: ds,
			runId: dLeaf,
			requestId: asRequestId("dqleaf"),
			handler: "d-leaf",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await direct.execution.startRun({
			streamId: ds,
			runId: dL,
			requestId: asRequestId("dql"),
			handler: "d-wait",
			input: [dLeaf],
			pinned: {},
			startSeq: 0,
		});
		await direct.execution.startRun({
			streamId: ds,
			runId: dR,
			requestId: asRequestId("dqr"),
			handler: "d-wait",
			input: [dLeaf],
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 15));
		await direct.execution.startRun({
			streamId: ds,
			runId: dTop,
			requestId: asRequestId("dqtop"),
			handler: "d-wait",
			input: [dL, dR],
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 15));
		await direct.execution.signal(dLeaf, "go", asRequestId("dgo"), 1);
		expect((await direct.execution.waitForRun(dTop)).status).toBe("completed");
		expect((await direct.execution.waitForRun(d1)).status).toBe("completed");
		await direct.close?.();
	});

	it("supports custom setTimer injection in durable engine and long-delay timer chaining in direct engine", async () => {
		let clock = 1000;
		const scheduled: { cb: () => void; delayMs: number; background: boolean; cancelled: boolean }[] = [];
		const setTimer: SetTimer = (cb, delayMs, opts) => {
			const entry = { cb, delayMs, background: opts.background, cancelled: false };
			scheduled.push(entry);
			return () => {
				entry.cancelled = true;
			};
		};
		const engine = await memoryEngine({ now: () => clock, setTimer });
		const s = asStreamId("timer-s");
		await engine.events.createStream(s);
		engine.execution.registerHandler({
			name: "sleeper",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("s"), 5000);
				return "awake";
			},
		});
		await engine.execution.resume();
		const r = asRunId("timer-r");
		await engine.execution.startRun({
			streamId: s,
			runId: r,
			requestId: asRequestId("tq"),
			handler: "sleeper",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));
		expect(scheduled.length).toBeGreaterThan(0);
		expect(scheduled[scheduled.length - 1]!.background).toBe(true);
		const waitP = engine.execution.waitForRun(r);
		clock += 5000;
		// Firing timer wakes the run cleanly
		scheduled[scheduled.length - 1]!.cb();
		expect(await waitP).toEqual({ status: "completed", value: "awake" });
		// Schedule another sleeping run and close -> cancels custom wake timer
		const r2 = asRunId("timer-r2");
		await engine.execution.startRun({
			streamId: s,
			runId: r2,
			requestId: asRequestId("tq2"),
			handler: "sleeper",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 30));
		const lastEntry = scheduled[scheduled.length - 1]!;
		await engine.close();
		expect(lastEntry.cancelled).toBe(true);

		// Direct engine: chained >MAX_TIMEOUT_MS sleep & stale callback after cancel when setTimer returns undefined
		const directTimers: { cb: () => void; delayMs: number }[] = [];
		const direct = createDirectEngine(memoryStore(), {
			setTimer: (cb, delayMs) => {
				directTimers.push({ cb, delayMs });
				return undefined;
			},
		});
		const ds = asStreamId("dt-s");
		await direct.events.createStream(ds);
		direct.execution.registerHandler({
			name: "long-sleep",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("long"), 2_147_483_647 + 500);
				return "done";
			},
		});
		const dr = asRunId("dt-r");
		await direct.execution.startRun({
			streamId: ds,
			runId: dr,
			requestId: asRequestId("dt-q"),
			handler: "long-sleep",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		const dWait = direct.execution.waitForRun(dr);
		await new Promise((res) => setTimeout(res, 15));
		expect(directTimers).toHaveLength(1);
		expect(directTimers[0]!.delayMs).toBe(2_147_483_647);
		// First chunk fires -> arms second chunk of 500ms
		directTimers[0]!.cb();
		expect(directTimers).toHaveLength(2);
		expect(directTimers[1]!.delayMs).toBe(500);
		directTimers[1]!.cb();
		expect(await dWait).toEqual({ status: "completed", value: "done" });

		// Cancel during sleep when setTimer returns undefined -> stale callback is ignored
		const dr2 = asRunId("dt-r2");
		await direct.execution.startRun({
			streamId: ds,
			runId: dr2,
			requestId: asRequestId("dt-q2"),
			handler: "long-sleep",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await new Promise((res) => setTimeout(res, 15));
		const staleTimer = directTimers[directTimers.length - 1]!;
		await direct.execution.cancel(dr2, "run_cancelled");
		expect((await direct.execution.waitForRun(dr2)).status).toBe("cancelled");
		staleTimer.cb();
		await direct.close?.();
	});

	it("supports state machine abort/migrate, RunGraph blockedReason, and watchRunGraph", async () => {
		const engine = await memoryEngine();
		const s = asStreamId("sm-tier-s");
		await engine.events.createStream(s);

		const abortReturnSm = defineStateMachine<{ n: number }, "wait", { n: number }, string>({
			name: "sm-abort-ret",
			version: 2,
			replayCompatibleWith: [1],
			migrate: (_from, raw) => ({ n: Number((raw as { n: number }).n) + 10 }),
			initial: (input) => ({ phase: "wait", state: { n: input.n } }),
			phases: {
				async wait({ state }) {
					return {
						kind: "signal",
						name: "go",
						onSignal: () => ({ phase: "wait", state }),
					};
				},
			},
			async abort({ state, phase }) {
				return `cleaned:${phase}:${state.n}`;
			},
		});
		const abortVoidSm = defineStateMachine<null, "step" | "next", { x: number }, string>({
			name: "sm-abort-void",
			version: 1,
			initial: () => ({ phase: "step", state: { x: 1 } }),
			phases: {
				async step({ ctx, state }) {
					await ctx.sleep(asStepKey("sl"), 200);
					return { kind: "next", phase: "next", state };
				},
				async next() {
					return { kind: "done", output: "ok" };
				},
			},
			async abort() {
				return undefined;
			},
		});
		expect(abortReturnSm.replayCompatibleWith).toEqual([1]);
		expect(abortReturnSm.migrate?.(1, { n: 5 })).toEqual({ n: 15 });

		engine.execution.registerHandler(abortReturnSm);
		engine.execution.registerHandler(abortVoidSm);

		// Watch run graph diffs
		expect(() => watchRunGraph(engine, () => {}, { pollIntervalMs: 0 })).toThrow(RangeError);
		const alreadyAborted = new AbortController();
		alreadyAborted.abort();
		watchRunGraph(engine, () => {}, { signal: alreadyAborted.signal })();

		const diffs: RunGraphDiff[] = [];
		const watchAc = new AbortController();
		const stopWatch = watchRunGraph(engine, (d) => diffs.push(d), {
			streamId: s,
			pollIntervalMs: 15,
			signal: watchAc.signal,
		});
		await new Promise((r) => setTimeout(r, 30));
		expect(diffs.length).toBeGreaterThanOrEqual(1);

		await engine.execution.resume();
		const r1 = asRunId("sm-r1");
		await engine.execution.startRun({
			streamId: s,
			runId: r1,
			requestId: asRequestId("sm-q1"),
			handler: "sm-abort-ret",
			input: { n: 3 },
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 30));
		await engine.execution.cancel(r1, "run_cancelled");
		const out1 = await engine.execution.waitForRun(r1);
		expect(["completed", "cancelled"]).toContain(out1.status);

		// Direct engine exercise of both abort paths (signal cancel -> returns value, pre-phase abort -> returns undefined)
		const direct = createDirectEngine(memoryStore());
		const ds = asStreamId("d-sm-s");
		await direct.events.createStream(ds);
		direct.execution.registerHandler(abortReturnSm);
		direct.execution.registerHandler(abortVoidSm);
		expect(direct.execution.getHandlerInfo?.("sm-abort-ret")).toEqual({
			version: 2,
			replayCompatibleWith: [1],
			hasMigrate: true,
		});
		expect(direct.execution.getHandlerInfo?.("sm-abort-void")).toEqual({
			version: 1,
			hasMigrate: false,
		});
		expect(direct.execution.getHandlerInfo?.("nope")).toBeUndefined();
		const stopDefaultWatch = watchRunGraph(direct, () => {});
		stopDefaultWatch();

		const dr1 = asRunId("d-sm-r1");
		await direct.execution.startRun({
			streamId: ds,
			runId: dr1,
			requestId: asRequestId("d-sm-q1"),
			handler: "sm-abort-ret",
			input: { n: 4 },
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 15));
		await direct.execution.cancel(dr1, "run_cancelled");
		expect(await direct.execution.waitForRun(dr1)).toEqual({ status: "completed", value: "cleaned:wait:4" });

		const dr2 = asRunId("d-sm-r2");
		await direct.execution.startRun({
			streamId: ds,
			runId: dr2,
			requestId: asRequestId("d-sm-q2"),
			handler: "sm-abort-void",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 15));
		await direct.execution.cancel(dr2, "run_cancelled");
		expect((await direct.execution.waitForRun(dr2)).status).toBe("cancelled");
		await direct.close?.();

		// blockedReason checks: missing_handler, version_mismatch (live + faulted), migration_failed, non-version fault
		engine.execution.registerHandler({
			name: "ver-h",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("s1"), "safe", async () => 1, { kind: "custom" });
				await ctx.waitForSignal(asStepKey("w"), "go");
				return "v1";
			},
		});
		const rVer = asRunId("r-ver");
		await engine.execution.startRun({
			streamId: s,
			runId: rVer,
			requestId: asRequestId("q-ver"),
			handler: "ver-h",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 30));

		// Unregister handler -> missing_handler
		engine.execution.unregisterHandler!("ver-h");
		const gMissing = await getRunGraph(engine, { streamId: s });
		expect(gMissing.roots.find((n) => n.run.runId === rVer)?.blockedReason).toBe("missing_handler");

		// Register incompatible v2 without migrate -> version_mismatch while waiting
		engine.execution.registerHandler({
			name: "ver-h",
			version: 2,
			async run() {
				return "v2";
			},
		});
		const gMismatch = await getRunGraph(engine, { streamId: s });
		expect(gMismatch.roots.find((n) => n.run.runId === rVer)?.blockedReason).toBe("version_mismatch");

		// Wake it -> faults with replay_divergence version mismatch -> still version_mismatch!
		await engine.execution.signal(rVer, "go", asRequestId("go-v"), 1);
		await new Promise((r) => setTimeout(r, 35));
		const gFaultVer = await getRunGraph(engine, { streamId: s });
		expect(gFaultVer.roots.find((n) => n.run.runId === rVer)?.blockedReason).toBe("version_mismatch");

		// Replace with throwing migrate + retry -> faults with migration_failed!
		engine.execution.registerHandler({
			name: "ver-h",
			version: 2,
			migrate: () => {
				throw new Error("boom migrate");
			},
			async run() {
				return "v2";
			},
		});
		await engine.execution.resolveFault!(rVer, "retry");
		await new Promise((r) => setTimeout(r, 35));
		const gMigFail = await getRunGraph(engine, { streamId: s });
		expect(gMigFail.roots.find((n) => n.run.runId === rVer)?.blockedReason).toBe("migration_failed");

		// Generic non-version fault -> blockedReason undefined
		engine.execution.registerHandler({
			name: "dup-fault",
			version: 1,
			async run(ctx) {
				await ctx.step(asStepKey("x"), "safe", async () => 1, { kind: "custom" });
				await ctx.step(asStepKey("x"), "safe", async () => 2, { kind: "custom" });
				return "no";
			},
		});
		const rDup = asRunId("r-dup");
		await engine.execution.startRun({
			streamId: s,
			runId: rDup,
			requestId: asRequestId("q-dup"),
			handler: "dup-fault",
			input: null,
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await expect(engine.execution.waitForRun(rDup)).rejects.toThrow(/faulted/);
		const gDup = await getRunGraph(engine, { streamId: s });
		expect(gDup.roots.find((n) => n.run.runId === rDup)?.blockedReason).toBeUndefined();

		await new Promise((r) => setTimeout(r, 40));
		expect(diffs.some((d) => d.added.length > 0)).toBe(true);
		expect(diffs.some((d) => d.updated.length > 0)).toBe(true);
		stopWatch();
		stopWatch(); // idempotent

		// Test watchRunGraph removed + onError (including throwing onError) + overlapping poll guard + abort stop
		let inspectCalls = 0;
		const removedSeen: string[] = [];
		const errorsSeen: unknown[] = [];
		const mockEngine = {
			execution: {
				inspect: async () => {
					inspectCalls++;
					if (inspectCalls === 1) {
						return [
							{
								runId: asRunId("m1"),
								streamId: s,
								isBackground: false,
								handlerName: "h",
								handlerVersion: 1,
								state: "running" as const,
								restartCount: 0,
								restartLimit: 1,
								createdAt: 1,
								updatedAt: 1,
							},
						];
					}
					if (inspectCalls === 2) return [];
					if (inspectCalls === 3) throw new Error("inspect failed");
					await new Promise((r) => setTimeout(r, 40));
					return [];
				},
			},
		} as unknown as Parameters<typeof watchRunGraph>[0];
		const ac2 = new AbortController();
		watchRunGraph(
			mockEngine,
			(d) => {
				for (const id of d.removed) removedSeen.push(id);
			},
			{
				pollIntervalMs: 12,
				signal: ac2.signal,
				onError: (e) => {
					errorsSeen.push(e);
					throw new Error("onError threw");
				},
			},
		);
		await new Promise((r) => setTimeout(r, 90));
		ac2.abort();
		expect(removedSeen).toEqual([asRunId("m1")]);
		expect(errorsSeen).toHaveLength(1);
		await engine.close();
	});

	it("lists streams across all 5 stores, enforces IndexedDB readOnly & delete, and prunes JSONL frames safely", async () => {
		const checkListStreams = async (events: EventStore) => {
			await events.createStream(asStreamId("conv:b"));
			await events.createStream(asStreamId("conv:a"));
			await events.createStream(asStreamId("doc:1"));
			const all = await events.listStreams!();
			expect(all.map((s) => s.streamId)).toEqual(["conv:a", "conv:b", "doc:1"]);
			const prefixed = await events.listStreams!({ prefix: "conv:" });
			expect(prefixed.map((s) => s.streamId)).toEqual(["conv:a", "conv:b"]);
			const limited = await events.listStreams!({ prefix: "conv:", limit: 1 });
			expect(limited.map((s) => s.streamId)).toEqual(["conv:a"]);
			const zero = await events.listStreams!({ limit: 0 });
			expect(zero).toEqual([]);
		};

		// 1. Memory
		await checkListStreams(memoryStore());

		// 2. SQLite
		const tmpDir = await makeTempDir("evu-tier-");
		const sqliteB = await openNodeSqliteJournalBackend(join(tmpDir, "list.db"));
		await checkListStreams(sqliteB.events);
		await sqliteB.close();

		// 3. Postgres
		const { pool, closeRaw } = createPgTestPool();
		try {
			const pgB = await postgresBackend(pool, { prefix: "ls_pg" });
			await checkListStreams(pgB.events);
			await expect(pgB.events.listStreams!({ limit: -1 })).rejects.toThrow(RangeError);
		} finally {
			await closeRaw();
		}

		// 4. JSONL
		const jsonlB = await openNodeJsonlJournalBackend(join(tmpDir, "jsonl-ls"));
		await checkListStreams(jsonlB.events);
		await jsonlB.close();

		// 5. IndexedDB + readOnly + static delete
		const idbFactory = new IDBFactory();
		const dbName = `idb-tier-${Math.random().toString(36).slice(2)}`;
		const idbW = await indexedDbBackend(dbName, { indexedDB: idbFactory });
		await checkListStreams(idbW.events);
		await idbW.close();

		const idbRO = await indexedDbBackend(dbName, { indexedDB: idbFactory, readOnly: true });
		await idbRO.reopen(1000);
		expect((await idbRO.events.listStreams!()).length).toBe(3);
		await expect(idbRO.events.createStream(asStreamId("ro-fail"))).rejects.toThrow(IndexedDbJournalReadOnlyError);
		await expect(idbRO.compact()).rejects.toThrow(IndexedDbJournalReadOnlyError);
		await idbRO.close();

		// IndexedDbJournalBackend.delete
		await IndexedDbJournalBackend.delete(dbName, idbFactory);
		const idbAfterDel = await indexedDbBackend(dbName, { indexedDB: idbFactory });
		expect(await idbAfterDel.events.listStreams!()).toEqual([]);
		await idbAfterDel.close();

		// Deletion rejects for a missing factory or a request error.
		await expect(IndexedDbJournalBackend.delete("no-idb")).rejects.toThrow(/not available/);
		const errFactory = {
			deleteDatabase: () => {
				const req: Record<string, unknown> = { error: new Error("del fail") };
				queueMicrotask(() => (req.onerror as () => void)());
				return req;
			},
		} as unknown as IDBFactory;
		await expect(IndexedDbJournalBackend.delete("x", errFactory)).rejects.toThrow("del fail");
		const errNoMsgFactory = {
			deleteDatabase: () => {
				const req: Record<string, unknown> = {};
				queueMicrotask(() => (req.onerror as () => void)());
				return req;
			},
		} as unknown as IDBFactory;
		await expect(IndexedDbJournalBackend.delete("x", errNoMsgFactory)).rejects.toThrow(/Failed to delete/);
		// compactJournalFrames pruning: renewLease + single-attempt recordStepStarted + reopen boundary preservation
		const r1 = asRunId("c-r1");
		const r2 = asRunId("c-r2");
		const st = asStreamId("c-s1");
		const frames: JournalFrame[] = [
			{ op: "createStream", id: st, now: 1 },
			{
				op: "startRun",
				spec: {
					streamId: st,
					runId: r1,
					requestId: asRequestId("q1"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				now: 2,
			},
			{ op: "claimRun", runId: r1, ownerId: "w", leaseMs: 1000, now: 3 },
			{ op: "renewLease", runId: r1, ownerId: "w", leaseEpoch: 1, leaseMs: 1000, now: 4 },
			{ op: "renewLease", runId: r1, ownerId: "w", leaseEpoch: 1, leaseMs: 1000, now: 5 },
			{ op: "reopen", now: 6, ownerId: "other" },
			{
				op: "recordStepStarted",
				runId: r1,
				leaseEpoch: 1,
				entry: {
					stepKey: asStepKey("k1"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					handlerVersion: 1,
					startedAt: 7,
				},
				now: 7,
			},
			{
				op: "commitStepOutcome",
				runId: r1,
				leaseEpoch: 1,
				entry: {
					stepKey: asStepKey("k1"),
					scope: "",
					ordinalInScope: 0,
					stepKind: "custom",
					policy: "safe",
					status: "completed",
					value: "v1",
					handlerVersion: 1,
					startedAt: 7,
					completedAt: 8,
				},
				effects: [],
				now: 8,
			},
			{
				op: "commitStepOutcome",
				runId: r1,
				leaseEpoch: 1,
				entry: {
					stepKey: asStepKey("k-park"),
					scope: "",
					ordinalInScope: 1,
					stepKind: "sleep",
					policy: "safe",
					status: "parked",
					park: { until: 10 },
					handlerVersion: 1,
					startedAt: 8,
				},
				effects: [],
				now: 8,
			},
			{
				op: "recordStepStarted",
				runId: r1,
				leaseEpoch: 1,
				entry: {
					stepKey: asStepKey("k-fail"),
					scope: "",
					ordinalInScope: 2,
					stepKind: "custom",
					policy: "safe",
					handlerVersion: 1,
					startedAt: 8,
				},
				now: 8,
			},
			{
				op: "recordStepStarted",
				runId: r1,
				leaseEpoch: 1,
				entry: {
					stepKey: asStepKey("k-fail"),
					scope: "",
					ordinalInScope: 2,
					stepKind: "custom",
					policy: "safe",
					handlerVersion: 1,
					startedAt: 8,
				},
				now: 8,
			},
			{
				op: "commitStepOutcome",
				runId: r1,
				leaseEpoch: 1,
				entry: {
					stepKey: asStepKey("k-fail"),
					scope: "",
					ordinalInScope: 2,
					stepKind: "custom",
					policy: "safe",
					status: "failed",
					error: { name: "Error", message: "boom" },
					handlerVersion: 1,
					startedAt: 8,
					completedAt: 9,
				},
				effects: [],
				now: 9,
			},
			{
				op: "commitStepOutcome",
				runId: r1,
				leaseEpoch: 1,
				entry: {
					stepKey: asStepKey("k-cancel"),
					scope: "",
					ordinalInScope: 3,
					stepKind: "custom",
					policy: "safe",
					status: "cancelled",
					cancelReason: "run_cancelled",
					handlerVersion: 1,
					startedAt: 9,
					completedAt: 9,
				},
				effects: [],
				now: 9,
			},
			{ op: "renewLease", runId: r1, ownerId: "w", leaseEpoch: 1, leaseMs: 1000, now: 9 },
			{ op: "completeRun", runId: r1, leaseEpoch: 1, outcome: { status: "completed", value: "ok" }, now: 10 },
			// Active run keeps only latest renewLease
			{
				op: "startRun",
				spec: {
					streamId: st,
					runId: r2,
					requestId: asRequestId("q2"),
					handler: "h",
					input: {},
					pinned: {},
					startSeq: 0,
				},
				now: 11,
			},
			{ op: "claimRun", runId: r2, ownerId: "w", leaseMs: 1000, now: 12 },
			{ op: "renewLease", runId: r2, ownerId: "w", leaseEpoch: 1, leaseMs: 1000, now: 13 },
			{ op: "renewLease", runId: r2, ownerId: "w", leaseEpoch: 1, leaseMs: 1000, now: 14 },
		];
		const compacted = compactJournalFrames(frames, new Map());
		expect(compacted.length).toBeLessThan(frames.length);
		// Replaying raw vs compacted produces identical run + journal state!
		const mRaw = memoryBackend({ now: () => 0 });
		const mComp = memoryBackend({ now: () => 0 });
		let clk = 0;
		for (const f of frames) await applyJournalFrame(mRaw, f, (t) => (clk = t ?? clk));
		for (const f of compacted) await applyJournalFrame(mComp, f, (t) => (clk = t ?? clk));
		expect(await mComp.getRun(r1)).toEqual(await mRaw.getRun(r1));
		expect(await mComp.getJournal(r1)).toEqual(await mRaw.getJournal(r1));
		expect(await mComp.getRun(r2)).toEqual(await mRaw.getRun(r2));
	});

	it("supports docs appendText, fork: current, retire, commitDocs, cross-instance watchDoc, and scope stream IDs", async () => {
		// Scope helpers
		expect(sessionDocStreamId("abc")).toBe("doc:session:abc");
		expect(taskDocStreamId(asRunId("r1"))).toBe("doc:task:r1");
		expect(() => sessionDocStreamId("")).toThrow(RangeError);
		expect(() => taskDocStreamId("")).toThrow(RangeError);

		// appendText patch diff & apply (root, object, array) + error validation
		const rootOps = diffJsonPatch("hello", "hello world");
		expect(rootOps).toEqual([{ op: "appendText", path: "", value: " world" }]);
		expect(applyJsonPatch("hello", rootOps)).toBe("hello world");
		const objOps = diffJsonPatch({ text: "ab", list: ["x"] }, { text: "abcd", list: ["xyz"] });
		expect(objOps).toEqual([
			{ op: "appendText", path: "/text", value: "cd" },
			{ op: "appendText", path: "/list/0", value: "yz" },
		]);
		expect(applyJsonPatch({ text: "ab", list: ["x"] }, objOps)).toEqual({ text: "abcd", list: ["xyz"] });
		expect(() => applyJsonPatch(42, [{ op: "appendText", path: "", value: "x" }])).toThrow(RangeError);
		expect(() => applyJsonPatch([42], [{ op: "appendText", path: "/0", value: "x" }])).toThrow(RangeError);
		expect(() => applyJsonPatch({ a: 42 }, [{ op: "appendText", path: "/a", value: "x" }])).toThrow(RangeError);
		expect(() => applyJsonPatch({}, [{ op: "appendText", path: "/missing", value: "x" }])).toThrow(RangeError);

		const store = memoryStore();
		const s = asStreamId("docs-tier-s");
		await store.createStream(s);
		const docsA = createDocStore(store);
		const docsB = createDocStore(store);

		const LiveDoc = defineDoc<{ text: string }>({
			kind: "live",
			version: 1,
			fork: "current",
			initial: () => ({ text: "" }),
		});
		const CounterDoc = defineDoc<{ n: number }>({
			kind: "cnt",
			version: 1,
			checkpointEvery: 2,
			initial: () => ({ n: 0 }),
		});
		const FamDoc = defineDocFamily<{ v: string }>({
			kind: "fam",
			version: 1,
			fork: "current",
			initial: (k) => ({ v: k }),
		});

		const first = await docsA.update(s, LiveDoc, () => ({ text: "a" }));
		await docsA.update(s, LiveDoc, (d) => ({ text: `${d.text}b` }));
		const forkS = asStreamId("docs-tier-fork");
		await store.createStream(forkS, { fork: { parentId: s, forkSeq: first.seq } });
		// Update root after fork -> fork: "current" captured "ab" at fork time and stays independent of "abc"
		await docsA.update(s, LiveDoc, (d) => ({ text: `${d.text}c` }));
		expect(await docsA.get(forkS, LiveDoc)).toEqual({ text: "ab" });
		expect(await docsA.snapshotAsOf(forkS, LiveDoc, first.seq)).toEqual({ text: "ab" });
		// Writing locally on fork diverges from root cleanly
		await docsA.update(forkS, LiveDoc, (d) => ({ text: `${d.text}-fork` }));
		expect(await docsA.get(forkS, LiveDoc)).toEqual({ text: "ab-fork" });
		expect(await docsA.get(s, LiveDoc)).toEqual({ text: "abc" });

		// retire resets to initial, persists across snapshot + replay + snapshotAsOf, and allows re-creation
		const beforeRetire = await docsA.update(s, CounterDoc, () => ({ n: 42 }));
		const famSet = await docsA.update(s, FamDoc, "k1", () => ({ v: "val" }));
		expect(famSet.value).toEqual({ v: "val" });
		const retiredEvents: DocWatchEvent<{ n: number }>[] = [];
		const unsubRet = docsA.watchDoc(s, CounterDoc, (ev) => retiredEvents.push(ev));
		const retRes = await docsA.retire(s, CounterDoc);
		expect(retRes.retired).toBe(true);
		expect(retRes.value).toEqual({ n: 0 });
		expect(retiredEvents).toHaveLength(1);
		expect(retiredEvents[0]!.retired).toBe(true);
		expect(await docsA.get(s, CounterDoc)).toEqual({ n: 0 });
		expect(await docsA.snapshotAsOf(s, CounterDoc, beforeRetire.seq)).toEqual({ n: 42 });
		expect(await docsA.snapshotAsOf(s, CounterDoc, retRes.seq)).toEqual({ n: 0 });
		// Re-create after retire + family retire
		await docsA.update(s, CounterDoc, () => ({ n: 7 }));
		expect(await docsA.get(s, CounterDoc)).toEqual({ n: 7 });
		await docsA.retire(s, FamDoc, "k1");
		expect(await docsA.get(s, FamDoc, "k1")).toEqual({ v: "k1" });
		const rawEvs = await store.read(s);
		expect(rawEvs.some((e) => e.type === DOC_RETIRE_EVENT)).toBe(true);
		unsubRet();

		// commitDocs: empty, atomic multi-doc + same-doc chain, no-op batch
		expect(await docsA.commitDocs(s, [])).toEqual([]);
		const batch = await docsA.commitDocs(s, [
			{ token: CounterDoc, updater: (c) => ({ n: (c as { n: number }).n + 1 }) },
			{ token: CounterDoc, updater: (c) => ({ n: (c as { n: number }).n + 1 }) },
			{ token: LiveDoc, updater: (l) => l },
			{ token: FamDoc, key: "k2", updater: () => ({ v: "hello" }) },
		]);
		expect(batch).toHaveLength(4);
		expect(batch[0]!.value).toEqual({ n: 8 });
		expect(batch[1]!.value).toEqual({ n: 9 });
		expect(batch[2]!.ops).toEqual([]);
		expect(batch[3]!.value).toEqual({ v: "hello" });
		const noopBatch = await docsA.commitDocs(s, [{ token: CounterDoc, updater: (c) => c }]);
		expect(noopBatch[0]!.ops).toEqual([]);

		// Cross-instance watchDoc via pollIntervalMs (update + retire + error handling + invalid interval)
		expect(() => docsB.watchDoc(s, CounterDoc, () => {}, { pollIntervalMs: 0 })).toThrow(RangeError);
		const remoteSeen: DocWatchEvent<{ n: number }>[] = [];
		const unsubRemote = docsB.watchDoc(s, CounterDoc, (ev) => remoteSeen.push(ev), { pollIntervalMs: 12 });
		await new Promise((r) => setTimeout(r, 30));
		await docsA.update(s, CounterDoc, () => ({ n: 100 }));
		await new Promise((r) => setTimeout(r, 35));
		await docsA.retire(s, CounterDoc);
		await new Promise((r) => setTimeout(r, 35));
		unsubRemote();
		expect(remoteSeen.some((e) => e.value.n === 100)).toBe(true);
		expect(remoteSeen.some((e) => e.retired === true)).toBe(true);

		// Verify CAS retries & snapshot failure tolerance on retire & commitDocs + watcher error on poll
		let failFirstAppend = true;
		const flakyStore: EventStore = {
			...store,
			append: async (sid, evs, opts) => {
				if (failFirstAppend) {
					failFirstAppend = false;
					throw new ExpectedHeadMismatchError(sid, 0, 1);
				}
				return store.append(sid, evs, opts);
			},
			putSnapshot: async () => {
				throw new Error("snap ignored");
			},
		};
		const flakyDocs = createDocStore(flakyStore);
		await flakyDocs.retire(s, CounterDoc);
		failFirstAppend = true;
		await flakyDocs.commitDocs(s, [{ token: CounterDoc, updater: () => ({ n: 5 }) }]);
		// Non-CAS error rethrows
		const brokenStore: EventStore = {
			...store,
			append: async () => {
				throw new Error("hard fail");
			},
			getStream: async () => {
				throw new Error("read fail");
			},
		};
		const pollErrors: unknown[] = [];
		const brokenDocs = createDocStore(brokenStore, {
			onWatcherError: (e) => {
				pollErrors.push(e);
				throw new Error("watcher error ignored");
			},
		});
		const unsubBroken = brokenDocs.watchDoc(s, CounterDoc, () => {}, { pollIntervalMs: 12 });
		await new Promise((r) => setTimeout(r, 30));
		unsubBroken();
		expect(pollErrors.length).toBeGreaterThanOrEqual(1);
		const brokenAppendDocs = createDocStore({ ...store, append: brokenStore.append });
		await expect(brokenAppendDocs.retire(s, CounterDoc)).rejects.toThrow("hard fail");
		await expect(brokenAppendDocs.commitDocs(s, [{ token: CounterDoc, updater: () => ({ n: 6 }) }])).rejects.toThrow(
			"hard fail",
		);

		// retire & commitDocs on brand-new uncreated stream + slow poll overlapping guard & detach mid-poll
		const freshS = asStreamId("docs-uncreated");
		await docsA.retire(freshS, CounterDoc);
		const freshS2 = asStreamId("docs-uncreated-2");
		await docsA.commitDocs(freshS2, [{ token: CounterDoc, updater: () => ({ n: 1 }) }]);
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((r) => {
			releaseSlow = r;
		});
		const slowStore: EventStore = {
			...store,
			getStream: async (sid) => {
				await slowGate;
				return store.getStream(sid);
			},
		};
		const slowDocs = createDocStore(slowStore);
		const unsubSlow = slowDocs.watchDoc(s, CounterDoc, () => {}, { pollIntervalMs: 8 });
		await new Promise((r) => setTimeout(r, 25));
		unsubSlow();
		releaseSlow();
		await new Promise((r) => setTimeout(r, 15));
	});

	it("runs conformance benchmark harness at named and custom scales", async () => {
		expect(ENGINE_BENCHMARK_SCALES.small.streams).toBeGreaterThan(0);
		await expect(
			runEngineBenchmark({
				createEngine: () => memoryEngine(),
				scale: { streams: 0, eventsPerStream: 1, runs: 1 },
			}),
		).rejects.toThrow(RangeError);

		let cleaned = false;
		const report = await runEngineBenchmark({
			createEngine: () => memoryEngine(),
			scale: { streams: 2, eventsPerStream: 6, runs: 2 },
			cleanup: async (eng) => {
				cleaned = true;
				await eng.close?.();
			},
		});
		expect(cleaned).toBe(true);
		expect(report.seededStreams).toBe(2);
		expect(report.seededEvents).toBe(12);
		expect(report.metrics.map((m) => m.name)).toEqual([
			"events.append",
			"events.read",
			"events.findLast",
			"events.getSnapshot",
			"events.read.fork",
			"execution.run",
		]);
		for (const metric of report.metrics) {
			expect(metric.opsPerSec).toBeGreaterThan(0);
			expect(metric.avgMs).toBeGreaterThanOrEqual(0);
		}

		// Default scale + seedEngineBenchmark standalone
		const eng = await memoryEngine();
		const seeded = await seedEngineBenchmark(eng);
		expect(seeded.streamIds).toHaveLength(ENGINE_BENCHMARK_SCALES.small.streams);
		await eng.close();

		const defaultReport = await runEngineBenchmark({ createEngine: () => memoryEngine() });
		expect(defaultReport.seededStreams).toBe(ENGINE_BENCHMARK_SCALES.small.streams);
	});

	it("preserves multi-signal crash idempotency, breaks concurrent/join wait cycles, keeps parallel telemetry hierarchy intact, runs state-machine abort cleanup steps, and walks intermediate doc forks", async () => {
		// 1. Reopen a legacy receipt assigned before its multi-signal wait outcome was committed.
		{
			const mem = memoryBackend();
			const legacyReceipt = Promise.withResolvers<Awaited<ReturnType<typeof mem.consumeSignal>>>();
			let failCommitOnce = true;
			let eng1Ref: Awaited<ReturnType<typeof createEngine>> | undefined;
			const crashProxy = new Proxy(mem, {
				get(target, prop, recv) {
					if (prop === "commitStepOutcome") {
						return async (...args: Parameters<typeof mem.commitStepOutcome>) => {
							if (failCommitOnce && args[2].stepKey === asStepKey("w1") && args[2].status === "completed") {
								failCommitOnce = false;
								const received = await target.consumeSignal(args[0], args[1], args[2].stepKey, "b", args[4]);
								eng1Ref?.abortForCrashTest();
								legacyReceipt.resolve(received);
								throw new Error("crashed before recording the wait outcome");
							}
							return target.commitStepOutcome(...args);
						};
					}
					const val = Reflect.get(target, prop, recv);
					return typeof val === "function" ? val.bind(target) : val;
				},
			});
			const eng1 = await createEngine(crashProxy, { leaseMs: 60_000, leaseRenewMs: Number.POSITIVE_INFINITY });
			eng1Ref = eng1;
			const s = asStreamId("msig-crash-s");
			await eng1.events.createStream(s);
			const r = asRunId("msig-crash-r");
			const handler = {
				name: "msig-crash-h",
				version: 1,
				async run(ctx: StepContext) {
					const first = await waitForAnySignal(ctx, asStepKey("w1"), ["a", "b"]);
					const second = await ctx.waitForSignal(asStepKey("w2"), "a", 200);
					return { first, second } as unknown as JsonValue;
				},
			};
			eng1.execution.registerHandler(handler);
			await eng1.execution.resume();
			await eng1.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId("msig-q"),
				handler: "msig-crash-h",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await expect.poll(async () => (await mem.getJournal(r))[0]?.status).toBe("parked");
			await eng1.execution.signal(r, "b", asRequestId("sig-b"), "val-b");
			await expect(legacyReceipt.promise).resolves.toMatchObject({ status: "signaled", name: "b", value: "val-b" });

			// Now "a" arrives before recovery!
			await mem.deliverSignal(r, "a", asRequestId("sig-a"), "val-a", Date.now());
			const eng2 = await createEngine(mem, { leaseMs: 60_000, leaseRenewMs: Number.POSITIVE_INFINITY });
			eng2.execution.registerHandler(handler);
			await eng2.execution.resume();
			const out = await eng2.execution.waitForRun(r);
			expect(out).toEqual({
				status: "completed",
				value: {
					first: { status: "signaled", name: "b", value: "val-b" },
					second: { status: "signaled", value: "val-a" },
				},
			});
			await eng2.close();
		}

		// 2. Concurrent durable waitChildren A<->B + parked journal cycle + DirectEngine ChildHandle.join cycle
		{
			const eng = await memoryEngine();
			const s = asStreamId("conc-cycle-s");
			await eng.events.createStream(s);
			eng.execution.registerHandler({
				name: "wait-peer",
				version: 1,
				async run(ctx, input) {
					const target = asRunId(input as string);
					await ctx.waitChildren(asStepKey("w"), [target], "allSettled");
					return "ok";
				},
			});
			const rA = asRunId("cc-a");
			const rB = asRunId("cc-b");
			await eng.execution.startRun({
				streamId: s,
				runId: rA,
				requestId: asRequestId("cc-qa"),
				handler: "wait-peer",
				input: rB,
				pinned: {},
				startSeq: 0,
				isBackground: true,
			});
			await eng.execution.startRun({
				streamId: s,
				runId: rB,
				requestId: asRequestId("cc-qb"),
				handler: "wait-peer",
				input: rA,
				pinned: {},
				startSeq: 0,
				isBackground: true,
			});
			await eng.execution.resume();
			const [outA, outB] = await Promise.all([eng.execution.waitForRun(rA), eng.execution.waitForRun(rB)]);
			const failedOutputs = [outA, outB].filter((o) => o.status === "failed");
			expect(failedOutputs.length).toBeGreaterThanOrEqual(1);
			if (failedOutputs[0]?.status === "failed") {
				expect(failedOutputs[0].error.code).toBe("wait_cycle");
			}
			await eng.close();

			// Direct engine: parent awaits handle.join() while child waits on parent -> WaitCycleError
			const direct = createDirectEngine(memoryStore());
			const ds = asStreamId("d-join-cycle-s");
			await direct.events.createStream(ds);
			direct.execution.registerHandler({
				name: "d-child-wait-parent",
				version: 1,
				async run(ctx, input) {
					await new Promise((r) => setTimeout(r, 15));
					await ctx.waitChildren(asStepKey("wp"), [asRunId(input as string)], "allSettled");
					return "never";
				},
			});
			direct.execution.registerHandler({
				name: "d-parent-join",
				version: 1,
				async run(ctx) {
					const child = await ctx.spawnChild(asStepKey("sp"), "d-child-wait-parent", ctx.runId);
					const childRes = await child.join();
					return childRes as unknown as JsonValue;
				},
			});
			const dParent = asRunId("d-join-parent");
			await direct.execution.startRun({
				streamId: ds,
				runId: dParent,
				requestId: asRequestId("d-join-q"),
				handler: "d-parent-join",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			const dParentOut = await direct.execution.waitForRun(dParent);
			expect(dParentOut.status).toBe("completed");
			if (dParentOut.status === "completed") {
				expect((dParentOut.value as { status: string; error?: { code?: string } }).status).toBe("failed");
				expect((dParentOut.value as { status: string; error?: { code?: string } }).error?.code).toBe("wait_cycle");
			}
			await direct.close?.();
		}

		// 3. Parallel telemetry spans under ctx.all stay parented to engine.run and never drop later spans
		for (const isDurable of [true, false]) {
			const tel = new InMemoryTelemetryContext();
			const eng = isDurable
				? await createEngine(memoryBackend(), { telemetry: tel })
				: createDirectEngine(memoryStore(), { telemetry: tel });
			const s = asStreamId(`par-tel-${isDurable}`);
			await eng.events.createStream(s);
			eng.execution.registerHandler({
				name: "par-tel-h",
				version: 1,
				async run(ctx) {
					await ctx.all([
						() =>
							ctx.step<string>(
								asStepKey("a"),
								"safe",
								async () => {
									await new Promise((r) => setTimeout(r, 10));
									return "a";
								},
								{ kind: "custom" },
							),
						() =>
							ctx.step<string>(
								asStepKey("b"),
								"safe",
								async () => {
									await new Promise((r) => setTimeout(r, 35));
									return "b";
								},
								{ kind: "custom" },
							),
					]);
					await ctx.step(asStepKey("c"), "safe", async () => "c", { kind: "custom" });
					return "ok";
				},
			});
			if (isDurable) await eng.execution.resume();
			const r = asRunId(`par-tel-r-${isDurable}`);
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId(`par-tel-q-${isDurable}`),
				handler: "par-tel-h",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			expect((await eng.execution.waitForRun(r)).status).toBe("completed");
			const spans = tel.getSpans();
			const runSpan = spans.find((sp) => sp.name === "evu.engine.run");
			const stepA = spans.find((sp) => sp.attributes["evu.step_key"] === "a");
			const stepB = spans.find((sp) => sp.attributes["evu.step_key"] === "b");
			const stepC = spans.find((sp) => sp.attributes["evu.step_key"] === "c");
			expect(runSpan).toBeDefined();
			expect(stepA?.parentId).toBe(runSpan!.id);
			expect(stepB?.parentId).toBe(runSpan!.id);
			expect(stepC?.parentId).toBe(runSpan!.id);
			await eng.close?.();
		}

		// 4. defineStateMachine abort hook executes durable cleanup steps (including scoped steps & failure) and preserves return value in both durable and direct engines
		for (const isDurable of [true, false]) {
			const eng = isDurable ? await memoryEngine() : createDirectEngine(memoryStore());
			const s = asStreamId(`sm-clean-${isDurable}`);
			await eng.events.createStream(s);
			let cleanupRan = false;
			let scopedRan = false;
			let failedCleanupStatus = "";
			const sm = defineStateMachine<null, "wait", Record<string, never>, string>({
				name: "sm-cleanup",
				version: 1,
				initial: () => ({ phase: "wait", state: {} }),
				phases: {
					wait: async ({ ctx }) => {
						await ctx.step(
							asStepKey("hold"),
							"safe",
							(sig) =>
								new Promise<string>((resolve) => {
									if (sig.aborted) {
										resolve("aborted");
										return;
									}
									sig.addEventListener("abort", () => resolve("aborted"), { once: true });
								}),
							{ kind: "custom" },
						);
						return { kind: "next", phase: "wait", state: {} };
					},
				},
				async abort({ ctx }) {
					const r1 = await ctx.step(
						asStepKey("cleanup"),
						"safe",
						async () => {
							cleanupRan = true;
							return "cleaned";
						},
						{ kind: "custom" },
					);
					const r2 = await ctx.scope("nested-clean", async (sc) =>
						sc.step(
							asStepKey("inner"),
							"safe",
							async () => {
								scopedRan = true;
								return "inner-ok";
							},
							{ kind: "custom" },
						),
					);
					const r3 = await ctx.step(
						asStepKey("cleanup-fail"),
						"safe",
						async () => {
							throw new Error("cleanup_err");
						},
						{ kind: "custom" },
					);
					failedCleanupStatus = r3.status;
					return `${r1.status}:${r2.status}`;
				},
			});
			eng.execution.registerHandler(sm);
			if (isDurable) await eng.execution.resume();
			const r = asRunId(`sm-clean-r-${isDurable}`);
			await eng.execution.startRun({
				streamId: s,
				runId: r,
				requestId: asRequestId(`sm-clean-q-${isDurable}`),
				handler: "sm-cleanup",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await new Promise((res) => setTimeout(res, 25));
			await eng.execution.cancel(r, "run_cancelled");
			const out = await eng.execution.waitForRun(r);
			expect(cleanupRan).toBe(true);
			expect(scopedRan).toBe(true);
			expect(failedCleanupStatus).toBe("failed");
			expect(out).toEqual({ status: "completed", value: "completed:completed" });
			await eng.close?.();
		}

		// 5. createDocStore fork: "current" walks intermediate parent forks (grandchild -> child -> root)
		{
			const store = memoryStore();
			const docs = createDocStore(store);
			const LiveDoc = defineDoc<{ v: string }>({
				kind: "live-chain",
				version: 1,
				initial: () => ({ v: "init" }),
				fork: "current",
			});
			const root = asStreamId("doc-chain-root");
			const child = asStreamId("doc-chain-child");
			const grandchild = asStreamId("doc-chain-grandchild");
			await store.createStream(root);
			await docs.update(root, LiveDoc, () => ({ v: "root-v1" }));
			await store.createStream(child, { fork: { parentId: root, forkSeq: 1 } });
			await docs.update(child, LiveDoc, () => ({ v: "child-v2" }));
			await store.createStream(grandchild, { fork: { parentId: child, forkSeq: 2 } });
			expect(await docs.get(grandchild, LiveDoc)).toEqual({ v: "child-v2" });
		}
	});

	it("verifies Round-2 audit fixes: SubmissionDraft.record across all engines, durable parked/crash abort cleanup + helpers, fork watchDoc, and aborted-ctx.all waitGraph", async () => {
		// E1 + E2: SubmissionDraft.record persists across memory, jsonl (incl compaction), indexeddb, and direct-engine (busy & idle), including tombstones
		{
			const mem = memoryBackend();
			const s = asStreamId("r2-rec-mem");
			await mem.events.createStream(s);
			await mem.events.compareAndSetRecord("sub", "k-tomb", null, { v: 1 });
			await mem.events.compareAndSetRecord("sub", "k-tomb", 1, null);
			await mem.submitInbox(
				{
					streamId: s,
					requestId: asRequestId("rq-m1"),
					kind: "write",
					payload: "w",
					record: { namespace: "sub", key: "k-tomb", value: { v: 2 } },
				},
				1,
			);
			expect((await mem.events.getRecord("sub", "k-tomb"))?.value).toEqual({ v: 2 });

			// JSONL + compaction preserves submitInbox record
			const dir = mkdtempSync(join(tmpdir(), "evu-r2-jsonl-"));
			try {
				const jlPath = join(dir, "journal.jsonl");
				const jl = await openNodeJsonlJournalBackend(jlPath);
				await jl.events.createStream(s);
				await jl.submitInbox(
					{
						streamId: s,
						requestId: asRequestId("rq-j1"),
						kind: "write",
						payload: "w",
						record: { namespace: "sub", key: "k-jl", value: { ok: 1 } },
					},
					1,
				);
				await jl.events.compareAndSetRecord("sub", "k-jl", 1, { ok: 2 });
				await jl.compact();
				await jl.close?.();
				const jl2 = await openNodeJsonlJournalBackend(jlPath);
				expect((await jl2.events.getRecord("sub", "k-jl"))?.value).toEqual({ ok: 2 });
				await jl2.close?.();
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}

			// IndexedDB
			const idb = await IndexedDbJournalBackend.open(`r2-idb-${Date.now()}`, {
				indexedDB: new IDBFactory(),
			});
			await idb.events.createStream(s);
			await idb.submitInbox(
				{
					streamId: s,
					requestId: asRequestId("rq-i1"),
					kind: "write",
					payload: "w",
					record: { namespace: "sub", key: "k-idb", value: { ok: 3 } },
				},
				1,
			);
			expect((await idb.events.getRecord("sub", "k-idb"))?.value).toEqual({ ok: 3 });
			await idb.close?.();

			// DirectEngine (both idle and busy paths)
			const de = createDirectEngine(memoryStore());
			await de.events.createStream(s);
			let releaseDirect!: () => void;
			const directGate = new Promise<void>((r) => {
				releaseDirect = r;
			});
			de.execution.registerHandler({
				name: "hold-de",
				version: 1,
				async run() {
					await directGate;
					return "done";
				},
			});
			const idleAdm = await de.execution.submit({
				streamId: s,
				requestId: asRequestId("rq-d1"),
				kind: "input",
				payload: "a",
				record: { namespace: "sub", key: "k-de-idle", value: { side: "idle" } },
				startHandler: { handler: "hold-de", input: null, pinned: {} },
			});
			expect(idleAdm.status).toBe("admitted");
			expect((await de.events.getRecord("sub", "k-de-idle"))?.value).toEqual({ side: "idle" });
			const busyAdm = await de.execution.submit({
				streamId: s,
				requestId: asRequestId("rq-d2"),
				kind: "write",
				payload: "b",
				record: { namespace: "sub", key: "k-de-busy", value: { side: "busy" } },
			});
			expect(busyAdm.status).toBe("admitted");
			expect((await de.events.getRecord("sub", "k-de-busy"))?.value).toEqual({ side: "busy" });
			releaseDirect();
			if (idleAdm.status === "admitted" && idleAdm.runId) {
				await de.execution.waitForRun(idleAdm.runId);
			}
			await de.close?.();
		}

		// E3: Durable parked cancel (signal & sleep), crash/reopen mid-abort cleanup, and ctx.now/randomSeed/uuid/spawnChild inside abort cleanup (durable & direct)
		{
			const childHandler = {
				name: "r2-cleanup-child",
				version: 1,
				async run() {
					return "child-cleaned";
				},
			};
			// 1. Parked in signal & parked in sleep -> cancelled -> wakes & runs abort cleanup with helpers + child spawn
			for (const parkMode of ["signal", "sleep"] as const) {
				for (const isDurable of [true, false]) {
					const eng = isDurable ? await memoryEngine() : createDirectEngine(memoryStore());
					const s = asStreamId(`r2-sm-park-${parkMode}-${isDurable}`);
					await eng.events.createStream(s);
					eng.execution.registerHandler(childHandler);
					let helperInfo = "";
					const sm = defineStateMachine<null, "parked", { tag: string }, string>({
						name: "r2-sm-park",
						version: 1,
						initial: () => ({ phase: "parked", state: { tag: parkMode } }),
						phases: {
							parked: async () =>
								parkMode === "signal"
									? { kind: "signal", name: "go", onSignal: () => ({ phase: "parked", state: { tag: "x" } }) }
									: { kind: "sleep", ms: 60_000, phase: "parked", state: { tag: "slept" } },
						},
						async abort({ ctx, phase, state }) {
							const ts = await ctx.now(asStepKey("clean-now"));
							const seed = await ctx.randomSeed(asStepKey("clean-seed"));
							const id = await ctx.uuid(asStepKey("clean-uuid"));
							const ch = await ctx.spawnChild(asStepKey("clean-child"), "r2-cleanup-child", null);
							const chOut = await ch.join();
							const wcOut = await ctx.waitChildren(asStepKey("clean-wc"), [ch.runId], "allSettled");
							expect(wcOut.status).toBe("settled");
							helperInfo = `${typeof ts}:${typeof seed}:${typeof id}:${chOut.status}`;
							return `cleaned:${phase}:${state.tag}:${chOut.status === "completed" ? chOut.value : "err"}`;
						},
					});
					eng.execution.registerHandler(sm);
					if (isDurable) await eng.execution.resume();
					const r = asRunId(`r2-park-r-${parkMode}-${isDurable}`);
					await eng.execution.startRun({
						streamId: s,
						runId: r,
						requestId: asRequestId(`r2-park-q-${parkMode}-${isDurable}`),
						handler: "r2-sm-park",
						input: null,
						pinned: {},
						startSeq: 0,
					});
					await new Promise((res) => setTimeout(res, 25));
					await eng.execution.cancel(r, "run_cancelled");
					const out = await eng.execution.waitForRun(r);
					expect(out).toEqual({ status: "completed", value: `cleaned:parked:${parkMode}:child-cleaned` });
					expect(helperInfo).toBe("number:number:string:completed");
					await eng.close?.();
				}
			}

			// 2. Crash mid-abort cleanup -> reopen -> cleanup resumes from step 2 without re-running step 1
			const rawBackend = memoryBackend();
			let crashedOnce = false;
			let eng1Ref: Awaited<ReturnType<typeof createEngine>> | undefined;
			const crashProxy = new Proxy(rawBackend, {
				get(target, prop, receiver) {
					if (prop === "commitStepOutcome") {
						return async (
							runId: Parameters<typeof target.commitStepOutcome>[0],
							epoch: Parameters<typeof target.commitStepOutcome>[1],
							entry: Parameters<typeof target.commitStepOutcome>[2],
							effects: Parameters<typeof target.commitStepOutcome>[3],
							now: Parameters<typeof target.commitStepOutcome>[4],
						) => {
							const res = await target.commitStepOutcome(runId, epoch, entry, effects, now);
							if (!crashedOnce && entry.stepKey.endsWith("clean-step-1") && entry.status === "completed") {
								crashedOnce = true;
								eng1Ref?.abortForCrashTest();
							}
							return res;
						};
					}
					const val = Reflect.get(target, prop, receiver);
					return typeof val === "function" ? val.bind(target) : val;
				},
			});
			let step1Execs = 0;
			let step2Execs = 0;
			const makeCrashSm = () =>
				defineStateMachine<null, "wait", Record<string, never>, string>({
					name: "r2-sm-crash",
					version: 1,
					initial: () => ({ phase: "wait", state: {} }),
					phases: {
						wait: async () => ({ kind: "signal", name: "never", onSignal: () => ({ phase: "wait", state: {} }) }),
					},
					async abort({ ctx }) {
						const r1 = await ctx.step(
							asStepKey("clean-step-1"),
							"safe",
							async () => {
								step1Execs++;
								return "s1";
							},
							{ kind: "custom" },
						);
						const r2 = await ctx.step(
							asStepKey("clean-step-2"),
							"safe",
							async () => {
								step2Execs++;
								return "s2";
							},
							{ kind: "custom" },
						);
						return `${r1.status === "completed" ? r1.value : "x"}:${r2.status === "completed" ? r2.value : "x"}`;
					},
				});

			const eng1 = await createEngine(crashProxy);
			eng1Ref = eng1;
			const sCrash = asStreamId("r2-sm-crash-s");
			await eng1.events.createStream(sCrash);
			eng1.execution.registerHandler(makeCrashSm());
			await eng1.execution.resume();
			const rCrash = asRunId("r2-sm-crash-r");
			await eng1.execution.startRun({
				streamId: sCrash,
				runId: rCrash,
				requestId: asRequestId("r2-sm-crash-q"),
				handler: "r2-sm-crash",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await new Promise((res) => setTimeout(res, 25));
			await eng1.execution.cancel(rCrash, "run_cancelled");
			for (let i = 0; i < 40 && !crashedOnce; i++) {
				await new Promise((res) => setTimeout(res, 10));
			}
			expect(crashedOnce).toBe(true);

			// Reopen with fresh engine BEFORE registering handler (reopen runs inside createEngine!)
			const eng2 = await createEngine(rawBackend);
			eng2.execution.registerHandler(makeCrashSm());
			await eng2.execution.resume();
			const resumedOut = await eng2.execution.waitForRun(rCrash);
			expect(resumedOut).toEqual({ status: "completed", value: "s1:s2" });
			expect(step1Execs).toBe(1);
			expect(step2Execs).toBe(1);
			await eng2.close?.();

			// 3. Fallback withCleanupSteps on custom external StepContext (without CLEANUP_STEP_CONTEXT symbol) + explicit allowWhenCancelled on DirectEngine step
			let sawCustomAllow = false;
			const customSm = defineStateMachine<null, "p", Record<string, never>, string>({
				name: "r2-custom-ctx-sm",
				version: 1,
				initial: () => ({ phase: "p", state: {} }),
				phases: { p: async () => ({ kind: "done", output: "done" }) },
				async abort({ ctx }) {
					await ctx.scope("inner", async (sc) => {
						await sc.step(asStepKey("k"), "safe", async () => "v", { kind: "custom" });
					});
					return "custom-cleaned";
				},
			});
			const makeFakeCtx = (): StepContext => ({
				runId: asRunId("c"),
				streamId: asStreamId("s"),
				startSeq: 0,
				pinned: {},
				signal: AbortSignal.abort("run_cancelled"),
				step: (async (_k, _p, _fn, opts) => {
					sawCustomAllow = opts.allowWhenCancelled === true;
					return { status: "completed", value: "v", startedAt: 1, completedAt: 1, replayed: false };
				}) as StepContext["step"],
				gate: async () => ({ decision: "allow" }),
				sleep: async () => {},
				sleepUntil: async () => {},
				waitForSignal: async () => ({ status: "cancelled", reason: "run_cancelled" }),
				waitForSignals: async () => ({ status: "cancelled", reason: "run_cancelled" }),
				all: async () => [],
				scope: async (_n, fn) => fn(makeFakeCtx()),
				patched: () => true,
				now: async () => 1,
				randomSeed: async () => 1,
				uuid: async () => "u",
				spawnChild: async () => {
					throw new Error("unused");
				},
				waitChildren: async () => ({ status: "settled", ended: [] }),
			});
			expect(await customSm.run(makeFakeCtx(), null)).toBe("custom-cleaned");
			expect(sawCustomAllow).toBe(true);

			const deAllow = createDirectEngine(memoryStore());
			const sAllow = asStreamId("r2-de-allow");
			await deAllow.events.createStream(sAllow);
			let allowStepStatus = "";
			deAllow.execution.registerHandler({
				name: "r2-de-allow-h",
				version: 1,
				async run(ctx) {
					await new Promise<void>((res) => ctx.signal.addEventListener("abort", () => res(), { once: true }));
					const out = await ctx.step(asStepKey("after-cancel"), "safe", async () => "ok", {
						kind: "custom",
						allowWhenCancelled: true,
					});
					allowStepStatus = out.status;
					return "done";
				},
			});
			const rAllow = asRunId("r2-de-allow-r");
			await deAllow.execution.startRun({
				streamId: sAllow,
				runId: rAllow,
				requestId: asRequestId("r2-de-allow-q"),
				handler: "r2-de-allow-h",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			await deAllow.execution.cancel(rAllow, "run_cancelled");
			await deAllow.execution.waitForRun(rAllow);
			expect(allowStepStatus).toBe("completed");
			await deAllow.close?.();
		}

		// E4: watchDoc on fork: "current" child ignores post-fork parent updates and delivers lower-seq local writes
		{
			const store = memoryStore();
			const docs = createDocStore(store);
			const LiveDoc = defineDoc<{ text: string }>({
				kind: "r2-live-watch",
				version: 1,
				initial: () => ({ text: "init" }),
				fork: "current",
			});
			const root = asStreamId("r2-watch-root");
			const child = asStreamId("r2-watch-child");
			await store.createStream(root);
			await docs.update(root, LiveDoc, () => ({ text: "r1" }));
			await docs.update(root, LiveDoc, () => ({ text: "r2" }));
			await docs.update(root, LiveDoc, () => ({ text: "r3" }));
			await store.createStream(child, { fork: { parentId: root, forkSeq: 1 } });

			const seen: string[] = [];
			const unsub = docs.watchDoc(child, LiveDoc, (ev) => seen.push(`${ev.seq}:${ev.value.text}`), {
				pollIntervalMs: 10,
			});
			await new Promise((r) => setTimeout(r, 30));
			// Update parent after fork -> child remains frozen at r3 and watcher stays silent
			await docs.update(root, LiveDoc, () => ({ text: "r4" }));
			await new Promise((r) => setTimeout(r, 35));
			expect(await docs.get(child, LiveDoc)).toEqual({ text: "r3" });
			expect(seen).toEqual([]);
			// Now write locally on child at seq=2 (< root seq 4!) -> must emit!
			await docs.update(child, LiveDoc, () => ({ text: "local-1" }));
			await new Promise((r) => setTimeout(r, 30));
			unsub();
			expect(seen).toEqual(["2:local-1"]);
		}

		// E5: Aborted-ctx.all parked waitChildren row does NOT cause false-positive WaitCycleError
		{
			const eng = await memoryEngine();
			const s = asStreamId("r2-aborted-all-wait");
			await eng.events.createStream(s);
			let runAId!: ReturnType<typeof asRunId>;
			let runBId!: ReturnType<typeof asRunId>;
			let bRecovered!: () => void;
			const bRecoveredP = new Promise<void>((r) => {
				bRecovered = r;
			});
			eng.execution.registerHandler({
				name: "r2-run-a",
				version: 1,
				async run(ctx) {
					await ctx.waitForSignal(asStepKey("start-a"), "go");
					const out = await ctx.waitChildren(asStepKey("wait-b"), [runBId], "allSettled");
					return out.status;
				},
			});
			eng.execution.registerHandler({
				name: "r2-run-b",
				version: 1,
				async run(ctx) {
					ctx.patched("r2-non-aborted-patch");
					try {
						await ctx.all([
							() => ctx.waitChildren(asStepKey("aborted-w"), [runAId], "allSettled"),
							async () => {
								await new Promise((r) => setTimeout(r, 10));
								throw new Error("abort-branch");
							},
						]);
					} catch {}
					bRecovered();
					await ctx.waitForSignal(asStepKey("done-b"), "finish");
					return "b-ok";
				},
			});
			await eng.execution.resume();
			runAId = asRunId("r2-a");
			runBId = asRunId("r2-b");
			await eng.execution.startRun({
				streamId: s,
				runId: runAId,
				requestId: asRequestId("r2-qa"),
				handler: "r2-run-a",
				input: null,
				pinned: {},
				startSeq: 0,
				isBackground: true,
			});
			await eng.execution.startRun({
				streamId: s,
				runId: runBId,
				requestId: asRequestId("r2-qb"),
				handler: "r2-run-b",
				input: null,
				pinned: {},
				startSeq: 0,
				isBackground: true,
			});
			await bRecoveredP;
			await new Promise((r) => setTimeout(r, 20));
			await eng.execution.signal(runAId, "go", asRequestId("sig-a"), null);
			await new Promise((r) => setTimeout(r, 20));
			await eng.execution.signal(runBId, "finish", asRequestId("sig-b"), null);
			const outA = await eng.execution.waitForRun(runAId);
			expect(outA).toEqual({ status: "completed", value: "settled" });
			await eng.close?.();
		}
		for (const parkKind of ["sleep", "signal"] as const) {
			const backend = memoryBackend();
			const eng = await createEngine(backend);
			const s = asStreamId(`r3-sm-${parkKind}`);
			await eng.events.createStream(s);
			let observedAbort:
				| { readonly phase: string; readonly step: number; readonly transitionCount: number }
				| undefined;
			const sm = defineStateMachine<null, "init" | "working", { step: number }, string>({
				name: `r3-sm-${parkKind}`,
				version: 1,
				initial: () => ({ phase: "init", state: { step: 0 } }),
				phases: {
					init: async ({ ctx }) => {
						await ctx.step(asStepKey("init-work"), "safe", async () => "ok", { kind: "custom" });
						return { kind: "next", phase: "working", state: { step: 1 } };
					},
					working: async ({ state }) =>
						parkKind === "sleep"
							? { kind: "sleep", ms: 60_000, phase: "working", state }
							: { kind: "signal", name: "go", onSignal: () => ({ phase: "working", state }) },
				},
				abort: async ({ phase, state, transitionCount, ctx }) => {
					observedAbort = { phase, step: state.step, transitionCount };
					await ctx.step(asStepKey("abort-cleanup"), "safe", async () => "cleaned", { kind: "custom" });
					return `${phase}:${state.step}:${transitionCount}`;
				},
			});
			eng.execution.registerHandler(sm);
			await eng.execution.resume();
			const runId = asRunId(`r3-sm-run-${parkKind}`);
			await eng.execution.startRun({
				streamId: s,
				runId,
				requestId: asRequestId(`r3-sm-req-${parkKind}`),
				handler: sm.name,
				input: null,
				pinned: {},
				startSeq: 0,
			});
			for (let i = 0; i < 40; i++) {
				const r = await eng.execution.getRun(runId);
				if (r?.state === "sleeping") break;
				await new Promise((r2) => setTimeout(r2, 5));
			}
			await eng.execution.cancel(runId, "run_cancelled");
			const out = await eng.execution.waitForRun(runId);
			expect(out).toEqual({ status: "completed", value: "working:1:1" });
			expect(observedAbort).toEqual({ phase: "working", step: 1, transitionCount: 1 });
			await eng.close?.();
		}

		// R3-3: watchDoc with fork: "current" ignores stale pre-divergence parent poll after local write
		{
			const store = memoryStore();
			const parent = asStreamId("r3-doc-parent");
			const child = asStreamId("r3-doc-child");
			await store.createStream(parent);
			const docsBase = createDocStore(store);
			const token = defineDoc({ kind: "r3-current", version: 1, initial: () => ({ v: 0 }), fork: "current" });
			await docsBase.update(parent, token, () => ({ v: 1 }));
			await store.createStream(child, { fork: { parentId: parent, forkSeq: 1 } });
			await docsBase.update(parent, token, () => ({ v: 2 }));

			let releaseFirstParentRead!: () => void;
			const firstParentReadP = new Promise<void>((r) => {
				releaseFirstParentRead = r;
			});
			let parentReadCount = 0;
			const proxyEvents: EventStore = {
				...store,
				async read(sid, opts) {
					const res = await store.read(sid, opts);
					if (sid === parent && parentReadCount === 0) {
						parentReadCount++;
						await firstParentReadP;
					}
					return res;
				},
			};
			const docs = createDocStore(proxyEvents);
			const seen: number[] = [];
			const stop = docs.watchDoc(
				child,
				token,
				(ev) => {
					seen.push(ev.value.v);
				},
				{ pollIntervalMs: 500 },
			);
			await new Promise((r) => setTimeout(r, 15));
			await docs.update(child, token, () => ({ v: 99 }));
			releaseFirstParentRead();
			await new Promise((r) => setTimeout(r, 25));
			stop();
			expect(seen).toEqual([99]);
		}

		// Cancelled parent with still-live child propagates cancelReason through finalizeCompletion
		{
			const backend = memoryBackend();
			const eng = await createEngine(backend);
			const s = asStreamId("r3-cancel-child-propagate");
			const sChild = asStreamId("r3-cancel-child-stream");
			await eng.events.createStream(s);
			await eng.events.createStream(sChild);
			let spawnedChildId: ReturnType<typeof asRunId> | undefined;
			eng.execution.registerHandler({
				name: "r3-never-child",
				version: 1,
				async run(ctx) {
					await ctx.waitForSignal(asStepKey("never"), "never");
					return "never";
				},
			});
			const sm = defineStateMachine<null, "wait", Record<string, never>, string>({
				name: "r3-abort-spawns-child",
				version: 1,
				initial: () => ({ phase: "wait", state: {} }),
				phases: {
					wait: async () => ({ kind: "signal", name: "go", onSignal: () => ({ phase: "wait", state: {} }) }),
				},
				abort: async ({ ctx }) => {
					const ch = await ctx.spawnChild(asStepKey("cleanup-child"), "r3-never-child", null, { streamId: sChild });
					spawnedChildId = ch.runId;
					return undefined;
				},
			});
			eng.execution.registerHandler(sm);
			await eng.execution.resume();
			const parentId = asRunId("r3-parent-cancel");
			await eng.execution.startRun({
				streamId: s,
				runId: parentId,
				requestId: asRequestId("r3-parent-cancel-req"),
				handler: sm.name,
				input: null,
				pinned: {},
				startSeq: 0,
			});
			for (let i = 0; i < 40; i++) {
				const r = await eng.execution.getRun(parentId);
				if (r?.state === "sleeping") break;
				await new Promise((res) => setTimeout(res, 5));
			}
			await eng.execution.cancel(parentId, "timeout");
			const parentOut = await eng.execution.waitForRun(parentId);
			expect(parentOut).toEqual({ status: "cancelled", reason: "timeout" });
			expect(spawnedChildId).toBeDefined();
			const childOut = await eng.execution.waitForRun(spawnedChildId!);
			expect(childOut).toEqual({ status: "cancelled", reason: "timeout" });
			await eng.close?.();
		}
	});

	it("isolates forked docs across asOf, current, and initial modes (multi-level + backends) and supports checkpointWhen", async () => {
		const AsOfDoc = defineDoc<{ v: number }>({
			kind: "fork.asof",
			version: 1,
			fork: "asOf",
			initial: () => ({ v: 0 }),
		});
		const CurrentDoc = defineDoc<{ v: number }>({
			kind: "fork.current",
			version: 1,
			fork: "current",
			initial: () => ({ v: 0 }),
		});
		const InitialDoc = defineDoc<{ v: number }>({
			kind: "fork.initial",
			version: 1,
			fork: "initial",
			initial: () => ({ v: 0 }),
		});
		const CurrentFam = defineDocFamily<{ v: number }>({
			kind: "fork.current.fam",
			version: 1,
			fork: "current",
			initial: () => ({ v: 0 }),
			checkpointWhen: (_val, ops, info) => ops.length >= 2 || info.deltasSinceBase >= 2,
		});
		const NeverCpDoc = defineDoc<{ v: number }>({
			kind: "fork.never.cp",
			version: 1,
			initial: () => ({ v: 0 }),
			checkpointWhen: () => false,
		});

		const runForkMatrix = async (store: EventStore, tag: string) => {
			const docs = createDocStore(store);
			const parent = asStreamId(`${tag}-parent`);
			await store.createStream(parent);

			const a1 = await docs.update(parent, AsOfDoc, () => ({ v: 1 }));
			await docs.update(parent, CurrentDoc, () => ({ v: 1 }));
			await docs.update(parent, InitialDoc, () => ({ v: 1 }));
			const forkPoint = (await store.getStream(parent))!.nextSeq - 1;
			expect(forkPoint).toBeGreaterThanOrEqual(a1.seq);

			await docs.update(parent, AsOfDoc, () => ({ v: 2 }));
			await docs.update(parent, CurrentDoc, () => ({ v: 2 }));
			await docs.update(parent, InitialDoc, () => ({ v: 2 }));

			const child = asStreamId(`${tag}-child`);
			await store.createStream(child, { fork: { parentId: parent, forkSeq: forkPoint } });

			// Parent mutates AFTER fork -> child must remain 100% independent across all 3 fork modes
			await docs.update(parent, AsOfDoc, () => ({ v: 3 }));
			await docs.update(parent, CurrentDoc, () => ({ v: 3 }));
			await docs.update(parent, InitialDoc, () => ({ v: 3 }));

			expect(await docs.get(child, AsOfDoc)).toEqual({ v: 1 });
			expect(await docs.get(child, CurrentDoc)).toEqual({ v: 2 });
			expect(await docs.get(child, InitialDoc)).toEqual({ v: 0 });
			expect(await docs.snapshotAsOf(child, CurrentDoc, forkPoint)).toEqual({ v: 2 });
			expect(await docs.snapshotAsOf(child, InitialDoc, forkPoint)).toEqual({ v: 0 });

			// Grandchild forked from child BEFORE child writes locally captures child's fork-time value (2), unaffected by later child or parent writes
			const grandNoLocal = asStreamId(`${tag}-grand-nolocal`);
			await store.createStream(grandNoLocal, { fork: { parentId: child, forkSeq: forkPoint } });

			const childCurWrite = await docs.update(child, CurrentDoc, () => ({ v: 20 }));
			const childInitWrite = await docs.update(child, InitialDoc, (d) => ({ v: d.v + 7 }));
			await docs.update(parent, CurrentDoc, () => ({ v: 99 }));

			expect(await docs.get(grandNoLocal, CurrentDoc)).toEqual({ v: 2 });
			expect(await docs.get(child, CurrentDoc)).toEqual({ v: 20 });
			expect(await docs.snapshotAsOf(child, CurrentDoc, childCurWrite.seq)).toEqual({ v: 20 });
			expect(await docs.get(child, InitialDoc)).toEqual({ v: 7 });
			expect(await docs.snapshotAsOf(child, InitialDoc, forkPoint)).toEqual({ v: 0 });
			expect(await docs.snapshotAsOf(child, InitialDoc, childInitWrite.seq)).toEqual({ v: 7 });

			// Grandchild forked AFTER child writes locally captures child's local value (20) and ignores later child writes (30)
			const grandAfterLocal = asStreamId(`${tag}-grand-afterlocal`);
			await store.createStream(grandAfterLocal, { fork: { parentId: child, forkSeq: forkPoint } });
			await docs.update(child, CurrentDoc, () => ({ v: 30 }));
			expect(await docs.get(grandAfterLocal, CurrentDoc)).toEqual({ v: 20 });
			expect(await docs.snapshotAsOf(grandAfterLocal, CurrentDoc, forkPoint + 1)).toEqual({ v: 20 });

			// Retired parent & retired child cases on fork: "current"
			await docs.retire(child, CurrentDoc);
			expect(await docs.get(child, CurrentDoc)).toEqual({ v: 0 });
			expect(await docs.snapshotAsOf(child, CurrentDoc, (await store.getStream(child))!.nextSeq - 1)).toEqual({
				v: 0,
			});
			const grandAfterRetire = asStreamId(`${tag}-grand-retired`);
			await store.createStream(grandAfterRetire, { fork: { parentId: child, forkSeq: forkPoint } });
			await docs.update(child, CurrentDoc, () => ({ v: 40 }));
			expect(await docs.get(grandAfterRetire, CurrentDoc)).toEqual({ v: 0 });

			const retRoot = asStreamId(`${tag}-ret-root`);
			await store.createStream(retRoot);
			await docs.update(retRoot, CurrentDoc, () => ({ v: 5 }));
			await docs.retire(retRoot, CurrentDoc);
			const retChild = asStreamId(`${tag}-ret-child`);
			await store.createStream(retChild, { fork: { parentId: retRoot, forkSeq: 1 } });
			await docs.update(retRoot, CurrentDoc, () => ({ v: 6 }));
			expect(await docs.get(retChild, CurrentDoc)).toEqual({ v: 0 });
		};

		// Exercise Memory, SQLite, JSONL, IndexedDB, and PostgreSQL (fake pool)
		await runForkMatrix(memoryStore(), "mem");
		const dir = await makeTempDir("evu-doc-fork-");
		const sq = await openNodeSqliteJournalBackend(join(dir, "docs.sqlite"));
		try {
			await runForkMatrix(sq.events, "sqlite");
		} finally {
			await sq.close();
		}
		const jl = await openNodeJsonlJournalBackend(join(dir, "jsonl"));
		try {
			await runForkMatrix(jl.events, "jsonl");
		} finally {
			await jl.close();
		}
		const prevIdb = globalThis.indexedDB;
		(globalThis as unknown as { indexedDB: unknown }).indexedDB = new IDBFactory();
		try {
			const idb = await indexedDbBackend(`doc-fork-${Date.now()}`);
			try {
				await runForkMatrix(idb.events, "idb");
			} finally {
				await idb.close();
			}
		} finally {
			(globalThis as unknown as { indexedDB: unknown }).indexedDB = prevIdb;
		}
		const pgPool = createPgTestPool();
		const pg = await postgresBackend(pgPool.pool);
		try {
			await runForkMatrix(pg.events, "pg");
		} finally {
			await pg.close();
		}

		// checkpointWhen predicate on update, defineDocFamily, and commitDocs
		const cpStore = memoryStore();
		const cpStream = asStreamId("cp-when-stream");
		await cpStore.createStream(cpStream);
		const cpDocs = createDocStore(cpStore);
		const n1 = await cpDocs.update(cpStream, NeverCpDoc, () => ({ v: 1 }));
		const n2 = await cpDocs.update(cpStream, NeverCpDoc, () => ({ v: 2 }));
		const n3 = await cpDocs.update(cpStream, NeverCpDoc, () => ({ v: 3 }));
		expect(n1.checkpointed).toBe(true);
		expect(n2.checkpointed).toBe(false);
		expect(n3.checkpointed).toBe(false);

		const batch = await cpDocs.commitDocs(cpStream, [
			{ token: CurrentFam, key: "k", updater: () => ({ v: 1 }) },
			{ token: CurrentFam, key: "k", updater: () => ({ v: 2 }) },
			{ token: CurrentFam, key: "k", updater: () => ({ v: 3 }) },
		]);
		expect(batch[0]!.checkpointed).toBe(true);
		expect(batch[1]!.checkpointed).toBe(false);
		expect(batch[2]!.checkpointed).toBe(true);

		// Legacy stream record lacking forkParentHeadSeq falls back cleanly to forkSeq (single-level & nested)
		const legacyChild = asStreamId("legacy-child");
		await cpStore.createStream(legacyChild, { fork: { parentId: cpStream, forkSeq: 1 } });
		const legacyGrand = asStreamId("legacy-grand");
		await cpStore.createStream(legacyGrand, { fork: { parentId: legacyChild, forkSeq: 1 } });
		const legacyDocs = createDocStore({
			...cpStore,
			async getStream(sid) {
				const st = await cpStore.getStream(sid);
				if (!st || (sid !== legacyChild && sid !== legacyGrand)) return st;
				const { forkParentHeadSeq: _omitted, ...legacy } = st;
				return legacy;
			},
		});
		expect(await legacyDocs.get(legacyChild, CurrentDoc)).toEqual({ v: 0 });
		expect(await legacyDocs.get(legacyGrand, CurrentDoc)).toEqual({ v: 0 });
		expect(await legacyDocs.snapshotAsOf(legacyChild, CurrentDoc, 1)).toEqual({ v: 0 });

		// watchDoc with pollIntervalMs on fork: "current" stays silent on parent writes and fires on child writes
		const wStore = memoryStore();
		const wp = asStreamId("watch-fork-p");
		const wc = asStreamId("watch-fork-c");
		await wStore.createStream(wp);
		const wDocsA = createDocStore(wStore);
		const wDocsB = createDocStore(wStore);
		await wDocsA.update(wp, CurrentDoc, () => ({ v: 1 }));
		await wDocsA.update(wp, CurrentDoc, () => ({ v: 2 }));
		await wStore.createStream(wc, { fork: { parentId: wp, forkSeq: 1 } });
		const observed: number[] = [];
		const unsub = wDocsB.watchDoc(wc, CurrentDoc, (ev) => observed.push(ev.value.v), { pollIntervalMs: 12 });
		await new Promise((r) => setTimeout(r, 25));
		await wDocsA.update(wp, CurrentDoc, () => ({ v: 3 }));
		await new Promise((r) => setTimeout(r, 30));
		expect(observed).toEqual([]);
		await wDocsA.update(wc, CurrentDoc, () => ({ v: 25 }));
		await new Promise((r) => setTimeout(r, 30));
		unsub();
		expect(observed).toEqual([25]);

		// Concurrent poll + local update deduplicates same-seq watcher notification
		const dedupBase = memoryStore();
		const ds = asStreamId("watch-dedup");
		await dedupBase.createStream(ds);
		let delayAppendOnce = true;
		const delayedStore = {
			...dedupBase,
			async append(
				sid: Parameters<typeof dedupBase.append>[0],
				evts: Parameters<typeof dedupBase.append>[1],
				opts?: Parameters<typeof dedupBase.append>[2],
			) {
				const res = await dedupBase.append(sid, evts, opts);
				if (delayAppendOnce) {
					delayAppendOnce = false;
					await new Promise((r) => setTimeout(r, 25));
				}
				return res;
			},
		};
		const dedupDocs = createDocStore(delayedStore);
		const dedupEvents: number[] = [];
		const unsubDedup = dedupDocs.watchDoc(ds, CurrentDoc, (ev) => dedupEvents.push(ev.value.v), { pollIntervalMs: 5 });
		await new Promise((r) => setTimeout(r, 15));
		await dedupDocs.update(ds, CurrentDoc, () => ({ v: 77 }));
		unsubDedup();
		expect(dedupEvents).toEqual([77]);
	});

	it("Bug Pass 1: state machine replays past completed sleep before later cancel and sleepUntil throws LeaseLostError when lease lost", async () => {
		// B1-2: phase 0 sleeps and finishes normally -> transitions to phase 1 -> cancelled in phase 1 -> replays cleanly into phase 1 abort!
		{
			let clock = 1000;
			const backend = memoryBackend({ now: () => clock });
			const eng = await createEngine(backend, { now: () => clock });
			const s = asStreamId("b1-sm-sleep-replay");
			await eng.events.createStream(s);
			const sm = defineStateMachine<null, "nap" | "work", { stage: string }, string>({
				name: "b1-sm-sleep-replay",
				version: 1,
				initial: () => ({ phase: "nap", state: { stage: "phase0" } }),
				phases: {
					nap: async () => ({ kind: "sleep", ms: 100, phase: "work", state: { stage: "phase1" } }),
					work: async ({ state }) => ({
						kind: "signal",
						name: "done",
						onSignal: () => ({ phase: "work", state }),
					}),
				},
				abort: async ({ phase, state, transitionCount, ctx }) => {
					await ctx.step(asStepKey("cleanup"), "safe", async () => "ok", { kind: "custom" });
					return `${phase}:${state.stage}:${transitionCount}`;
				},
			});
			eng.execution.registerHandler(sm);
			await eng.execution.resume();
			const runId = asRunId("b1-sm-run");
			await eng.execution.startRun({
				streamId: s,
				runId,
				requestId: asRequestId("b1-sm-req"),
				handler: sm.name,
				input: null,
				pinned: {},
				startSeq: 0,
			});
			for (let i = 0; i < 40; i++) {
				if ((await eng.execution.getRun(runId))?.state === "sleeping") break;
				await new Promise((r) => setTimeout(r, 5));
			}
			clock = 1500;
			await eng.execution.resume();
			for (let i = 0; i < 40; i++) {
				const j = await eng.inspect.getJournal(runId);
				if (j.some((e) => e.stepKey === "sm:1:signal:done" && e.status === "parked")) break;
				await new Promise((r) => setTimeout(r, 5));
			}
			await eng.execution.cancel(runId, "run_cancelled");
			const out = await eng.execution.waitForRun(runId);
			expect(out).toEqual({ status: "completed", value: "work:phase1:1" });
			await eng.close();
		}

		// B1-1: sleepUntil throws LeaseLostError instead of committing early completion when lease is lost
		{
			let clock = 1000;
			const backend = memoryBackend({ now: () => clock });
			const eng = await createEngine(backend, { now: () => clock, leaseMs: 100, leaseRenewMs: 15 });
			const s = asStreamId("b1-sleep-lease");
			await eng.events.createStream(s);
			let caughtInHandler: unknown;
			let entered = false;
			let releaseFirst!: () => void;
			const firstP = new Promise<void>((r) => {
				releaseFirst = r;
			});
			eng.execution.registerHandler({
				name: "b1-sleep-lease-h",
				version: 1,
				async run(ctx) {
					if (!entered) {
						entered = true;
						await firstP;
						try {
							await ctx.sleepUntil(asStepKey("s1"), 999_999);
						} catch (err) {
							caughtInHandler = err;
							throw err;
						}
					}
					return "recovered";
				},
			});
			await eng.execution.resume();
			const runId = asRunId("b1-sleep-lease-run");
			await eng.execution.startRun({
				streamId: s,
				runId,
				requestId: asRequestId("b1-sleep-lease-req"),
				handler: "b1-sleep-lease-h",
				input: null,
				pinned: {},
				startSeq: 0,
			});
			for (let i = 0; i < 40 && !entered; i++) {
				await new Promise((r) => setTimeout(r, 5));
			}
			clock = 5000;
			await backend.claimRun(runId, "other-worker", 10_000, clock);
			await new Promise((r) => setTimeout(r, 40));
			releaseFirst();
			await new Promise((r) => setTimeout(r, 40));
			expect(caughtInHandler).toBeInstanceOf(Error);
			expect((caughtInHandler as Error).name).toBe("LeaseLostError");
			const journal = await eng.inspect.getJournal(runId);
			expect(journal.find((e) => e.stepKey === "s1")).toBeUndefined();
			await eng.close();
		}
	});

	it("ignores stale non-cancellable setTimer callbacks in durable engine and enforces safe-integer doc versions", async () => {
		let clock = 1000;
		const cbs: (() => void)[] = [];
		let lastCancelCalled = false;
		const eng = await memoryEngine({
			now: () => clock,
			setTimer: (cb) => {
				cbs.push(cb);
				if (cbs.length === 1) return undefined;
				lastCancelCalled = false;
				return () => {
					lastCancelCalled = true;
				};
			},
		});
		const s = asStreamId("p9-stale-timer");
		await eng.events.createStream(s);
		eng.execution.registerHandler({
			name: "p9-sleep",
			version: 1,
			async run(ctx) {
				await ctx.sleep(asStepKey("nap"), 5000);
				return "done";
			},
		});
		await eng.execution.resume();
		await eng.execution.startRun({
			streamId: s,
			runId: asRunId("p9-r1"),
			requestId: asRequestId("p9-q1"),
			handler: "p9-sleep",
			input: null,
			pinned: {},
			startSeq: 0,
		});
		for (let i = 0; i < 40 && cbs.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
		expect(cbs.length).toBeGreaterThanOrEqual(2);
		cbs[0]!();
		await eng.close();
		expect(lastCancelCalled).toBe(true);
		expect(() => defineDoc({ kind: "unsafe-v", version: Number.MAX_SAFE_INTEGER + 1, initial: () => ({}) })).toThrow(
			RangeError,
		);
	});

	it("replays pre-5295f76 and 5295f76 defineStateMachine SQLite runs across signal, cancel, and multi-sleep upgrades without replay_divergence", async () => {
		const dir = await makeTempDir("sm-upgrade-sqlite");
		const dbPath = join(dir, "upgrade.sqlite");
		let clock = 1000;

		const makeSm = () =>
			defineStateMachine<
				{ readonly secondSleep?: boolean },
				"nap1" | "wait1" | "nap2" | "wait2" | "done",
				{ readonly stage: string },
				string
			>({
				name: "upgrade-sm",
				version: 1,
				initial: () => ({ phase: "nap1", state: { stage: "p0" } }),
				phases: {
					nap1: async () => ({ kind: "sleep", ms: 100, phase: "wait1", state: { stage: "p1" } }),
					wait1: async ({ input }) => ({
						kind: "signal",
						name: "go",
						onSignal: (out) =>
							input.secondSleep
								? { phase: "nap2", state: { stage: `sig1:${out.status}` } }
								: { phase: "done", state: { stage: `sig1:${out.status}` } },
					}),
					nap2: async ({ state }) => ({
						kind: "sleep",
						ms: 100,
						phase: "wait2",
						state: { stage: `${state.stage}:p2` },
					}),
					wait2: async ({ state }) => ({
						kind: "signal",
						name: "go2",
						onSignal: () => ({ phase: "done", state }),
					}),
					done: async ({ state }) => ({ kind: "done", output: `completed:${state.stage}` }),
				},
				abort: async ({ phase, state, transitionCount, ctx }) => {
					await ctx.step(asStepKey("cleanup"), "safe", async () => "cleaned", { kind: "custom" });
					return `aborted:${phase}:${state.stage}:${transitionCount}`;
				},
			});

		const legacy92c98b0Handler = {
			name: "upgrade-sm",
			version: 1,
			supportsAbortHook: true,
			async run(ctx: StepContext, input: { readonly secondSleep?: boolean }) {
				const e0 = await ctx.step(asStepKey("sm:0:enter"), "safe", async () => true, { kind: "custom" });
				if (e0.status === "cancelled") return "aborted";
				await ctx.sleep(asStepKey("sm:0:sleep"), 100);
				const e1 = await ctx.step(asStepKey("sm:1:enter"), "safe", async () => true, { kind: "custom" });
				if (e1.status === "cancelled") return "aborted";
				const sig = await ctx.waitForSignal(asStepKey("sm:1:signal:go"), "go");
				return input.secondSleep ? `legacy:${sig.status}` : `legacy:${sig.status}`;
			},
		};

		const legacy5295f76Handler = {
			name: "upgrade-sm",
			version: 1,
			supportsAbortHook: true,
			async run(ctx: StepContext) {
				await ctx.step(asStepKey("sm:0:enter"), "safe", async () => true, { kind: "custom" });
				await ctx.sleep(asStepKey("sm:0:sleep"), 100);
				await ctx.step(asStepKey("sm:0:sleep_done"), "safe", async () => true, { kind: "custom" });
				await ctx.step(asStepKey("sm:1:enter"), "safe", async () => true, { kind: "custom" });
				const sig = await ctx.waitForSignal(asStepKey("sm:1:signal:go"), "go");
				return `v5295:${sig.status}`;
			},
		};

		const waitForStepParked = async (
			eng: Awaited<ReturnType<typeof createEngine>>,
			runId: ReturnType<typeof asRunId>,
			stepKey: string,
		) => {
			for (let i = 0; i < 60; i++) {
				const journal = await eng.inspect.getJournal(runId);
				if (journal.some((e) => e.stepKey === stepKey && e.status === "parked")) return;
				await new Promise((r) => setTimeout(r, 5));
			}
			throw new Error(`Timed out waiting for ${runId} to park at ${stepKey}`);
		};

		const rOldSig = asRunId("upg-92c-sig");
		const rOldCancel = asRunId("upg-92c-cancel");
		const rOldMulti = asRunId("upg-92c-multi");
		const rOldMidSleep = asRunId("upg-92c-midsleep");
		const r5295Sig = asRunId("upg-5295-sig");
		const r5295Cancel = asRunId("upg-5295-cancel");

		{
			const bOld = await openNodeSqliteJournalBackend(dbPath, { now: () => clock });
			const eOld = await createEngine(bOld, { now: () => clock });
			eOld.execution.registerHandler(legacy92c98b0Handler);
			await eOld.execution.resume();
			for (const [id, input] of [
				[rOldSig, {}],
				[rOldCancel, {}],
				[rOldMulti, { secondSleep: true }],
			] as const) {
				const s = asStreamId(`s-${id}`);
				await eOld.events.createStream(s);
				await eOld.execution.startRun({
					streamId: s,
					runId: id,
					requestId: asRequestId(`q-${id}`),
					handler: "upgrade-sm",
					input,
					pinned: {},
					startSeq: 0,
				});
			}
			for (const id of [rOldSig, rOldCancel, rOldMulti]) {
				await waitForStepParked(eOld, id, "sm:0:sleep");
			}
			clock = 1500;
			await eOld.execution.resume();
			for (const id of [rOldSig, rOldCancel, rOldMulti]) {
				await waitForStepParked(eOld, id, "sm:1:signal:go");
			}
			const sMid = asStreamId(`s-${rOldMidSleep}`);
			await eOld.events.createStream(sMid);
			await eOld.execution.startRun({
				streamId: sMid,
				runId: rOldMidSleep,
				requestId: asRequestId(`q-${rOldMidSleep}`),
				handler: "upgrade-sm",
				input: {},
				pinned: {},
				startSeq: 0,
			});
			await waitForStepParked(eOld, rOldMidSleep, "sm:0:sleep");
			await eOld.close();
		}

		{
			clock = 1000;
			const b5295 = await openNodeSqliteJournalBackend(dbPath, { now: () => clock });
			const e5295 = await createEngine(b5295, { now: () => clock });
			e5295.execution.registerHandler(legacy5295f76Handler);
			for (const id of [r5295Sig, r5295Cancel]) {
				const s = asStreamId(`s-${id}`);
				await e5295.events.createStream(s);
				await e5295.execution.startRun({
					streamId: s,
					runId: id,
					requestId: asRequestId(`q-${id}`),
					handler: "upgrade-sm",
					input: {},
					pinned: {},
					startSeq: 0,
				});
			}
			await e5295.execution.resume();
			await waitForStepParked(e5295, r5295Sig, "sm:0:sleep");
			await waitForStepParked(e5295, r5295Cancel, "sm:0:sleep");
			clock = 1500;
			await e5295.execution.resume();
			await waitForStepParked(e5295, r5295Sig, "sm:1:signal:go");
			await waitForStepParked(e5295, r5295Cancel, "sm:1:signal:go");
			await e5295.close();
		}

		{
			clock = 1520;
			const bNew = await openNodeSqliteJournalBackend(dbPath, { now: () => clock });
			const eNew = await createEngine(bNew, { now: () => clock });
			eNew.execution.registerHandler(makeSm());
			await eNew.execution.resume();

			await eNew.execution.cancel(rOldMidSleep, "run_cancelled");
			expect(await eNew.execution.waitForRun(rOldMidSleep)).toEqual({
				status: "completed",
				value: "aborted:nap1:p0:0",
			});

			expect(await eNew.execution.signal(rOldSig, "go", asRequestId("sig-old-1"), "ok")).toBe("delivered");
			expect(await eNew.execution.waitForRun(rOldSig)).toEqual({
				status: "completed",
				value: "completed:sig1:signaled",
			});

			await eNew.execution.cancel(rOldCancel, "run_cancelled");
			expect(await eNew.execution.waitForRun(rOldCancel)).toEqual({
				status: "completed",
				value: "aborted:wait1:p1:1",
			});

			expect(await eNew.execution.signal(rOldMulti, "go", asRequestId("sig-old-multi"), "go")).toBe("delivered");
			await waitForStepParked(eNew, rOldMulti, "sm:2:sleep");
			clock = 2000;
			await eNew.execution.resume();
			await waitForStepParked(eNew, rOldMulti, "sm:3:signal:go2");
			await eNew.execution.cancel(rOldMulti, "run_cancelled");
			expect(await eNew.execution.waitForRun(rOldMulti)).toEqual({
				status: "completed",
				value: "aborted:wait2:sig1:signaled:p2:3",
			});

			expect(await eNew.execution.signal(r5295Sig, "go", asRequestId("sig-5295-1"), "ok")).toBe("delivered");
			expect(await eNew.execution.waitForRun(r5295Sig)).toEqual({
				status: "completed",
				value: "completed:sig1:signaled",
			});

			await eNew.execution.cancel(r5295Cancel, "run_cancelled");
			expect(await eNew.execution.waitForRun(r5295Cancel)).toEqual({
				status: "completed",
				value: "aborted:wait1:p1:1",
			});

			await eNew.close();
		}
	});

	it("runs handler.migrate even when replayCompatibleWith also includes the recorded version, and validates safe integer bounds", async () => {
		const backend = memoryBackend();
		const s = asStreamId("migrate-compat-s");
		await backend.events.createStream(s);

		const e1 = await createEngine(backend);
		const v1: RunHandler<{ readonly amount: number }, string> = {
			name: "order-wf",
			version: 1,
			async run(ctx, input) {
				const sig = await ctx.waitForSignal<string>(asStepKey("wait"), "go");
				return `${input.amount}:${sig.status}`;
			},
		};
		e1.execution.registerHandler(v1);
		const runId = asRunId("run-mig-compat");
		await e1.execution.startRun({
			streamId: s,
			runId,
			requestId: asRequestId("req-mig-compat"),
			handler: "order-wf",
			input: { amount: 42 },
			pinned: {},
			startSeq: 0,
		});
		await e1.execution.resume();
		for (let i = 0; i < 40; i++) {
			if ((await e1.execution.getRun(runId))?.state === "sleeping") break;
			await new Promise((r) => setTimeout(r, 10));
		}
		await e1.close();

		const e2 = await createEngine(backend);
		let migratedCalled = false;
		const v2: RunHandler<{ readonly amount: number; readonly currency: string }, string> = {
			name: "order-wf",
			version: 2,
			replayCompatibleWith: [1],
			migrate(_from, raw) {
				migratedCalled = true;
				return { ...(raw as { readonly amount: number }), currency: "USD" };
			},
			async run(ctx, input) {
				const sig = await ctx.waitForSignal<string>(asStepKey("wait"), "go");
				return `${input.amount}:${input.currency}:${sig.status}`;
			},
		};
		e2.execution.registerHandler(v2);
		await e2.execution.resume();
		expect(await e2.execution.signal(runId, "go", asRequestId("sig-mig"), "ok")).toBe("delivered");
		expect(await e2.execution.waitForRun(runId)).toEqual({
			status: "completed",
			value: "42:USD:signaled",
		});
		expect(migratedCalled).toBe(true);
		await e2.close();

		expect(() =>
			defineSignal({
				name: "bad-sig",
				version: Number.MAX_SAFE_INTEGER + 1,
				validate: (v): v is string => typeof v === "string",
			}),
		).toThrow(TypeError);
		expect(() =>
			defineStateMachine({
				name: "bad-sm",
				version: 1,
				maxTransitions: Number.MAX_SAFE_INTEGER + 1,
				initial: () => ({ phase: "a" as const, state: {} }),
				phases: { a: async () => ({ kind: "done" as const, output: "ok" }) },
			}),
		).toThrow(RangeError);
	});

	it("rejects handler version downgrade without replayCompatibleWith even when migrate is defined, and honors explicit rollback compatibility", async () => {
		const backend = memoryBackend();
		const s1 = asStreamId("downgrade-guard-s1");
		const s2 = asStreamId("downgrade-guard-s2");
		await backend.events.createStream(s1);
		await backend.events.createStream(s2);

		const e1 = await createEngine(backend);
		const v2: RunHandler<{ readonly amount: number }, string> = {
			name: "downgrade-wf",
			version: 2,
			async run(ctx, input) {
				const sig = await ctx.waitForSignal<string>(asStepKey("wait"), "go");
				return `v2:${input.amount}:${sig.status}`;
			},
		};
		e1.execution.registerHandler(v2);

		const runBlocked = asRunId("run-downgrade-blocked");
		const runCompat = asRunId("run-downgrade-compat");
		for (const [idx, [streamId, runId]] of [[s1, runBlocked] as const, [s2, runCompat] as const].entries()) {
			await e1.execution.startRun({
				streamId,
				runId,
				requestId: asRequestId(`req-dg-${idx}`),
				handler: "downgrade-wf",
				input: { amount: idx + 1 },
				pinned: {},
				startSeq: 0,
			});
		}
		await e1.execution.resume();
		let r1 = await e1.execution.getRun(runBlocked);
		let r2 = await e1.execution.getRun(runCompat);
		for (let i = 0; i < 40 && (r1?.state !== "sleeping" || r2?.state !== "sleeping"); i++) {
			await new Promise((r) => setTimeout(r, 10));
			r1 = await e1.execution.getRun(runBlocked);
			r2 = await e1.execution.getRun(runCompat);
		}
		expect(r1?.state).toBe("sleeping");
		expect(r2?.state).toBe("sleeping");
		await e1.close();

		const e2 = await createEngine(backend);
		let migrateCalledOnDowngrade = false;
		const v1WithMigrate: RunHandler<{ readonly amount: number }, string> = {
			name: "downgrade-wf",
			version: 1,
			migrate(_from, raw) {
				migrateCalledOnDowngrade = true;
				return raw as { readonly amount: number };
			},
			async run(ctx, input) {
				const sig = await ctx.waitForSignal<string>(asStepKey("wait"), "go");
				return `v1:${input.amount}:${sig.status}`;
			},
		};
		e2.execution.registerHandler(v1WithMigrate);
		const graphBefore = await getRunGraph(e2, { streamId: s1 });
		expect(graphBefore.roots.find((n) => n.run.runId === runBlocked)?.blockedReason).toBe("version_mismatch");

		await e2.execution.resume();
		expect(await e2.execution.signal(runBlocked, "go", asRequestId("sig-dg-blocked"), "ok")).toBe("delivered");
		await expect(e2.execution.waitForRun(runBlocked)).rejects.toThrow(/version mismatch.*without replayCompatibleWith/);
		expect(migrateCalledOnDowngrade).toBe(false);
		const faultedRec = await e2.execution.getRun(runBlocked);
		expect(faultedRec?.state).toBe("faulted");
		expect(faultedRec?.fault?.code).toBe("replay_divergence");
		await e2.close();

		const e3 = await createEngine(backend);
		let migrateCalledOnCompatRollback = false;
		const v1Compat: RunHandler<{ readonly amount: number }, string> = {
			name: "downgrade-wf",
			version: 1,
			replayCompatibleWith: [2],
			migrate(_from, raw) {
				migrateCalledOnCompatRollback = true;
				return raw as { readonly amount: number };
			},
			async run(ctx, input) {
				const sig = await ctx.waitForSignal<string>(asStepKey("wait"), "go");
				return `v1compat:${input.amount}:${sig.status}`;
			},
		};
		e3.execution.registerHandler(v1Compat);
		const graphCompat = await getRunGraph(e3, { streamId: s2 });
		expect(graphCompat.roots.find((n) => n.run.runId === runCompat)?.blockedReason).toBeUndefined();

		await e3.execution.resume();
		expect(await e3.execution.signal(runCompat, "go", asRequestId("sig-dg-compat"), "ok")).toBe("delivered");
		expect(await e3.execution.waitForRun(runCompat)).toEqual({
			status: "completed",
			value: "v1compat:2:signaled",
		});
		expect(migrateCalledOnCompatRollback).toBe(false);
		await e3.close();
	});

	it("clears active step timeout timers on abortForCrashTest", async () => {
		const backend = memoryBackend();
		const s = asStreamId("crash-step-timer-s");
		await backend.events.createStream(s);

		const e = await createEngine(backend);
		let stepEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			stepEntered = resolve;
		});
		let timedOutAfterCrash = false;

		e.execution.registerHandler({
			name: "timer-wf",
			version: 1,
			async run(ctx) {
				await ctx.step(
					asStepKey("slow-timed-step"),
					"safe",
					async (signal) => {
						signal.addEventListener(
							"abort",
							() => {
								timedOutAfterCrash = true;
							},
							{ once: true },
						);
						stepEntered();
						return await new Promise<string>(() => {});
					},
					{ kind: "custom", timeoutMs: 40 },
				);
				return "done";
			},
		});

		const runId = asRunId("run-crash-step-timer");
		await e.execution.startRun({
			streamId: s,
			runId,
			requestId: asRequestId("req-crash-step-timer"),
			handler: "timer-wf",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await e.execution.resume();
		await entered;

		e.abortForCrashTest();
		await new Promise((r) => setTimeout(r, 90));
		expect(timedOutAfterCrash).toBe(false);
	});

	it("preserves allowWhenCancelled step timeout during graceful close", async () => {
		const backend = memoryBackend();
		const s = asStreamId("close-comp-timer-s");
		await backend.events.createStream(s);

		const e = await createEngine(backend);
		let compEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			compEntered = resolve;
		});
		let compTimedOut = false;

		e.execution.registerHandler({
			name: "comp-timer-wf",
			version: 1,
			async run(ctx) {
				await ctx.step(
					asStepKey("comp-step"),
					"safe",
					async (signal) => {
						compEntered();
						await new Promise<void>((resolve) => {
							signal.addEventListener(
								"abort",
								() => {
									compTimedOut = signal.reason === "timeout";
									resolve();
								},
								{ once: true },
							);
						});
						return "comp-done";
					},
					{ kind: "custom", allowWhenCancelled: true, timeoutMs: 35 },
				);
				return "done";
			},
		});

		const runId = asRunId("run-close-comp-timer");
		await e.execution.startRun({
			streamId: s,
			runId,
			requestId: asRequestId("req-close-comp-timer"),
			handler: "comp-timer-wf",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await e.execution.resume();
		await entered;

		await e.close();
		expect(compTimedOut).toBe(true);
	});
});
