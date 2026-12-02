import { expect, test } from "vitest";
import { classify, renderQuestion } from "../src/api/llama-cpp/classify.ts";
import type { ClassifierContext, ClassifierModel, FetchFunction } from "../src/types.ts";

function model(id: string): ClassifierModel<"llama-cpp-classify"> {
	return {
		type: "classifier",
		api: "llama-cpp-classify",
		provider: "local",
		id,
		name: id,
		baseUrl: `https://${id}.invalid/v1`,
		input: ["text"],
		contextWindow: 4096,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}
const questions: ClassifierContext["questions"] = {
	ok: { type: "bool", instructions: "Ready?", criteria: { true: "Ready", false: "Waiting" } },
	rank: { type: "score", instructions: "How ready?", criteria: ["Low", "Middle", "High"] },
	pick: { type: "choice", instructions: "Choose", criteria: { one: "First", two: "Second" } },
};
const tokenIds: Record<string, number> = { Yes: 100, No: 101, "0": 48, "1": 49, "2": 50, A: 65, B: 66 };
function transport(completion: (body: Record<string, unknown>) => Response, failToken?: () => boolean): FetchFunction {
	return async (url, init) => {
		const path = new URL(String(url)).pathname,
			body = JSON.parse(String(init?.body));
		if (path === "/tokenize") {
			if (failToken?.()) return new Response("Tokenization refused", { status: 400 });
			const text = String(body.content),
				label = text.startsWith("\n") ? text.slice(1) : text;
			return Response.json({
				tokens: text === "\n" ? [10] : text.startsWith("\n") ? [10, tokenIds[label]] : [tokenIds[label]],
			});
		}
		if (path === "/apply-template") return Response.json({ prompt: "ready<think>" });
		expect(path).toBe("/completion");
		expect(body.prompt).toBe("ready<think></think>");
		return completion(body);
	};
}
function ranks(ids: number[], probabilities: number[]): Response {
	return Response.json({
		completion_probabilities: [
			{ top_logprobs: ids.map((id, index) => ({ id, logprob: Math.log(probabilities[index]!) })) },
		],
	});
}

test("tiny positive classification temperatures still produce finite probabilities", async () => {
	const result = await classify(
		model("small-positive-temperature"),
		{ state: {}, questions: { ok: questions.ok! } },
		{ fetch: transport(() => ranks([100, 101], [0.8, 0.2])), temperature: Number.MIN_VALUE },
	);
	expect(result).toMatchObject({ stopReason: "stop", answers: { ok: { type: "bool", probability: 1 } } });
});

test("cancelling one classifier request does not cancel another caller's token discovery", async () => {
	const selected = model("parallel-token-discovery");
	const context = { state: {}, questions: { ok: questions.ok! } };
	const controller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const finish = transport(() => ranks([100, 101], [0.8, 0.2]));
	const first = classify(selected, context, {
		fetch: (url, init) => {
			if (new URL(String(url)).pathname !== "/tokenize") return finish(url, init);
			return new Promise((_, reject) => {
				init?.signal?.addEventListener("abort", () => reject(init?.signal?.reason), { once: true });
				entered.resolve();
			});
		},
		signal: controller.signal,
		maxRetries: 0,
	});
	await entered.promise;
	const second = classify(selected, context, { fetch: finish, maxRetries: 0 });
	controller.abort();
	expect(await first).toMatchObject({ stopReason: "aborted" });
	expect(await second).toMatchObject({ stopReason: "stop", answers: { ok: { type: "bool", probability: 0.8 } } });
});

test("llama classification returns named boolean, ordinal and choice answers in one request sequence", async () => {
	expect(Object.keys(renderQuestion({ state: {}, questions }, "pick"))).toEqual(["content", "labels", "keys"]);
	let completion = 0;
	const fetch = transport(() =>
		[
			() => ranks([100, 101], [0.8, 0.2]),
			() => ranks([48, 49, 50], [0.2, 0.3, 0.5]),
			() => ranks([65, 66], [0.25, 0.75]),
		][completion++]!(),
	);
	const result = await classify(
		model("complete-labels"),
		{ state: { status: "ready" }, questions },
		{ fetch, maxRetries: 0 },
	);
	expect(result.stopReason).toBe("stop");
	expect(result.answers.ok).toEqual({ type: "bool", probability: 0.8 });
	const rank = result.answers.rank;
	expect(rank).toMatchObject({ type: "score", confidence: 0.25 });
	if (rank?.type !== "score") throw new Error("Ordinal answer was not returned");
	expect(rank.score).toBeCloseTo(1.3, 12);
	expect(result.answers.pick).toEqual({
		type: "choice",
		choice: "two",
		probabilities: { one: expect.closeTo(0.25, 12), two: expect.closeTo(0.75, 12) },
		confidence: expect.closeTo(0.5, 12),
	});
	expect(completion).toBe(3);
});

test("failed token discovery is retried on the next classification rather than cached permanently", async () => {
	let refused = true;
	const selected = model("token-recovery"),
		fetch = transport(
			() => ranks([65, 66], [0.75, 0.25]),
			() => refused,
		);
	const context: ClassifierContext = { state: {}, questions: { pick: questions.pick! } };
	expect(await classify(selected, context, { fetch, maxRetries: 0 })).toMatchObject({
		stopReason: "error",
		answers: {},
		errorMessage: expect.stringContaining("Tokenization refused"),
	});
	refused = false;
	expect(await classify(selected, context, { fetch, maxRetries: 0 })).toMatchObject({
		stopReason: "stop",
		answers: { pick: { choice: "one" } },
	});
});

test("a missing label expands the ranked-token search and rejects the incomplete answer", async () => {
	const depths: unknown[] = [];
	const fetch = transport((body) => {
		depths.push(body.n_probs);
		return ranks([65], [1]);
	});
	const result = await classify(
		model("missing-label"),
		{ state: {}, questions: { pick: questions.pick! } },
		{ fetch, maxRetries: 0 },
	);
	expect(depths).toEqual([256, 4096, 32768]);
	expect(result).toMatchObject({
		stopReason: "error",
		answers: {},
		errorMessage: expect.stringContaining("did not rank labels B"),
	});
});

test.each([1, 11])("a score question with %i levels fails before any transport request", async (count) => {
	let requests = 0;
	const fetch: FetchFunction = async () => {
		requests++;
		throw new Error("Unexpected request");
	};
	const result = await classify(
		model(`invalid-levels-${count}`),
		{
			state: {},
			questions: {
				rank: {
					type: "score",
					instructions: "Rank",
					criteria: Array.from({ length: count }, (_, index) => `Level ${index}`),
				},
			},
		},
		{ fetch },
	);
	expect(result).toMatchObject({
		stopReason: "error",
		answers: {},
		errorMessage: `A score question needs 2 to 10 levels, got ${count}`,
	});
	expect(requests).toBe(0);
});

test.each([1, 63])("a choice question with %i options fails before making requests", async (count) => {
	let requests = 0;
	const result = await classify(
		model(`invalid-options-${count}`),
		{
			state: {},
			questions: {
				pick: {
					type: "choice",
					instructions: "Pick",
					criteria: Object.fromEntries(Array.from({ length: count }, (_, index) => [String(index), ""])),
				},
			},
		},
		{
			fetch: async () => {
				requests++;
				throw new Error("Unexpected request");
			},
		},
	);
	expect(result).toMatchObject({
		stopReason: "error",
		answers: {},
		errorMessage: `A choice question needs 2 to 62 options, got ${count}`,
	});
	expect(requests).toBe(0);
});

test("question rendering supports terse criteria and rejects an unknown question", () => {
	const context: ClassifierContext = {
		state: {},
		questions: {
			ok: { type: "bool", instructions: "Ready?", criteria: { true: "", false: "" } },
			pick: { type: "choice", instructions: "Pick", criteria: { one: "", two: "" } },
		},
	};
	const boolean = renderQuestion(context, "ok");
	expect(boolean.content).toContain("Question: Ready?");
	expect(boolean.content).not.toContain("Yes means:");
	expect(boolean.content).not.toContain("No means:");
	expect(renderQuestion(context, "pick").content).toContain("A. one\nB. two");
	expect(() => renderQuestion(context, "absent")).toThrow("Unknown question: absent");
});

test.each([
	["token-envelope", "unexpected tokenization"],
	["token-id", "unexpected tokenization"],
	["multiple-tokens", "is not a single token"],
	["duplicate-token", "Labels share a token"],
	["template", "did not return a prompt"],
	["probabilities", "did not return token probabilities"],
	["probability-row", "did not return token probabilities"],
	["zero-probability", "gave no probability to any answer label"],
] as const)("a malformed %s response produces no partial classifier answers", async (mode, message) => {
	const fetch: FetchFunction = async (url, init) => {
		const path = new URL(String(url)).pathname,
			body = JSON.parse(String(init?.body));
		if (path === "/tokenize") {
			if (mode === "token-envelope") return Response.json({ tokens: null });
			if (mode === "token-id") return Response.json({ tokens: [{}] });
			const text = String(body.content),
				label = text.replace(/^\n/, "");
			const id = mode === "duplicate-token" ? 65 : tokenIds[label];
			return Response.json({ tokens: text === "\n" ? [10] : mode === "multiple-tokens" ? [11, 12, 13] : [10, { id }] });
		}
		if (path === "/apply-template") return Response.json({ prompt: mode === "template" ? 3 : "ready" });
		if (mode === "probabilities") return Response.json({});
		if (mode === "probability-row") return Response.json({ completion_probabilities: [{}] });
		return Response.json({
			completion_probabilities: [
				{
					top_logprobs: [
						{ id: 65, logprob: -1e31 },
						{ id: 66, logprob: -1e31 },
					],
				},
			],
		});
	};
	const result = await classify(
		model(`malformed-${mode}`),
		{ state: {}, questions: { pick: questions.pick! } },
		{ fetch, maxRetries: 0 },
	);
	expect(result).toMatchObject({ stopReason: "error", answers: {}, errorMessage: expect.stringContaining(message) });
});

test.each(["1e400", "-1e400"])("an out-of-range log probability %s does not rank a label", async (logprob) => {
	const fetch = transport(
		() =>
			new Response(
				`{"completion_probabilities":[{"top_logprobs":[{"id":100,"logprob":${logprob}},{"id":101,"logprob":-2}]}]}`,
			),
	);
	const result = await classify(
		model("out-of-range-logprob"),
		{ state: {}, questions: { ok: questions.ok! } },
		{ fetch, maxRetries: 0 },
	);
	expect({ stopReason: result.stopReason, answers: result.answers, errorMessage: result.errorMessage }).toEqual({
		stopReason: "error",
		answers: {},
		errorMessage: expect.stringContaining("did not rank labels Yes"),
	});
});

test("standalone token labels and malformed unrelated probability rows do not discard valid rankings", async () => {
	const seen: string[] = [];
	const fetch: FetchFunction = async (url, init) => {
		const path = new URL(String(url)).pathname,
			body = JSON.parse(String(init?.body));
		if (path === "/tokenize") {
			const text = String(body.content);
			seen.push(text);
			return Response.json({
				tokens: text === "\n" ? [10] : text.startsWith("\n") ? [11, 12, 13] : [{ id: tokenIds[text] }],
			});
		}
		if (path === "/apply-template") return Response.json({ prompt: "no-thinking" });
		expect(body.prompt).toBe("no-thinking");
		return Response.json({
			completion_probabilities: [
				{
					top_logprobs: [
						null,
						{},
						{ id: "65", logprob: 0 },
						{ id: 65, logprob: "bad" },
						{ id: 65, logprob: Math.log(0.8) },
						{ id: 66, logprob: Math.log(0.2) },
					],
				},
			],
		});
	};
	const result = await classify(
		model("standalone-labels"),
		{ state: {}, questions: { pick: questions.pick! } },
		{ fetch },
	);
	expect(result).toMatchObject({
		stopReason: "stop",
		answers: { pick: { choice: "one", probabilities: { one: expect.closeTo(0.8, 12), two: expect.closeTo(0.2, 12) } } },
	});
	expect(seen).toContain("A");
	expect(seen).toContain("B");
});

test("classification refuses images before any request and reports caller cancellation", async () => {
	let requests = 0;
	const fetch: FetchFunction = async (_url, init) => {
		requests++;
		if (init?.signal?.aborted) throw init.signal.reason;
		throw new Error("Unexpected request");
	};
	const input: ClassifierContext = { state: {}, questions: { pick: questions.pick! } };
	expect(await classify({ ...model("wrong-api"), api: "typesafe-system-one" }, input, { fetch })).toMatchObject({
		stopReason: "error",
		answers: {},
		errorMessage: "Unsupported classifier API: typesafe-system-one",
	});
	expect(
		await classify(
			model("image-input"),
			{ ...input, images: [{ type: "image", data: "AQID", mimeType: "image/png" }] },
			{ fetch },
		),
	).toMatchObject({
		stopReason: "error",
		answers: {},
		errorMessage: expect.stringContaining("does not support image input"),
	});
	expect(requests).toBe(0);
	const signal = AbortSignal.abort(new Error("Caller left"));
	expect(await classify(model("cancelled-input"), input, { fetch, signal, maxRetries: 0 })).toMatchObject({
		stopReason: "aborted",
		answers: {},
		errorMessage: "Request aborted",
	});
});
