import {
	createAssistantMessageEventStream,
	createModels,
	fauxAssistantMessage,
	fauxProvider,
	fauxToolCall,
	Type,
	type AssistantMessage,
} from "@evu/ai";
import { asStreamId, memoryStore, type EventStore, type StreamEvent } from "@evu/engine";
import { InMemoryTelemetryContext, NOOP_TELEMETRY_CONTEXT } from "@evu/telemetry";
import { describe, expect, it } from "vitest";
import {
	AGENT_TELEMETRY_SCHEMA,
	addUsageTotals,
	clearContextCache,
	configureContextCache,
	createAgentTelemetryMetrics,
	createEvu,
	createCompactionEvent,
	createUserEvent,
	defineExtension,
	defineTool,
	emptyUsageTotals,
	LIVE_PARTIAL_SNAPSHOT_KIND,
	mergeRawUsage,
	readAllUsageTotals,
	readLiveProgress,
	readModelContext,
	readUsageTotals,
	recordAgentSpanEvent,
	section,
	sumUsageTotals,
	USAGE_SNAPSHOT_KIND,
	type LiveProgress,
} from "../src/index.ts";

function makeUsage(
	input: number,
	output: number,
	extra?: { cacheWrite1h?: number; reasoning?: number; imageOutput?: number },
) {
	return {
		input,
		output,
		cacheRead: 0,
		cacheWrite: 0,
		...extra,
		totalTokens: input + output,
		cost: {
			input: input * 0.001,
			output: output * 0.002,
			cacheRead: 0,
			cacheWrite: 0,
			total: input * 0.001 + output * 0.002,
		},
	};
}

function setupModels(options: Parameters<typeof fauxProvider>[0] = {}) {
	const models = createModels();
	const faux = fauxProvider({
		provider: "faux",
		models: [{ id: "faux-1", contextWindow: 4000, maxTokens: 1000, input: ["text", "image"] }],
		...options,
	});
	models.setProvider(faux.provider);
	return { models, faux, modelRef: { provider: "faux", modelId: "faux-1" } };
}

