import { expect, test } from "vitest";
import { classify } from "../src/api/typesafe/system-one.ts";
import type { ClassifierContext, ClassifierModel } from "../src/types.ts";

test("a classifier payload replacement is reused on retry without changing its input context", async () => {
	const model: ClassifierModel<"typesafe-system-one"> = {
		type: "classifier",
		api: "typesafe-system-one",
		provider: "local",
		id: "original",
		name: "Original",
		baseUrl: "https://provider.invalid",
		input: ["text"],
		contextWindow: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const context: ClassifierContext = {
		state: { phase: "original" },
		questions: { ready: { type: "bool", instructions: "Ready?", criteria: { true: "Ready", false: "Waiting" } } },
	};
	const original = structuredClone(context),
		bodies: unknown[] = [],
		statuses: number[] = [];
	const replacement = {
		model: "routed-model",
		state: { phase: "replacement" },
		questions: { ready: { ...context.questions.ready, type: "noul" } },
	};
	let hooks = 0;
	const result = await classify(model, context, {
		apiKey: "offline",
		maxRetries: 1,
		maxRetryDelayMs: 0,
		onPayload: async (payload) => {
			hooks++;
			expect(payload).toMatchObject({ model: model.id, state: context.state });
			return replacement;
		},
		onResponse: ({ status }) => {
			statuses.push(status);
		},
		fetch: async (_url, request) => {
			bodies.push(JSON.parse(String(request?.body)));
			return bodies.length === 1
				? new Response("Retry once", { status: 503, headers: { "retry-after-ms": "0" } })
				: Response.json({ answers: { ready: { type: "noul", noul: 0.75 } } });
		},
	});
	expect(result).toMatchObject({ stopReason: "stop", answers: { ready: { type: "bool", probability: 0.75 } } });
	expect(bodies).toEqual([replacement, replacement]);
	expect(hooks).toBe(1);
	expect(statuses).toEqual([503, 200]);
	expect(context).toEqual(original);
});
