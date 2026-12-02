import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { stream } from "../src/api/bedrock/converse-stream.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

afterEach(() => vi.unstubAllEnvs());

test.each(["environment", "profile", "sso", "static keys"] as const)(
	"Bedrock resolves %s identity credentials through its proxy",
	async (source) => {
		const directory = await mkdtemp(join(tmpdir(), "evu-bedrock-identity-"));
		const tokenFile = join(directory, "token"),
			configFile = join(directory, "config"),
			credentialsFile = join(directory, "credentials");
		const ssoStart = `https://sso.invalid/start/${directory.split(/[\\/]/).at(-1)}`;
		const targets: string[] = [];
		const proxy = createServer((_request, response) => response.writeHead(502).end());
		proxy.on("connect", (request, socket) => {
			targets.push(request.url ?? "");
			socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
		});
		proxy.listen(0, "127.0.0.1");
		await once(proxy, "listening");
		try {
			const address = proxy.address();
			if (address === null || typeof address === "string") throw new Error("Proxy needs a TCP address");
			await writeFile(tokenFile, "fixture-identity-token");
			await writeFile(credentialsFile, "");
			await writeFile(
				configFile,
				source === "sso" || source === "static keys"
					? `[profile fixture]\nsso_start_url=${ssoStart}\nsso_region=us-east-1\nsso_account_id=111122223333\nsso_role_name=fixture\n`
					: source === "profile"
						? `[profile fixture]\nrole_arn=arn:aws:iam::111122223333:role/fixture\nweb_identity_token_file=${tokenFile}\n`
						: "",
			);
			if (source === "sso") {
				vi.stubEnv("HOME", directory);
				const cache = join(directory, ".aws", "sso", "cache");
				await mkdir(cache, { recursive: true });
				await writeFile(
					join(cache, createHash("sha1").update(ssoStart).digest("hex") + ".json"),
					JSON.stringify({ accessToken: "fixture-sso-token", expiresAt: "2999-01-01T00:00:00Z" }),
				);
			}
			for (const name of [
				"AWS_ACCESS_KEY_ID",
				"AWS_SECRET_ACCESS_KEY",
				"AWS_SESSION_TOKEN",
				"AWS_BEARER_TOKEN_BEDROCK",
				"AWS_BEDROCK_SKIP_AUTH",
				"AWS_PROFILE",
				"AWS_DEFAULT_PROFILE",
				"AWS_ROLE_ARN",
				"AWS_WEB_IDENTITY_TOKEN_FILE",
				"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
				"AWS_CONTAINER_CREDENTIALS_FULL_URI",
				"https_proxy",
				"http_proxy",
				"all_proxy",
				"ALL_PROXY",
				"NO_PROXY",
				"no_proxy",
			])
				vi.stubEnv(name, undefined);
			for (const [name, value] of Object.entries({
				AWS_CONFIG_FILE: configFile,
				AWS_SHARED_CREDENTIALS_FILE: credentialsFile,
				AWS_REGION: "us-east-1",
				AWS_EC2_METADATA_DISABLED: "true",
				AWS_MAX_ATTEMPTS: "1",
				AWS_ENDPOINT_URL_STS: "https://identity.invalid",
				AWS_ENDPOINT_URL_SSO: "https://identity.invalid",
				HTTPS_PROXY: `http://127.0.0.1:${address.port}`,
				...(source === "static keys"
					? { AWS_ACCESS_KEY_ID: "fixture-access", AWS_SECRET_ACCESS_KEY: "fixture-secret", AWS_PROFILE: "fixture" }
					: {}),
				...(source === "environment"
					? { AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/fixture", AWS_WEB_IDENTITY_TOKEN_FILE: tokenFile }
					: {}),
			}))
				vi.stubEnv(name, value);
			const model: Model<"bedrock-converse-stream"> = {
				api: "bedrock-converse-stream",
				provider: "bedrock",
				id: "fixture",
				name: "Fixture",
				baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
				reasoning: false,
				input: ["text"],
				contextWindow: 4096,
				maxTokens: 64,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			};
			const result = await stream(
				model,
				normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] }),
				{
					...(source === "sso" || source === "profile" ? { profile: "fixture" } : {}),
					signal: AbortSignal.timeout(3000),
				},
			).result();
			expect(result.stopReason).toBe("error");
			expect(targets, result.errorMessage).toEqual([
				source === "static keys" ? "bedrock-runtime.us-east-1.amazonaws.com:443" : "identity.invalid:443",
			]);
		} finally {
			proxy.closeAllConnections();
			await new Promise<void>((resolve) => proxy.close(() => resolve()));
			await rm(directory, { recursive: true, force: true });
		}
	},
);
