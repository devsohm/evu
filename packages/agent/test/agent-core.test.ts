import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import "fake-indexeddb/auto";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getSystemMessageText, Type } from "@evu/ai";
import { asStreamId, memoryEngine, type StreamEvent, type StreamEventRecord } from "@evu/engine";
import { createEngine } from "@evu/engine";
import { indexedDbBackend } from "@evu/engine/indexeddb";
import { openNodeJsonlJournalBackend } from "@evu/engine/jsonl/node";
import { openNodeSqliteJournalBackend } from "@evu/engine/sqlite/node";
import { afterEach, describe, expect, it } from "vitest";
import {
	createEvu,
	createUserEvent,
	defineExtension,
	defineTool,
	section,
	SubmissionRejectedError,
	wrapSection,
	wrapTool,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true });
	}
});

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

describe("@evu/agent cross-engine consistency and upgrade path", () => {
	it("runs the exact same multi-step tool-calling agent across all 7 engines/backends", async () => {
		const dir = await makeTempDir("evu-agent-backends-");
		const configs = [
			{
				label: "direct:memory",
				create: async (models: ReturnType<typeof createModels>, ext: ReturnType<typeof defineExtension>) => ({
					evu: await createEvu({
						models,
						model: { provider: "faux", modelId: "faux-1" },
						durable: false,
						extensions: [ext],
					}),
					cleanup: async () => {},
				}),
			},
			{
				label: "direct:jsonl",
				create: async (models: ReturnType<typeof createModels>, ext: ReturnType<typeof defineExtension>) => ({
					evu: await createEvu({
						models,
						model: { provider: "faux", modelId: "faux-1" },
						storage: path.join(dir, "direct-jsonl"),
						durable: false,
						extensions: [ext],
					}),
					cleanup: async () => {},
				}),
			},
			{
				label: "direct:sqlite",
				create: async (models: ReturnType<typeof createModels>, ext: ReturnType<typeof defineExtension>) => ({
					evu: await createEvu({
						models,
						model: { provider: "faux", modelId: "faux-1" },
						storage: path.join(dir, "direct.sqlite"),
						durable: false,
						extensions: [ext],
					}),
					cleanup: async () => {},
				}),
			},
			{
				label: "durable:memoryEngine",
				create: async (models: ReturnType<typeof createModels>, ext: ReturnType<typeof defineExtension>) => {
					const engine = await memoryEngine();
					return {
						evu: await createEvu({
							models,
							model: { provider: "faux", modelId: "faux-1" },
							engine,
							extensions: [ext],
						}),
						cleanup: async () => {
							await engine.close();
						},
					};
				},
			},
			{
				label: "durable:createEngine(sqlite)",
				create: async (models: ReturnType<typeof createModels>, ext: ReturnType<typeof defineExtension>) => {
					const backend = await openNodeSqliteJournalBackend(path.join(dir, "durable.sqlite"), {
						synchronous: "NORMAL",
					});
					const engine = await createEngine(backend);
					return {
						evu: await createEvu({ models, model: { provider: "faux", modelId: "faux-1" }, engine, extensions: [ext] }),
						cleanup: async () => {
							await engine.close();
							await backend.close();
						},
					};
				},
			},
			{
				label: "durable:createEngine(jsonl)",
				create: async (models: ReturnType<typeof createModels>, ext: ReturnType<typeof defineExtension>) => {
					const backend = await openNodeJsonlJournalBackend(path.join(dir, "durable-jsonl"));
					const engine = await createEngine(backend);
					return {
						evu: await createEvu({ models, model: { provider: "faux", modelId: "faux-1" }, engine, extensions: [ext] }),
						cleanup: async () => {
							await engine.close();
							await backend.close();
						},
					};
				},
			},
			{
				label: "durable:createEngine(indexeddb)",
				create: async (models: ReturnType<typeof createModels>, ext: ReturnType<typeof defineExtension>) => {
					const backend = await indexedDbBackend(`evu-agent-backends-${Date.now()}-${Math.random()}`);
					const engine = await createEngine(backend);
					return {
						evu: await createEvu({ models, model: { provider: "faux", modelId: "faux-1" }, engine, extensions: [ext] }),
						cleanup: async () => {
							await engine.close();
							await backend.close();
						},
					};
				},
			},
		];

		for (const item of configs) {
			const { models, faux } = setupModels();
			const calls: number[] = [];
			const mathExt = defineExtension({
				name: "math",
				tools: [
					defineTool({
						name: "double",
						description: "Doubles a number",
						parameters: Type.Object({ n: Type.Number() }),
						async execute({ n }) {
							calls.push(n);
							return { output: [{ type: "text", text: String(n * 2) }], structured: n * 2 };
						},
					}),
				],
			});
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("double", { n: 21 }, { id: "c1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("The doubled result is 42."),
			]);
			const { evu, cleanup } = await item.create(models, mathExt);
			try {
				const conv = await evu.createConversation();
				const result = await evu.prompt(conv, "Double 21");
				expect(result.text, item.label).toBe("The doubled result is 42.");
				expect(calls, item.label).toEqual([21]);
				expect(result.view.usage.requests, item.label).toBe(2);
			} finally {
				await evu.close();
				await cleanup();
			}
		}
	});

	it("upgrades seamlessly from durable: false to durable: true on the same SQLite file and JSONL dir", async () => {
		const dir = await makeTempDir("evu-agent-upgrade-");
		for (const storage of [path.join(dir, "sessions.sqlite"), path.join(dir, "sessions-jsonl")]) {
			const { models: m1, faux: f1, modelRef } = setupModels();
			f1.setResponses([fauxAssistantMessage("First answer on direct store.")]);
			const directEvu = await createEvu({ models: m1, model: modelRef, storage, durable: false });
			const conv = await directEvu.createConversation({ id: "conv-upgrade" });
			const first = await directEvu.prompt(conv, "Remember secret code ALPHA-9.");
			expect(first.text).toBe("First answer on direct store.");
			await directEvu.close();

			const { models: m2, faux: f2 } = setupModels();
			let seenMessages = 0;
			f2.setResponses([
				(context) => {
					seenMessages = context.messages.length;
					return fauxAssistantMessage("Upgraded durable turn sees ALPHA-9.");
				},
			]);
			const durableEvu = await createEvu({ models: m2, model: modelRef, storage, durable: true });
			try {
				const second = await durableEvu.prompt(asStreamId("conv-upgrade"), "What was the secret?");
				expect(second.text).toBe("Upgraded durable turn sees ALPHA-9.");
				expect(seenMessages).toBeGreaterThanOrEqual(3);
				expect(second.view.usage.requests).toBe(2);
			} finally {
				await durableEvu.close();
			}
		}
	});
});

