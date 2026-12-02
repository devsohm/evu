import { DatabaseSync } from "node:sqlite";
import { Type, fauxAssistantMessage, fauxToolCall } from "@evu/ai";
import { asRunId, asStreamId, memoryEngine } from "@evu/engine";
import { openNodeSqliteStore } from "@evu/engine/sqlite/node";
import { describe, expect, it } from "vitest";
import {
	AGENT_SNAPSHOT_KIND,
	type AgentConfig,
	CODEMODE_STORE_SNAPSHOT_KIND,
	type ConversationCreatedInfo,
	createEvu,
	createServerAgent,
	createUserEvent,
	defineTool,
	type EvuInstance,
	NESTED_TOOL_HANDLER,
	PROVIDER_SESSION_SNAPSHOT_KIND,
	type ToolResult,
} from "../src/index.ts";
import { setupModels, useTempDir } from "./helpers/fakes.ts";

const admissions = [false, true].flatMap((durable) =>
	(["create", "fork"] as const).map((operation) => ({ durable, operation })),
);
const forkFailures = [false, true].flatMap((durable) =>
	[PROVIDER_SESSION_SNAPSHOT_KIND, CODEMODE_STORE_SNAPSHOT_KIND].map((kind) => ({ durable, kind })),
);
const { makeTempDir } = useTempDir();

