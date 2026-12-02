import { afterEach, expect, test, vi } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { githubCopilotOAuth } from "../src/auth/oauth/github-copilot.ts";
import { createModels } from "../src/model-registry.ts";
import { githubCopilotProvider } from "../src/providers/github-copilot.ts";
import type { AuthEvent, OAuthCredential } from "../src/auth/types.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});
const device = {
	device_code: "fixture-device",
	user_code: "fixture-user",
	verification_uri: "https://github.com/login/device",
	interval: 1,
	expires_in: 60,
};
const credential: OAuthCredential = { type: "oauth", access: "fixture-access", refresh: "fixture-refresh", expires: 0 };
const interaction = () => ({
	signal: new AbortController().signal,
	prompt: async () => "",
	notify: vi.fn<(event: AuthEvent) => void>(),
});

test("Copilot stores the provider expiry and shares a refresh between concurrent callers", async () => {
	const now = 1_800_000_000_000;
	const expires = now + 480_000;
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(now);
	const requests: string[] = [];
	vi.stubGlobal("fetch", async (input: string | URL) => {
		const path = new URL(input).pathname;
		requests.push(path);
		if (path === "/copilot_internal/v2/token") return Response.json({ token: "renewed", expires_at: expires / 1000 });
		if (path === "/models") return Response.json({ data: [] });
		throw new Error(`Unexpected request: ${path}`);
	});
	const credentials = new InMemoryCredentialStore();
	const provider = githubCopilotProvider();
	const models = createModels({ credentials });
	models.setProvider(provider);
	await credentials.modify(provider.id, async () => credential);

	const results = await Promise.all([models.getAuth(provider.id), models.getAuth(provider.id)]);
	expect(results.map((result) => result?.auth.apiKey)).toEqual(["renewed", "renewed"]);
	expect(requests).toEqual(["/copilot_internal/v2/token", "/models"]);
	expect(await credentials.read(provider.id)).toMatchObject({ expires });
});

test("Copilot rejects a cancelled domain prompt or invalid enterprise URL before contacting a server", async () => {
	const send = vi.fn();
	vi.stubGlobal("fetch", send);
	const cancelled = interaction();
	cancelled.signal = AbortSignal.abort(new Error("Cancelled at the prompt"));
	await expect(githubCopilotOAuth.login(cancelled)).rejects.toThrow("Login cancelled");
	await expect(
		githubCopilotOAuth.login({
			...interaction(),
			prompt: async () => "https://[",
		}),
	).rejects.toThrow("Invalid GitHub Enterprise");
	expect(send).not.toHaveBeenCalled();
});

test.each([
	{ label: "null", body: null, message: "Invalid device code response" },
	{ label: "missing fields", body: {}, message: "Invalid device code response fields" },
	{ label: "invalid interval", body: { ...device, interval: "one" }, message: "Invalid device code response fields" },
	{
		label: "invalid expiration",
		body: { ...device, expires_in: "later" },
		message: "Invalid device code response fields",
	},
	{
		label: "untrusted URL",
		body: { ...device, verification_uri: "file:///device" },
		message: "Untrusted verification_uri",
	},
])("Copilot refuses a $label device response without showing a usable code", async ({ body, message }) => {
	const send = vi.fn(async () => Response.json(body));
	vi.stubGlobal("fetch", send);
	const caller = interaction();
	await expect(githubCopilotOAuth.login(caller)).rejects.toThrow(message);
	expect(caller.notify).not.toHaveBeenCalled();
	expect(send).toHaveBeenCalledTimes(1);
});

test.each([
	{ label: "token body", token: null, models: { data: [] }, message: "Invalid Copilot token response" },
	{
		label: "token value",
		token: { token: 3, expires_at: 2_000_000_000 },
		models: { data: [] },
		message: "Invalid Copilot token response fields",
	},
	{
		label: "token expiry",
		token: { token: "fixture", expires_at: "later" },
		models: { data: [] },
		message: "Invalid Copilot token response fields",
	},
	{
		label: "model body",
		token: { token: "fixture", expires_at: 2_000_000_000 },
		models: null,
		message: "Invalid Copilot models response",
	},
	{
		label: "model list",
		token: { token: "fixture", expires_at: 2_000_000_000 },
		models: { data: {} },
		message: "Invalid Copilot models response",
	},
])(
	"Copilot refresh rejects a malformed $label instead of returning credentials",
	async ({ token, models, message }) => {
		vi.stubGlobal("fetch", async (url: unknown) =>
			Response.json(String(url).endsWith("/copilot_internal/v2/token") ? token : models),
		);
		await expect(githubCopilotOAuth.refresh(credential, new AbortController().signal)).rejects.toThrow(message);
	},
);

