import { afterEach, expect, test, vi } from "vitest";
import { convertTools, getGoogleBudget, retryGoogleRequest } from "../src/api/google/shared.ts";
import type { Model, Tool } from "../src/types.ts";

const model: Model<"google-generative-ai"> = {
	id: "local",
	name: "Local",
	provider: "google",
	api: "google-generative-ai",
	baseUrl: "http://localhost",
	reasoning: false,
	input: ["text"],
	contextWindow: 100,
	maxTokens: 10,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

afterEach(() => vi.useRealTimers());

test.each([
	["gemini-2.5-pro", [128, 2048, 8192, 32768, 32768]],
	["gemini-2.5-flash-lite", [512, 2048, 8192, 24576, 24576]],
	["gemini-2.5-flash", [128, 2048, 8192, 24576, 24576]],
	["unknown", [-1, -1, -1, -1, -1]],
] as const)("the public Google budget helper handles every level for %s", (id, expected) => {
	const levels = ["minimal", "low", "medium", "high", "xhigh"] as const;
	expect(levels.map((level) => getGoogleBudget({ ...model, id }, level))).toEqual(expected);
	for (const level of levels)
		expect(getGoogleBudget({ ...model, id }, level, { minimal: 0, low: 0, medium: 0, high: 0 })).toBe(0);
});

test("legacy Google declarations remove schema metadata without mutating the JSON-schema declaration", () => {
	const tool: Tool = {
		name: "inspect",
		description: "Inspect a value",
		parameters: {
			type: "object",
			$schema: "https://json-schema.org/draft/2020-12/schema",
			$id: "urn:local:inspect",
			$anchor: "inspect",
			$dynamicAnchor: "dynamicInspect",
			$vocabulary: { "urn:local:vocabulary": true },
			$comment: "Local metadata",
			$defs: { Value: { type: "string" } },
			definitions: { Legacy: { type: "string" } },
			properties: { value: { type: "string", $comment: "Field metadata", description: "A value" } },
			required: ["value"],
		},
	};
	const before = structuredClone(tool.parameters);
	expect(convertTools([tool], true, false)).toEqual([
		{
			functionDeclarations: [
				{
					name: "inspect",
					description: "Inspect a value",
					parameters: {
						type: "object",
						properties: { value: { type: "string", description: "A value" } },
						required: ["value"],
					},
				},
			],
		},
	]);
	expect(convertTools([tool], false, false)?.[0]?.functionDeclarations[0]?.parametersJsonSchema).toEqual(before);
	expect(tool.parameters).toEqual(before);
});

test("Google retries honor an existing SDK millisecond header", async () => {
	vi.useFakeTimers();
	const started = Date.now(),
		times: number[] = [];
	const failure = Object.assign(new Error("Busy"), { status: 429, headers: new Headers({ "retry-after-ms": "25" }) });
	const pending = retryGoogleRequest(
		async () => {
			times.push(Date.now() - started);
			if (times.length === 1) throw failure;
			return "Ready";
		},
		model,
		{ maxRetries: 1 },
	);
	await vi.advanceTimersByTimeAsync(24);
	expect(times).toEqual([0]);
	await vi.advanceTimersByTimeAsync(1);
	expect(await pending).toBe("Ready");
	expect(times).toEqual([0, 25]);
});

test("a Google SDK refusal header prevents a retry of a server failure", async () => {
	const failure = Object.assign(new Error("Do not retry"), {
		status: 503,
		headers: new Headers({ "x-should-retry": "false" }),
	});
	let calls = 0;
	await expect(
		retryGoogleRequest(
			async () => {
				calls++;
				throw failure;
			},
			model,
			{ maxRetries: 2 },
		),
	).rejects.toBe(failure);
	expect(calls).toBe(1);
});