describe("conversation admission", () => {
	it.each([
		["create", "create"],
		["create", "configure"],
		["configure", "configure"],
	] as const)("merges concurrent SQLite %s and %s across agents", async (firstOperation, secondOperation) => {
		const storage = `${await makeTempDir("evu-create-contention-")}/sessions.sqlite`;
		const id = asStreamId("create:shared");
		const created: ConversationCreatedInfo[] = [];
		const apps: EvuInstance[] = [];
		const open = async () => {
			const app = await createServerAgent({
				storage,
				extensions: [
					{
						name: "admission",
						conversationCreated: (info) => void created.push(info),
					},
				],
			});
			apps.push(app);
			return app;
		};
		try {
			const first = await open();
			const second = await open();
			if (secondOperation === "configure") await first.createConversation({ id, metadata: { writer: "initial" } });
			const update = (app: EvuInstance, operation: "create" | "configure", config: AgentConfig, writer: string) =>
				operation === "create"
					? app.createConversation({ id, config, metadata: { writer } })
					: app.configure(id, config);
			const results = await Promise.all([
				update(first, firstOperation, { cwd: "/first" }, "first"),
				update(second, secondOperation, { systemPrompt: "second" }, "second"),
			]);
			if (secondOperation === "create") expect(results).toEqual([id, id]);
			expect(await second.getConfig(id)).toMatchObject({ cwd: "/first", systemPrompt: "second" });
			expect(created).toEqual([{ streamId: id, metadata: (await second.events.getStream(id))!.metadata }]);
		} finally {
			for (const app of apps) await app.close();
		}
	});

	it("rolls back a new SQLite conversation when its config write fails", async () => {
		const storage = `${await makeTempDir("evu-create-rollback-")}/sessions.sqlite`;
		const id = asStreamId("create:rollback");
		const created: string[] = [];
		const evu = await createServerAgent({
			storage,
			extensions: [{ name: "admission", conversationCreated: (info) => void created.push(info.streamId) }],
		});
		try {
			using database = new DatabaseSync(storage);
			database.exec(`
				CREATE TRIGGER reject_config BEFORE INSERT ON ark_snapshots
				BEGIN SELECT RAISE(ABORT, 'injected config write failure'); END;
			`);
			const config = { cwd: "/first" };
			await expect(evu.createConversation({ id, config })).rejects.toThrow("injected config write failure");
			expect(await evu.events.getStream(id)).toBeUndefined();
			expect(created).toEqual([]);
			database.exec("DROP TRIGGER reject_config");
			await expect(evu.createConversation({ id, config })).resolves.toBe(id);
			expect(await evu.getConfig(id)).toMatchObject(config);
			expect(created).toEqual([id]);
		} finally {
			await evu.close();
		}
	});

	it("evaluates conversation config values before acquiring the SQLite writer lock", async () => {
		const storage = `${await makeTempDir("evu-create-config-values-")}/sessions.sqlite`;
		const evu = await createServerAgent({ storage });
		try {
			using database = new DatabaseSync(storage, { timeout: 0 });
			const confirmUnlocked = () => database.exec("BEGIN IMMEDIATE; ROLLBACK");
			const id = await evu.createConversation({
				config: {
					streamOptions: {
						get temperature() {
							confirmUnlocked();
							return 0.25;
						},
					},
				},
			});
			await evu.configure(id, {
				get systemPrompt() {
					confirmUnlocked();
					return "configured";
				},
			});
			expect(await evu.getConfig(id)).toMatchObject({
				systemPrompt: "configured",
				streamOptions: { temperature: 0.25 },
			});
		} finally {
			await evu.close();
		}
	});

	it("accepts a config patch on a legacy conversation with a non-object snapshot", async () => {
		const storage = `${await makeTempDir("evu-create-legacy-config-")}/sessions.sqlite`;
		const evu = await createServerAgent({ storage, config: { cwd: "/default" } });
		try {
			const id = asStreamId("create:legacy");
			await evu.events.createStream(id);
			await evu.events.putSnapshot(id, AGENT_SNAPSHOT_KIND, 0, null);
			await expect(evu.createConversation({ id, config: { systemPrompt: "patched" } })).resolves.toBe(id);
			expect(await evu.getConfig(id)).toMatchObject({ cwd: "/default", systemPrompt: "patched" });
		} finally {
			await evu.close();
		}
	});

	it("evaluates a SQLite config patch once when it retries against a newer snapshot", async () => {
		const storage = `${await makeTempDir("evu-config-retry-")}/sessions.sqlite`;
		const first = await createServerAgent({ storage });
		let second: EvuInstance | undefined;
		try {
			second = await createServerAgent({ storage });
			const id = await first.createConversation({
				config: { streamOptions: { maxTokens: 29, temperature: 0.25 } },
			});
			let evaluations = 0;
			await Promise.all([
				first.configure(id, { cwd: "/concurrent" }),
				second.configure(id, {
					get systemPrompt() {
						return `captured ${++evaluations}`;
					},
					streamOptions: { temperature: undefined },
				}),
			]);
			expect(evaluations).toBe(1);
			expect(await first.getConfig(id)).toEqual({
				cwd: "/concurrent",
				systemPrompt: "captured 1",
				streamOptions: { maxTokens: 29 },
			});
		} finally {
			await second?.close();
			await first.close();
		}
	});

	it.each(["spread", "prototype", "in-place"] as const)(
		"honors a custom SQLite store creation policy (%s)",
		async (mode) => {
			const storage = `${await makeTempDir("evu-create-store-policy-")}/sessions.sqlite`;
			const store = await openNodeSqliteStore(storage);
			const id = asStreamId("create:guarded");
			const failure = new Error("custom store rejects creation");
			const policy = {
				async createStream() {
					throw failure;
				},
			};
			const wrapped =
				mode === "spread"
					? { ...store, ...policy }
					: Object.assign(mode === "prototype" ? Object.create(store) : store, policy);
			try {
				const evu = await createEvu({ storage: wrapped, durable: false });
				try {
					await expect(evu.createConversation({ id })).rejects.toBe(failure);
					expect(await store.getStream(id)).toBeUndefined();
				} finally {
					await evu.close();
				}
			} finally {
				await store.close();
			}
		},
	);

	it.each(admissions)(
		"initializes a concurrent $operation once and permits hook reentry (durable=$durable)",
		async ({ durable, operation }) => {
			const target = asStreamId("admission:target");
			const created: string[] = [];
			let evu: EvuInstance;
			evu = await createEvu({
				durable,
				extensions: [
					{
						name: "admission",
						async conversationCreated(info) {
							if (info.streamId !== target) return;
							created.push(info.streamId);
							await evu.configure(target, { systemPrompt: "configured by hook" });
							expect(await evu.createConversation({ id: target })).toBe(target);
						},
					},
				],
			});
			try {
				const parent = await evu.createConversation({ id: "admission:parent" });
				const create = () =>
					operation === "create"
						? evu.createConversation({ id: target })
						: evu.forkConversation(parent, 0, { id: target });
				expect(await Promise.all([create(), create()])).toEqual([target, target]);
				expect(created).toEqual([target]);
				expect(await evu.getConfig(target)).toMatchObject({ systemPrompt: "configured by hook" });
				expect(await create()).toBe(target);
				expect(created).toEqual([target]);
			} finally {
				await evu.close();
			}
		},
	);

	it.each(forkFailures)("resumes a fork after a $kind write fails (durable=$durable)", async ({ durable, kind }) => {
		const storage = durable ? `${await makeTempDir("evu-fork-admission-")}/sessions.sqlite` : ":memory:";
		const created: ConversationCreatedInfo[] = [];
		const open = () =>
			createEvu({
				storage,
				durable,
				extensions: [{ name: "admission", conversationCreated: (info) => void created.push(info) }],
			});
		let evu = await open();
		try {
			const id = asStreamId("fork:retry");
			const parent = await evu.createConversation({ id: "fork:parent", config: { cwd: "/parent" } });
			await evu.events.append(parent, [createUserEvent("inherited", 1)]);
			await evu.events.putSnapshot(parent, PROVIDER_SESSION_SNAPSHOT_KIND, 1, "parent-provider-session");
			await evu.events.putSnapshot(parent, CODEMODE_STORE_SNAPSHOT_KIND, 1, { parent: "historical" });
			const putSnapshot = evu.events.putSnapshot.bind(evu.events);
			const failure = new Error("injected snapshot write failure");
			evu.events.putSnapshot = async (streamId, snapshotKind, ...args) => {
				if (streamId === id && snapshotKind === kind) throw failure;
				return putSnapshot(streamId, snapshotKind, ...args);
			};
			const config = { systemPrompt: "fork config" };
			await expect(evu.forkConversation(parent, 1, { id, config })).rejects.toBe(failure);
			const interruptedSession = await evu.events.getSnapshot(id, PROVIDER_SESSION_SNAPSHOT_KIND);
			expect(created.map((info) => info.streamId)).toEqual([parent]);
			evu.events.putSnapshot = putSnapshot;
			if (durable) {
				await evu.close();
				evu = await open();
			}
			expect(await evu.forkConversation(parent, 1, { id, config })).toBe(id);
			expect(await evu.getConfig(id)).toMatchObject({ ...config, cwd: "/parent" });
			const session = await evu.events.getSnapshot(id, PROVIDER_SESSION_SNAPSHOT_KIND);
			expect(session).toEqual({ seq: 1, value: expect.any(String) });
			expect(session?.value).not.toBe("parent-provider-session");
			if (kind === CODEMODE_STORE_SNAPSHOT_KIND) expect(session).toEqual(interruptedSession);
			await evu.events.putSnapshot(parent, CODEMODE_STORE_SNAPSHOT_KIND, 1, { parent: "changed" });
			expect(await evu.events.getSnapshot(id, CODEMODE_STORE_SNAPSHOT_KIND)).toEqual({
				seq: 1,
				value: { parent: "historical" },
			});
			expect(await evu.forkConversation(parent, 1, { id })).toBe(id);
			expect(created.map((info) => info.streamId)).toEqual([parent, id]);
		} finally {
			await evu.close();
		}
	});

	it.each(["claim", "completion"])("handles losing the fork %s to another SQLite agent", async (phase) => {
		const storage = `${await makeTempDir("evu-fork-contention-")}/sessions.sqlite`;
		const id = asStreamId("fork:contended");
		const created: string[] = [];
		const apps: EvuInstance[] = [];
		const open = async (name: string) => {
			const app = await createServerAgent({
				storage,
				extensions: [
					{
						name: "admission",
						conversationCreated(info) {
							if (info.streamId === id) created.push(name);
						},
					},
				],
			});
			apps.push(app);
			return app;
		};
		try {
			const first = await open("first");
			const second = await open("second");
			const parent = await first.createConversation();
			await first.events.putSnapshot(parent, PROVIDER_SESSION_SNAPSHOT_KIND, 0, "parent-provider-session");
			const config = { systemPrompt: "shared fork" };
			let winningSession: string | undefined;
			const compareAndSet = first.events.compareAndSetRecord.bind(first.events);
			first.events.compareAndSetRecord = async (namespace, key, expectedVersion, value) => {
				if (key === id && phase === (expectedVersion === null ? "claim" : "completion")) {
					expect(await second.forkConversation(parent, 0, { id, config })).toBe(id);
					winningSession = (await second.events.getSnapshot<string>(id, PROVIDER_SESSION_SNAPSHOT_KIND))?.value;
				}
				return compareAndSet(namespace, key, expectedVersion, value);
			};
			const fork = () => first.forkConversation(parent, 0, { id, config });
			if (phase === "claim") {
				await expect(fork()).rejects.toThrow(`Retry fork "${id}"`);
			} else {
				await expect(fork()).resolves.toBe(id);
			}
			await expect(fork()).resolves.toBe(id);
			expect(await first.getConfig(id)).toMatchObject(config);
			expect(winningSession).toEqual(expect.any(String));
			expect(winningSession).not.toBe("parent-provider-session");
			expect((await first.events.getSnapshot(id, PROVIDER_SESSION_SNAPSHOT_KIND))?.value).toBe(winningSession);
			expect(created).toEqual(["second"]);
		} finally {
			for (const app of apps) await app.close();
		}
	});

	it.each([false, true])(
		"merges concurrent create options and validates owner and fork conflicts (durable=%s)",
		async (durable) => {
			const created: string[] = [];
			const evu = await createEvu({
				durable,
				extensions: [
					{
						name: "admission",
						conversationCreated(info) {
							created.push(info.streamId);
						},
					},
				],
			});
			try {
				const id = asStreamId("admission:configured");
				await Promise.all([
					evu.createConversation({ id, config: { systemPrompt: "first" } }),
					evu.createConversation({ id, config: { cwd: "/second" } }),
				]);
				expect(await evu.getConfig(id)).toMatchObject({ systemPrompt: "first", cwd: "/second" });
				expect(created.filter((value) => value === id)).toHaveLength(1);
				const owned = asStreamId("admission:owned");
				const ownerResults = await Promise.allSettled([
					evu.createConversation({ id: owned, ownerRunId: asRunId("owner:first") }),
					evu.createConversation({ id: owned, ownerRunId: asRunId("owner:other") }),
				]);
				expect(ownerResults[0].status).toBe("fulfilled");
				expect(ownerResults[1]).toMatchObject({
					status: "rejected",
					reason: { message: expect.stringContaining("different ownerRunId") },
				});
				expect(created.filter((value) => value === owned)).toHaveLength(1);
				await evu.events.append(id, [createUserEvent("parent", 1)]);
				const forkResults = await Promise.allSettled([
					evu.forkConversation(id, 0, { id: "admission:fork" }),
					evu.forkConversation(id, 1, { id: "admission:fork" }),
				]);
				expect(forkResults[0].status).toBe("fulfilled");
				expect(forkResults[1]).toMatchObject({
					status: "rejected",
					reason: { message: expect.stringContaining("different fork configuration") },
				});
			} finally {
				await evu.close();
			}
		},
	);
});

