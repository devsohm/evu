import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { OAuth2Client } from "google-auth-library";
import { Gaxios } from "gaxios";
import { once } from "node:events";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { bedrockClient } from "../src/api/bedrock/client.ts";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { createModels } from "../src/model-registry.ts";
import { amazonBedrockProvider } from "../src/providers/amazon-bedrock.ts";
import { googleVertexProvider } from "../src/providers/google-vertex.ts";
import type { Model, ProviderEnv } from "../src/types.ts";

const assumed = vi.hoisted(
	() => new Array<{ role: string | undefined; token: string | undefined; session: string | undefined }>(),
);
vi.mock("@aws-sdk/credential-provider-node", async (importOriginal) => {
	const original = await importOriginal<typeof import("@aws-sdk/credential-provider-node")>();
	return {
		...original,
		defaultProvider: (init?: Parameters<typeof original.defaultProvider>[0]) =>
			original.defaultProvider({
				...init,
				roleAssumerWithWebIdentity: async (request) => {
					assumed.push({ role: request.RoleArn, token: request.WebIdentityToken, session: request.RoleSessionName });
					return {
						accessKeyId: `offline-web-${assumed.length}`,
						secretAccessKey: "offline-web-secret",
						expiration: new Date(Date.now() + 3_600_000),
					};
				},
			}),
	};
});

const model: Model<"bedrock-converse-stream"> = {
	id: "offline-model",
	name: "Offline",
	api: "bedrock-converse-stream",
	provider: "amazon-bedrock",
	baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
	input: ["text"],
	reasoning: false,
	contextWindow: 4096,
	maxTokens: 64,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
let directory: string, configFile: string, credentialsFile: string;
let captured: BedrockRuntimeClient | undefined;
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "evu-injected-auth-"));
	configFile = join(directory, "config");
	credentialsFile = join(directory, "credentials");
	await writeFile(configFile, "");
	await writeFile(credentialsFile, "");
	for (const name of [
		"AWS_ACCESS_KEY_ID",
		"AWS_SECRET_ACCESS_KEY",
		"AWS_SESSION_TOKEN",
		"AWS_PROFILE",
		"AWS_DEFAULT_PROFILE",
		"AWS_BEARER_TOKEN_BEDROCK",
		"AWS_REGION",
		"AWS_DEFAULT_REGION",
		"AWS_WEB_IDENTITY_TOKEN_FILE",
		"AWS_ROLE_ARN",
		"AWS_ROLE_SESSION_NAME",
		"AWS_CONTAINER_CREDENTIALS_FULL_URI",
		"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
		"AWS_CONTAINER_AUTHORIZATION_TOKEN",
		"AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
		"AWS_BEDROCK_SKIP_AUTH",
		"HTTP_PROXY",
		"HTTPS_PROXY",
		"ALL_PROXY",
		"NO_PROXY",
		"http_proxy",
		"https_proxy",
		"all_proxy",
		"no_proxy",
		"GOOGLE_APPLICATION_CREDENTIALS",
		"GOOGLE_CLOUD_API_KEY",
		"GOOGLE_CLOUD_PROJECT",
		"GCLOUD_PROJECT",
		"GOOGLE_CLOUD_LOCATION",
	])
		vi.stubEnv(name, undefined);
	vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
	vi.stubEnv("AWS_CONFIG_FILE", configFile);
	vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", credentialsFile);
	vi.stubEnv("CLOUDSDK_CONFIG", directory);
	assumed.length = 0;
	captured = undefined;
	vi.spyOn(BedrockRuntimeClient.prototype, "send").mockImplementation(function (this: BedrockRuntimeClient) {
		captured = this;
		throw new Error("Offline SDK transport capture");
	});
	vi.spyOn(Gaxios.prototype, "request").mockRejectedValue(new Error("Offline authentication network disabled"));
});
afterEach(async () => {
	captured?.destroy();
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(directory, { recursive: true, force: true });
});
function nativeClient(): BedrockRuntimeClient {
	if (!captured) throw new Error("The real Bedrock adapter did not construct an SDK client");
	return captured;
}
async function captureBedrock(env: ProviderEnv, requestEnv?: ProviderEnv, apiKey?: string) {
	const models = createModels({ authContext: { env: async (name) => env[name], fileExists: async () => true } });
	models.setProvider(amazonBedrockProvider());
	const result = await models.complete(model, { messages: [] }, { env: requestEnv, apiKey });
	expect(result).toMatchObject({ stopReason: "error", errorMessage: "Offline SDK transport capture" });
	return { models, result, client: nativeClient() };
}