test("Copilot preserves an HTTP authorization failure", async () => {
	vi.stubGlobal("fetch", async () => new Response("Account cannot authorize this client", { status: 403 }));
	await expect(githubCopilotOAuth.login(interaction())).rejects.toThrow("403");
});

test.each([
	{
		body: { error: "access_denied", error_description: "The account declined access" },
		message: "The account declined access",
	},
	{ body: { error: "expired_token" }, message: "expired_token" },
	{ body: {}, message: "Invalid device token response" },
	{ body: null, message: "Invalid device token response" },
])("Copilot polling reports the device token failure: $message", async ({ body, message }) => {
	vi.useFakeTimers();
	vi.stubGlobal("fetch", async (url: unknown) =>
		Response.json(String(url).endsWith("/login/device/code") ? device : body),
	);
	const caller = interaction(),
		ready = Promise.withResolvers<void>();
	caller.notify.mockImplementation((event) => {
		if (event.type === "device_code") ready.resolve();
	});
	const failure = expect(githubCopilotOAuth.login(caller)).rejects.toThrow(message);
	await ready.promise;
	await vi.advanceTimersByTimeAsync(1000);
	await failure;
});

test.each([2, undefined])(
	"Copilot honors a %s-second device backoff and catalog throttling before enabling a model",
	async (interval) => {
		vi.useFakeTimers();
		vi.setSystemTime(1_800_000_000_000);
		const selected = githubCopilotProvider().getModels()[0];
		if (!selected) throw new Error("The Copilot catalog is empty");
		const requests: { url: string; time: number; body: unknown }[] = [];
		let polls = 0,
			catalogs = 0;
		vi.stubGlobal("fetch", async (input: unknown, init?: RequestInit) => {
			const url = String(input);
			requests.push({ url, time: Date.now() - 1_800_000_000_000, body: init?.body });
			if (url.endsWith("/login/device/code")) return Response.json(device);
			if (url.endsWith("/login/oauth/access_token")) {
				polls++;
				return Response.json(
					polls === 1
						? { error: "authorization_pending" }
						: polls === 2
							? { error: "slow_down", interval }
							: { access_token: "fixture-refresh" },
				);
			}
			if (url.endsWith("/copilot_internal/v2/token"))
				return Response.json({ token: "fixture-access", expires_at: 2_000_000_000 });
			if (url.endsWith("/models")) {
				if (catalogs++ === 0)
					return new Response("Retry this catalog", { status: 429, headers: { "retry-after": "0.25" } });
				return Response.json({
					data: [{ id: selected.id, model_picker_enabled: false, policy: { state: "unconfigured" } }],
				});
			}
			if (url.endsWith("/models/" + selected.id + "/policy")) return Response.json({ state: "enabled" });
			throw new Error("Unexpected fixture URL");
		});
		const caller = interaction(),
			ready = Promise.withResolvers<void>();
		caller.notify.mockImplementation((event) => {
			if (event.type === "device_code") ready.resolve();
		});
		const login = githubCopilotOAuth.login(caller);
		await ready.promise;
		await vi.advanceTimersByTimeAsync(8500);
		expect(await login).toMatchObject({
			access: "fixture-access",
			refresh: "fixture-refresh",
			availableModelIds: [selected.id],
		});
		expect(requests.filter((item) => item.url.endsWith("/login/oauth/access_token")).map((item) => item.time)).toEqual([
			1000,
			2000,
			interval === 2 ? 4000 : 8000,
		]);
		expect(requests.filter((item) => item.url.endsWith("/models")).map((item) => item.time)).toEqual(
			interval === 2 ? [4000, 4250] : [8000, 8250],
		);
		expect(requests.at(-1)).toMatchObject({
			url: "https://api.individual.githubcopilot.com/models/" + selected.id + "/policy",
			body: JSON.stringify({ state: "enabled" }),
		});
	},
);

