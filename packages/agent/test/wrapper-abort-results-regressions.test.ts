import { describe, expect, it } from "vitest";
import { Type, fauxAssistantMessage, fauxToolCall } from "@evu/ai";
import { MemoryJournalBackend, asStepKey, createEmptyMemoryState } from "@evu/engine";
import { ToolResultEntry, createEvu, defineExtension, defineTool, wrapTool, type ToolResult } from "../src/index.ts";
import { setupModels } from "./helpers/fakes.ts";

const variants = ["valid", "invalid", "missing", "oversized", "error", "throw"] as const;
const scenarios = [false, true].flatMap((durable) =>
	["top", "direct", "steps"].flatMap((caller) =>
		[false, true].flatMap((ownSteps) =>
			[false, true].flatMap((abortInner) =>
				variants.map((variant) => ({ durable, caller, ownSteps, abortInner, variant })),
			),
		),
	),
);

describe("results returned after a wrapper aborts its inner signal", () => {
	it.each(scenarios)(
		"normalizes $variant ($durable, $caller, ownSteps=$ownSteps, abort=$abortInner)",
		async ({ durable, caller, ownSteps, abortInner, variant }) => {
			const { models, faux, modelRef } = setupModels();
			let afterCalls = 0;
			const typed = defineTool({
				name: "typed",
				description: "Returns a fixture after its wrapper signal settles",
				parameters: Type.Object({}),
				structuredOutputSchema: Type.Object({ ok: Type.Boolean() }),
				structuredOutputRequired: true,
				managesOwnSteps: ownSteps,
				outputLimits: { maxBytes: 8 },
				async execute(_args, _api, _call, signal): Promise<ToolResult> {
					if (abortInner) {
						await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
					}
					if (variant === "throw") throw new Error("x".repeat(100));
					if (variant === "missing") return {};
					if (variant === "invalid") return { structured: { ok: "wrong" } };
					return {
						structured: { ok: variant === "error" ? "error-details" : true },
						output: [{ type: "text", text: "z".repeat(variant === "valid" ? 4 : 100) }],
						...(variant === "error" ? { isError: true } : {}),
					};
				},
			});
			const outer = defineTool({
				name: "outer",
				description: "Calls the fixture through a nested host path",
				parameters: Type.Object({}),
				managesOwnSteps: caller === "steps",
				execute: (_args, api) => api.executeTool("typed", {}),
			});
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall(caller === "top" ? "typed" : "outer", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const evu = await createEvu({
				models,
				model: modelRef,
				durable,
				extensions: [
					defineExtension({
						name: "wrapper-results",
						tools: [typed, outer],
						toolWrappers: [
							wrapTool("typed", (next) => (args, api, call, signal) => {
								if (!abortInner) return next(args, api, call, signal);
								const controller = new AbortController();
								const pending = next(args, api, call, controller.signal);
								controller.abort(new Error("fixture-inner-abort"));
								return pending;
							}),
						],
						toolHooks: [
							{
								afterTool(call) {
									if (call.name === "typed") afterCalls++;
								},
							},
						],
					}),
				],
			});
			try {
				const result = await evu.prompt(await evu.createConversation(), "Run the fixture");
				expect(result.text).toBe("done");
				expect(afterCalls).toBe(abortInner ? 0 : 1);
				const entry = ToolResultEntry.decode(result.view.events.find(ToolResultEntry.is)!);
				const message = result.view.messages.find((item) => item.role === "toolResult")!;
				expect(entry.data.isError).toBe(["invalid", "missing", "error", "throw"].includes(variant));
				if (variant === "invalid" || variant === "missing") {
					expect(entry.data.structured).toBeUndefined();
					expect(entry.data.diagnostics).toContainEqual(
						expect.objectContaining({
							code: variant === "invalid" ? "invalid_structured_output" : "missing_structured_output",
						}),
					);
				} else if (variant !== "throw") {
					expect(entry.data.structured).toEqual({ ok: variant === "error" ? "error-details" : true });
				}
				if (["oversized", "error", "throw"].includes(variant)) {
					const first = message.content[0];
					expect(first?.type).toBe("text");
					if (first?.type === "text") expect(first.text.split("\n")[0]).toHaveLength(8);
					expect(entry.data.diagnostics).toContainEqual(expect.objectContaining({ code: "truncated" }));
				}
			} finally {
				await evu.close();
			}
		},
	);

	it.each([false, true])(
		"allows an explicit retry and preserves cached abort results (durable=%s)",
		async (durable) => {
			const { models, faux, modelRef } = setupModels();
			const shared = createEmptyMemoryState();
			const executed: number[] = [];
			const after: number[] = [];
			const firstResults: ToolResult[] = [];
			const extension = defineExtension({
				name: "retry-wrapper-results",
				tools: [
					defineTool({
						name: "typed",
						description: "Returns an invalid partial result after the first abort",
						parameters: Type.Object({ attempt: Type.Number() }),
						structuredOutputSchema: Type.Object({ ok: Type.Boolean() }),
						structuredOutputRequired: true,
						async execute({ attempt }, _api, _call, signal) {
							executed.push(attempt);
							if (attempt === 1) {
								await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
								return { structured: { ok: "partial" } };
							}
							return { structured: { ok: true } };
						},
					}),
					defineTool({
						name: "retry",
						description: "Explicitly retries the normalized failed result",
						parameters: Type.Object({}),
						managesOwnSteps: true,
						async execute(_args, api) {
							const first = await api.executeTool("typed", { attempt: 1 });
							firstResults.push(first);
							if (durable) await api.stepCtx.waitForSignal(asStepKey("retry"), "retry");
							const second = await api.executeTool("typed", { attempt: 2 });
							return {
								structured: { firstError: first.isError ?? false, second: second.structured ?? null },
								output: [{ type: "text", text: "retried" }],
							};
						},
					}),
				],
				toolWrappers: [
					wrapTool("typed", (next) => (args, api, call, signal) => {
						if (args.attempt !== 1) return next(args, api, call, signal);
						const controller = new AbortController();
						const pending = next(args, api, call, controller.signal);
						controller.abort(new Error("fixture-inner-abort"));
						return pending;
					}),
				],
				toolHooks: [
					{
						afterTool(call) {
							if (call.name === "typed") after.push(call.arguments.attempt as number);
						},
					},
				],
			});
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("retry", {})], { stopReason: "toolUse" }),
				fauxAssistantMessage("done"),
			]);
			const options = { models, model: modelRef, durable, extensions: [extension] };
			let evu = await createEvu({ ...options, ...(durable ? { storage: new MemoryJournalBackend({}, shared) } : {}) });
			try {
				const streamId = await evu.createConversation();
				const submission = await evu.submit(streamId, "Retry the fixture");
				if (durable) {
					await expect.poll(async () => (await evu.engine.execution.getRun(submission.runId!))?.state).toBe("sleeping");
					expect(executed).toEqual([1]);
					await evu.close();
					evu = await createEvu({ ...options, storage: new MemoryJournalBackend({}, shared) });
					await evu.signal(submission.runId!, "retry", null, "retry");
				}
				expect(await (await evu.submission(submission.id))!.wait()).toMatchObject({ state: "done" });
				expect(executed).toEqual([1, 2]);
				expect(after).toEqual([2]);
				expect(firstResults).toHaveLength(durable ? 2 : 1);
				for (const first of firstResults) {
					expect(first).toMatchObject({ isError: true });
					expect(first.structured).toBeUndefined();
					expect(first.diagnostics).toContainEqual(expect.objectContaining({ code: "invalid_structured_output" }));
				}
				const entry = ToolResultEntry.decode((await evu.view(streamId)).events.find(ToolResultEntry.is)!);
				expect(entry.data.structured).toEqual({ firstError: true, second: { ok: true } });
			} finally {
				await evu.close();
			}
		},
	);
});