test("injected Bedrock static credentials and region reach the real SDK, and request env takes precedence", async () => {
	const env = {
		AWS_ACCESS_KEY_ID: "offline-injected-access",
		AWS_SECRET_ACCESS_KEY: "offline-injected-secret",
		AWS_SESSION_TOKEN: "offline-injected-session",
		AWS_REGION: "eu-west-1",
		AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:1/unused",
	};
	const { models, result, client } = await captureBedrock(env, { AWS_REGION: "ca-central-1" });
	expect(await client.config.credentials()).toMatchObject({
		accessKeyId: env.AWS_ACCESS_KEY_ID,
		secretAccessKey: env.AWS_SECRET_ACCESS_KEY,
		sessionToken: env.AWS_SESSION_TOKEN,
	});
	expect(await client.config.region()).toBe("ca-central-1");
	expect(JSON.stringify(result)).not.toContain(env.AWS_SECRET_ACCESS_KEY);
	client.destroy();
	env.AWS_ACCESS_KEY_ID = "offline-refreshed-access";
	await models.complete(model, { messages: [] });
	expect((await nativeClient().config.credentials()).accessKeyId).toBe("offline-refreshed-access");
});
test("injected Bedrock bearer tokens reach the real SDK and explicit keys take precedence", async () => {
	for (const apiKey of [undefined, "offline-request-token"]) {
		const { client, result } = await captureBedrock(
			{ AWS_BEARER_TOKEN_BEDROCK: "offline-context-token" },
			undefined,
			apiKey,
		);
		const token = typeof client.config.token === "function" ? await client.config.token() : client.config.token;
		expect(token).toMatchObject({ token: apiKey ?? "offline-context-token" });
		expect(JSON.stringify(result)).not.toContain("offline-context-token");
		client.destroy();
	}
});
test("injected Bedrock profile and shared file paths use the SDK's profile discovery", async () => {
	const scoped = join(directory, "scoped-credentials");
	await writeFile(
		scoped,
		"[scoped]\naws_access_key_id=offline-profile-access\naws_secret_access_key=offline-profile-secret\n",
	);
	const { client } = await captureBedrock({
		AWS_PROFILE: "scoped",
		AWS_SHARED_CREDENTIALS_FILE: scoped,
		AWS_CONFIG_FILE: configFile,
		AWS_REGION: "eu-west-1",
		AWS_ACCESS_KEY_ID: "offline-lower-priority-access",
		AWS_SECRET_ACCESS_KEY: "offline-lower-priority-secret",
		AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:1/unused",
	});
	expect(await client.config.credentials()).toMatchObject({ accessKeyId: "offline-profile-access" });
});
test("injected Bedrock web identity uses SDK token-file discovery and force refresh rereads the file", async () => {
	const token = join(directory, "web-token");
	await writeFile(token, "offline-web-token-1");
	const { client } = await captureBedrock({
		AWS_WEB_IDENTITY_TOKEN_FILE: token,
		AWS_ROLE_ARN: "arn:aws:iam::111122223333:role/offline",
		AWS_ROLE_SESSION_NAME: "offline-scoped-session",
		AWS_REGION: "eu-west-1",
		AWS_CONFIG_FILE: configFile,
		AWS_SHARED_CREDENTIALS_FILE: credentialsFile,
	});
	expect((await client.config.credentials()).accessKeyId).toBe("offline-web-1");
	await writeFile(token, "offline-web-token-2");
	expect((await client.config.credentials({ forceRefresh: true })).accessKeyId).toBe("offline-web-2");
	expect(assumed.map((entry) => entry.token)).toEqual(["offline-web-token-1", "offline-web-token-2"]);
	expect(assumed.map((entry) => entry.session)).toEqual(["offline-scoped-session", "offline-scoped-session"]);
});
test("ordinary Bedrock ambient discovery remains available without injected settings", async () => {
	vi.stubEnv("AWS_ACCESS_KEY_ID", "offline-ambient-access");
	vi.stubEnv("AWS_SECRET_ACCESS_KEY", "offline-ambient-secret");
	const { client } = bedrockClient(model, {});
	try {
		expect((await client.config.credentials()).accessKeyId).toBe("offline-ambient-access");
	} finally {
		client.destroy();
	}
});
test("a stored Bedrock bearer key takes precedence without consulting environment discovery", async () => {
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("amazon-bedrock", async () => ({ type: "api_key", key: "offline-stored-token" }));
	const models = createModels({
		credentials,
		authContext: {
			env: async () => {
				throw new Error("Stored credentials must not depend on environment discovery");
			},
			fileExists: async () => false,
		},
	});
	models.setProvider(amazonBedrockProvider());
	await models.complete(model, { messages: [] });
	const client = nativeClient();
	const token = typeof client.config.token === "function" ? await client.config.token() : client.config.token;
	expect(token).toMatchObject({ token: "offline-stored-token" });
});
test("injected Bedrock container credentials use the SDK HTTP provider and refresh its token file", async () => {
	const authorization: (string | undefined)[] = [];
	const server = createServer((request, response) => {
		authorization.push(request.headers.authorization);
		response.setHeader("content-type", "application/json");
		response.end(
			JSON.stringify({
				AccessKeyId: `offline-container-${authorization.length}`,
				SecretAccessKey: "offline-container-secret",
				Token: "offline-container-session",
				Expiration: new Date(Date.now() + 3_600_000).toISOString(),
			}),
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("The offline credential stub needs a TCP port");
		const token = join(directory, "container-token");
		await writeFile(token, "offline-container-token-1");
		const { client } = await captureBedrock({
			AWS_CONTAINER_CREDENTIALS_FULL_URI: `http://127.0.0.1:${address.port}/credentials`,
			AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: token,
			AWS_REGION: "eu-west-1",
		});
		expect((await client.config.credentials()).accessKeyId).toBe("offline-container-1");
		await writeFile(token, "offline-container-token-2");
		expect((await client.config.credentials({ forceRefresh: true })).accessKeyId).toBe("offline-container-2");
		expect(authorization).toEqual(["offline-container-token-1", "offline-container-token-2"]);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});
test("injected relative container URIs and authorization tokens reach the SDK HTTP transport", async () => {
	let target = "",
		authorization: string | null = null;
	vi.spyOn(NodeHttpHandler.prototype, "handle").mockImplementation(async (request) => {
		target = `${request.hostname}${request.path}`;
		authorization = new Headers(request.headers).get("authorization");
		return {
			response: {
				statusCode: 200,
				headers: {},
				body: Readable.from([
					JSON.stringify({
						AccessKeyId: "offline-relative-access",
						SecretAccessKey: "offline-relative-secret",
						Token: "offline-relative-session",
						Expiration: new Date(Date.now() + 3_600_000).toISOString(),
					}),
				]),
			},
		};
	});
	const { client } = await captureBedrock({
		AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/offline/credentials",
		AWS_CONTAINER_AUTHORIZATION_TOKEN: "offline-relative-token",
	});
	expect((await client.config.credentials()).accessKeyId).toBe("offline-relative-access");
	expect(target).toBe("169.254.170.2/offline/credentials");
	expect(authorization).toBe("offline-relative-token");
});

test.each(["injected file", "ordinary ADC"] as const)(
	"Vertex %s reaches real SDK auth and request routing",
	async (source) => {
		vi.stubEnv("GOOGLE_CLOUD_PROJECT", "offline-ambient-project");
		const path = join(directory, source === "injected file" ? "injected.json" : "application_default_credentials.json");
		await writeFile(
			path,
			JSON.stringify({
				type: "authorized_user",
				client_id: "offline-client",
				client_secret: "offline-client-secret",
				refresh_token: "offline-refresh-token",
				project_id: "offline-auth-project",
			}),
		);
		let selectedCredential: string | null | undefined;
		vi.spyOn(OAuth2Client.prototype, "getRequestHeaders").mockImplementation(async function (this: OAuth2Client) {
			selectedCredential = this.credentials.refresh_token;
			return new Headers({ Authorization: "Bearer offline-access-token" });
		});
		const env: ProviderEnv = {
			GCLOUD_PROJECT: "offline-context-project",
			GOOGLE_CLOUD_LOCATION: "europe-west1",
			...(source === "injected file" ? { GOOGLE_APPLICATION_CREDENTIALS: path } : {}),
		};
		const models = createModels({ authContext: { env: async (name) => env[name], fileExists: async () => true } });
		models.setProvider(googleVertexProvider());
		let url = "";
		const result = await models.complete(
			{ ...model, api: "google-vertex", provider: "google-vertex", baseUrl: "" },
			{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
			{
				env: { GOOGLE_CLOUD_LOCATION: "us-central1" },
				maxRetries: 0,
				fetch: async (input) => {
					url = String(input);
					return new Response(
						'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Ready"}]},"finishReason":"STOP"}]}\n\n',
						{
							headers: { "content-type": "text/event-stream" },
						},
					);
				},
			},
		);
		expect(result.errorMessage).toBeUndefined();
		expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
		expect(selectedCredential).toBe("offline-refresh-token");
		expect(url).toContain("projects/offline-context-project/locations/us-central1");
		expect(JSON.stringify(result)).not.toContain("offline-client-secret");
	},
);