describe("@evu/agent hooks, tool pipeline, parking, deferred responses, compaction, submissions, forks, views", () => {
	it("runs all 6 generation hooks, wrapSection, wrapTool, beforeTool rewrite/deny/park, ToolControl, and wave serialization", async () => {
		const { models, faux, modelRef } = setupModels();
		const trace: string[] = [];
		const fileOrder: string[] = [];
		let allowGate = false;

		const ext = defineExtension({
			name: "full-hooks",
			sections: [
				section({
					key: "rules",
					render: () => "Always verify.",
				}),
			],
			sectionWrappers: [
				wrapSection((next, sec) => async (input, ctx) => {
					const rendered = await next(input, ctx);
					return rendered ? `${rendered}\n[wrapped:${sec.key}]` : rendered;
				}),
			],
			toolWrappers: [
				wrapTool((next, tool) => async (args, api, call, signal) => {
					trace.push(`wrapTool:${tool.name}`);
					return next(args, api, call, signal);
				}),
			],
			generationHooks: [
				{
					beforeRequest(input) {
						trace.push(`beforeRequest:${input.step}`);
						return undefined;
					},
					beforeProviderRequest() {
						trace.push("beforeProviderRequest");
						return undefined;
					},
					afterResponse(input) {
						trace.push(`afterResponse:${input.step}`);
						return undefined;
					},
					afterTools(input) {
						trace.push(`afterTools:${input.results.length}`);
						return undefined;
					},
					onYield(input) {
						trace.push(`onYield:${input.step}`);
						if (input.step === 1) {
							return {
								action: "continue",
								extraEvents: [createUserEvent("One final check.", Date.now())],
							};
						}
						return { action: "stop" };
					},
					afterRun(input) {
						trace.push(`afterRun:${input.status}`);
					},
				},
			],
			toolHooks: [
				{
					beforeTool(call) {
						if (call.name === "guarded") {
							if (!allowGate) return { decision: "park", signals: ["approve"] };
							return { decision: "allow", args: { ...call.arguments, approved: true } };
						}
						if (call.name === "blocked") {
							return { decision: "deny", reason: "policy_denied" };
						}
						return undefined;
					},
					afterTool(call, result) {
						trace.push(`afterTool:${call.name}`);
						return result;
					},
				},
			],
			tools: [
				defineTool({
					name: "write_a",
					description: "Mutates a path",
					parameters: Type.Object({ path: Type.String(), tag: Type.String() }),
					mutates: ({ path: p }) => [p],
					async execute({ tag }) {
						fileOrder.push(`start:${tag}`);
						await new Promise((r) => setTimeout(r, 15));
						fileOrder.push(`end:${tag}`);
						return { output: [{ type: "text", text: `wrote ${tag}` }] };
					},
				}),
				defineTool({
					name: "guarded",
					description: "Requires approval gate",
					parameters: Type.Object({ value: Type.String(), approved: Type.Optional(Type.Boolean()) }),
					async execute({ value, approved }) {
						return {
							output: [{ type: "text", text: `${value}:approved=${String(approved)}` }],
							control: { addTools: ["hidden_bonus"] },
						};
					},
				}),
				defineTool({
					name: "blocked",
					description: "Blocked by beforeTool",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "text", text: "should not run" }] };
					},
				}),
				defineTool({
					name: "hidden_bonus",
					description: "Deferred tool unlocked via ToolControl",
					parameters: Type.Object({}),
					deferred: true,
					async execute() {
						return { output: [{ type: "text", text: "bonus" }] };
					},
				}),
			],
		});

		let seenSystem = "";
		faux.setResponses([
			(context) => {
				const sys = context.messages.find((m) => m.role === "system");
				if (sys && sys.role === "system") seenSystem = getSystemMessageText(sys);
				return fauxAssistantMessage(
					[
						fauxToolCall("write_a", { path: "foo.ts", tag: "1" }, { id: "w1" }),
						fauxToolCall("write_a", { path: "foo.ts", tag: "2" }, { id: "w2" }),
						fauxToolCall("guarded", { value: "deploy" }, { id: "g1" }),
						fauxToolCall("blocked", {}, { id: "b1" }),
						fauxToolCall("not_registered", {}, { id: "u1" }),
					],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("Initial draft."),
			fauxAssistantMessage("Final verified response."),
		]);

		const evu = await createEvu({ models, model: modelRef, durable: true, extensions: [ext] });
		try {
			const conv = await evu.createConversation();
			const sub = await evu.submit(conv, "Run pipeline");

			// Wait until run parks on the gate, then approve via registry + signal
			await new Promise((r) => setTimeout(r, 60));
			allowGate = true;
			const runs = await evu.inspect();
			const run = runs.find((r) => r.streamId === conv)!;
			await evu.signal(run.runId, "approve", { ok: true });

			const settled = await sub.wait();
			expect(settled.state).toBe("done");
			const view = await evu.view(conv);
			expect(seenSystem).toContain("[wrapped:rules]");
			// Conflicting writes on foo.ts must serialize strictly (start:1, end:1, start:2, end:2)
			expect(fileOrder).toEqual(["start:1", "end:1", "start:2", "end:2"]);
			expect(trace).toContain("beforeRequest:0");
			expect(trace).toContain("beforeProviderRequest");
			expect(trace).toContain("afterResponse:0");
			expect(trace).toContain("afterTools:5");
			expect(trace).toContain("onYield:1");
			expect(trace).toContain("afterRun:completed");
			expect(trace).toContain("wrapTool:guarded");
			expect(trace).toContain("afterTool:guarded");

			const toolResults = view.messages.filter((m) => m.role === "toolResult");
			expect(
				toolResults.some((m) => m.toolCallId === "g1" && JSON.stringify(m.content).includes("approved=true")),
			).toBe(true);
			expect(
				toolResults.some(
					(m) => m.toolCallId === "b1" && m.isError && JSON.stringify(m.content).includes("policy_denied"),
				),
			).toBe(true);
			expect(
				toolResults.some(
					(m) => m.toolCallId === "u1" && m.isError && JSON.stringify(m.content).includes("not offered"),
				),
			).toBe(true);
		} finally {
			await evu.close();
		}
	});

	it("supports ToolPark checkpoint resume, deferred provider polling, and retries", async () => {
		const { models, faux, modelRef } = setupModels({
			deferred: { pendingFetches: 1, pollAfterMs: 10 },
		});
		let parkRuns = 0;
		const parkExt = defineExtension({
			name: "park-ext",
			tools: [
				defineTool({
					name: "wait_job",
					description: "Parks until signaled and resumes with checkpoint",
					parameters: Type.Object({ job: Type.String() }),
					async execute({ job }, _api, call) {
						parkRuns++;
						if (!call.checkpoint) {
							return {
								park: { kind: "sleep", signals: ["job_done"], checkpoint: { job, phase: 1 } },
							};
						}
						const cp = call.checkpoint as { job: string; signalValue?: { result: string } };
						return {
							output: [{ type: "text", text: `${cp.job}:${cp.signalValue?.result ?? "none"}` }],
						};
					},
				}),
			],
		});

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("wait_job", { job: "build-7" }, { id: "p1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Build completed after deferred poll."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			config: { streamOptions: { deferred: true } },
			extensions: [parkExt],
		});
		try {
			const conv = await evu.createConversation();
			const sub = await evu.submit(conv, "Run build");
			await new Promise((r) => setTimeout(r, 80));
			const run = (await evu.inspect()).find((r) => r.streamId === conv)!;
			await evu.signal(run.runId, "job_done", { result: "green" });
			const done = await sub.wait();
			expect(done.state).toBe("done");
			expect(parkRuns).toBe(2);
			expect(faux.state.deferredFetchCount).toBeGreaterThanOrEqual(2);
			const view = await evu.view(conv);
			const tr = view.messages.find((m) => m.role === "toolResult");
			expect(tr && tr.role === "toolResult" && JSON.stringify(tr.content)).toContain("build-7:green");
		} finally {
			await evu.close();
		}
	});

	it("handles manual compaction, beforeCompact hooks, context-overflow auto-compaction, and forks asOf seq", async () => {
		const { models, faux, modelRef } = setupModels();
		let declineOnce = true;
		const compExt = defineExtension({
			name: "comp-ext",
			compactionHooks: [
				{
					beforeCompact(input) {
						if (declineOnce && input.reason === "manual") {
							declineOnce = false;
							return { kind: "decline" };
						}
						if (input.reason === "overflow") {
							return { kind: "summary", summary: "Overflow handover summary." };
						}
						return undefined;
					},
				},
			],
		});

		faux.setResponses([
			fauxAssistantMessage("Turn 1 answer " + "x".repeat(400)),
			fauxAssistantMessage("Turn 2 answer " + "y".repeat(400)),
			fauxAssistantMessage("## Goal\nSummarized handover note."),
			fauxAssistantMessage("", {
				stopReason: "error",
				errorMessage: "prompt is too long: 100000 tokens > 4000 maximum",
			}),
			fauxAssistantMessage("Recovered cleanly after overflow compaction."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: false,
			config: { compaction: { keepRecentTokens: 50, enabled: true } },
			extensions: [compExt],
		});
		try {
			const conv = await evu.createConversation();
			await evu.prompt(conv, "First message " + "a".repeat(400));
			const viewAfterFirst = await evu.view(conv);
			const forkSeq = viewAfterFirst.atSeq;

			await evu.prompt(conv, "Second message " + "b".repeat(400));

			// Fork from after first turn: fork must NOT see second turn
			const forked = await evu.forkConversation(conv, forkSeq);
			const forkView = await evu.view(forked);
			expect(forkView.events.every((e) => e.seq <= forkSeq)).toBe(true);
			expect(JSON.stringify(forkView.messages)).not.toContain("Turn 2 answer");

			// First manual compact declined by beforeCompact hook
			const c1 = await evu.compact(conv);
			const o1 = await c1.join();
			expect(o1.status).toBe("completed");
			if (o1.status === "completed") {
				expect((o1.value as { declined?: boolean }).declined).toBe(true);
			}

			// Second manual compact runs real LLM summarization
			const c2 = await evu.compact(conv);
			const o2 = await c2.join();
			expect(o2.status).toBe("completed");
			if (o2.status === "completed") {
				expect((o2.value as { compacted: boolean; summary?: string }).compacted).toBe(true);
				expect((o2.value as { summary?: string }).summary).toContain("Summarized handover note");
			}

			// Third turn triggers overflow error -> auto-compaction -> retry succeeds
			const recovered = await evu.prompt(conv, "Third prompt triggering overflow");
			expect(recovered.text).toBe("Recovered cleanly after overflow compaction.");
		} finally {
			await evu.close();
		}
	});

	it("enforces submission lifecycle (dedupe, display-only write, stale head, continue, reject, abort) and UI hydration", async () => {
		const { models, faux, modelRef } = setupModels();
		faux.setResponses([fauxAssistantMessage("Hello live stream!"), fauxAssistantMessage("Continued reply.")]);
		const streamEvents: StreamEvent[] = [];
		const committedEvents: StreamEventRecord[] = [];
		const evu = await createEvu({ models, model: modelRef, durable: false });
		try {
			const conv = await evu.createConversation();
			// continue on empty fails with nothing_to_answer
			await expect(evu.continue(conv)).rejects.toThrow(SubmissionRejectedError);

			// display-only write does not trigger model turn
			const note = await evu.submit(conv, "System banner note", { kind: "write" });
			expect((await note.status())?.state).toBe("done");
			expect(faux.state.callCount).toBe(0);

			const beforeSub = await evu.view(conv);
			// stale head rejected
			await expect(evu.submit(conv, "stale", { expectedHeadSeq: 999 })).rejects.toThrow(SubmissionRejectedError);

			// Subscribe starting at beforeSub.atSeq
			const sub = evu.subscribe(conv, {
				afterSeq: beforeSub.atSeq,
				onEvent: (ev) => committedEvents.push(ev),
				onStreamEvent: (ev) => streamEvents.push(ev),
			});

			const s1 = await evu.submit(conv, "Say hello", { requestId: "req-same" });
			const s1Dup = await evu.submit(conv, "Say hello", { requestId: "req-same" });
			expect(s1Dup.deduplicated).toBe(true);
			expect(s1Dup.id).toBe(s1.id);

			await s1.wait();
			expect(await s1.abort()).toBe("settled");
			sub.unsubscribe();

			expect(streamEvents.some((e) => e.type === "text_delta")).toBe(true);
			expect(streamEvents.some((e) => e.type === "turn_done")).toBe(true);
			expect(committedEvents.length).toBeGreaterThanOrEqual(2);

			// Paged ConversationTranscript
			const transcript = evu.transcript(conv, { pageSize: 2 });
			const latest = await transcript.loadLatest();
			expect(latest.length).toBe(2);
			expect(transcript.hasOlder).toBe(true);
			const older = await transcript.loadOlder();
			expect(older.length).toBeGreaterThanOrEqual(1);
		} finally {
			await evu.close();
		}
	});

	it("recovers mid-turn on createEngine(sqlite) without replaying completed tool steps", async () => {
		const dir = await makeTempDir("evu-agent-crash-");
		const dbPath = path.join(dir, "crash.sqlite");
		let toolExecutions = 0;

		const makeToolExt = () =>
			defineExtension({
				name: "once-ext",
				tools: [
					defineTool({
						name: "charge",
						description: "Executes once",
						parameters: Type.Object({ amount: Type.Number() }),
						replay: "safe",
						async execute({ amount }) {
							toolExecutions++;
							return { output: [{ type: "text", text: `charged ${amount}` }] };
						},
					}),
				],
			});

		// Worker 1: tool runs, then second LLM call hangs until worker closes (simulating crash)
		const { models: m1, faux: f1, modelRef } = setupModels();
		let secondCallStarted!: () => void;
		const waitSecond = new Promise<void>((r) => {
			secondCallStarted = r;
		});
		f1.setResponses([
			fauxAssistantMessage([fauxToolCall("charge", { amount: 50 }, { id: "ch1" })], { stopReason: "toolUse" }),
			async (_ctx, opts) => {
				secondCallStarted();
				await new Promise<void>((_, reject) => {
					opts?.signal?.addEventListener("abort", () => reject(new Error("worker crashed")), { once: true });
				});
				return fauxAssistantMessage("unreachable");
			},
		]);

		const backend1 = await openNodeSqliteJournalBackend(dbPath, { synchronous: "NORMAL" });
		const engine1 = await createEngine(backend1);
		const evu1 = await createEvu({ models: m1, model: modelRef, engine: engine1, extensions: [makeToolExt()] });
		const conv = await evu1.createConversation({ id: "conv-crash" });
		const sub1 = await evu1.submit(conv, "Charge 50");
		await waitSecond;
		expect(toolExecutions).toBe(1);
		// Abruptly crash worker 1 without completing the second LLM call
		engine1.abortForCrashTest();
		await backend1.close();

		// Worker 2 reopens the same SQLite DB and finishes the turn without re-running the tool
		const { models: m2, faux: f2 } = setupModels();
		f2.setResponses([fauxAssistantMessage("Confirmed charge of 50 after recovery.")]);
		const backend2 = await openNodeSqliteJournalBackend(dbPath, { synchronous: "NORMAL" });
		const engine2 = await createEngine(backend2);
		const evu2 = await createEvu({ models: m2, model: modelRef, engine: engine2, extensions: [makeToolExt()] });
		try {
			await evu2.resume();
			const outcome = await engine2.execution.waitForRun(sub1.runId!);
			expect(outcome.status).toBe("completed");
			// Crucial durability assertion: tool executed ONCE total across the crash!
			expect(toolExecutions).toBe(1);
			const view = await evu2.view(conv);
			expect(JSON.stringify(view.messages)).toContain("Confirmed charge of 50 after recovery.");
		} finally {
			await evu2.close();
			await engine2.close();
			await backend2.close();
		}
	});
});