describe("@evu/agent Phase 3: telemetry, streaming toolcall deltas, aborted partials, usage breakdown, context cache, views & transcript", () => {
	it("propagates telemetry trace context across submit, run, turn, model, tool (nested & parked), and compaction", async () => {
		expect(AGENT_TELEMETRY_SCHEMA.version).toBe(1);
		expect(createAgentTelemetryMetrics(undefined)).toBeUndefined();
		expect(
			createAgentTelemetryMetrics({
				startSpan: async (_o, cb) =>
					cb({ ...NOOP_TELEMETRY_CONTEXT, addEvent() {}, addLink() {}, setAttributes() {}, setStatus() {} }),
			}),
		).toBeUndefined();
		recordAgentSpanEvent(undefined, "noop");
		recordAgentSpanEvent(NOOP_TELEMETRY_CONTEXT, "noop");

		const telemetry = new InMemoryTelemetryContext();
		const { models, faux, modelRef } = setupModels();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("outer_tool", { x: 1 })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Final answer"),
			fauxAssistantMessage("Compacted summary"),
			fauxAssistantMessage("Continued answer"),
		]);

		let innerTelSeen = false;
		let outerTelSeen = false;
		const ext = defineExtension({
			name: "tel-ext",
			sections: [
				section({
					key: "broken",
					render() {
						throw new Error("section boom");
					},
				}),
			],
			tools: [
				defineTool({
					name: "inner_tool",
					description: "nested tool",
					parameters: Type.Object({}),
					callers: ["tool"],
					async execute(_args, api) {
						innerTelSeen = api.telemetry !== undefined && api.telemetry !== telemetry;
						api.emitOutput("stdout", "inner-out");
						return {
							output: [{ type: "text", text: "inner-ok" }],
							usage: makeUsage(3, 2, { reasoning: 5, cacheWrite1h: 2, imageOutput: 1 }),
						};
					},
				}),
				defineTool({
					name: "outer_tool",
					description: "outer tool calling inner and parking once",
					parameters: Type.Object({ x: Type.Number() }),
					async execute(_args, api, call) {
						outerTelSeen = api.telemetry !== undefined && api.telemetry !== telemetry;
						if (call.resumeCount === 0) {
							return { park: { kind: "sleep", until: (api.now?.() ?? Date.now()) + 15, checkpoint: { p: 1 } } };
						}
						expect(api.outputWindow).toBeDefined();
						api.emitOutput("stdout", "chunk-1");
						expect(api.retainedOutput().text).toContain("chunk-1");
						api.emitOutput("stdout", "chunk-2", { bytes: 5, newlines: 1, endsWithNewline: true });
						expect(api.retainedOutput().text).toBe("chunk-2");
						expect(api.retainedOutput().droppedBytes).toBeGreaterThanOrEqual(5);
						api.emitDetails({ progress: 50 });
						api.diagnostic({ severity: "info", code: "live_note", message: "from api.diagnostic" });
						await api.executeTool("inner_tool", {});
						return { output: [{ type: "text", text: "outer-ok" }] };
					},
				}),
			],
		});

		const reports: unknown[] = [];
		const liveUpdates: LiveProgress[] = [];
		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			telemetry,
			onReport: (r) => reports.push(r),
			extensions: [ext],
		});
		const streamId = await evu.createConversation({
			config: { compaction: { keepRecentTokens: 1 } },
		});
		const sub = evu.subscribe(streamId, {
			onLiveUpdate: (p) => liveUpdates.push(p),
		});

		const res = await evu.prompt(streamId, "Run outer tool");
		expect(res.text).toBe("Final answer");
		expect(outerTelSeen).toBe(true);
		expect(innerTelSeen).toBe(true);
		expect(reports.length).toBeGreaterThan(0);
		expect(liveUpdates.some((u) => (u.tools?.length ?? 0) > 0)).toBe(true);

		// Verify auto-merged api.diagnostic and nested tool usage rollup + byModel / byTool breakdown!
		const toolEvent = res.view.events.find((e) => e.type === "ark.tool_result");
		expect(JSON.stringify(toolEvent?.payload)).toContain("live_note");
		expect(res.view.usage.byModel?.["faux/faux-1"]?.requests).toBe(2);
		expect(res.view.usage.byTool?.outer_tool?.input).toBe(3);
		expect(res.view.usage.reasoning).toBe(5);
		expect(res.view.usage.cacheWrite1h).toBe(2);
		expect(res.view.usage.imageOutput).toBe(1);

		// Run compaction with telemetry
		const compactHandle = await evu.compact(streamId);
		const compactOutcome = await compactHandle.join();
		expect(compactOutcome.status).toBe("completed");

		// Write a user entry and call continue() with telemetry
		await evu.events.append(streamId, [createUserEvent("Continue please", Date.now())]);
		const cont = await evu.continue(streamId);
		await cont.wait();

		// Session-level usage across conversations
		const s2 = await evu.createConversation({ id: "other:conv" });
		const allUsage = await evu.usage();
		expect(allUsage.total.requests).toBeGreaterThanOrEqual(4);
		expect(allUsage.byConversation[streamId]!.requests).toBeGreaterThanOrEqual(4);
		expect(allUsage.byConversation[s2]!.requests).toBe(0);
		const filteredUsage = await evu.usage({ prefix: "other:" });
		expect(Object.keys(filteredUsage.byConversation)).toEqual(["other:conv"]);

		sub.unsubscribe();
		await evu.close();

		const spans = telemetry.getSpans();
		const names = spans.map((s) => s.name);
		expect(names).toContain("evu.agent.submit");
		expect(names).toContain("evu.agent.run");
		expect(names).toContain("evu.agent.turn");
		expect(names).toContain("evu.agent.model");
		expect(names).toContain("evu.agent.tool");
		expect(names).toContain("evu.agent.compaction");
		// Verify tool.name & tool.call_id attributes on tool spans
		const toolSpans = spans.filter((s) => s.name === "evu.agent.tool");
		expect(toolSpans.some((s) => s.attributes["tool.name"] === "outer_tool")).toBe(true);
		expect(toolSpans.some((s) => s.attributes["tool.name"] === "inner_tool")).toBe(true);
		// Verify trace continuity from submit -> run
		const submitSpan = spans.find((s) => s.name === "evu.agent.submit")!;
		const runSpan = spans.find((s) => s.name === "evu.agent.run")!;
		expect(runSpan.parentContext).toBeTruthy();
		expect(runSpan.context.traceparent?.split("-")[1]).toBe(submitSpan.context.traceparent?.split("-")[1]);
		// Verify span events & metrics
		expect(runSpan.events.some((e) => e.name === "submission")).toBe(true);
		expect(runSpan.events.some((e) => e.name === "report")).toBe(true);
		expect(
			spans.some((s) => s.events.some((e) => e.name === "checkpoint" && e.attributes["tool.name"] === "outer_tool")),
		).toBe(true);
		const metrics = telemetry.getMetrics();
		expect(metrics.some((m) => m.name === "evu.agent.runs.active")).toBe(true);
		expect(metrics.some((m) => m.name === "evu.agent.phase.duration" && m.attributes["evu.phase"] === "turn")).toBe(
			true,
		);
		expect(metrics.some((m) => m.name === "evu.agent.phase.duration" && m.attributes["evu.phase"] === "model")).toBe(
			true,
		);
		expect(metrics.some((m) => m.name === "evu.agent.phase.duration" && m.attributes["evu.phase"] === "tool")).toBe(
			true,
		);
		expect(
			metrics.some((m) => m.name === "evu.agent.phase.duration" && m.attributes["evu.phase"] === "compaction"),
		).toBe(true);
		expect(metrics.some((m) => m.name === "evu.agent.reports")).toBe(true);
	});

	it("streams incremental toolcall_delta JSON paths and commits aborted partials without polluting model context", async () => {
		const { models, modelRef } = setupModels();
		let callCount = 0;
		const origStreamSimple = models.streamSimple.bind(models);
		models.streamSimple = ((model, _context, options) => {
			if (model.provider !== "faux") return origStreamSimple(model, _context, options);
			callCount++;
			const stream = createAssistantMessageEventStream();
			if (callCount === 1) {
				const partial1: AssistantMessage = {
					role: "assistant",
					content: [
						{ type: "toolCall", id: "tc1", name: "echo", arguments: {} },
						{ type: "toolCall", id: "tc2", name: "echo", arguments: {} },
					],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: makeUsage(5, 2),
					stopReason: "toolUse",
					timestamp: Date.now(),
				};
				queueMicrotask(() => {
					stream.push({ type: "toolcall_start", contentIndex: 0, partial: partial1 });
					stream.push({ type: "toolcall_delta", contentIndex: 0, delta: "{", partial: partial1 });
					stream.push({ type: "toolcall_delta", contentIndex: 0, delta: '"te', partial: partial1 });
					stream.push({ type: "toolcall_delta", contentIndex: 0, delta: 'xt":"hel', partial: partial1 });
					stream.push({ type: "toolcall_delta", contentIndex: 0, delta: 'lo"}', partial: partial1 });
					stream.push({
						type: "toolcall_end",
						contentIndex: 0,
						toolCall: { type: "toolCall", id: "tc1", name: "echo", arguments: { text: "hello" } },
						partial: partial1,
					});
					stream.push({ type: "toolcall_delta", contentIndex: 1, delta: '{"text":"two"}', partial: partial1 });
					stream.push({ type: "toolcall_start", contentIndex: 2, partial: partial1 });
					stream.push({ type: "toolcall_delta", contentIndex: 3, delta: " ", partial: partial1 });
					stream.push({ type: "toolcall_delta", contentIndex: 3, delta: "{}", partial: partial1 });
					const finalMsg: AssistantMessage = {
						...partial1,
						content: [
							{ type: "toolCall", id: "tc1", name: "echo", arguments: { text: "hello" } },
							{ type: "toolCall", id: "tc2", name: "echo", arguments: { text: "two" } },
						],
					};
					stream.push({ type: "done", reason: "toolUse", message: finalMsg });
					stream.end(finalMsg);
				});
				return stream;
			}
			if (callCount === 2) {
				const finalMsg = { ...fauxAssistantMessage("All echoed"), usage: makeUsage(4, 2) };
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: finalMsg });
					stream.end(finalMsg);
				});
				return stream;
			}
			if (callCount === 3) {
				// Emit partial text + usage, then reject on abort so ctx.step cancels mid-stream (triggers commitAbortedPartial!)
				const partialAbort: AssistantMessage = {
					role: "assistant",
					content: [{ type: "text", text: "Halfway answer..." }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: makeUsage(12, 6),
					stopReason: "stop",
					timestamp: Date.now(),
				};
				const fakeStream = {
					async *[Symbol.asyncIterator]() {
						yield { type: "text_delta" as const, contentIndex: 0, delta: "Halfway answer...", partial: partialAbort };
						await new Promise<void>((_, reject) => {
							options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
						});
					},
					result: () => Promise.reject(new Error("aborted")),
				};
				return fakeStream as unknown as ReturnType<typeof models.streamSimple>;
			}
			if (callCount === 4) {
				const seenAbortInCtx = _context.messages.some((m) => m.role === "assistant" && m.stopReason === "aborted");
				const okMsg = { ...fauxAssistantMessage(seenAbortInCtx ? "POLLUTED" : "CLEAN"), usage: makeUsage(3, 1) };
				queueMicrotask(() => {
					stream.push({ type: "done", reason: "stop", message: okMsg });
					stream.end(okMsg);
				});
				return stream;
			}
			// callCount 5: empty partial (no content, 0 tokens) aborted -> skipped by commitAbortedPartial
			// callCount 6: content-only partial (0 tokens) with thinkingLevel="off" -> commits without usage snapshot update
			const partialZero: AssistantMessage = {
				role: "assistant",
				content: callCount === 5 ? [] : [{ type: "text", text: "zero-usage-partial" }],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: makeUsage(0, 0),
				stopReason: "stop",
				timestamp: Date.now(),
			};
			const fakeAbortStream = {
				async *[Symbol.asyncIterator]() {
					yield { type: "start" as const, partial: partialZero };
					await new Promise<void>((_, reject) => {
						options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
					});
				},
				result: () => Promise.reject(new Error("aborted")),
			};
			return fakeAbortStream as unknown as ReturnType<typeof models.streamSimple>;
		}) as typeof models.streamSimple;

		const toolDeltas: Extract<StreamEvent, { type: "toolcall_delta" }>[] = [];
		const evu = await createEvu({
			models,
			model: modelRef,
			durable: false,
			extensions: [
				defineExtension({
					name: "echo-ext",
					tools: [
						defineTool({
							name: "echo",
							description: "echo text",
							parameters: Type.Object({ text: Type.String() }),
							async execute(args) {
								return { output: [{ type: "text", text: args.text }] };
							},
						}),
					],
				}),
			],
		});
		const streamId = await evu.createConversation({ config: { livePartialThrottleMs: 0, thinkingLevel: "low" } });
		const sub = evu.subscribe(streamId, {
			onStreamEvent: (ev) => {
				if (ev.type === "toolcall_delta") toolDeltas.push(ev);
			},
		});

		const first = await evu.prompt(streamId, "Echo twice");
		expect(first.text).toBe("All echoed");
		expect(toolDeltas.some((d) => d.callId === "tc1" && d.name === "echo" && d.path?.[0] === "text")).toBe(true);
		expect(toolDeltas.some((d) => d.callId === "tc1" && d.delta === '"te' && d.path === undefined)).toBe(true);
		expect(toolDeltas.some((d) => d.callId === "tc2" && d.path?.[0] === "text" && d.value === "two")).toBe(true);

		// Mid-stream abort commits aborted partial assistant entry with usage
		const handle = await evu.submit(streamId, "Will abort");
		await new Promise((r) => setTimeout(r, 25));
		await evu.abort(streamId);
		const settled = await handle.wait();
		expect(settled.state).toBe("unanswered");

		const afterAbortView = await evu.view(streamId);
		const abortedEntry = afterAbortView.events.find(
			(e) =>
				e.type === "ark.assistant" &&
				JSON.stringify(e.payload).includes("Halfway answer...") &&
				JSON.stringify(e.payload).includes('"stopReason":"aborted"'),
		);
		expect(abortedEntry).toBeDefined();
		expect(afterAbortView.livePartial).toBeUndefined();

		// Follow-up prompt verifies model context excludes aborted partial!
		const follow = await evu.prompt(streamId, "Check context");
		expect(follow.text).toBe("CLEAN");

		// Empty aborted partial skipped; content-only 0-usage partial committed without bumping usage requests
		const stream2 = await evu.createConversation({ config: { livePartialThrottleMs: 0, thinkingLevel: "off" } });
		const h5 = await evu.submit(stream2, "Empty abort");
		await new Promise((r) => setTimeout(r, 20));
		await evu.abort(stream2);
		await h5.wait();
		expect((await evu.view(stream2)).events.some((e) => e.type === "ark.assistant")).toBe(false);

		const h6 = await evu.submit(stream2, "Content zero-usage abort");
		await new Promise((r) => setTimeout(r, 20));
		await evu.abort(stream2);
		await h6.wait();
		const v6 = await evu.view(stream2);
		expect(
			v6.events.some((e) => e.type === "ark.assistant" && JSON.stringify(e.payload).includes("zero-usage-partial")),
		).toBe(true);
		expect(v6.usage.requests).toBe(0);

		sub.unsubscribe();
		await evu.close();
	});

	it("tracks retry, deferred, compaction failure, and runFailure liveProgress and exercises usage snapshot edge cases", async () => {
		// Usage helper edge cases: mergeRawUsage, parseUsageSnapshot, readAllUsageTotals without listStreams, readLiveProgress invalid values
		expect(mergeRawUsage(undefined, undefined)).toBeUndefined();
		const u1 = makeUsage(5, 3, { cacheWrite1h: 2, reasoning: 1, imageOutput: 4 });
		const u2 = makeUsage(2, 1, { cacheWrite1h: 1, reasoning: 2, imageOutput: 1 });
		expect(mergeRawUsage(undefined, u1)).toEqual(u1);
		expect(mergeRawUsage(u1, undefined)).toEqual(u1);
		const mergedRaw = mergeRawUsage(u1, u2)!;
		expect(mergedRaw.cacheWrite1h).toBe(3);
		expect(mergedRaw.reasoning).toBe(3);
		expect(mergedRaw.imageOutput).toBe(5);
		const mergedPlain = mergeRawUsage(makeUsage(1, 1), makeUsage(2, 2))!;
		expect(mergedPlain.cacheWrite1h).toBeUndefined();
		expect(mergedPlain.reasoning).toBeUndefined();
		expect(mergedPlain.imageOutput).toBeUndefined();

		const a = addUsageTotals(emptyUsageTotals(), u1, { modelKey: "m/a", toolName: "t1" });
		const b = addUsageTotals(emptyUsageTotals(), u2, { modelKey: "m/a", toolName: "t2" });
		const summed = sumUsageTotals(a, b);
		expect(summed.byModel?.["m/a"]?.requests).toBe(2);
		expect(summed.byTool?.t1?.input).toBe(5);
		expect(summed.byTool?.t2?.input).toBe(2);
		expect(sumUsageTotals(emptyUsageTotals(), b).byModel?.["m/a"]?.input).toBe(2);
		expect(sumUsageTotals({ ...emptyUsageTotals(), byModel: {} }, emptyUsageTotals()).byModel).toBeUndefined();

		const store = memoryStore();
		const s = asStreamId("usage-edge");
		await store.createStream(s);
		await store.putSnapshot(s, USAGE_SNAPSHOT_KIND, 0, {
			...summed,
			byModel: { "m/a": summed.byModel!["m/a"], bad: null },
			byTool: {},
		} as unknown as import("@evu/core/json").JsonValue);
		const parsed = await readUsageTotals(store, s);
		expect(parsed.byModel?.["m/a"]?.cacheWrite1h).toBe(3);
		expect(parsed.byModel?.bad?.requests).toBe(0);
		expect(parsed.byTool).toBeUndefined();

		const storeNoList: EventStore = { ...store, listStreams: undefined };
		expect(await readAllUsageTotals(storeNoList)).toEqual({ total: emptyUsageTotals(), byConversation: {} });

		// readLiveProgress ignores invalid non-boolean active snapshot
		await store.putSnapshot(s, LIVE_PARTIAL_SNAPSHOT_KIND, 0, { active: "nope" });
		expect(await readLiveProgress(store, s)).toBeUndefined();

		// Retry + runFailure + subscribe error handler
		const { models, modelRef } = setupModels();
		let tries = 0;
		models.streamSimple = ((model) => {
			tries++;
			const st = createAssistantMessageEventStream();
			if (tries === 1) {
				queueMicrotask(() => {
					st.end(
						fauxAssistantMessage("", {
							stopReason: "error",
							errorMessage: "429 rate limit",
						}),
					);
				});
				return st;
			}
			if (tries === 2) {
				throw new Error("network boom");
			}
			queueMicrotask(() => {
				st.end({
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: makeUsage(0, 0),
					stopReason: "error",
					errorMessage: "fatal error",
					timestamp: Date.now(),
				});
			});
			return st;
		}) as typeof models.streamSimple;

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: false,
			config: { maxRetries: 3, retryBaseMs: 5 },
		});
		const cs = await evu.createConversation();
		const updates: LiveProgress[] = [];
		const subErrors: unknown[] = [];
		const sub = evu.subscribe(cs, {
			onStreamEvent: () => {
				throw new Error("stream cb err");
			},
			onLiveUpdate: (p) => {
				updates.push(p);
				if (p.runFailure) throw new Error("live cb err");
			},
			onError: (e) => subErrors.push(e),
		});

		const pRes = await evu.prompt(cs, "Fail after retries");
		expect(pRes.submission.status).toBeDefined();
		expect(updates.some((u) => u.retry !== undefined)).toBe(true);
		expect(updates.some((u) => u.runFailure === "fatal error")).toBe(true);
		expect(subErrors.length).toBeGreaterThan(0);
		expect((await evu.view(cs)).liveProgress?.runFailure).toBe("fatal error");
		sub.unsubscribe();
		await evu.close();
	});

	it("caches incremental readModelContext with TTL & headSeq trim, supports windowed view, pollIntervalMs subscribe, and gap-aware ConversationTranscript", async () => {
		let clock = 1000;
		const store = memoryStore({ now: () => clock });
		let readCalls = 0;
		const spiedStore: EventStore = {
			...store,
			read: async (sid, opts) => {
				readCalls++;
				return store.read(sid, opts);
			},
		};
		const s = asStreamId("cache-s");
		// Missing stream branch
		configureContextCache(spiedStore, { retentionMs: 500, now: () => clock });
		expect((await readModelContext(spiedStore, s)).entries).toEqual([]);

		await spiedStore.createStream(s);
		await spiedStore.append(s, [createUserEvent("m1", 1000), createUserEvent("m2", 1001)]);
		const v1 = await readModelContext(spiedStore, s);
		expect(v1.entries).toHaveLength(2);
		expect(readCalls).toBe(1);

		// Identical headSeq -> 0 reads!
		const v2 = await readModelContext(spiedStore, s);
		expect(v2).toBe(v1);
		expect(readCalls).toBe(1);

		// Append 1 event -> incremental delta read only!
		await spiedStore.append(s, [createUserEvent("m3", 1002)]);
		const v3 = await readModelContext(spiedStore, s);
		expect(v3.entries).toHaveLength(3);
		expect(readCalls).toBe(2);

		// Append compaction headSeq marker -> trims cached window!
		await spiedStore.append(s, [createCompactionEvent("sum", 3, "manual", 1003)]);
		const v4 = await readModelContext(spiedStore, s);
		expect(v4.head?.headSeq).toBe(3);

		// Expire TTL -> triggers fresh full read
		clock += 1000;
		const v5 = await readModelContext(spiedStore, s);
		expect(v5.head?.headSeq).toBe(3);

		// clearContextCache single & all + reconfigure + disable via retentionMs: 0 + default options
		clearContextCache(spiedStore, s);
		clearContextCache(spiedStore);
		clearContextCache(memoryStore());
		configureContextCache(spiedStore, { retentionMs: 0, now: () => clock });
		configureContextCache(spiedStore, { retentionMs: 500 });
		await readModelContext(spiedStore, s, 2);
		const defaultStore = memoryStore();
		const sDef = asStreamId("def-cache");
		await defaultStore.createStream(sDef);
		configureContextCache(defaultStore, {});
		await readModelContext(defaultStore, sDef);

		// Windowed view + gap-aware ConversationTranscript + pollIntervalMs subscribe
		const { models, modelRef } = setupModels();
		const evu = await createEvu({ models, model: modelRef, durable: false });
		const conv = await evu.createConversation();
		for (let i = 1; i <= 8; i++) {
			await evu.events.append(conv, [createUserEvent(`msg-${i}`, 1000 + i)]);
		}

		// Windowed views: from+max, from+min backfill, max tail, max=0, from past end, upToSeq
		const wHead = await evu.view(conv, { from: 1, max: 2 });
		expect(wHead.events.map((e) => e.seq)).toEqual([1, 2]);
		expect(wHead.window).toEqual({ fromSeq: 1, toSeq: 2, hasEarlier: false, hasLater: true });

		const wTail = await evu.view(conv, { max: 2 });
		expect(wTail.events.map((e) => e.seq)).toEqual([7, 8]);
		expect(wTail.window).toEqual({ fromSeq: 7, toSeq: 8, hasEarlier: true, hasLater: false });

		const wBackfill = await evu.view(conv, { from: 8, min: 3, max: 2 });
		expect(wBackfill.events.map((e) => e.seq)).toEqual([6, 7, 8]);

		const wZero = await evu.view(conv, { max: 0 });
		expect(wZero.events).toEqual([]);
		expect(wZero.window).toEqual({ fromSeq: 0, toSeq: 0, hasEarlier: true, hasLater: false });

		const wPast = await evu.view(conv, { from: 99 });
		expect(wPast.events).toEqual([]);

		const wUpTo = await evu.view(conv, { upToSeq: 4, from: 2 });
		expect(wUpTo.atSeq).toBe(4);
		expect(wUpTo.events.map((e) => e.seq)).toEqual([2, 3, 4]);

		const wMinOnly = await evu.view(conv, { min: 2 });
		expect(wMinOnly.events).toHaveLength(8);
		const emptyConv = await evu.createConversation();
		const wEmpty = await evu.view(emptyConv, { max: 5 });
		expect(wEmpty.window).toEqual({ fromSeq: 0, toSeq: 0, hasEarlier: false, hasLater: false });

		// Gap-aware ConversationTranscript
		const tx = evu.transcript(conv, { pageSize: 2 });
		tx.merge(wHead);
		tx.merge(wTail);
		expect(tx.hasOlder).toBe(false);
		expect(tx.hasNewer).toBe(false);
		const gapItem = tx.items.find((it) => it.kind === "gap");
		expect(gapItem).toEqual({ kind: "gap", after: 2, upTo: 6 });

		// Deduplicated concurrent fillGap
		const [g1, g2] = await Promise.all([tx.fillGap({ after: 2, upTo: 6 }), tx.fillGap({ after: 2, upTo: 6 })]);
		expect(g1.map((e) => e.seq)).toEqual([3, 4, 5, 6]);
		expect(g2).toEqual(g1);
		expect(tx.items.some((it) => it.kind === "gap")).toBe(false);

		// Empty/reverse addRange + merge(array) + merge(full view) + resume()
		await tx.gapFill(5, 3);
		await evu.events.append(conv, [createUserEvent("msg-9", 2000)]);
		const resumed = await tx.resume();
		expect(resumed.map((e) => e.seq)).toEqual([9]);
		expect(await tx.resume()).toEqual([]);

		const tx2 = evu.transcript(conv, { pageSize: 2 });
		await tx2.loadLatest();
		expect(tx2.items[0]).toEqual({ kind: "earlier", upTo: 7 });
		tx2.merge([]);
		tx2.merge(wEmpty);
		tx2.merge(await evu.view(conv));
		expect(tx2.hasOlder).toBe(false);

		const txEmpty = evu.transcript(emptyConv);
		expect(await txEmpty.resume()).toEqual([]);
		await txEmpty.gapFill(1, 2);
		expect(txEmpty.items).toEqual([]);
		const txLoadOlderEmpty = evu.transcript(emptyConv);
		txLoadOlderEmpty.merge([{ ...wHead.events[0]!, seq: 5 }]);
		expect(await txLoadOlderEmpty.loadOlder()).toEqual([]);

		// Subscribe with pollIntervalMs picks up out-of-band appends
		const polledEvents: number[] = [];
		const subPoll = evu.subscribe(conv, {
			afterSeq: 9,
			pollIntervalMs: 12,
			onEvent: (ev) => polledEvents.push(ev.seq),
		});
		await new Promise((r) => setTimeout(r, 25));
		await evu.events.append(conv, [createUserEvent("msg-10", 2001)]);
		await new Promise((r) => setTimeout(r, 35));
		subPoll.unsubscribe();
		expect(polledEvents).toEqual([10]);

		// Poll error handled via onError
		const errSeen: unknown[] = [];
		let failPoll = false;
		const origRead = evu.events.read.bind(evu.events);
		evu.events.read = async (sid, opts) => {
			if (failPoll) throw new Error("poll read fail");
			return origRead(sid, opts);
		};
		const subErr = evu.subscribe(conv, {
			afterSeq: 10,
			pollIntervalMs: 10,
			onEvent: () => {},
			onError: (e) => errSeen.push(e),
		});
		await new Promise((r) => setTimeout(r, 20));
		failPoll = true;
		await new Promise((r) => setTimeout(r, 25));
		subErr.unsubscribe();
		evu.events.read = origRead;
		expect(errSeen.length).toBeGreaterThanOrEqual(1);

		// Slow poll does not pile up overlapping poll reads on gapChain
		let releaseSlowRead!: () => void;
		let slowReadStarted!: () => void;
		const waitSlowReadStarted = new Promise<void>((r) => {
			slowReadStarted = r;
		});
		let slowReadCount = 0;
		evu.events.read = async (sid, opts) => {
			slowReadCount++;
			if (slowReadCount === 2) {
				slowReadStarted();
				await new Promise<void>((r) => {
					releaseSlowRead = r;
				});
			}
			return origRead(sid, opts);
		};
		const subOverlap = evu.subscribe(conv, {
			afterSeq: 10,
			pollIntervalMs: 8,
			onEvent: () => {},
		});
		await waitSlowReadStarted;
		await new Promise((r) => setTimeout(r, 35));
		releaseSlowRead();
		await Promise.resolve();
		await Promise.resolve();
		expect(slowReadCount).toBe(2);
		subOverlap.unsubscribe();
		evu.events.read = origRead;

		// Poll tick queued behind an in-flight gap fill skips reading once unsubscribed
		let releaseFill!: () => void;
		let fillStarted!: () => void;
		const waitFillStarted = new Promise<void>((r) => {
			fillStarted = r;
		});
		let hydratedGap = false;
		let hydratedResolve!: () => void;
		const waitHydrated = new Promise<void>((r) => {
			hydratedResolve = r;
		});
		let readsAfterFillStarted = 0;
		let inFill = false;
		evu.events.read = async (sid, opts) => {
			if (!hydratedGap) {
				hydratedGap = true;
				const res = await origRead(sid, opts);
				hydratedResolve();
				return res;
			}
			if (opts?.afterSeq === 10 && opts?.upToSeq === 12) {
				inFill = true;
				fillStarted();
				await new Promise<void>((r) => {
					releaseFill = r;
				});
				return origRead(sid, opts);
			}
			if (inFill && opts?.upToSeq === undefined) readsAfterFillStarted++;
			return origRead(sid, opts);
		};
		const subRace = evu.subscribe(conv, {
			afterSeq: 10,
			pollIntervalMs: 30,
			onEvent: () => {},
		});
		await waitHydrated;
		await evu.events.append(conv, [createUserEvent("oob-11", 3000)]);
		await evu.reset(conv, "gap-12");
		await waitFillStarted;
		await new Promise((r) => setTimeout(r, 50));
		subRace.unsubscribe();
		releaseFill();
		await new Promise((r) => setTimeout(r, 15));
		expect(readsAfterFillStarted).toBe(0);
		evu.events.read = origRead;

		await evu.close();
	});
});
