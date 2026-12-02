import { createServer } from "node:net";
import { afterEach, expect, test, vi } from "vitest";
import { openaiCodexOAuth } from "../src/auth/oauth/openai-codex.ts";
import * as callbacks from "../src/auth/oauth/callback-server.ts";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { createModels } from "../src/model-registry.ts";
import { fauxProvider } from "../src/providers/faux.ts";

const startCallback = callbacks.startOAuthCallbackServer;
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

test("a failed authorization notification closes its callback listener and saves no credential", async () => {
	let redirect: string | undefined, close: (() => void) | undefined;
	vi.spyOn(callbacks, "startOAuthCallbackServer").mockImplementation(async (options) => {
		const callback = await startCallback({ ...options, port: 0 });
		redirect = callback.redirectUri;
		close = callback.close;
		return callback;
	});
	const request = vi.fn<typeof fetch>();
	vi.stubGlobal("fetch", request);
	const credentials = new InMemoryCredentialStore();
	const models = createModels({ credentials });
	models.setProvider({ ...fauxProvider().provider, auth: { oauth: openaiCodexOAuth } });
	const failure = new Error("Browser launcher unavailable");
	try {
		await expect(
			models.login("faux", "oauth", {
				prompt: async () => "browser",
				notify() {
					throw failure;
				},
			}),
		).rejects.toBe(failure);
		if (!redirect) throw new Error("The callback listener did not open");
		const port = Number(new URL(redirect).port);
		await new Promise<void>((resolve, reject) => {
			const server = createServer();
			server.once("error", reject);
			server.listen(port, "127.0.0.1", () => server.close(() => resolve()));
		});
		expect(await credentials.list()).toEqual([]);
		expect(request).not.toHaveBeenCalled();
	} finally {
		close?.();
	}
});
