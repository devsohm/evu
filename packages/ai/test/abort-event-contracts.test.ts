import { getEventListeners } from "node:events";
import { expect, test } from "vitest";
import { clampThinkingLevel } from "../src/model-registry.ts";
import type { Model } from "../src/types.ts";
import { raceWithAbortSignal } from "../src/utils/abort.ts";

test("a reasonless abort event rejects with AbortError and releases its listener", async () => {
	const cancellation = new AbortController();
	const work = Promise.withResolvers<number>();
	const outcome = raceWithAbortSignal(work.promise, cancellation.signal);
	const rejected = expect(outcome).rejects.toMatchObject({ name: "AbortError", message: "The operation was aborted" });
	expect(getEventListeners(cancellation.signal, "abort")).toHaveLength(1);
	cancellation.signal.dispatchEvent(new Event("abort"));
	await rejected;
	expect(getEventListeners(cancellation.signal, "abort")).toHaveLength(0);
	work.resolve(42);
	await expect(work.promise).resolves.toBe(42);
});

test.each([false, true])("unknown JavaScript thinking levels fall back to a supported level, empty=%s", (empty) => {
	const model: Model<"local"> = {
		id: "thinking-input",
		name: "Thinking input",
		api: "local",
		provider: "local",
		baseUrl: "",
		reasoning: true,
		input: ["text"],
		contextWindow: 100,
		maxTokens: 10,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		thinkingLevelMap: empty
			? { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null }
			: { off: null, minimal: null },
	};
	expect(Reflect.apply(clampThinkingLevel, undefined, [model, "unknown-level"])).toBe(empty ? "off" : "low");
});
