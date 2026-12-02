import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import "fake-indexeddb/auto";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentTools, Type } from "@evu/ai";
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@evu/codemode";
import { asStepKey } from "@evu/engine";
import { toBase64 } from "@evu/images/fit";
import { createNodePhotonImages } from "@evu/images/node";
import { PhotonImage } from "@silvia-odwyer/photon/photon_rs.js";
import { afterEach, describe, expect, it } from "vitest";
import { createCodemodeExtension } from "../src/integrations/codemode.ts";
import {
	createEvu,
	createBrowserAgent,
	createCodingAgent,
	createServerAgent,
	defineExtension,
	defineTool,
	fitImagesExtension,
	subagentExtension,
	toolNamespace,
	toolSearchExtension,
	wrapTool,
} from "../src/index.ts";
import { createWorkflowApp } from "../src/integrations/workflow.ts";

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

function setupModels() {
	const models = createModels();
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{
				id: "faux-1",
				contextWindow: 16_000,
				maxTokens: 2000,
				input: ["text", "image"],
				inputLimits: { images: { resize: { maxWidth: 4, maxHeight: 4, maxBytes: 100_000 } } },
			},
		],
	});
	models.setProvider(faux.provider);
	return { models, faux, modelRef: { provider: "faux", modelId: "faux-1" } };
}

