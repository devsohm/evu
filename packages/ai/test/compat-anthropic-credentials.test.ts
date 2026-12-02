import Anthropic from "@anthropic-ai/sdk";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { complete, completeSimple, getModels, resetApiProviders } from "../src/compat.ts";
import type { ProviderHeaders } from "../src/types.ts";

beforeEach(() => {
	for (const name of Object.keys(process.env)) if (name.startsWith("ANTHROPIC_")) vi.stubEnv(name, "");
});
afterEach(() => {
	resetApiProviders();
	vi.unstubAllEnvs();
});
const context = { messages: [{ role: "user" as const, content: "Hello", timestamp: 1 }] };
const applicationHeaders: ProviderHeaders[] = [
	{ Authorization: "Bearer application-header" },
	{ authorization: "Bearer application-header" },
	{ "x-api-key": "application-header" },
	{ "cf-aig-authorization": "Bearer application-header", Authorization: null, "x-api-key": null },
];
function response() {
	return new Response(
		[
			{ type: "message_start", message: { id: "offline", usage: {} } },
			{ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {} },
			{ type: "message_stop" },
		]
			.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{
			headers: { "content-type": "text/event-stream" },
		},
	);
}

for (const invoke of [complete, completeSimple]) {
	test.each([
		{
			name: "bearer-only environment",
			apiKey: undefined,
			otherKeys: false,
			requestToken: true,
			authorization: "Bearer synthetic-bearer",
			key: null,
		},
		{
			name: "bearer before other environment keys",
			apiKey: undefined,
			otherKeys: true,
			requestToken: true,
			authorization: "Bearer synthetic-bearer",
			key: null,
		},
		{
			name: "bearer with an explicitly removed API-key header",
			apiKey: undefined,
			otherKeys: false,
			requestToken: true,
			removeApiKey: true,
			authorization: "Bearer synthetic-bearer",
			key: null,
		},
		{
			name: "request bearer before ambient bearer",
			apiKey: undefined,
			otherKeys: false,
			requestToken: true,
			ambient: "synthetic-ambient",
			authorization: "Bearer synthetic-bearer",
			key: null,
		},
		{
			name: "ambient bearer",
			apiKey: undefined,
			otherKeys: false,
			requestToken: false,
			ambient: "synthetic-ambient",
			authorization: "Bearer synthetic-ambient",
			key: null,
		},
		{
			name: "explicit key before environment bearer",
			apiKey: "synthetic-explicit",
			otherKeys: true,
			requestToken: true,
			authorization: null,
			key: "synthetic-explicit",
		},
		{
			name: "blank key falls back to bearer",
			apiKey: " ",
			otherKeys: false,
			requestToken: true,
			authorization: "Bearer synthetic-bearer",
			key: null,
		},
	])(
		`${invoke.name} resolves Anthropic $name`,
		async ({ apiKey, authorization, key, otherKeys, requestToken, ambient, removeApiKey }) => {
			if (ambient) vi.stubEnv("ANTHROPIC_AUTH_TOKEN", ambient);
			const model = getModels("anthropic")[0];
			if (!model) throw new Error("Missing Anthropic model");
			const requests: { authorization: string | null; key: string | null }[] = [];
			const result = await invoke({ ...model, baseUrl: "https://offline.invalid" }, context, {
				apiKey,
				headers: removeApiKey ? { "x-api-key": null } : undefined,
				env: {
					...(requestToken ? { ANTHROPIC_AUTH_TOKEN: "synthetic-bearer" } : {}),
					...(otherKeys ? { ANTHROPIC_OAUTH_TOKEN: "synthetic-oauth", ANTHROPIC_API_KEY: "synthetic-key" } : {}),
				},
				maxRetries: 0,
				fetch: async (_url, init) => {
					const headers = new Headers(init?.headers);
					requests.push({ authorization: headers.get("authorization"), key: headers.get("x-api-key") });
					return response();
				},
			});
			expect(result.stopReason, result.errorMessage).toBe("stop");
			expect(requests).toEqual([{ authorization, key }]);
		},
	);

	test.each(applicationHeaders)(
		`${invoke.name} preserves header-only application authentication %j`,
		async (headers) => {
			const model = getModels("anthropic")[0];
			if (!model) throw new Error("Missing Anthropic model");
			const requests: Headers[] = [];
			const result = await invoke({ ...model, baseUrl: "https://offline.invalid" }, context, {
				headers,
				maxRetries: 0,
				fetch: async (_url, init) => {
					requests.push(new Headers(init?.headers));
					return response();
				},
			});
			expect(result.stopReason, result.errorMessage).toBe("stop");
			expect(requests).toHaveLength(1);
			for (const [name, value] of Object.entries(headers)) expect(requests[0]?.get(name)).toBe(value);
		},
	);
}

test("compat complete preserves a supplied Anthropic SDK client without credential discovery", async () => {
	const model = getModels("anthropic")[0];
	if (!model) throw new Error("Missing Anthropic model");
	let requests = 0;
	const client = new Anthropic({
		apiKey: "synthetic-client",
		fetch: async () => {
			requests++;
			return response();
		},
	});
	expect(
		await complete({ ...model, baseUrl: "https://offline.invalid" }, context, { client, maxRetries: 0 }),
	).toMatchObject({ stopReason: "stop" });
	expect(requests).toBe(1);
});
