import { expect, test } from "vitest";
import { classify } from "../src/api/typesafe/system-one.ts";
import type { ClassifierModel } from "../src/types.ts";

test.each([false, true])("classifier header removal preserves only caller additions, trace: %s", async (trace) => {
	const model: ClassifierModel<"typesafe-system-one"> = {
		type: "classifier",
		api: "typesafe-system-one",
		provider: "local",
		id: "local-classifier",
		name: "Local classifier",
		baseUrl: "https://classifier.invalid",
		input: ["text"],
		contextWindow: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		headers: { "X-Model-Header": "removed" },
	};
	const requests: Record<string, string>[] = [];
	const result = await classify(
		model,
		{
			state: { ready: true },
			questions: { ready: { type: "bool", instructions: "Ready?", criteria: { true: "Ready", false: "Waiting" } } },
		},
		{
			apiKey: "offline",
			maxRetries: 0,
			headers: {
				"user-agent": null,
				"CONTENT-TYPE": null,
				Authorization: null,
				"x-model-header": null,
				...(trace ? { "X-Trace": "caller" } : {}),
			},
			fetch: async (_url, request) => {
				requests.push(Object.fromEntries(new Headers(request?.headers)));
				return Response.json({ answers: { ready: { type: "noul", noul: 1 } } });
			},
		},
	);
	expect(result).toMatchObject({ stopReason: "stop", answers: { ready: { type: "bool", probability: 1 } } });
	expect(requests).toEqual([trace ? { "x-trace": "caller" } : {}]);
});
