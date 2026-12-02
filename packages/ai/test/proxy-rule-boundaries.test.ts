import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { resolveHttpProxyUrlForTarget } from "../src/utils/node-http-proxy.ts";

beforeEach(() => {
	for (const name of ["http_proxy", "https_proxy", "all_proxy", "no_proxy"])
		for (const key of [name, name.toUpperCase()]) vi.stubEnv(key, "");
});
afterEach(() => vi.unstubAllEnvs());

test.each([
	["[::1]", true],
	["[::1]:invalid", true],
	["[::1]:", true],
	["[::1", false],
])("an IPv6 bypass rule %s selects the expected proxy route", (noProxy, bypass) => {
	const result = resolveHttpProxyUrlForTarget("https://[::1]:8443/path", {
		all_proxy: "http://proxy.example:3128",
		no_proxy: noProxy,
	});
	expect(result?.href).toBe(bypass ? undefined : "http://proxy.example:3128/");
});

test("a protocol without a default port still uses an explicitly configured HTTP proxy", () => {
	expect(
		resolveHttpProxyUrlForTarget("custom://service.example/resource", {
			all_proxy: "http://proxy.example:3128",
		})?.href,
	).toBe("http://proxy.example:3128/");
});
