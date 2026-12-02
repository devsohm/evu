import { fauxAssistantMessage, fauxToolCall, Type } from "@evu/ai";
import { describe, expect, it, vi } from "vitest";
import { createEvu, defineTool, type EvuReport } from "../src/index.ts";
import { CANCEL_COMPENSATION_TIMEOUT_MS } from "../src/turn/tool-waves.ts";
import { setupModels } from "./helpers/fakes.ts";

describe("tool cancellation cleanup", () => {
	it.each([false, true])("settles after an uncooperative cleanup times out (durable=%s)", async (durable) => {
		const { models, faux, modelRef } = setupModels();
		const started = Promise.withResolvers<void>();
		const cleanup = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		const reports: EvuReport[] = [];
		const tool = defineTool({
			name: "hold",
			description: "Waits for the caller to cancel",
			parameters: Type.Object({}),
			replay: "safe",
			async execute(_args, _api, _call, signal) {
				started.resolve();
				await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
				return {};
			},
			async cancel(_call, _api, signal) {
				cleanup.resolve(signal);
				await release.promise;
			},
		});
		faux.setResponses([fauxAssistantMessage([fauxToolCall("hold", {})], { stopReason: "toolUse" })]);
		const evu = await createEvu({
			durable,
			models,
			model: modelRef,
			onReport(report) {
				reports.push(report);
			},
			extensions: [{ name: "cleanup", tools: [tool] }],
		});
		try {
			const stream = await evu.createConversation();
			const submission = await evu.submit(stream, "cancel this turn");
			await started.promise;
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			await evu.abort(stream);
			const cleanupSignal = await cleanup.promise;
			expect(cleanupSignal.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(CANCEL_COMPENSATION_TIMEOUT_MS);
			expect(cleanupSignal.reason).toEqual(new Error("Cancel timed out"));
			vi.useRealTimers();

			await expect
				.poll(() => evu.engine.execution.getRun(submission.runId!), { timeout: 300 })
				.toMatchObject({ state: "terminal", outcome: { status: "cancelled" } });
			expect(await submission.wait()).toMatchObject({ state: "unanswered" });
			expect(reports).toContainEqual({
				type: "tool_cancel_error",
				detail: "hold",
				error: cleanupSignal.reason,
			});
		} finally {
			release.resolve();
			vi.useRealTimers();
			await evu.close();
		}
	});
});
