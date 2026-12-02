import { fauxAssistantMessage, fauxToolCall, getCurrentTools, Type } from "@evu/ai";
import { asStreamId } from "@evu/engine";
import { describe, expect, it } from "vitest";
import {
	AGENT_SNAPSHOT_KIND,
	createEvu,
	createRegistry,
	defineExtension,
	defineTool,
	section,
	type ToolRegistration,
	toolNamespace,
	wrapTool,
	type ToolResult,
	type ToolWrapperFn,
} from "../src/index.ts";
import { setupModels, useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

function tool(name: string, description = name) {
	return defineTool({
		name,
		description,
		parameters: Type.Object({}),
		async execute() {
			return { output: [{ type: "text", text: description }] };
		},
	});
}

describe("extension selection contracts", () => {
	it("preserves explicit caller order without repeating extensions or changing default and delta order", () => {
		const alpha = defineExtension({
			name: "alpha",
			tools: [tool("alpha_tool")],
			sections: [section({ key: "alpha", render: () => "alpha" })],
			generationHooks: [{ beforeRequest: () => undefined }],
		});
		const beta = defineExtension({
			name: "beta",
			tools: [tool("beta_tool")],
			sections: [section({ key: "beta", render: () => "beta" })],
			generationHooks: [{ beforeRequest: () => undefined }],
		});
		const optional = defineExtension({ name: "optional", optional: true, tools: [tool("optional_tool")] });
		const registry = createRegistry([alpha, optional, beta]);
		const defaults = registry.reader();
		expect(defaults.extensions.map((ext) => ext.name)).toEqual(["alpha", "beta"]);
		expect(registry.reader(null)).toBe(defaults);
		const selected = registry.reader(["beta", "alpha", "beta", "missing"]);
		expect(selected.extensions.map((ext) => ext.name)).toEqual(["beta", "alpha"]);
		expect(selected.toolsForCaller("model").map((entry) => entry.name)).toEqual(["beta_tool", "alpha_tool"]);
		expect(selected.sections.map((entry) => entry.key)).toEqual(["beta", "alpha"]);
		expect(selected.generationHooks).toEqual([beta.generationHooks![0], alpha.generationHooks![0]]);
		expect(registry.reader([]).extensions).toEqual([]);
		expect(registry.reader({ add: ["optional"], remove: ["alpha"] }).extensions.map((ext) => ext.name)).toEqual([
			"optional",
			"beta",
		]);
		expect(
			registry.reader({ add: ["optional", "missing"], remove: ["optional"] }).extensions.map((ext) => ext.name),
		).toEqual(["alpha", "beta"]);
		expect(registry.reader()).toBe(defaults);
	});

	it("rejects duplicate actual tool names in the active selection and identifies both extensions", () => {
		const alpha = defineExtension({
			name: "alpha",
			namespace: toolNamespace("one", "First namespace"),
			tools: [tool("shared")],
		});
		const beta = defineExtension({
			name: "beta",
			namespace: toolNamespace("two", "Second namespace"),
			tools: [tool("shared")],
		});
		const registry = createRegistry([alpha, beta]);
		expect(() => registry.reader()).toThrow(/Duplicate tool "shared".*"alpha".*"beta"/);
		expect(() => registry.reader(["beta", "alpha"])).toThrow(/Duplicate tool "shared".*"beta".*"alpha"/);
		expect(registry.reader(["alpha"]).getTool("shared")?.extensionName).toBe("alpha");
		expect(registry.reader(["beta"]).getTool("shared")?.extensionName).toBe("beta");
		expect(registry.reader({ remove: ["beta"] }).getTool("shared")?.extensionName).toBe("alpha");
		expect(registry.reader([]).tools).toEqual([]);
	});

	it("allows disabled alternatives and replacement by extension name while retaining strict registration checks", () => {
		const alpha = defineExtension({ name: "alpha", tools: [tool("shared", "original")] });
		const beta = defineExtension({ name: "beta", optional: true, tools: [tool("shared", "alternative")] });
		const registry = createRegistry([alpha, beta]);
		const original = registry.reader();
		expect(original.getTool("shared")?.description).toBe("original");
		expect(() => registry.reader({ add: ["beta"] })).toThrow(/Duplicate tool "shared".*"alpha".*"beta"/);
		expect(registry.reader({ add: ["beta"], remove: ["alpha"] }).getTool("shared")?.description).toBe("alternative");
		expect(registry.reader({ add: ["beta"], remove: ["beta"] }).getTool("shared")?.description).toBe("original");
		registry.register(defineExtension({ name: "alpha", tools: [tool("shared", "replacement")] }));
		expect(registry.reader().getTool("shared")?.description).toBe("replacement");
		expect(original.getTool("shared")?.description).toBe("original");
		expect(() => createRegistry([alpha, beta], { strict: true })).toThrow(/Duplicate tool "shared".*"alpha".*"beta"/);
		const strict = createRegistry([alpha], { strict: true });
		strict.register(alpha);
		expect(strict.reader().tools).toHaveLength(1);
	});

	it("rejects collisions introduced by targeted and global transforms while allowing unambiguous renames", () => {
		const alpha = defineExtension({ name: "alpha", tools: [tool("alpha_tool")] });
		const beta = defineExtension({ name: "beta", tools: [tool("beta_tool")] });
		const rename = defineExtension({
			name: "rename",
			optional: true,
			toolWrappers: [wrapTool("alpha_tool", { transform: (entry) => ({ ...entry, name: "beta_tool" }) })],
		});
		const registry = createRegistry([alpha, beta, rename]);
		expect(registry.reader().tools.map((entry) => entry.name)).toEqual(["alpha_tool", "beta_tool"]);
		expect(() => registry.reader({ add: ["rename"] })).toThrow(/Duplicate tool "beta_tool".*"beta".*"alpha"/);
		expect(registry.reader(["alpha", "rename"]).getTool("beta_tool")?.extensionName).toBe("alpha");
		const collapse = defineExtension({
			name: "collapse",
			toolWrappers: [wrapTool((next) => next, { transform: (entry) => ({ ...entry, name: "shared" }) })],
		});
		expect(() => createRegistry([alpha, beta, collapse]).reader()).toThrow(/Duplicate tool "shared".*"alpha".*"beta"/);
		const swap = defineExtension({
			name: "swap",
			toolWrappers: [
				wrapTool((next) => next, {
					transform: (entry) => ({ ...entry, name: entry.name === "alpha_tool" ? "beta_tool" : "alpha_tool" }),
				}),
			],
		});
		const swapped = createRegistry([alpha, beta, swap]).reader();
		expect(swapped.getTool("alpha_tool")?.extensionName).toBe("beta");
		expect(swapped.getTool("beta_tool")?.extensionName).toBe("alpha");
	});

	it.each([false, true])("composes targeted wrappers through chained renames (durable=%s)", async (durable) => {
		const { models, faux, modelRef } = setupModels();
		const trace: string[] = [];
		const track =
			(label: string): ToolWrapperFn =>
			(next) =>
			(...args) => {
				trace.push(label);
				return next(...args);
			};
		const initialWrapper = Object.assign(track("start wrapper"), {
			targetTool: "start",
			transform: (entry: ToolRegistration) => entry,
		});
		const rename = (from: string, to: string) =>
			wrapTool(from, {
				transform: (entry) => ({ ...entry, name: to }),
				wrap: track(`${from} -> ${to}`),
			});
		const evu = await createEvu({
			models,
			model: modelRef,
			durable,
			extensions: [
				defineExtension({ name: "tools", tools: [tool("start", "ran report")] }),
				defineExtension({
					name: "first",
					toolWrappers: [
						wrapTool(track("global wrapper")),
						initialWrapper,
						wrapTool("start", track("wrap-only start")),
						wrapTool("report", track("final alias")),
						rename("start", "middle"),
					],
				}),
				defineExtension({
					name: "second",
					toolWrappers: [wrapTool("middle", track("wrap-only middle")), rename("middle", "report")],
				}),
			],
		});
		try {
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("report", {}, { id: "report1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage("finished"),
			]);
			const streamId = await evu.createConversation();
			const result = await evu.prompt(streamId, "Run the report.");
			expect(result.view.messages.find((message) => message.role === "toolResult")).toMatchObject({
				toolName: "report",
				isError: false,
				content: [{ type: "text", text: "ran report" }],
			});
			expect(trace).toEqual([
				"global wrapper",
				"start wrapper",
				"wrap-only start",
				"final alias",
				"start -> middle",
				"wrap-only middle",
				"middle -> report",
			]);
		} finally {
			await evu.close();
		}
	});

	it("uses the selected order for conversation callbacks, generation hooks, and provider tools", async () => {
		const { models, faux, modelRef } = setupModels();
		const trace: string[] = [];
		const extensions = ["alpha", "beta"].map((name) =>
			defineExtension({
				name,
				tools: [tool(`${name}_tool`)],
				conversationCreated: () => {
					trace.push(`created:${name}`);
				},
				generationHooks: [
					{
						beforeRequest: () => {
							trace.push(`request:${name}`);
							return undefined;
						},
					},
				],
			}),
		);
		const offered: string[][] = [];
		faux.setResponses([
			(ctx) => {
				offered.push(getCurrentTools(ctx.messages).map((entry) => entry.name));
				return fauxAssistantMessage("selected");
			},
		]);
		const evu = await createEvu({ models, model: modelRef, durable: false, extensions });
		try {
			const streamId = await evu.createConversation({ config: { extensions: ["beta", "alpha"] } });
			expect((await evu.prompt(streamId, "show selected tools")).text).toBe("selected");
			expect(trace).toEqual(["created:beta", "created:alpha", "request:beta", "request:alpha"]);
			expect(offered).toEqual([["beta_tool", "alpha_tool"]]);
		} finally {
			await evu.close();
		}
	});

	it("runs default and explicit alternatives while surfacing active and transformed collisions to the host", async () => {
		const { models, faux, modelRef } = setupModels();
		const alpha = defineExtension({ name: "alpha", tools: [tool("shared", "from alpha")] });
		const beta = defineExtension({ name: "beta", optional: true, tools: [tool("shared", "from beta")] });
		const gamma = defineExtension({ name: "gamma", tools: [tool("other")] });
		const rename = defineExtension({
			name: "rename",
			optional: true,
			toolWrappers: [wrapTool("other", { transform: (entry) => ({ ...entry, name: "shared" }) })],
		});
		const evu = await createEvu({
			models,
			model: modelRef,
			durable: false,
			extensions: [alpha, beta, gamma, rename],
		});
		try {
			const defaults = await evu.createConversation();
			const explicit = await evu.createConversation({ config: { extensions: ["beta"] } });
			for (const [streamId, owner] of [
				[defaults, "alpha"],
				[explicit, "beta"],
			] as const) {
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("shared", {}, { id: owner })], { stopReason: "toolUse" }),
					fauxAssistantMessage("finished"),
				]);
				const result = await evu.prompt(streamId, "run shared");
				expect(result.text).toBe("finished");
				expect(
					result.view.messages.filter((message) => message.role === "toolResult").map((message) => message.content),
				).toEqual([[{ type: "text", text: `from ${owner}` }]]);
			}
			await expect(evu.createConversation({ config: { extensions: { add: ["beta"] } } })).rejects.toThrow(
				/Duplicate tool "shared".*"alpha".*"beta"/,
			);
			await expect(evu.createConversation({ config: { extensions: ["alpha", "gamma", "rename"] } })).rejects.toThrow(
				/Duplicate tool "shared".*"alpha".*"gamma"/,
			);
			await evu.configure(defaults, { extensions: ["alpha", "gamma", "rename"] });
			const failed = await evu.submit(defaults, "run a conflicting selection");
			await expect(evu.engine.execution.waitForRun(failed.runId!)).resolves.toMatchObject({
				status: "failed",
				error: { message: expect.stringMatching(/Duplicate tool "shared".*"alpha".*"gamma"/) },
			});
		} finally {
			await evu.close();
		}
	});

	it.each(["direct", "jsonl", "sqlite"] as const)(
		"rejects invalid conversation creation before storing a stream or config (%s)",
		async (storageKind) => {
			const created: string[] = [];
			const extensions = ["alpha", "beta"].map((name) =>
				defineExtension({
					name,
					tools: [tool("shared", name)],
					conversationCreated: () => {
						created.push(name);
					},
				}),
			);
			const dir = storageKind === "direct" ? undefined : await makeTempDir("evu-selection-create-");
			const evu = await createEvu({
				durable: storageKind !== "direct",
				...(dir ? { storage: storageKind === "sqlite" ? `${dir}/sessions.sqlite` : dir } : {}),
				extensions,
			});
			try {
				const id = asStreamId("selection:create");
				for (const config of [undefined, { extensions: ["alpha", "beta"] }]) {
					await expect(evu.createConversation({ id, metadata: { label: "rejected" }, config })).rejects.toThrow(
						/Duplicate tool "shared".*"alpha".*"beta"/,
					);
					expect(await evu.events.getStream(id)).toBeUndefined();
					expect(await evu.events.getSnapshot(id, AGENT_SNAPSHOT_KIND)).toBeUndefined();
					expect(created).toEqual([]);
				}
				expect(
					await evu.createConversation({ id, metadata: { label: "accepted" }, config: { extensions: ["beta"] } }),
				).toBe(id);
				expect((await evu.getConfig(id)).extensions).toEqual(["beta"]);
				expect((await evu.events.getStream(id))?.metadata).toEqual({ label: "accepted" });
				expect(created).toEqual(["beta"]);
			} finally {
				await evu.close();
			}
		},
	);

	it.each(["direct", "jsonl", "sqlite"] as const)(
		"validates the stored active config before an idempotent reopen or rejected patch (%s)",
		async (storageKind) => {
			const created: string[] = [];
			const extensions = ["alpha", "beta"].map((name) =>
				defineExtension({
					name,
					tools: [tool("shared", name)],
					conversationCreated: () => {
						created.push(name);
					},
				}),
			);
			const dir = storageKind === "direct" ? undefined : await makeTempDir("evu-selection-reopen-");
			const evu = await createEvu({
				durable: storageKind !== "direct",
				...(dir ? { storage: storageKind === "sqlite" ? `${dir}/sessions.sqlite` : dir } : {}),
				extensions,
			});
			try {
				const id = asStreamId("selection:existing");
				await evu.createConversation({ id, metadata: { label: "original" }, config: { extensions: ["beta"] } });
				const stream = await evu.events.getStream(id);
				const snapshot = await evu.events.getSnapshot(id, AGENT_SNAPSHOT_KIND);
				expect(await evu.createConversation({ id })).toBe(id);
				expect(await evu.events.getSnapshot(id, AGENT_SNAPSHOT_KIND)).toEqual(snapshot);
				await expect(
					evu.createConversation({ id, metadata: { label: "rejected" }, config: { extensions: ["alpha", "beta"] } }),
				).rejects.toThrow(/Duplicate tool "shared".*"alpha".*"beta"/);
				expect(await evu.events.getStream(id)).toEqual(stream);
				expect(await evu.events.getSnapshot(id, AGENT_SNAPSHOT_KIND)).toEqual(snapshot);
				expect((await evu.getConfig(id)).extensions).toEqual(["beta"]);
				expect(created).toEqual(["beta"]);
			} finally {
				await evu.close();
			}
		},
	);

	it("retains explicit extension order when a persisted parked run resumes after reopening", async () => {
		const { models, faux, modelRef } = setupModels();
		const storage = await makeTempDir("evu-extension-order-");
		const offered: string[][] = [];
		const resumed: string[] = [];
		const alpha = defineExtension({ name: "alpha", tools: [tool("alpha_tool")] });
		const beta = defineExtension({
			name: "beta",
			tools: [
				defineTool({
					name: "beta_tool",
					description: "Wait for a signal",
					parameters: Type.Object({}),
					async execute(_args, _api, call): Promise<ToolResult> {
						if (call.resumeCount === 0) return { park: { kind: "sleep", signals: ["continue"] } };
						resumed.push("beta");
						return { output: [{ type: "text", text: "resumed beta" }] };
					},
				}),
			],
		});
		faux.setResponses([
			(ctx) => {
				offered.push(getCurrentTools(ctx.messages).map((entry) => entry.name));
				return fauxAssistantMessage([fauxToolCall("beta_tool", {}, { id: "park" })], { stopReason: "toolUse" });
			},
			(ctx) => {
				offered.push(getCurrentTools(ctx.messages).map((entry) => entry.name));
				return fauxAssistantMessage("resumed in order");
			},
		]);
		const first = await createEvu({ storage, models, model: modelRef, durable: true, extensions: [alpha, beta] });
		const streamId = await first.createConversation({ config: { extensions: ["beta", "alpha"] } });
		const submission = await first.submit(streamId, "wait then continue");
		try {
			await expect
				.poll(async () => (await first.inspect()).find((run) => run.runId === submission.runId)?.state)
				.toBe("sleeping");
		} finally {
			await first.close();
		}
		const reopened = await createEvu({
			storage,
			models,
			model: modelRef,
			durable: true,
			extensions: [alpha, beta],
			config: { extensions: ["alpha"] },
		});
		try {
			expect((await reopened.getConfig(streamId)).extensions).toEqual(["beta", "alpha"]);
			await reopened.signal(submission.runId!, "continue", null);
			await reopened.engine.execution.waitForRun(submission.runId!);
			expect(resumed).toEqual(["beta"]);
			expect(offered).toEqual([
				["beta_tool", "alpha_tool"],
				["beta_tool", "alpha_tool"],
			]);
			expect(JSON.stringify((await reopened.view(streamId)).messages)).toContain("resumed in order");
		} finally {
			await reopened.close();
		}
	});
});