const cancellations = [false, true].flatMap((durable) =>
	[false, true].flatMap((durableChild) =>
		(["before", "during"] as const).map((phase) => ({ durable, durableChild, phase })),
	),
);

describe("nested caller cancellation", () => {
	it.each(cancellations)(
		"honors $phase cancellation (durable=$durable, child=$durableChild)",
		async ({ durable, durableChild, phase }) => {
			const { models, faux, modelRef } = setupModels();
			let calls = 0;
			let childAborted = false;
			let cancelCalls = 0;
			let controller: AbortController;
			let nested: ToolResult | undefined;
			const child = defineTool({
				name: "child",
				description: "Observes caller cancellation",
				parameters: Type.Object({}),
				async cancel() {
					cancelCalls++;
				},
				async execute(_args, _api, _call, signal) {
					calls++;
					await new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, 50);
						signal.addEventListener(
							"abort",
							() => {
								childAborted = true;
								clearTimeout(timer);
								resolve();
							},
							{ once: true },
						);
						queueMicrotask(() => controller.abort(new Error("caller cancelled")));
					});
					return { output: [{ type: "text", text: "child result" }] };
				},
			});
			const outer = defineTool({
				name: "outer",
				description: "Calls a nested tool with a caller signal",
				parameters: Type.Object({}),
				async execute(_args, api) {
					controller = new AbortController();
					if (phase === "before") controller.abort(new Error("caller cancelled"));
					nested = await api.executeTool("child", {}, { durable: durableChild, signal: controller.signal });
					return {};
				},
			});
			const evu = await createEvu({
				models,
				model: modelRef,
				durable,
				extensions: [{ name: "cancellation", tools: [outer, child] }],
			});
			try {
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("outer", {})], { stopReason: "toolUse" }),
					fauxAssistantMessage("done"),
				]);
				expect((await evu.prompt(await evu.createConversation(), "run outer")).text).toBe("done");
				expect(calls).toBe(phase === "before" ? 0 : 1);
				expect(childAborted).toBe(phase === "during");
				if (phase === "before" || !durableChild) expect(cancelCalls).toBe(1);
				expect(nested?.isError).toBe(true);
				expect(nested?.diagnostics).toContainEqual(expect.objectContaining({ code: "tool_cancelled" }));
			} finally {
				await evu.close();
			}
		},
	);
});

