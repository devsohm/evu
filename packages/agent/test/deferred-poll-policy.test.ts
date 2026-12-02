import { fauxAssistantMessage } from "@evu/ai";
import { createEngine, memoryBackend } from "@evu/engine";
import { expect, it } from "vitest";
import { createEvu } from "../src/index.ts";
import { setupModels } from "./helpers/fakes.ts";

it.each([
	{ policy: "default", initialLimit: undefined },
	{ policy: "explicit", initialLimit: 5 },
])("preserves the $policy deferred poll limit while the turn is parked", async ({ initialLimit }) => {
	let time = 1_000;
	const now = () => time;
	const engine = await createEngine(memoryBackend({ now }), { now });
	const { models, faux, modelRef } = setupModels({ deferred: { pendingFetches: 0, pollAfterMs: 100 } });
	const evu = await createEvu({ engine, models, model: modelRef, now, config: { streamOptions: { deferred: true } } });

	try {
		const streamId = await evu.createConversation({ config: { maxDeferredPolls: initialLimit } });
		faux.setResponses([fauxAssistantMessage("First response"), fauxAssistantMessage("Second response")]);

		const inFlight = await evu.submit(streamId, "Start a deferred response");
		await expect
			.poll(async () => (await evu.inspect()).find((run) => run.runId === inFlight.runId)?.state)
			.toBe("sleeping");
		expect(faux.state.deferredFetchCount).toBe(0);

		await evu.configure(streamId, { maxDeferredPolls: 0 });
		time += 250;
		await engine.execution.wake();
		expect(await inFlight.wait(AbortSignal.timeout(1_500))).toMatchObject({ state: "done" });
		expect(faux.state.deferredFetchCount).toBe(1);
		expect(faux.state.cancelledDeferred).toHaveLength(0);

		const nextTurn = await evu.submit(streamId, "Use the new poll limit");
		expect(await nextTurn.wait(AbortSignal.timeout(1_500))).toMatchObject({
			state: "unanswered",
			reason: "Deferred provider response exceeded max polls (0)",
		});
		expect(faux.state.deferredFetchCount).toBe(1);
		expect(faux.state.cancelledDeferred).toHaveLength(1);
	} finally {
		await evu.close();
		await engine.close();
	}
});
