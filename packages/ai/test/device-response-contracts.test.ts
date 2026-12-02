import { afterEach, expect, test, vi } from "vitest";
import { kimiCodingOAuth } from "../src/auth/oauth/kimi-coding.ts";
import type { ProviderAuthInteraction } from "../src/auth/types.ts";

afterEach(() => {
	vi.unstubAllGlobals();
	vi.useRealTimers();
});

function unavailable(broken: boolean) {
	return new Response(
		broken
			? new ReadableStream({
					start(controller) {
						controller.error(new Error("Connection ended before the error body arrived"));
					},
				})
			: "",
		{ status: 503 },
	);
}

test.each([false, true])(
	"a failed device-authorization request remains actionable when its error body is broken=%s",
	async (broken) => {
		const fetch = vi.fn(async () => unavailable(broken));
		vi.stubGlobal("fetch", fetch);
		const notify = vi.fn();
		await expect(
			kimiCodingOAuth.login({ signal: new AbortController().signal, prompt: async () => "", notify }),
		).rejects.toThrow("device authorization failed with status 503");
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(notify).not.toHaveBeenCalled();
	},
);

test.each([false, true])(
	"device polling uses documented defaults and reports a server failure with broken body=%s",
	async (broken) => {
		vi.useFakeTimers();
		const notifications: Parameters<ProviderAuthInteraction["notify"]>[0][] = [];
		const fetch = vi.fn(async (input: unknown, init?: RequestInit) => {
			if (String(input).endsWith("/device_authorization"))
				return Response.json({
					device_code: "offline-device",
					user_code: "OFFLINE",
					verification_uri: "https://auth.kimi.com/device",
					verification_uri_complete: "https://auth.kimi.com/device?code=OFFLINE",
				});
			expect(new URLSearchParams(String(init?.body)).get("grant_type")).toBe(
				"urn:ietf:params:oauth:grant-type:device_code",
			);
			return unavailable(broken);
		});
		vi.stubGlobal("fetch", fetch);
		const pending = kimiCodingOAuth.login({
			signal: new AbortController().signal,
			prompt: async () => "",
			notify: (event) => {
				notifications.push(event);
			},
		});
		const rejected = expect(pending).rejects.toThrow("device token request failed with status 503");
		await vi.advanceTimersByTimeAsync(4999);
		expect(fetch).toHaveBeenCalledTimes(1);
		expect(notifications).toMatchObject([
			{ type: "device_code", userCode: "OFFLINE", intervalSeconds: 5, expiresInSeconds: 900 },
		]);
		await vi.advanceTimersByTimeAsync(1);
		await rejected;
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	},
);
