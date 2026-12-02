import { bedrockConverseStreamApi } from "../api/bedrock/converse-stream.lazy.ts";
import type { ApiKeyAuth } from "../auth/types.ts";
import { createProvider, type Provider } from "../model-registry.ts";
import type { ProviderEnv } from "../types.ts";
import { AMAZON_BEDROCK_MODELS } from "./amazon-bedrock.models.ts";

const auth: ApiKeyAuth = {
	name: "AWS credentials or bearer token",
	async login(interaction) {
		interaction.signal.throwIfAborted();
		const method = await interaction.prompt({
			type: "select",
			message: "Select Amazon Bedrock authentication method:",
			options: [
				{ id: "bearer-token", label: "Bearer token" },
				{ id: "aws-profile", label: "AWS profile" },
				{ id: "credential-chain", label: "Existing AWS credential chain" },
			],
		});
		interaction.signal.throwIfAborted();
		if (method === "bearer-token")
			return {
				type: "api_key",
				key: await interaction.prompt({ type: "secret", message: "Enter Amazon Bedrock bearer token" }),
			};
		interaction.notify({
			type: "info",
			message: "Amazon Bedrock supports AWS profiles, IAM credentials, and role-based credentials.",
			links: [
				{
					label: "AWS credential provider chain",
					url: "https://docs.aws.amazon.com/sdkref/latest/guide/standardized-credentials.html",
				},
			],
		});
		if (method === "aws-profile")
			return {
				type: "api_key",
				env: { AWS_PROFILE: await interaction.prompt({ type: "text", message: "Enter AWS profile name" }) },
			};
		if (method !== "credential-chain") throw new Error(`Unknown Amazon Bedrock auth method: ${method}`);
		await interaction.prompt({ type: "text", message: "Configure AWS credentials, then press Enter to continue" });
		return { type: "api_key" };
	},
	async resolve({ ctx, credential, signal }) {
		signal.throwIfAborted();
		if (credential?.key) return { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" };
		const env: ProviderEnv = { ...credential?.env };
		const read = async (name: string) => {
			signal.throwIfAborted();
			const value = credential?.env?.[name] ?? (await ctx.env(name));
			signal.throwIfAborted();
			return value;
		};
		for (const name of [
			"AWS_BEARER_TOKEN_BEDROCK",
			"AWS_PROFILE",
			"AWS_ACCESS_KEY_ID",
			"AWS_SECRET_ACCESS_KEY",
			"AWS_SESSION_TOKEN",
			"AWS_REGION",
			"AWS_DEFAULT_REGION",
			"AWS_CONFIG_FILE",
			"AWS_SHARED_CREDENTIALS_FILE",
			"AWS_WEB_IDENTITY_TOKEN_FILE",
			"AWS_ROLE_ARN",
			"AWS_ROLE_SESSION_NAME",
			"AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
			"AWS_CONTAINER_CREDENTIALS_FULL_URI",
			"AWS_CONTAINER_AUTHORIZATION_TOKEN",
			"AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE",
		]) {
			const value = await read(name);
			if (value) env[name] = value;
		}
		if (env.AWS_BEARER_TOKEN_BEDROCK) return { auth: {}, env, source: "AWS_BEARER_TOKEN_BEDROCK" };
		if (env.AWS_PROFILE)
			return {
				auth: {},
				env,
				source: credential?.env?.AWS_PROFILE ? "stored credential" : "AWS_PROFILE",
			};
		if (env.AWS_ACCESS_KEY_ID && env.AWS_SECRET_ACCESS_KEY) return { auth: {}, env, source: "AWS access keys" };
		for (const [name, source] of [
			["AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", "ECS task role"],
			["AWS_CONTAINER_CREDENTIALS_FULL_URI", "ECS task role"],
			["AWS_WEB_IDENTITY_TOKEN_FILE", "web identity token"],
		]) {
			if (env[name]) return { auth: {}, env, source };
		}
		for (const [path, source] of [
			[env.AWS_SHARED_CREDENTIALS_FILE || "~/.aws/credentials", "AWS shared credentials file"],
			[env.AWS_CONFIG_FILE || "~/.aws/config", "AWS config file"],
		]) {
			signal.throwIfAborted();
			const exists = await ctx.fileExists(path);
			signal.throwIfAborted();
			if (exists) return { auth: {}, env, source };
		}
		return undefined;
	},
};
export function amazonBedrockProvider(): Provider<"bedrock-converse-stream"> {
	return createProvider({
		id: "amazon-bedrock",
		name: "Amazon Bedrock",
		models: Object.values(AMAZON_BEDROCK_MODELS),
		api: bedrockConverseStreamApi(),
		auth: { apiKey: auth },
	});
}
