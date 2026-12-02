import { getEventListeners } from "node:events";
import { createConnection } from "node:net";
import { expect, it } from "vitest";
import { startOAuthCallbackServer, waitForCallbackOrManualInput } from "../src/auth/oauth/callback-server.ts";
import type { ProviderAuthInteraction } from "../src/auth/types.ts";

it("keeps callback identity and removes the original signal listener when options change", async () => {
	const original = new AbortController();
	const options = {
		providerName: "Initial",
		host: "127.0.0.1",
		port: 0,
		path: "/callback",
		signal: original.signal,
		complete: async (code: string) => code,
	};
	const server = await startOAuthCallbackServer(options);
	try {
		options.providerName = "Changed";
		options.signal = new AbortController().signal;
		const page = await fetch(`${server.redirectUri}?error=denied`);
		expect(page.status).toBe(400);
		await expect(server.wait()).rejects.toThrow("Initial authorization failed: denied");
		expect(getEventListeners(original.signal, "abort")).toEqual([]);
	} finally {
		server.close();
	}
});

it("an expired callback rejects its waiter and refuses a later authorization code", async () => {
	let exchanges = 0;
	const server = await startOAuthCallbackServer({
		providerName: "Expired",
		host: "127.0.0.1",
		port: 0,
		path: "/callback",
		timeoutMs: 1,
		complete: async () => {
			exchanges++;
			return "unexpected";
		},
	});
	try {
		await expect(server.wait()).rejects.toThrow("sign-in timed out");
		expect((await fetch(`${server.redirectUri}?code=late`)).status).toBe(409);
		expect(exchanges).toBe(0);
	} finally {
		server.close();
	}
});

it.each([new Error("Exchange refused"), "Exchange refused"])(
	"a failed exchange settles its waiter and returns an error page: %s",
	async (failure) => {
		const server = await startOAuthCallbackServer({
			providerName: "Failed",
			host: "127.0.0.1",
			port: 0,
			path: "/callback",
			complete: async () => {
				throw failure;
			},
		});
		try {
			const page = await fetch(`${server.redirectUri}?code=offline`);
			expect(page.status).toBe(502);
			expect(await page.text()).toContain("Exchange refused");
			await expect(server.wait()).rejects.toThrow("Exchange refused");
		} finally {
			server.close();
		}
	},
);

it("invalid callback requests do not consume the state-bound authorization attempt", async () => {
	const codes: string[] = [];
	const server = await startOAuthCallbackServer({
		providerName: "Stateful",
		host: "127.0.0.1",
		redirectHost: "::1",
		port: 0,
		path: "/callback",
		state: "expected",
		complete: async (code) => {
			codes.push(code);
			return "credential";
		},
	});
	const advertised = new URL(server.redirectUri);
	expect(advertised.hostname).toBe("[::1]");
	const base = `http://127.0.0.1:${advertised.port}`;
	try {
		for (const [path, method, status] of [
			["/other?state=expected&code=ignored", "GET", 404],
			["/callback?state=expected&code=ignored", "POST", 404],
			["/callback?state=wrong&code=ignored", "GET", 400],
			["/callback?state=expected", "GET", 400],
		] satisfies [string, string, number][]) {
			const response = await fetch(`${base}${path}`, { method });
			expect(response.status).toBe(status);
			expect(response.headers.get("cache-control")).toBe("no-store");
		}
		expect(codes).toEqual([]);
		expect((await fetch(`${base}/callback?state=expected&code=accepted`)).status).toBe(200);
		expect(await server.wait()).toBe("credential");
		expect(codes).toEqual(["accepted"]);
	} finally {
		server.close();
	}
});