test("cancellation during a model policy update fails the login", async () => {
	vi.useFakeTimers();
	const selected = githubCopilotProvider().getModels()[0];
	if (!selected) throw new Error("The Copilot catalog is empty");
	const controller = new AbortController(),
		failure = new Error("Policy update cancelled");
	vi.stubGlobal("fetch", async (input: unknown) => {
		const url = String(input);
		if (url.endsWith("/login/device/code")) return Response.json(device);
		if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "fixture-refresh" });
		if (url.endsWith("/copilot_internal/v2/token"))
			return Response.json({ token: "fixture-access", expires_at: 2_000_000_000 });
		if (url.endsWith("/models"))
			return Response.json({
				data: [{ id: selected.id, model_picker_enabled: false, policy: { state: "unconfigured" } }],
			});
		controller.abort(failure);
		throw failure;
	});
	const caller = { ...interaction(), signal: controller.signal },
		ready = Promise.withResolvers<void>();
	caller.notify.mockImplementation((event) => {
		if (event.type === "device_code") ready.resolve();
	});
	const rejected = expect(githubCopilotOAuth.login(caller)).rejects.toBe(failure);
	await ready.promise;
	await vi.advanceTimersByTimeAsync(1000);
	await rejected;
});

test.each(["recovers", "remains throttled", "is cancelled"] as const)(
	"Copilot catalog retry without Retry-After %s within its retry budget",
	async (ending) => {
		vi.useFakeTimers();
		vi.setSystemTime(1_800_000_000_000);
		const controller = new AbortController(),
			cancelled = new Error("Cancelled while waiting for the catalog"),
			times: number[] = [],
			discarded: number[] = [];
		vi.stubGlobal("fetch", async (input: unknown) => {
			const url = String(input);
			if (url.endsWith("/login/device/code")) return Response.json(device);
			if (url.endsWith("/login/oauth/access_token")) return Response.json({ access_token: "fixture-refresh" });
			if (url.endsWith("/copilot_internal/v2/token"))
				return Response.json({ token: "fixture-access", expires_at: 2_000_000_000 });
			if (!url.endsWith("/models")) throw new Error("Unexpected fixture URL: " + url);
			times.push(Date.now() - 1_800_000_000_000);
			if (times.length === 3 && ending === "recovers")
				return Response.json({ data: [{ id: "available-model", model_picker_enabled: true }] });
			const attempt = times.length;
			return new Response(
				new ReadableStream({
					start(stream) {
						stream.enqueue(new TextEncoder().encode("Catalog is throttled"));
						stream.close();
					},
					cancel() {
						discarded.push(attempt);
					},
				}),
				{ status: 429 },
			);
		});
		const caller = { ...interaction(), signal: controller.signal },
			ready = Promise.withResolvers<void>();
		caller.notify.mockImplementation((event) => {
			if (event.type === "device_code") ready.resolve();
		});
		const login = githubCopilotOAuth.login(caller);
		const result =
			ending === "recovers"
				? expect(login).resolves.toMatchObject({ access: "fixture-access", availableModelIds: ["available-model"] })
				: ending === "is cancelled"
					? expect(login).rejects.toBe(cancelled)
					: expect(login).rejects.toThrow("429 : Catalog is throttled");
		await ready.promise;
		await vi.advanceTimersByTimeAsync(1000);
		expect(times).toEqual([1000]);
		expect(discarded).toEqual([1]);
		if (ending === "is cancelled") controller.abort(cancelled);
		await vi.advanceTimersByTimeAsync(499);
		expect(times).toEqual([1000]);
		if (ending !== "is cancelled") {
			await vi.advanceTimersByTimeAsync(1);
			expect(times).toEqual([1000, 1500]);
			expect(discarded).toEqual([1, 2]);
			await vi.advanceTimersByTimeAsync(999);
			expect(times).toEqual([1000, 1500]);
			await vi.advanceTimersByTimeAsync(1);
		}
		await result;
		await vi.advanceTimersByTimeAsync(5000);
		expect(times).toEqual(ending === "is cancelled" ? [1000] : [1000, 1500, 2500]);
		expect(discarded).toEqual(ending === "is cancelled" ? [1] : [1, 2]);
	},
);
