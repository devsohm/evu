import { getEventListeners } from "node:events";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { refreshStoredOAuthCredential } from "../src/auth/resolve.ts";
import { startOAuthCallbackServer } from "../src/auth/oauth/callback-server.ts";
import type { OAuthAuth } from "../src/auth/types.ts";
import { createModels } from "../src/model-registry.ts";
import { fauxProvider } from "../src/providers/faux.ts";

test("a refresh already cancelled on entry leaves its credential and listeners intact", async () => {
	const store = new InMemoryCredentialStore();
	const credential = { type: "oauth", access: "old-access", refresh: "old-refresh", expires: 0 } as const;
	await store.modify("account", async () => credential);
	const controller = new AbortController(),
		reason = new Error("Refresh caller left");
	controller.abort(reason);
	const refresh = vi.fn(async () => credential);
	const oauth: OAuthAuth = {
		name: "Account",
		login: async () => credential,
		refresh,
		toAuth: async (value) => ({ apiKey: value.access }),
	};
	await expect(refreshStoredOAuthCredential(store, "account", oauth, () => true, controller.signal)).rejects.toBe(
		reason,
	);
	expect(refresh).not.toHaveBeenCalled();
	expect(await store.read("account")).toEqual(credential);
	expect(getEventListeners(controller.signal, "abort")).toEqual([]);
});

test("a callback configured with a pipe instead of a TCP port rejects and closes its listener", async () => {
	const directory = await mkdtemp(join(tmpdir(), "evu-callback-pipe-"));
	const path =
		process.platform === "win32" ? `\\\\.\\pipe\\evu-callback-${randomUUID()}` : join(directory, "callback.sock");
	const complete = vi.fn(async (code: string) => code);
	try {
		await expect(
			Reflect.apply(startOAuthCallbackServer, undefined, [
				{ providerName: "Local", host: "127.0.0.1", port: path, path: "/callback", complete },
			]),
		).rejects.toThrow("did not bind to TCP");
		expect(complete).not.toHaveBeenCalled();
		if (process.platform !== "win32")
			await vi.waitFor(async () =>
				expect(
					await stat(path).then(
						() => true,
						() => false,
					),
				).toBe(false),
			);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});

test("a provider replaced while resolving its OAuth capability cannot refresh stale credentials", async () => {
	const store = new InMemoryCredentialStore();
	const credential = { type: "oauth", access: "expired", refresh: "old-refresh", expires: 0 } as const;
	await store.modify("faux", async () => credential);
	const models = createModels({ credentials: store }),
		base = fauxProvider().provider;
	const refresh = vi.fn(async () => credential),
		phases: boolean[] = [];
	models.setProvider({
		...base,
		auth: {
			get oauth(): OAuthAuth {
				models.setProvider(base);
				return {
					name: "Expired account",
					login: async () => credential,
					refresh,
					toAuth: async (value) => ({ apiKey: value.access }),
				};
			},
		},
		async refreshModels(context) {
			phases.push(context.allowNetwork);
		},
	});
	const result = await models.refresh({ providers: ["faux"] });
	expect(result).toEqual({ aborted: false, errors: new Map() });
	expect(phases).toEqual([false]);
	expect(refresh).not.toHaveBeenCalled();
	expect(await store.read("faux")).toEqual(credential);
});

for (const { lookup, name } of [
	{
		lookup: 1,
		name: "a provider identity getter failure rejects refresh rather than reporting a successful catalog update",
	},
	{ lookup: 2, name: "a provider identity failure during refresh startup rejects without updating the catalog" },
	{ lookup: 3, name: "a provider identity failure during controller setup rejects without updating the catalog" },
]) {
	test(name, async () => {
		const models = createModels(),
			failure = new Error("Provider identity is no longer available");
		let broken = false,
			reads = 0,
			phases = 0;
		models.setProvider({
			...fauxProvider().provider,
			get id() {
				if (broken && ++reads === lookup) throw failure;
				return "identity";
			},
			async refreshModels() {
				phases++;
			},
		});
		broken = true;
		await expect(models.refresh({ providers: ["identity"] })).rejects.toBe(failure);
		expect(phases).toBe(0);
	});
}

test("cancelling a running catalog refresh returns an aborted result without treating cancellation as a provider failure", async () => {
	const models = createModels(),
		controller = new AbortController(),
		entered = Promise.withResolvers<void>(),
		leave = Promise.withResolvers<void>();
	const phases: boolean[] = [];
	models.setProvider({
		...fauxProvider().provider,
		async refreshModels(context) {
			phases.push(context.allowNetwork);
			entered.resolve();
			await leave.promise;
		},
	});
	const refreshing = models.refresh({ providers: ["faux"], signal: controller.signal });
	try {
		await entered.promise;
		controller.abort(new Error("Stop refreshing the model list"));
		expect(await refreshing).toEqual({ aborted: true, errors: new Map() });
		expect(phases).toEqual([false]);
	} finally {
		leave.resolve();
		await refreshing;
	}
});