describe("nested child admission cancellation", () => {
	it("cancels when the caller aborts before child admission returns", async () => {
		const { models, faux, modelRef } = setupModels();
		const engine = await memoryEngine();
		const controller = new AbortController();
		let releaseAdmission!: () => void;
		const admissionPaused = new Promise<void>((resolve) => {
			releaseAdmission = resolve;
		});
		let markAdmitted!: () => void;
		const admitted = new Promise<void>((resolve) => {
			markAdmitted = resolve;
		});
		let markExecuting!: () => void;
		const executing = new Promise<void>((resolve) => {
			markExecuting = resolve;
		});
		const startRun = engine.execution.startRun.bind(engine.execution);
		engine.execution.startRun = async (request) => {
			const started = await startRun(request);
			if (request.handler === NESTED_TOOL_HANDLER) {
				markAdmitted();
				await admissionPaused;
			}
			return started;
		};
		let nested: ToolResult | undefined;
		let childAborted = false;
		let cancelCalls = 0;
		const child = defineTool({
			name: "admitted_child",
			description: "Waits for actual engine cancellation",
			parameters: Type.Object({}),
			replay: "safe",
			async cancel() {
				cancelCalls++;
			},
			async execute(_args, _api, _call, signal) {
				await new Promise<void>((_resolve, reject) => {
					signal.addEventListener(
						"abort",
						() => {
							childAborted = true;
							reject(signal.reason);
						},
						{ once: true },
					);
					markExecuting();
				});
				return {};
			},
		});
		const outer = defineTool({
			name: "admission_outer",
			description: "Starts a durable child with a caller signal",
			parameters: Type.Object({}),
			async execute(_args, api) {
				nested = await api.executeTool("admitted_child", {}, { durable: true, signal: controller.signal });
				return {};
			},
		});
		const evu = await createEvu({
			models,
			model: modelRef,
			engine,
			extensions: [{ name: "child-admission", tools: [outer, child] }],
		});
		try {
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("admission_outer", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const prompt = evu.prompt(await evu.createConversation(), "run outer");
			await Promise.all([admitted, executing]);
			controller.abort(new Error("cancelled while admitting child"));
			expect(nested).toBeUndefined();
			releaseAdmission();
			expect((await prompt).text).toBe("done");
			expect(childAborted).toBe(true);
			expect(cancelCalls).toBe(1);
			expect(nested?.isError).toBe(true);
			expect(nested?.diagnostics).toContainEqual(expect.objectContaining({ code: "tool_cancelled" }));
		} finally {
			releaseAdmission();
			await evu.close();
			await engine.close?.();
		}
	});
});
