import { once } from "node:events";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { expect, test } from "vitest";
import { classify } from "../src/api/llama-cpp/classify.ts";
import type { ClassifierContext, ClassifierModel, ClassifierOptions } from "../src/types.ts";

const context: ClassifierContext = {
	state: { accepted: true },
	questions: { accepted: { type: "bool", instructions: "Was it accepted?", criteria: { true: "", false: "" } } },
};
let nextModel = 0;
async function server() {
	const requests: { path: string; headers: IncomingHttpHeaders; body: unknown }[] = [];
	const received = Promise.withResolvers<void>();
	let stalled = false;
	const http = createServer((request, response) => {
		void (async () => {
			let text = "";
			for await (const chunk of request) text += String(chunk);
			const body: unknown = JSON.parse(text);
			requests.push({ path: request.url ?? "", headers: request.headers, body });
			received.resolve();
			if (stalled) return;
			let value: unknown;
			if (request.url === "/tokenize" && typeof body === "object" && body !== null && "content" in body) {
				const tokens = body.content === "\nYes" ? [10, 1] : body.content === "\nNo" ? [10, 2] : [10];
				value = { tokens };
			} else if (request.url === "/apply-template") value = { prompt: "Choose the next label" };
			else if (request.url === "/completion")
				value = {
					completion_probabilities: [
						{
							top_logprobs: [
								{ id: 1, logprob: Math.log(0.8) },
								{ id: 2, logprob: Math.log(0.2) },
							],
						},
					],
				};
			else {
				response.writeHead(404).end();
				return;
			}
			response.writeHead(200, { "content-type": "application/json", "x-classifier": "local" });
			response.end(JSON.stringify(value));
		})().catch(() => response.destroy());
	});
	http.listen(0, "127.0.0.1");
	await once(http, "listening");
	const address = http.address();
	if (!address || typeof address === "string") throw new Error("The classifier did not bind a TCP port");
	const model: ClassifierModel<"llama-cpp-classify"> = {
		type: "classifier",
		api: "llama-cpp-classify",
		provider: "local-classifier",
		id: `http-lifecycle-${++nextModel}`,
		name: "Local classifier",
		baseUrl: `http://127.0.0.1:${address.port}/v1/`,
		input: ["text"],
		contextWindow: 1000,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	return {
		model,
		requests,
		received: received.promise,
		stall(value: boolean) {
			stalled = value;
		},
		async [Symbol.asyncDispose]() {
			const closed = new Promise<void>((resolve, reject) => http.close((error) => (error ? reject(error) : resolve())));
			http.closeAllConnections();
			await closed;
		},
	};
}

test("the default classifier transport reaches a local server without credentials or request options", async () => {
	await using local = await server();
	const result = await classify(local.model, context);
	expect(result).toMatchObject({ stopReason: "stop", answers: { accepted: { type: "bool", probability: 0.8 } } });
	expect(result.usage).toBeUndefined();
	expect(local.requests).toHaveLength(6);
	expect(local.requests.map(({ path }) => path).sort()).toEqual([
		"/apply-template",
		"/completion",
		"/tokenize",
		"/tokenize",
		"/tokenize",
		"/tokenize",
	]);
	for (const request of local.requests) {
		expect(request.body).toHaveProperty("model", local.model.id);
		expect(request.headers["content-type"]).toBe("application/json");
		expect(request.headers.authorization).toBeUndefined();
	}
});

test("caller headers and completion hooks work with the default HTTP transport", async () => {
	await using local = await server();
	const payloads: unknown[] = [],
		responses: unknown[] = [];
	const options: ClassifierOptions = {
		headers: { authorization: "Bearer local-only", "x-owner": "caller" },
		onPayload(payload) {
			payloads.push(payload);
		},
		onResponse(response) {
			responses.push(response);
		},
	};
	const result = await classify(local.model, context, options);
	expect(result).toMatchObject({ stopReason: "stop", answers: { accepted: { probability: 0.8 } } });
	expect(payloads).toEqual([expect.objectContaining({ n_predict: 1, n_probs: 256, model: local.model.id })]);
	expect(responses).toEqual([
		expect.objectContaining({ status: 200, headers: expect.objectContaining({ "x-classifier": "local" }) }),
	]);
	for (const request of local.requests) {
		expect(request.headers.authorization).toBe("Bearer local-only");
		expect(request.headers["x-owner"]).toBe("caller");
	}
});

test("cancelling in-flight classification leaves no answers and a later call can retry its label lookup", async () => {
	await using local = await server();
	const controller = new AbortController();
	local.stall(true);
	const pending = classify(local.model, context, { signal: controller.signal, maxRetries: 0 });
	await local.received;
	controller.abort(new Error("The caller stopped waiting"));
	expect(await pending).toMatchObject({ stopReason: "aborted", answers: {} });
	local.stall(false);
	const recovered = await classify(local.model, context);
	expect(recovered).toMatchObject({ stopReason: "stop", answers: { accepted: { probability: 0.8 } } });
	expect(local.requests.filter(({ path }) => path === "/completion")).toHaveLength(1);
});

test.each([false, true])(
	"a request deadline fails a stalled classifier with a caller signal=%s",
	async (withSignal) => {
		await using local = await server();
		const controller = new AbortController();
		local.stall(true);
		const result = await classify(local.model, context, {
			timeoutMs: 250,
			maxRetries: 0,
			...(withSignal ? { signal: controller.signal } : {}),
		});
		expect(result).toMatchObject({ stopReason: "error", answers: {}, errorMessage: "Request timed out after 250ms" });
		expect(controller.signal.aborted).toBe(false);
		expect(local.requests.length).toBeGreaterThan(0);
	},
);
