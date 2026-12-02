import "fake-indexeddb/auto";
import { describe, expect, it } from "vitest";
import { fauxAssistantMessage } from "@evu/ai";
import {
	MemoryJournalBackend,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	createBroadcastStreamSink,
	createDirectEngine,
	memoryEngine,
	memoryStore,
	type EvuEngine,
} from "@evu/engine";
import { NodeExecutionEnv } from "@evu/env/node";
import type { TelemetryContext } from "@evu/telemetry";
import {
	CommittedEventBus,
	ConversationTranscript,
	ExtensionRegistry,
	LIVE_PARTIAL_SNAPSHOT_KIND,
	buildConversationView,
	createEvu,
	createBrowserAgent,
	createCodingAgent,
	createServerAgent,
	createUserEvent,
	createWorkflowApp,
	defineExtension,
	subscribeToConversation,
} from "../src/index.ts";
import { parseEnvBoolean, resolveStorageEngine } from "../src/resolve-engine.ts";
import { useTempDir, setupModels, makeFakePgPoolClass, makeFakePostgresPool } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("@evu/agent CommittedEventBus, views, storage resolver, and presets", () => {
	it("handles CommittedEventBus double-unsubscribe, subscribe gap-fill & error, and transcript concurrency", async () => {
		const bus = new CommittedEventBus();
		const s = asStreamId("v-s");
		const got: number[] = [];
		const u1 = bus.subscribe(s, (e) => got.push(e.seq));
		bus.subscribe(s, () => {
			throw new Error("bad subscriber");
		});
		u1();
		const u2 = bus.subscribe(s, (e) => got.push(e.seq));
		// Calling u1() a second time must NOT delete the set owned by u2
		u1();
		bus.publish(s, [{ streamId: s, seq: 1, type: "x", schemaVersion: 1, payload: 1, committedAt: 1 }]);
		expect(got).toEqual([1]);
		u2();
		bus.publish(s, [{ streamId: s, seq: 2, type: "x", schemaVersion: 1, payload: 2, committedAt: 2 }]);
		expect(got).toEqual([1]);

		const store = memoryStore();
		const engine = createDirectEngine(store);
		await store.createStream(s);
		await store.append(s, [
			createUserEvent("1", 1),
			createUserEvent("2", 2),
			createUserEvent("3", 3),
			createUserEvent("4", 4),
		]);
		const view = await buildConversationView(engine, s, {});
		expect(view.atSeq).toBe(4);
		expect((await buildConversationView(engine, asStreamId("missing"), {})).atSeq).toBe(0);

		const sink = createBroadcastStreamSink();
		const delivered: number[] = [];
		const sub = subscribeToConversation(engine, s, sink, bus, {
			afterSeq: 1,
			onEvent: (ev) => delivered.push(ev.seq),
		});
		// Buffer event before hydration finishes
		bus.publish(s, [{ streamId: s, seq: 2, type: "x", schemaVersion: 1, payload: {}, committedAt: 2 }]);
		await new Promise((r) => setTimeout(r, 20));
		expect(delivered).toEqual([2, 3, 4]);

		// Append seq 5 & 6, publish only seq 6 to trigger gap-fill of seq 5!
		await store.append(s, [createUserEvent("5", 5), createUserEvent("6", 6)]);
		const recs = await store.read(s, { afterSeq: 4, direction: "asc" });
		bus.publish(s, [recs[1]!]);
		await new Promise((r) => setTimeout(r, 20));
		expect(delivered).toEqual([2, 3, 4, 5, 6]);
		// Publish in-order seq 7 and duplicate seq 6
		await store.append(s, [createUserEvent("7", 7)]);
		const r7 = await store.read(s, { afterSeq: 6, direction: "asc" });
		bus.publish(s, [recs[1]!, r7[0]!]);
		await new Promise((r) => setTimeout(r, 20));
		expect(delivered).toEqual([2, 3, 4, 5, 6, 7]);
		sub.unsubscribe();

		// Error reporting in subscribeToConversation hydration and gap-fill
		const errors: unknown[] = [];
		const failingEngine = {
			...engine,
			events: {
				...engine.events,
				read: async () => {
					throw new Error("read_boom");
				},
			},
		} as EvuEngine;
		const failSub = subscribeToConversation(failingEngine, s, sink, bus, {
			onEvent: () => {},
			onError: (e) => errors.push(e),
		});
		await new Promise((r) => setTimeout(r, 20));
		expect(errors).toHaveLength(1);
		failSub.unsubscribe();

		// Gap-fill error reporting after successful hydration
		let readCount = 0;
		const gapFailEngine = {
			...engine,
			events: {
				...engine.events,
				read: async () => {
					readCount++;
					if (readCount === 1) return [];
					throw new Error("gap_boom");
				},
			},
		} as EvuEngine;
		const gapErrors: unknown[] = [];
		const gapSub = subscribeToConversation(gapFailEngine, s, sink, bus, {
			onEvent: () => {},
			onError: (e) => gapErrors.push(e),
		});
		await new Promise((r) => setTimeout(r, 20));
		bus.publish(s, [{ streamId: s, seq: 5, type: "x", schemaVersion: 1, payload: {}, committedAt: 5 }]);
		await new Promise((r) => setTimeout(r, 20));
		expect(gapErrors).toHaveLength(1);
		gapSub.unsubscribe();

		// Transcript loadLatest, loadOlder, loadNewer, gapFill, empty loadOlder, concurrent calls
		const t = new ConversationTranscript(engine, s, { pageSize: 2 });
		expect(await t.loadOlder()).toEqual([]);
		expect(t.hasOlder).toBe(false);
		expect(t.hasNewer).toBe(false);
		expect(t.entries).toEqual([]);
		await t.loadLatest();
		const [o1, o2] = await Promise.all([t.loadOlder(), t.loadOlder()]);
		expect(o1.length).toBe(2);
		expect(o2.length).toBe(2);
		await t.gapFill(1, 7);
		expect(t.entries.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
		await store.append(s, [createUserEvent("8", 8), createUserEvent("9", 9), createUserEvent("10", 10)]);
		const newer = await t.loadNewer();
		expect(newer.map((e) => e.seq)).toEqual([8, 9]);
		expect(t.hasNewer).toBe(true);
		await engine.close?.();
	});

	it("resolves all storage targets including Postgres pool, EventStore, JournalBackend, env vars, and postgres URL error", async () => {
		expect(parseEnvBoolean(undefined, true)).toBe(true);
		expect(parseEnvBoolean("YES", false)).toBe(true);
		expect(parseEnvBoolean("false", true)).toBe(false);
		expect(parseEnvBoolean("0", true)).toBe(false);
		expect(parseEnvBoolean("maybe", true)).toBe(true);

		const store = memoryStore();
		await expect(resolveStorageEngine({ storage: store, durable: true })).rejects.toThrow("bare EventStore");
		const rStore = await resolveStorageEngine({ storage: store, durable: false });
		expect(rStore.durable).toBe(false);
		const rExtDirect = await resolveStorageEngine({ engine: rStore.engine });
		expect(rExtDirect.durable).toBe(false);
		expect(rExtDirect.externalEngine).toBe(true);
		await rExtDirect.close();
		await rStore.close();

		const backend = new MemoryJournalBackend();
		const rBackDur = await resolveStorageEngine({ storage: backend, durable: true });
		expect(rBackDur.durable).toBe(true);
		await rBackDur.close();
		const rBackDir = await resolveStorageEngine({ storage: backend, durable: false });
		expect(rBackDir.durable).toBe(false);
		await rBackDir.close();

		// Postgres pool durable and non-durable
		const pg1 = makeFakePostgresPool();
		const rPgDur = await resolveStorageEngine({ pool: pg1.pool, durable: true, now: () => 100 });
		expect(rPgDur.durable).toBe(true);
		await rPgDur.close();
		await pg1.close();

		const pg2 = makeFakePostgresPool();
		const rPgDir = await resolveStorageEngine({ pool: pg2.pool, durable: false });
		expect(rPgDir.durable).toBe(false);
		await rPgDir.close();
		await pg2.close();

		// postgres:// without installed pg package throws clear message
		await expect(resolveStorageEngine({ storage: "postgres://localhost/db", durable: true })).rejects.toThrow(
			'requires the "pg" package',
		);

		// EVU_DURABLE env var
		process.env.EVU_DURABLE = "true";
		const rEnv = await resolveStorageEngine({});
		expect(rEnv.durable).toBe(true);
		await rEnv.close();
	});

	it("supports declarative presets, concurrent configure, register/unregister, abort fallback, createServerAgent(pool), and workflow options", async () => {
		const dir = await makeTempDir("evu-preset-deep-");
		const { models, faux, modelRef } = setupModels();
		faux.setResponses([
			fauxAssistantMessage("preset reply"),
			fauxAssistantMessage("server pg reply"),
			fauxAssistantMessage("continued"),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: false,
			presets: ["subagents", "toolSearch", "fitImages", "codemode"],
			stream: { emit() {} },
		});
		try {
			expect(evu.registry.reader().getTool("subagent")).toBeDefined();
			expect(evu.registry.reader().getTool("tool_search")).toBeDefined();
			expect(evu.registry.reader().getTool("codemode")).toBeDefined();

			const conv = await evu.createConversation({ metadata: { owner: "u1" } });
			// Concurrent configure calls serialize without lost updates
			await Promise.all([
				evu.configure(conv, { systemPrompt: "sys-1" }),
				evu.configure(conv, { thinkingLevel: "low" }),
			]);
			const cfg = await evu.getConfig(conv);
			expect(cfg.systemPrompt).toBe("sys-1");
			expect(cfg.thinkingLevel).toBe("low");

			// Register / unregister extension with custom handler
			evu.registerExtension(
				defineExtension({
					name: "custom-h",
					handlers: [
						{
							name: "custom.job",
							version: 1,
							async run() {
								return "done";
							},
						},
					],
				}),
			);
			expect(evu.unregisterExtension("custom-h")).toBe(true);

			// compact on missing conversation throws
			await expect(evu.compact(asStreamId("no-such-conv"))).rejects.toThrow("does not exist");

			const res = await evu.prompt(conv, "hello presets");
			expect(res.text).toBe("preset reply");
			expect(await evu.wake()).toMatchObject({ active: 0 });
		} finally {
			await evu.close();
		}

		// createServerAgent with Postgres pool + continue + abort fallback when cancelStream absent
		const pg = makeFakePostgresPool();
		const server = await createServerAgent({ pool: pg.pool, models, model: modelRef });
		try {
			const c = await server.createConversation();
			expect((await server.prompt(c, "pg hello")).text).toBe("server pg reply");
			// Abort with cancelStream present
			await server.abort(c);
		} finally {
			await server.close();
			await pg.close();
		}

		// External engine without cancelStream exercises fallback abort loop and non-closing
		const extEngine = await memoryEngine();
		let closed = false;
		const wrappedEngine: EvuEngine = {
			...extEngine,
			execution: {
				...extEngine.execution,
				cancelStream: undefined,
			},
			async close() {
				closed = true;
			},
		};
		const evuExt = await createEvu({ engine: wrappedEngine, models, model: modelRef });
		const ec = await evuExt.createConversation();
		// Append a user event so continue() succeeds on external engine
		await wrappedEngine.events.append(ec, [createUserEvent("please continue", 1)]);
		const cont = await evuExt.continue(ec);
		await cont.wait();
		// Start a parked custom run to exercise abort fallback
		wrappedEngine.execution.registerHandler({
			name: "hang",
			version: 1,
			async run(ctx) {
				await ctx.waitForSignal(asStepKey("w"), "go");
				return true;
			},
		});
		const h = await wrappedEngine.execution.startRun({
			streamId: ec,
			runId: asRunId("hang-1"),
			requestId: "req-h1" as never,
			handler: "hang",
			input: {},
			pinned: {},
			startSeq: 0,
		});
		await new Promise((r) => setTimeout(r, 20));
		await evuExt.abort(ec);
		expect((await wrappedEngine.execution.waitForRun(h.runId)).status).toBe("cancelled");
		await evuExt.close();
		expect(closed).toBe(false);
		await extEngine.close();

		// createCodingAgent default cwd storage + createBrowserAgent({ db })
		const codingDefault = await createCodingAgent({ cwd: dir, models, model: modelRef });
		await codingDefault.close();
		const browserDefault = await createBrowserAgent({ db: `b-${Date.now()}`, models, model: modelRef });
		await browserDefault.close();

		// createWorkflowApp with durable: false, requestId dedup, registerHandler, inspect/resume/wake/cancel
		const wf = await createWorkflowApp({ durable: false });
		try {
			expect(wf.durable).toBe(false);
			wf.registerHandler({
				name: "wf.wait",
				version: 1,
				async run(ctx) {
					const s = await ctx.waitForSignal(asStepKey("s"), "ok");
					return s.status === "signaled" ? s.value : null;
				},
			});
			const run1 = await wf.start("wf.wait", { a: 1 }, { requestId: "wf-dedup-1" });
			const run1Dup = await wf.start("wf.wait", { a: 1 }, { requestId: "wf-dedup-1" });
			expect(run1Dup.streamId).toBe(run1.streamId);
			expect(run1Dup.deduplicated).toBe(true);
			expect((await wf.inspect()).length).toBeGreaterThanOrEqual(1);
			await wf.resume();
			await wf.wake();
			await run1.cancel("run_cancelled");
			expect((await run1.join()).status).toBe("cancelled");
		} finally {
			await wf.close();
		}
	});

	it("covers registry defaults, workflow race recovery, storage postgres URL loader & middleware/telemetry, views, and presets defaults", async () => {
		// registry.ts default constructor & equal priority sort
		const reg = new ExtensionRegistry();
		reg.register(
			defineExtension({
				name: "p",
				sections: [
					{ key: "x", render: () => "x" },
					{ key: "y", render: () => "y" },
				],
			}),
		);
		expect(reg.reader().sections.map((s) => s.key)).toEqual(["x", "y"]);

		// workflow.ts default options + createStream race + missing stream fallback
		const wfDef = await createWorkflowApp();
		await wfDef.close();
		const wfEng = await memoryEngine();
		let raced = false;
		const raceEngine: EvuEngine = {
			...wfEng,
			events: {
				...wfEng.events,
				getStream: async (id) => {
					if (!raced) return undefined;
					return wfEng.events.getStream(id);
				},
				createStream: async (id) => {
					if (!raced) {
						raced = true;
						await wfEng.events.createStream(id);
						throw new Error("already exists race");
					}
					return wfEng.events.createStream(id);
				},
			},
		};
		const wfRace = await createWorkflowApp({ engine: raceEngine, durable: false });
		wfRace.registerHandler({
			name: "ok",
			version: 1,
			async run() {
				return 1;
			},
		});
		const started = await wfRace.start("ok", {});
		expect((await started.join()).status).toBe("completed");
		await wfRace.close();
		await wfEng.close();

		// storage.ts postgres URL with fake Pool loader (with & without now), indexeddb:// empty name, middleware & telemetry
		const FakePool = makeFakePgPoolClass();
		const rPgUrl = await resolveStorageEngine({
			storage: "postgres://user:pass@localhost/db",
			durable: true,
			now: () => 123,
			middleware: [{}],
			telemetry: {} as TelemetryContext,
			loadPostgresModule: async () => ({ Pool: FakePool }),
		});
		await rPgUrl.close();
		const rPgUrlDirect = await resolveStorageEngine({
			storage: "postgresql://localhost/db",
			durable: false,
			middleware: [{}],
			loadPostgresModule: async () => ({ Pool: FakePool }),
		});
		await rPgUrlDirect.close();
		const rIdbEmpty = await resolveStorageEngine({ storage: "indexeddb://", durable: false });
		await rIdbEmpty.close();

		// views.ts: livePartial present, subscribe without onEvent, closed mid-hydration & gap-fill & onStreamEvent, transcript defaults & error queue
		const store = memoryStore();
		const eng = createDirectEngine(store);
		const s = asStreamId("v-edge");
		await store.createStream(s);
		await store.putSnapshot(s, LIVE_PARTIAL_SNAPSHOT_KIND, 0, {
			active: true,
			message: fauxAssistantMessage("live") as never,
		});
		const vLive = await buildConversationView(eng, s, {});
		expect(vLive.livePartial).toBeDefined();

		const bus = new CommittedEventBus();
		const sink = createBroadcastStreamSink();
		let streamCalls = 0;
		// Unsubscribe immediately before hydration resolves
		const subImmediate = subscribeToConversation(eng, s, sink, bus, {
			onStreamEvent: () => {
				streamCalls++;
			},
		});
		subImmediate.unsubscribe();
		sink.emit(s, { type: "turn_done" });
		expect(streamCalls).toBe(0);

		// Closed mid-gap-fill + no onEvent
		let releaseGap!: () => void;
		let readNum = 0;
		const slowReadEng = {
			...eng,
			events: {
				...eng.events,
				read: async () => {
					readNum++;
					if (readNum === 1) return [];
					await new Promise<void>((r) => {
						releaseGap = r;
					});
					return [{ streamId: s, seq: 1, type: "x", schemaVersion: 1, payload: {}, committedAt: 1 }];
				},
			},
		} as EvuEngine;
		const subGap = subscribeToConversation(slowReadEng, s, sink, bus, { onEvent: () => {} });
		await new Promise((r) => setTimeout(r, 15));
		bus.publish(s, [{ streamId: s, seq: 3, type: "x", schemaVersion: 1, payload: {}, committedAt: 3 }]);
		await new Promise((r) => setTimeout(r, 15));
		subGap.unsubscribe();
		releaseGap();
		await new Promise((r) => setTimeout(r, 15));

		// Subscription without onEvent ignores published events cleanly
		const subNoEvent = subscribeToConversation(eng, s, sink, bus, {});
		await new Promise((r) => setTimeout(r, 15));
		bus.publish(s, [{ streamId: s, seq: 1, type: "x", schemaVersion: 1, payload: {}, committedAt: 1 }]);
		subNoEvent.unsubscribe();

		// ConversationTranscript default options, loadNewer on empty, and failing read recovery
		const tr = new ConversationTranscript(eng, s);
		expect(await tr.loadNewer()).toEqual([]);
		const badTr = new ConversationTranscript(
			{
				...eng,
				events: {
					...eng.events,
					read: async () => {
						throw new Error("read_fail");
					},
				},
			} as EvuEngine,
			s,
		);
		await expect(badTr.loadLatest()).rejects.toThrow("read_fail");
		await eng.close?.();

		// presets.ts: default args on createEvu, createCodingAgent (with explicit env), createBrowserAgent, createServerAgent
		const a0 = await createEvu();
		await a0.close();
		const c0 = await createCodingAgent({ env: new NodeExecutionEnv({ cwd: process.cwd() }), storage: ":memory:" });
		await c0.close();
		const b0 = await createBrowserAgent();
		await b0.close();
		const s0 = await createServerAgent();
		await s0.close();

		// presets.ts: configure failure recovery, fork metadata, prompt with no assistant text, abort fallback with background run
		const extEng = await memoryEngine();
		const noCancelStream: EvuEngine = {
			...extEng,
			execution: { ...extEng.execution, cancelStream: undefined },
		};
		const { models, faux, modelRef } = setupModels();
		faux.setResponses([fauxAssistantMessage("")]);
		const evu = await createEvu({ engine: noCancelStream, models, model: modelRef });
		await expect(evu.configure(asStreamId("missing-cfg"), { systemPrompt: "x" })).rejects.toThrow("does not exist");
		const conv = await evu.createConversation();
		await evu.forkConversation(conv, 0, { metadata: { branch: "b1" } });
		// Prompt where model returns no assistant text -> text is ""
		const pr = await evu.prompt(conv, "empty");
		expect(pr.text).toBe("");
		// Prompt where stream has no assistant at all (write kind)
		const convNoAsst = await evu.createConversation();
		const prWrite = await evu.prompt(convNoAsst, "note", { kind: "write" });
		expect(prWrite.text).toBe("");
		// Background run skipped by abort() unless { background: true }
		noCancelStream.execution.registerHandler({
			name: "bg.hang",
			version: 1,
			async run(ctx) {
				await ctx.waitForSignal(asStepKey("w"), "never");
				return true;
			},
		});
		const bgRun = await noCancelStream.execution.startRun({
			streamId: conv,
			runId: asRunId("bg-hang"),
			requestId: asRequestId("bg-hang"),
			handler: "bg.hang",
			input: {},
			pinned: {},
			startSeq: 0,
			isBackground: true,
		});
		await new Promise((r) => setTimeout(r, 20));
		await evu.abort(conv);
		expect((await noCancelStream.execution.getRun(bgRun.runId))?.state).not.toBe("terminal");
		await evu.abort(conv, "conversation_aborted", { background: true });
		expect((await noCancelStream.execution.waitForRun(bgRun.runId)).status).toBe("cancelled");
		// continue() on missing stream covers stream===undefined branch before throwing
		await expect(evu.continue(asStreamId("no-stream-c"))).rejects.toThrow("does not exist");
		await evu.close();
		await extEng.close();
	});
});
