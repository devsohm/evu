import { createServer } from "node:http";
import { expect, test } from "vitest";
import { stream as anthropic } from "../src/api/anthropic/messages.ts";
import { stream as azure } from "../src/api/azure/responses.ts";
import { stream as completions } from "../src/api/openai/completions.ts";
import { stream as responses } from "../src/api/openai/responses.ts";
import { stream as google } from "../src/api/google/generative-ai.ts";
import { stream as vertex } from "../src/api/google/vertex.ts";
import { postClassifierRequest } from "../src/api/shared/classifier-shared.ts";
import type { Api, Model, ProviderResponse } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const context = normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] });
function model<A extends Api>(api: A, baseUrl: string): Model<A> {
	return {
		api,
		baseUrl,
		id: "offline-model",
		name: "Offline",
		provider: "test",
		reasoning: false,
		input: ["text"],
		contextWindow: 4096,
		maxTokens: 64,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
}

test.each(["completions", "responses", "azure", "anthropic", "google", "vertex"] as const)(
	"%s reports HTTP failures before each retry",
	async (provider) => {
		let requests = 0;
		const observations: ProviderResponse[] = [];
		const server = createServer((_request, response) => {
			requests++;
			response.writeHead(429, {
				"content-type": "application/json",
				"retry-after-ms": "0",
				"x-request-id": "local-retry",
			});
			response.end(JSON.stringify({ error: { message: "Busy", code: 429, type: "rate_limit_error" } }));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw new Error("Missing test server port");
			const baseUrl = `http://127.0.0.1:${address.port}`;
			const options = {
				apiKey: "offline",
				maxRetries: 1,
				onResponse: (response: ProviderResponse) => {
					observations.push(response);
				},
			};
			const result = await (() => {
				switch (provider) {
					case "completions":
						return completions(model("openai-completions", baseUrl), context, options);
					case "responses":
						return responses(model("openai-responses", baseUrl), context, options);
					case "azure":
						return azure(model("azure-openai-responses", baseUrl), context, options);
					case "anthropic":
						return anthropic(model("anthropic-messages", baseUrl), context, options);
					case "google":
						return google(model("google-generative-ai", baseUrl), context, options);
					case "vertex":
						return vertex(model("google-vertex", baseUrl), context, {
							...options,
							project: "offline",
							location: "local",
						});
				}
			})().result();
			expect(result.stopReason).toBe("error");
			expect(requests).toBe(2);
			expect(observations.map((response) => response.status)).toEqual([429, 429]);
			for (const response of observations)
				expect(response.headers).toMatchObject({ "x-request-id": "local-retry", "retry-after-ms": "0" });
		} finally {
			await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
		}
	},
);

test.each(["error", "invalid-json", "body-failure"] as const)(
	"classifiers report %s before consuming the body",
	async (failure) => {
		const observed: number[] = [];
		const body =
			failure === "body-failure"
				? new ReadableStream<Uint8Array>({
						start(controller) {
							controller.error(new Error("Disconnected body"));
						},
					})
				: "invalid-json";
		await expect(
			postClassifierRequest(
				"offline",
				new URL("https://offline.invalid"),
				{
					type: "classifier",
					api: "openai-decisions",
					provider: "offline",
					id: "judge",
					name: "Judge",
					baseUrl: "https://offline.invalid",
					input: ["text"],
					contextWindow: 100,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				},
				{},
				{
					apiKey: "offline",
					maxRetries: 0,
					fetch: async () => new Response(body, { status: failure === "error" ? 400 : 200 }),
					onResponse(response) {
						observed.push(response.status);
					},
				},
			),
		).rejects.toBeDefined();
		expect(observed).toEqual([failure === "error" ? 400 : 200]);
	},
);