describe("@evu/agent extensions and presets", () => {
	it("discovers deferred tools via BM25 toolSearchExtension and unlocks them on the next call", async () => {
		const { models, faux, modelRef } = setupModels();
		const deferredExt = defineExtension({
			name: "github",
			namespace: toolNamespace("github", "GitHub issues and pull requests"),
			tools: [
				defineTool({
					name: "github__create_pull_request",
					description: "Creates a new GitHub pull request with title and body",
					parameters: Type.Object({ title: Type.String() }),
					deferred: true,
					async execute({ title }) {
						return { output: [{ type: "text", text: `PR created: ${title}` }] };
					},
				}),
				defineTool({
					name: "weather__forecast",
					description: "Gets daily temperature forecast",
					parameters: Type.Object({ city: Type.String() }),
					deferred: true,
					async execute({ city }) {
						return { output: [{ type: "text", text: `Sunny in ${city}` }] };
					},
				}),
			],
		});

		const offeredPerStep: string[][] = [];
		faux.setResponses([
			(ctx) => {
				offeredPerStep.push(getCurrentTools(ctx.messages).map((t) => t.name));
				return fauxAssistantMessage([fauxToolCall("tool_search", { query: "pull request" }, { id: "s1" })], {
					stopReason: "toolUse",
				});
			},
			(ctx) => {
				offeredPerStep.push(getCurrentTools(ctx.messages).map((t) => t.name));
				return fauxAssistantMessage(
					[fauxToolCall("github__create_pull_request", { title: "Add pluggable engine" }, { id: "s2" })],
					{ stopReason: "toolUse" },
				);
			},
			fauxAssistantMessage("Created the pull request."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: false,
			extensions: [toolSearchExtension(), deferredExt],
		});
		try {
			const conv = await evu.createConversation();
			const res = await evu.prompt(conv, "Open a PR");
			expect(res.text).toBe("Created the pull request.");
			expect(offeredPerStep[0]).toEqual(["tool_search"]);
			expect(offeredPerStep[1]).toContain("github__create_pull_request");
		} finally {
			await evu.close();
		}
	});

	it("runs isolated child conversations through subagentExtension", async () => {
		const { models, faux, modelRef } = setupModels();
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("subagent", { task: "Summarize module X" }, { id: "sub1" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("Module X handles durable step journaling."),
			fauxAssistantMessage("Subagent reported: Module X handles durable step journaling."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [subagentExtension()],
		});
		try {
			const conv = await evu.createConversation();
			const res = await evu.prompt(conv, "Ask a subagent about module X");
			expect(res.text).toBe("Subagent reported: Module X handles durable step journaling.");
			expect((await evu.inspect()).filter((run) => run.parentRunId !== undefined)).toHaveLength(1);
			expect(res.view.messages.find((message) => message.role === "toolResult")).toMatchObject({
				toolCallId: "sub1",
				isError: false,
				content: [{ type: "text", text: "Module X handles durable step journaling." }],
			});
		} finally {
			await evu.close();
		}
	});

	it.each([false, true])(
		"returns the delegated run's final answer after a child follow-up (durable=%s)",
		async (durable) => {
			const { models, faux, modelRef } = setupModels();
			const resuming = Promise.withResolvers<void>();
			const resumeParent = Promise.withResolvers<void>();
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("subagent", { task: "Return the first answer." }, { id: "delegate" })], {
					stopReason: "toolUse",
				}),
				fauxAssistantMessage("First child answer."),
				fauxAssistantMessage("Later child answer."),
				fauxAssistantMessage("Parent answer."),
			]);
			const evu = await createEvu({
				models,
				model: modelRef,
				durable,
				extensions: [
					subagentExtension(),
					defineExtension({
						name: "pause-subagent-resume",
						toolWrappers: [
							wrapTool("subagent", (next) => async (args, api, call, signal) => {
								if (call.resumeCount === 1) {
									resuming.resolve();
									await resumeParent.promise;
								}
								return next(args, api, call, signal);
							}),
						],
					}),
				],
			});
			try {
				const parent = await evu.createConversation();
				const parentPrompt = evu.prompt(parent, "Delegate a task.");
				await expect(Promise.race([resuming.promise, parentPrompt])).resolves.toBeUndefined();
				const childRun = (await evu.inspect()).find((run) => run.parentRunId !== undefined);
				if (!childRun) throw new Error("Expected a delegated run before resuming the parent.");
				expect(childRun.outcome?.status).toBe("completed");
				expect((await evu.prompt(childRun.streamId, "Return a follow-up answer.")).text).toBe("Later child answer.");
				resumeParent.resolve();
				const result = await parentPrompt;
				expect(result.text).toBe("Parent answer.");
				expect(result.view.messages.find((message) => message.role === "toolResult")).toMatchObject({
					toolCallId: "delegate",
					isError: false,
					content: [{ type: "text", text: "First child answer." }],
				});
			} finally {
				resumeParent.resolve();
				await evu.close();
			}
		},
	);

	it("fits oversized tool-output images with fitImagesExtension and real Photon WASM", async () => {
		const { models, faux, modelRef } = setupModels();
		const processor = await createNodePhotonImages({ worker: false });
		const pixels = new Uint8Array(8 * 8 * 4).fill(200);
		const img = new PhotonImage(pixels, 8, 8);
		const pngBytes = img.get_bytes();
		img.free();

		const screenshotExt = defineExtension({
			name: "screenshot",
			tools: [
				defineTool({
					name: "capture",
					description: "Returns an 8x8 PNG",
					parameters: Type.Object({}),
					async execute() {
						return { output: [{ type: "image", data: toBase64(pngBytes), mimeType: "image/png" }] };
					},
				}),
			],
		});

		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("capture", {}, { id: "img1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Saw the resized screenshot."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: false,
			extensions: [screenshotExt, fitImagesExtension(processor)],
		});
		try {
			const conv = await evu.createConversation();
			const res = await evu.prompt(conv, "Take a screenshot");
			expect(res.text).toBe("Saw the resized screenshot.");
			const tr = res.view.messages.find((m) => m.role === "toolResult");
			expect(tr && tr.role === "toolResult" && JSON.stringify(tr.content)).toContain("Resized from 8x8 to 4x4");
		} finally {
			await evu.close();
		}
	});

	it("executes QuickJS Code Mode scripts with durable tool calls and fork-rewindable store", async () => {
		const { models, faux, modelRef } = setupModels();
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		const helperExt = defineExtension({
			name: "calc",
			namespace: toolNamespace("calc", "Math helpers"),
			tools: [
				defineTool({
					name: "add",
					description: "Adds two integers",
					parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
					structuredOutputSchema: Type.Number(),
					async execute({ a, b }) {
						return { output: [{ type: "text", text: String(a + b) }], structured: a + b };
					},
				}),
			],
		});

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"codemode",
						{
							code: `
								const sum = await tools.add({ a: 19, b: 23 });
								store("answer", sum);
								return { sum, loaded: load("answer") };
							`,
						},
						{ id: "cm1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Stored 42 in Code Mode."),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"codemode",
						{
							code: `
								store("answer", 99);
								return load("answer");
							`,
						},
						{ id: "cm2" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Updated store to 99."),
			fauxAssistantMessage(
				[
					fauxToolCall(
						"codemode",
						{
							code: `return { fromFork: load("answer") };`,
						},
						{ id: "cm3" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Fork still sees 42."),
		]);

		const evu = await createEvu({
			models,
			model: modelRef,
			durable: true,
			extensions: [helperExt, createCodemodeExtension({ sandbox, models: true })],
		});
		try {
			const conv = await evu.createConversation();
			const first = await evu.prompt(conv, "Compute 19+23 and store it");
			expect(first.text).toBe("Stored 42 in Code Mode.");
			const forkSeq = first.view.atSeq;

			await evu.prompt(conv, "Overwrite answer with 99");

			const forked = await evu.forkConversation(conv, forkSeq);
			const forkTurn = await evu.prompt(forked, "Read answer from fork");
			expect(forkTurn.text).toBe("Fork still sees 42.");
			const tr = forkTurn.view.messages.filter((m) => m.role === "toolResult").at(-1);
			const textBlock = tr && tr.role === "toolResult" ? tr.content.find((b) => b.type === "text") : undefined;
			expect(textBlock && textBlock.type === "text" ? textBlock.text : "").toContain('"fromFork":42');
		} finally {
			await evu.close();
		}
	});

	it("supports createCodingAgent, createBrowserAgent, createServerAgent, and createWorkflowApp presets", async () => {
		const dir = await makeTempDir("evu-presets-");
		const { models, faux, modelRef } = setupModels();
		faux.setResponses([
			fauxAssistantMessage("Coding preset ok."),
			fauxAssistantMessage("Browser preset ok."),
			fauxAssistantMessage("Server preset ok."),
		]);

		const coding = await createCodingAgent({
			cwd: dir,
			storage: path.join(dir, "coding-sessions"),
			models,
			model: modelRef,
		});
		expect(coding.durable).toBe(false);
		expect(coding.env?.cwd).toBe(dir);
		const c1 = await coding.createConversation();
		expect((await coding.prompt(c1, "hi")).text).toBe("Coding preset ok.");
		await coding.close();

		const browser = await createBrowserAgent({
			storage: `indexeddb://evu-browser-preset-${Date.now()}`,
			models,
			model: modelRef,
		});
		expect(browser.durable).toBe(false);
		const c2 = await browser.createConversation();
		expect((await browser.prompt(c2, "hi")).text).toBe("Browser preset ok.");
		await browser.close();

		const server = await createServerAgent({
			storage: path.join(dir, "server.sqlite"),
			models,
			model: modelRef,
		});
		expect(server.durable).toBe(true);
		const c3 = await server.createConversation();
		expect((await server.prompt(c3, "hi")).text).toBe("Server preset ok.");
		await server.close();

		const workflow = await createWorkflowApp({
			storage: path.join(dir, "workflow.sqlite"),
			handlers: [
				{
					name: "deploy.pipeline",
					version: 1,
					async run(ctx, input) {
						const build = await ctx.step(asStepKey("build"), "safe", async () => ({ ok: true, input }), {
							kind: "custom",
						});
						const sig = await ctx.waitForSignal(asStepKey("approval"), "go");
						return {
							buildOk: build.status === "completed",
							approved: sig.status === "signaled" ? sig.value : null,
						};
					},
				},
			],
		});
		try {
			const started = await workflow.start("deploy.pipeline", { sha: "abc123" });
			await new Promise((r) => setTimeout(r, 30));
			await workflow.signal(started.runId, "go", { by: "ops" });
			const out = await started.join();
			expect(out).toEqual({
				status: "completed",
				value: { buildOk: true, approved: { by: "ops" } },
			});
		} finally {
			await workflow.close();
		}
	});
});
