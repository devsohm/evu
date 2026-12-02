import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { Gaxios } from "gaxios";
import { OAuth2Client } from "google-auth-library";
import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { createModels } from "../src/model-registry.ts";
import { amazonBedrockProvider } from "../src/providers/amazon-bedrock.ts";
import { googleVertexProvider } from "../src/providers/google-vertex.ts";
import type { Model, ProviderEnv } from "../src/types.ts";

let directory: string;
let captured: BedrockRuntimeClient | undefined;
beforeEach(async () => {
	directory = await mkdtemp(join(tmpdir(), "evu-cloud-discovery-"));
	for (const name of Object.keys(process.env))
		if (name.startsWith("AWS_") || name.startsWith("GOOGLE_") || name === "GCLOUD_PROJECT") vi.stubEnv(name, undefined);
	vi.stubEnv("AWS_EC2_METADATA_DISABLED", "true");
	vi.stubEnv("AWS_CONFIG_FILE", join(directory, "ambient-config"));
	vi.stubEnv("AWS_SHARED_CREDENTIALS_FILE", join(directory, "ambient-credentials"));
	vi.stubEnv("CLOUDSDK_CONFIG", join(directory, "ambient-gcloud"));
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
async function fileExists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}
const model = {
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
} satisfies Model<"bedrock-converse-stream">;

for (const source of ["credentials", "config"])
	for (const stored of [false, true])
		test(`Bedrock default ${source} discovery reaches the SDK, existing-chain login=${stored}`, async () => {
			const credentials = new InMemoryCredentialStore();
			const provider = amazonBedrockProvider();
			if (stored) {
				const method = provider.auth.apiKey?.login;
				if (!method) throw new Error("Bedrock login is unavailable");
				const answers = ["credential-chain", ""];
				const credential = await method({
					signal: new AbortController().signal,
					prompt: async () => answers.shift() ?? "",
					notify() {},
				});
				await credentials.modify(provider.id, async () => credential);
			}
			const env: ProviderEnv = {
				AWS_CONFIG_FILE: join(directory, "config"),
				AWS_SHARED_CREDENTIALS_FILE: join(directory, "credentials"),
				AWS_REGION: "eu-west-1",
			};
			await writeFile(
				join(directory, source),
				"[default]\naws_access_key_id=offline-default-access\naws_secret_access_key=offline-default-secret\n",
			);
			const models = createModels({ credentials, authContext: { env: async (name) => env[name], fileExists } });
			models.setProvider(provider);
			expect(await models.getAuth(provider.id)).toMatchObject({ auth: {}, env });
			expect(await models.complete(model, { messages: [] })).toMatchObject({
				stopReason: "error",
				errorMessage: "Offline SDK transport capture",
			});
			if (!captured) throw new Error("Provider admission did not reach the real SDK");
			expect(await captured.config.credentials()).toMatchObject({ accessKeyId: "offline-default-access" });
			expect(await captured.config.region()).toBe("eu-west-1");
		});

test.each([false, true])(
	"Bedrock remains unconfigured without markers or shared files, stored selection=%s",
	async (stored) => {
		const credentials = new InMemoryCredentialStore();
		if (stored) await credentials.modify("amazon-bedrock", async () => ({ type: "api_key" }));
		const models = createModels({
			credentials,
			authContext: { env: async () => undefined, fileExists: async () => false },
		});
		models.setProvider(amazonBedrockProvider());
		expect(await models.getAuth("amazon-bedrock")).toBeUndefined();
		expect(await models.complete(model, { messages: [] })).toMatchObject({
			stopReason: "error",
			errorMessage: "Provider is not configured: amazon-bedrock",
		});
		expect(captured).toBeUndefined();
	},
);

test.each(["~/.aws/credentials", "~/.aws/config"])(
	"Bedrock recognizes the conventional %s marker",
	async (existing) => {
		const models = createModels({
			authContext: { env: async () => undefined, fileExists: async (path) => path === existing },
		});
		models.setProvider(amazonBedrockProvider());
		expect(await models.getAuth("amazon-bedrock")).toMatchObject({ auth: {}, env: {} });
	},
);

test("Bedrock cancellation during shared-file discovery prevents admission", async () => {
	const controller = new AbortController(),
		reason = new Error("File discovery cancelled");
	const models = createModels({
		authContext: {
			env: async () => undefined,
			fileExists: async () => {
				controller.abort(reason);
				return true;
			},
		},
	});
	models.setProvider(amazonBedrockProvider());
	await expect(models.getAuth("amazon-bedrock", { signal: controller.signal })).rejects.toBe(reason);
});

test.each([false, true])("Vertex admits the scoped Cloud SDK ADC directory, stored directory=%s", async (stored) => {
	const path = join(directory, "application_default_credentials.json");
	await writeFile(
		path,
		JSON.stringify({
			type: "authorized_user",
			client_id: "offline-client",
			client_secret: "offline-secret",
			refresh_token: "offline-refresh",
		}),
	);
	const credentials = new InMemoryCredentialStore();
	if (stored)
		await credentials.modify("google-vertex", async () => ({ type: "api_key", env: { CLOUDSDK_CONFIG: directory } }));
	const env: ProviderEnv = {
		GOOGLE_CLOUD_PROJECT: "offline-project",
		GOOGLE_CLOUD_LOCATION: "europe-west1",
		CLOUDSDK_CONFIG: stored ? join(directory, "wrong-directory") : directory + "/",
	};
	const models = createModels({ credentials, authContext: { env: async (name) => env[name], fileExists } });
	models.setProvider(googleVertexProvider());
	expect((await models.getAuth("google-vertex"))?.env?.GOOGLE_APPLICATION_CREDENTIALS).toBe(
		`${directory}/application_default_credentials.json`,
	);
	let selectedCredential: string | null | undefined;
	vi.spyOn(OAuth2Client.prototype, "getRequestHeaders").mockImplementation(async function (this: OAuth2Client) {
		selectedCredential = this.credentials.refresh_token;
		return new Headers({ Authorization: "Bearer offline-access-token" });
	});
	const result = await models.complete(
		{ ...model, api: "google-vertex", provider: "google-vertex", baseUrl: "" },
		{ messages: [{ role: "user", content: "Hello", timestamp: 0 }] },
		{
			maxRetries: 0,
			fetch: async () =>
				new Response(
					'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"Ready"}]},"finishReason":"STOP"}]}\n\n',
					{ headers: { "content-type": "text/event-stream" } },
				),
		},
	);
	expect(result).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Ready" }] });
	expect(selectedCredential).toBe("offline-refresh");
	expect(JSON.stringify(result)).not.toContain("offline-secret");
});

test("Vertex keeps an explicit ADC file ahead of the Cloud SDK directory", async () => {
	const path = join(directory, "explicit.json");
	const env: ProviderEnv = {
		GOOGLE_APPLICATION_CREDENTIALS: path,
		CLOUDSDK_CONFIG: join(directory, "wrong-directory"),
		GOOGLE_CLOUD_PROJECT: "offline-project",
		GOOGLE_CLOUD_LOCATION: "global",
	};
	const models = createModels({
		authContext: { env: async (name) => env[name], fileExists: async (candidate) => candidate === path },
	});
	models.setProvider(googleVertexProvider());
	expect((await models.getAuth("google-vertex"))?.env?.GOOGLE_APPLICATION_CREDENTIALS).toBe(path);
});

test("Vertex remains unconfigured when the selected ADC directory has no credential file", async () => {
	const env: ProviderEnv = {
		CLOUDSDK_CONFIG: directory,
		GOOGLE_CLOUD_PROJECT: "offline-project",
		GOOGLE_CLOUD_LOCATION: "global",
	};
	const models = createModels({ authContext: { env: async (name) => env[name], fileExists } });
	models.setProvider(googleVertexProvider());
	expect(await models.getAuth("google-vertex")).toBeUndefined();
});
