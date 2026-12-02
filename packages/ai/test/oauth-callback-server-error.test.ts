import { getEventListeners } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
import { startOAuthCallbackServer } from "../src/auth/oauth/callback-server.ts";

vi.mock("node:http", async (original) => {
	const http = await original<typeof import("node:http")>();
	return { ...http, createServer: vi.fn(http.createServer) };
});

it("a pre-cancelled callback rejects before creating a listener", async () => {
	vi.mocked(createServer).mockClear();
	await expect(
		startOAuthCallbackServer({
			providerName: "Local",
			host: "127.0.0.1",
			port: 0,
			path: "/callback",
			signal: AbortSignal.abort(),
			complete: async (code) => code,
		}),
	).rejects.toThrow("Login cancelled");
	expect(createServer).not.toHaveBeenCalled();
});

it("an error after the callback listener opens rejects login and removes cancellation listeners", async () => {
	const signal = new AbortController().signal;
	const complete = vi.fn(async (code: string) => code);
	const callback = await startOAuthCallbackServer({
		providerName: "Local",
		host: "127.0.0.1",
		port: 0,
		path: "/callback",
		signal,
		complete,
	});
	try {
		const server = vi.mocked(createServer).mock.results.at(-1)?.value;
		if (!server) throw new Error("No callback listener was created");
		const failure = new Error("Listener failed after opening");
		const rejected = expect(callback.wait()).rejects.toBe(failure);
		server.emit("error", failure);
		await rejected;
		expect(getEventListeners(signal, "abort")).toEqual([]);
		expect((await fetch(callback.redirectUri + "?code=late")).status).toBe(409);
		expect(complete).not.toHaveBeenCalled();
	} finally {
		callback.close();
	}
});