it("a JavaScript prompt that closes without returning text yields an empty manual code and releases its signal", async () => {
	const signals: AbortSignal[] = [];
	const interaction = {
		signal: new AbortController().signal,
		notify() {},
		async prompt(prompt: Parameters<ProviderAuthInteraction["prompt"]>[0]) {
			if (prompt.signal) signals.push(prompt.signal);
			return undefined;
		},
	};
	const result: unknown = await Reflect.apply(waitForCallbackOrManualInput, undefined, [
		interaction,
		undefined,
		{ message: "Code", placeholder: "code" },
	]);
	expect(result).toEqual({ type: "manual", input: "" });
	expect(signals).toHaveLength(1);
	expect(signals[0]?.aborted).toBe(true);
});

it("caller cancellation closes a pending manual prompt when the callback listener is unavailable", async () => {
	const controller = new AbortController();
	const entered = Promise.withResolvers<AbortSignal | undefined>();
	const answer = Promise.withResolvers<string>();
	const reason = new Error("caller cancelled");
	const login = waitForCallbackOrManualInput(
		{
			signal: controller.signal,
			notify() {},
			prompt(prompt) {
				entered.resolve(prompt.signal);
				return answer.promise;
			},
		},
		undefined,
		{ message: "Code", placeholder: "code" },
	);
	const outcome = login.catch((error: unknown) => error);
	const signal = await entered.promise;
	try {
		controller.abort(reason);
		expect(signal?.aborted).toBe(true);
		expect(signal?.reason).toBe(reason);
		await expect(login).rejects.toThrow("Login cancelled");
	} finally {
		answer.resolve("ignored");
		await outcome;
	}
});

it.each([false, true])(
	"a manual-prompt failure terminates login and aborts that prompt, callback=%s",
	async (withCallback) => {
		for (const failure of [new Error("prompt failed"), "prompt failed"]) {
			const server = withCallback
				? await startOAuthCallbackServer({
						providerName: "Manual",
						host: "127.0.0.1",
						port: 0,
						path: "/callback",
						complete: async (code) => code,
					})
				: undefined;
			const signals: AbortSignal[] = [];
			const interaction: ProviderAuthInteraction = {
				signal: new AbortController().signal,
				notify() {},
				async prompt(prompt) {
					if (prompt.signal) signals.push(prompt.signal);
					throw failure;
				},
			};
			try {
				await expect(
					waitForCallbackOrManualInput(interaction, server, { message: "Code", placeholder: "code" }),
				).rejects.toThrow("prompt failed");
				expect(signals).toHaveLength(1);
				expect(signals[0]?.aborted).toBe(true);
				if (server) expect((await fetch(`${server.redirectUri}?code=late`)).status).toBe(409);
			} finally {
				server?.close();
			}
		}
	},
);

it("returns 400 for malformed callback request targets and rejects if aborted during listen", async () => {
	const controller = new AbortController();
	const starting = startOAuthCallbackServer({
		providerName: "Race",
		host: "127.0.0.1",
		port: 0,
		path: "/callback",
		signal: controller.signal,
		complete: async (code) => code,
	});
	controller.abort();
	await expect(starting).rejects.toThrow("Login cancelled");

	const server = await startOAuthCallbackServer({
		providerName: "Malformed",
		host: "127.0.0.1",
		port: 0,
		path: "/callback",
		complete: async (code) => code,
	});
	const rejections: unknown[] = [];
	const onRejection = (reason: unknown) => rejections.push(reason);
	process.on("unhandledRejection", onRejection);
	try {
		const port = Number(new URL(server.redirectUri).port);
		const raw = await new Promise<string>((resolve, reject) => {
			const socket = createConnection({ host: "127.0.0.1", port }, () => {
				socket.end("GET //[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n");
			});
			let response = "";
			socket.setEncoding("utf8");
			socket.on("data", (chunk) => {
				response += chunk;
			});
			socket.on("end", () => resolve(response));
			socket.on("error", reject);
		});
		expect(raw).toContain("HTTP/1.1 400");
		expect(raw).toContain("Malformed callback request.");
		expect(rejections).toEqual([]);
	} finally {
		process.off("unhandledRejection", onRejection);
		server.close();
	}
});
