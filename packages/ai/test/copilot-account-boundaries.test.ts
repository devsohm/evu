import { afterEach, expect, test, vi } from "vitest";
import { githubCopilotOAuth } from "../src/auth/oauth/github-copilot.ts";
import type { AuthEvent, Credential } from "../src/auth/types.ts";
import { githubCopilotProvider } from "../src/providers/github-copilot.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

test.each([undefined, { type: "api_key", key: "offline" }] satisfies (Credential | undefined)[])(
	"Copilot keeps its catalog available before account-specific OAuth filtering: %j",
	(credential) => {
		const provider = githubCopilotProvider(),
			models = provider.getModels();
		if (!provider.filterModels) throw new Error("The provider must support account-specific models");
		expect(models.length).toBeGreaterThan(0);
		expect(provider.filterModels(models, credential)).toEqual(models);
	},
);

test.each([undefined, "enabled"])("Copilot login does not enable models with policy %s", async (policy) => {
	vi.useFakeTimers();
	const events: AuthEvent[] = [],
		requests: string[] = [];
	vi.stubGlobal("fetch", async (input: unknown) => {
		const url = String(input);
		requests.push(url);
		if (url.endsWith("/login/device/code"))
			return Response.json({
				device_code: "device",
				user_code: "user",
				verification_uri: "https://github.com/login/device",
				interval: 1,
				expires_in: 60,
			});
		if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "account" });
		if (url.endsWith("/copilot_internal/v2/token"))
			return Response.json({ token: "account-access", expires_at: 2_000_000_000 });
		if (url.endsWith("/models"))
			return Response.json({
				data: [{ id: "account-model", model_picker_enabled: true, ...(policy ? { policy: { state: policy } } : {}) }],
			});
		throw new Error("Unexpected request: " + url);
	});
	const result = githubCopilotOAuth.login({
		signal: new AbortController().signal,
		prompt: async () => "",
		notify: (event) => {
			events.push(event);
		},
	});
	await vi.advanceTimersByTimeAsync(1000);
	expect(await result).toMatchObject({ type: "oauth", access: "account-access", availableModelIds: ["account-model"] });
	expect(requests).toHaveLength(4);
	expect(events.filter((event) => event.type === "device_code")).toHaveLength(1);
	expect(events.filter((event) => event.type === "progress")).toEqual([]);
});
