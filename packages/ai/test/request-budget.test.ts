import { expect, test } from "vitest";
import {
	adjustMaxTokensForThinking,
	buildBaseOptions,
	clampMaxTokensToContext,
	clampReasoning,
} from "../src/api/shared/simple-options.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-completions"> = {
	id: "budget",
	name: "Budget",
	api: "openai-completions",
	provider: "local",
	baseUrl: "http://localhost",
	input: ["text"],
	reasoning: false,
	contextWindow: 200000,
	maxTokens: 150000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

test("output budgets retain tokenizer headroom without consuming the final answer allowance", () => {
	for (const [contextWindow, input, expected] of [
		[200000, 100000, 85000],
		[200000, 180000, 15904],
		[500000, 450000, 32768],
	] as const) {
		const context = normalizeContext({ messages: [{ role: "user", content: "x".repeat(input * 3.5), timestamp: 1 }] });
		expect(clampMaxTokensToContext({ ...model, contextWindow }, context, model.maxTokens)).toBe(expected);
	}
});

test("simple options forward the request-scoped continuation switch", () => {
	expect(
		buildBaseOptions(model, normalizeContext({ messages: [] }), { disableContinuation: true }).disableContinuation,
	).toBe(true);
});

test("models without a context limit retain the caller cap and request at least one token", () => {
	const context = normalizeContext({ messages: [] });
	for (const contextWindow of [0, -1]) {
		expect(clampMaxTokensToContext({ ...model, contextWindow }, context, 81)).toBe(81);
		expect(clampMaxTokensToContext({ ...model, contextWindow }, context, 0)).toBe(1);
	}
});

test("an omitted response cap keeps thinking within the model ceiling", () => {
	expect(adjustMaxTokensForThinking(undefined, 20000, "medium")).toEqual({
		maxTokens: 20000,
		thinkingBudget: 8192,
	});
	expect(adjustMaxTokensForThinking(undefined, 4000, "high")).toEqual({
		maxTokens: 4000,
		thinkingBudget: 2976,
	});
	expect(adjustMaxTokensForThinking(undefined, 512, "low")).toEqual({ maxTokens: 512, thinkingBudget: 0 });
});

test("explicit answer caps share the model ceiling with custom thinking budgets", () => {
	expect(adjustMaxTokensForThinking(2000, 10000, "low", { low: 3000 })).toEqual({
		maxTokens: 5000,
		thinkingBudget: 3000,
	});
	expect(adjustMaxTokensForThinking(2000, 4000, "low", { low: 3000 })).toEqual({
		maxTokens: 4000,
		thinkingBudget: 3000,
	});
	expect(adjustMaxTokensForThinking(2000, 3000, "low", { low: 3000 })).toEqual({
		maxTokens: 3000,
		thinkingBudget: 1976,
	});
});

test("extended effort levels use the high budget for APIs with budget-based thinking", () => {
	for (const level of ["xhigh", "max"] as const) {
		expect(clampReasoning(level)).toBe("high");
		expect(adjustMaxTokensForThinking(undefined, 50000, level, { high: 9000 })).toEqual({
			maxTokens: 50000,
			thinkingBudget: 9000,
		});
	}
	expect(clampReasoning(undefined)).toBeUndefined();
});
