import { afterEach, expect, it, vi } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { createModels } from "../src/model-registry.ts";
import { githubCopilotProvider } from "../src/providers/github-copilot.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

it.each(["unreadable response", "invalid retry delay", "server rejection", "network failure"] as const)(
	"retains a successful login after a model policy update's %s",
	async (failure) => {
		vi.useFakeTimers();
		const policy = new Response("policy unavailable", {
			status: failure === "server rejection" ? 403 : 429,
			headers: { "retry-after": failure === "invalid retry delay" ? "not-a-date" : "10" },
		});
		if (failure === "unreadable response")
			vi.spyOn(policy, "text").mockRejectedValue(new Error("Policy response interrupted"));
		let policyRequests = 0;
		vi.stubGlobal("fetch", async (input: string | URL | Request) => {
			const url = String(input);
			if (url.endsWith("/login/device/code"))
				return Response.json({
					device_code: "device",
					user_code: "user",
					verification_uri: "https://github.com/login/device",
					interval: 1,
					expires_in: 900,
				});
			if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "github-token" });
			if (url.endsWith("/copilot_internal/v2/token"))
				return Response.json({ token: "copilot-token", expires_at: 9999999999 });
			if (url.endsWith("/models"))
				return Response.json({
					data: [{ id: "claude-fable-5", model_picker_enabled: true, policy: { state: "unconfigured" } }],
				});
			if (url.endsWith("/policy")) {
				policyRequests++;
				if (failure === "network failure") throw new Error("Policy transport unavailable");
				return policy;
			}
			throw new Error(`Unexpected request: ${url}`);
		});
		const credentials = new InMemoryCredentialStore();
		const models = createModels({ credentials });
		models.setProvider(githubCopilotProvider());
		const ready = Promise.withResolvers<void>();
		const login = models.login("github-copilot", "oauth", {
			prompt: async () => "",
			notify(event) {
				if (event.type === "device_code") ready.resolve();
			},
		});
		const result = expect(login).resolves.toMatchObject({ type: "oauth", access: "copilot-token" });
		await ready.promise;
		await vi.advanceTimersByTimeAsync(1000);
		await result;
		expect(policyRequests).toBe(1);
		expect(await credentials.read("github-copilot")).toMatchObject({ type: "oauth", access: "copilot-token" });
	},
);

it("filters the Copilot catalog only when OAuth supplies a complete list of available identities", async () => {
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials });
	const provider = githubCopilotProvider();
	models.setProvider(provider);
	const catalog = provider.getModels();
	expect(catalog.length).toBeGreaterThan(1);
	const selected = catalog[0]!;
	for (const [availableModelIds, expected] of [
		[undefined, catalog],
		["unknown format", catalog],
		[[selected.id, 42], catalog],
		[[], []],
		[[selected.id, "unlisted-model"], [selected]],
	] as const) {
		await credentials.modify("github-copilot", async () => ({
			type: "oauth",
			access: "synthetic-access",
			refresh: "synthetic-refresh",
			expires: Date.now() + 3_600_000,
			availableModelIds,
		}));
		expect(await models.getAvailable("github-copilot")).toEqual(expected);
	}
});
