import { describe, expect, it } from "vitest";
import { Type, fauxAssistantMessage, fauxToolCall } from "@evu/ai";
import { MemoryJournalBackend, asStepKey, createEmptyMemoryState } from "@evu/engine";
import { ToolResultEntry, createEvu, defineExtension, defineTool } from "../src/index.ts";
import { setupModels } from "./helpers/fakes.ts";

describe("tool hook boundaries", () => {
	it.each([false, true])(
		"serializes rewritten declared paths and retains unrelated parallelism (durable=%s)",
		async (durable) => {
			for (const scenario of [
				{ declaredPaths: true, hook: true, expectedRead: 1 },
				{ declaredPaths: true, hook: false, expectedRead: 0 },
				{ declaredPaths: false, hook: true, expectedRead: 0 },
			]) {
				const { models, faux, modelRef } = setupModels();
				let value = 0;
				const reads: number[] = [];
				const executedPaths: string[] = [];
				const writer = defineTool({
					name: "write_path",
					description: "Updates a value after yielding",
					parameters: Type.Object({ path: Type.String() }),
					...(scenario.declaredPaths ? { mutates: ({ path }: { path: string }) => [path] } : {}),
					async execute({ path }) {
						executedPaths.push(path);
						await new Promise<void>((resolve) => setImmediate(resolve));
						value = 1;
						return {};
					},
				});
				const reader = defineTool({
					name: "read_path",
					description: "Reads the current value",
					parameters: Type.Object({ path: Type.String() }),
					...(scenario.declaredPaths ? { reads: ({ path }: { path: string }) => [path] } : {}),
					async execute({ path }) {
						executedPaths.push(path);
						reads.push(value);
						return {};
					},
				});
				faux.setResponses([
					fauxAssistantMessage([fauxToolCall("write_path", { path: "a" }), fauxToolCall("read_path", { path: "b" })], {
						stopReason: "toolUse",
					}),
					fauxAssistantMessage("finished"),
				]);
				const evu = await createEvu({
					models,
					model: modelRef,
					durable,
					extensions: [
						defineExtension({
							name: "path-tools",
							tools: [writer, reader],
							...(scenario.hook
								? { toolHooks: [{ beforeTool: () => ({ decision: "allow" as const, args: { path: "shared" } }) }] }
								: {}),
						}),
					],
				});
				try {
					const result = await evu.prompt(await evu.createConversation(), "Write, then read");
					expect(result.text).toBe("finished");
					expect(reads).toEqual([scenario.expectedRead]);
					expect(executedPaths).toEqual(scenario.hook ? ["shared", "shared"] : ["a", "b"]);
				} finally {
					await evu.close();
				}
			}
		},
	);

	it.each([
		{ durable: false, nested: false },
		{ durable: true, nested: false },
		{ durable: false, nested: true },
		{ durable: true, nested: true },
	])("validates the final afterTool structured result ($durable, nested=$nested)", async ({ durable, nested }) => {
		for (const replacement of ["invalid", "missing", "valid"] as const) {
			const { models, faux, modelRef } = setupModels();
			const typed = defineTool({
				name: "typed",
				description: "Returns a required Boolean result",
				parameters: Type.Object({}),
				structuredOutputSchema: Type.Object({ ok: Type.Boolean() }),
				structuredOutputRequired: true,
				async execute() {
					return { structured: { ok: true } };
				},
			});
			const outer = defineTool({
				name: "outer",
				description: "Calls the typed tool directly",
				parameters: Type.Object({}),
				execute: (_args, api) => api.executeTool("typed", {}),
			});
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall(nested ? "outer" : "typed", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("finished"),
			]);
			const evu = await createEvu({
				models,
				model: modelRef,
				durable,
				extensions: [
					defineExtension({
						name: "structured-tools",
						tools: [typed, outer],
						toolHooks: [
							{
								afterTool(call, result) {
									if (call.name !== "typed") return undefined;
									if (replacement === "missing") return {};
									return { ...result, structured: { ok: replacement === "valid" ? false : "wrong" } };
								},
							},
						],
					}),
				],
			});
			try {
				const result = await evu.prompt(await evu.createConversation(), "Run the tool");
				const entry = ToolResultEntry.decode(result.view.events.find(ToolResultEntry.is)!);
				if (replacement === "valid") {
					expect(entry.data.isError).toBe(false);
					expect(entry.data.structured).toEqual({ ok: false });
				} else {
					expect(entry.data.isError).toBe(true);
					expect(entry.data.structured).toBeUndefined();
					expect(entry.data.diagnostics).toContainEqual(
						expect.objectContaining({
							code: replacement === "missing" ? "missing_structured_output" : "invalid_structured_output",
						}),
					);
				}
			} finally {
				await evu.close();
			}
		}
	});

	it("replays recorded parallel waves and hook results after tool definitions become stricter", async () => {
		const { models, faux, modelRef } = setupModels();
		const shared = createEmptyMemoryState();
		let executions = 0;
		let transformations = 0;
		const extension = (strict: boolean) =>
			defineExtension({
				name: "replayed-tools",
				tools: [
					defineTool({
						name: "typed_path",
						description: "Returns a structured value",
						parameters: Type.Object({ path: Type.String() }),
						...(strict
							? {
									mutates: ({ path }: { path: string }) => [path],
									structuredOutputSchema: Type.Object({ ok: Type.Boolean() }),
									structuredOutputRequired: true,
								}
							: {}),
						async execute() {
							executions++;
							return { structured: { ok: true } };
						},
					}),
				],
				toolHooks: [
					{
						beforeTool: () => ({ decision: "allow", args: { path: "shared" } }),
						afterTool(_call, result) {
							transformations++;
							return { ...result, structured: { ok: "legacy" } };
						},
					},
				],
				generationHooks: [
					{
						onYield: () => ({ tasks: [{ handler: "boundary_pause", input: null }] }),
					},
				],
				handlers: [
					{
						name: "boundary_pause",
						version: 1,
						async run(ctx) {
							await ctx.waitForSignal(asStepKey("finish"), "finish");
							return null;
						},
					},
				],
			});
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("typed_path", { path: "a" }), fauxToolCall("typed_path", { path: "b" })], {
				stopReason: "toolUse",
			}),
			fauxAssistantMessage("finished"),
		]);
		const backend = new MemoryJournalBackend({}, shared);
		const initial = await createEvu({
			storage: backend,
			durable: true,
			models,
			model: modelRef,
			extensions: [extension(false)],
		});
		try {
			const streamId = await initial.createConversation();
			const submission = await initial.submit(streamId, "Run the tools");
			await expect
				.poll(async () => (await initial.inspect()).find((run) => run.handlerName === "boundary_pause")?.state)
				.toBe("sleeping");
			const child = (await initial.inspect()).find((run) => run.handlerName === "boundary_pause")!;
			const plan = (await backend.getJournal(submission.runId!)).find((row) => row.stepKey === "step:0:plan_waves");
			expect(plan?.value).toEqual([
				[
					{ callIndex: 0, toolName: "typed_path" },
					{ callIndex: 1, toolName: "typed_path" },
				],
			]);
			const originalResults = (await initial.view(streamId)).events.filter(ToolResultEntry.is);
			expect(originalResults.map((entry) => ToolResultEntry.decode(entry).data)).toEqual([
				expect.objectContaining({ isError: false, structured: { ok: "legacy" } }),
				expect.objectContaining({ isError: false, structured: { ok: "legacy" } }),
			]);
			await initial.close();
			const restored = await createEvu({
				storage: new MemoryJournalBackend({}, shared),
				durable: true,
				models,
				model: modelRef,
				extensions: [extension(true)],
			});
			try {
				await restored.signal(child.runId, "finish", null, "finish");
				await restored.waitForIdle(streamId);
				expect(await (await restored.submission(submission.id))!.wait()).toMatchObject({ state: "done" });
				expect((await restored.view(streamId)).events.filter(ToolResultEntry.is)).toEqual(originalResults);
				expect(executions).toBe(2);
				expect(transformations).toBe(2);
			} finally {
				await restored.close();
			}
		} finally {
			await initial.close();
		}
	});
});
