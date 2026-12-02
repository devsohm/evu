import { afterEach, expect, test } from "vitest";
import { complete, completeSimple, getModels, registerFauxProvider, resetApiProviders } from "../src/compat.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";

afterEach(() => resetApiProviders());

const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 1 }] };
const response = () =>
	new Response('data: {"choices":[{"delta":{"content":"accepted"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
		headers: { "content-type": "text/event-stream" },
	});

test.each(["environment", "explicit"] as const)(
	"compatibility dispatch resolves Cloudflare %s credentials",
	async (mode) => {
		const model = getModels("cloudflare-workers-ai").find((entry) => entry.api === "openai-completions");
		if (!model) throw new Error("The Workers AI catalog has no completion model");
		const requests: { url: string; authorization: string | null }[] = [];
		const options = {
			...(mode === "explicit" ? { apiKey: "explicit-key" } : {}),
			env: { CLOUDFLARE_ACCOUNT_ID: "compat-account", CLOUDFLARE_API_KEY: "environment-key" },
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				requests.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
				return response();
			},
		};
		for (const invoke of [complete, completeSimple]) {
			const result = await invoke(model, context, options);
			expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "accepted" }] });
		}
		expect(requests).toEqual(
			Array.from({ length: 2 }, () => ({
				url: "https://api.cloudflare.com/client/v4/accounts/compat-account/ai/v1/chat/completions",
				authorization: `Bearer ${mode === "explicit" ? "explicit-key" : "environment-key"}`,
			})),
		);
	},
);

test.each(["cf-aig-authorization", "CF-AIG-Authorization"])(
	"retains the explicit %s header without an API-key credential",
	async (header) => {
		const model = getModels("cloudflare-ai-gateway").find((entry) => entry.api === "openai-completions");
		if (!model) throw new Error("The AI Gateway catalog has no completion model");
		const requests: { url: string; authorization: string | null; gateway: string | null }[] = [];
		const options = {
			env: { CLOUDFLARE_ACCOUNT_ID: "compat-account", CLOUDFLARE_GATEWAY_ID: "compat-gateway", CLOUDFLARE_API_KEY: "" },
			headers: { [header]: "Bearer gateway-key", Authorization: null, "x-api-key": null },
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const headers = new Headers(init?.headers);
				requests.push({
					url: String(input),
					authorization: headers.get("authorization"),
					gateway: headers.get("cf-aig-authorization"),
				});
				return response();
			},
		};
		for (const invoke of [complete, completeSimple])
			expect(await invoke(model, context, options)).toMatchObject({ stopReason: "stop" });
		expect(requests).toHaveLength(2);
		for (const request of requests) {
			expect(request.url).toContain("/compat-account/compat-gateway/");
			expect(request.authorization).toBeNull();
			expect(request.gateway).toBe("Bearer gateway-key");
		}
	},
);

test("a default faux registration works without configuration and releases its registration", async () => {
	const provider = registerFauxProvider();
	try {
		provider.setResponses([fauxAssistantMessage("default registration")]);
		expect(await complete(provider.getModel(), context)).toMatchObject({
			stopReason: "stop",
			content: [{ type: "text", text: "default registration" }],
		});
		expect(provider.state.callCount).toBe(1);
	} finally {
		provider.unregister();
	}
	await expect(complete(provider.getModel(), context)).rejects.toThrow("No API provider registered");
});
