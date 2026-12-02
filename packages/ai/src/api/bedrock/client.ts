import { getClientVersion } from "../../utils/identity.ts";
import type { BedrockRuntimeClientConfig } from "@aws-sdk/client-bedrock-runtime";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { fromHttp } from "@aws-sdk/credential-provider-http";
import { NodeHttpHandler } from "@smithy/node-http-handler";
import type { BuildMiddleware, DeserializeMiddleware, HttpResponse, MetadataBearer } from "@smithy/types";
import { HttpProxyAgent } from "http-proxy-agent";
import { HttpsProxyAgent } from "https-proxy-agent";
import type { Agent } from "node:https";
import type { Model } from "../../types.ts";
import { providerHeadersToRecord } from "../../utils/headers.ts";
import { resolveHttpProxyUrlForTarget } from "../../utils/node-http-proxy.ts";
import { getProviderEnvValue } from "../../utils/provider-env.ts";
import type { BedrockOptions } from "../shared/options.ts";
function endpointRegion(baseUrl: string): string | undefined {
	try {
		return /^bedrock-runtime(?:-fips)?\.([a-z0-9-]+)\.amazonaws\.com(?:\.cn)?$/.exec(
			new URL(baseUrl).hostname.toLowerCase(),
		)?.[1];
	} catch {
		return undefined;
	}
}
function configuration(model: Model<"bedrock-converse-stream">, options: BedrockOptions): BedrockRuntimeClientConfig {
	const env = (key: string) => getProviderEnvValue(key, options.env),
		explicitProfile = options.profile || options.env?.AWS_PROFILE;
	const configuredRegion = options.region || env("AWS_REGION") || env("AWS_DEFAULT_REGION");
	const ambientProfile = Boolean(getProviderEnvValue("AWS_PROFILE"));
	const fromEndpoint = endpointRegion(model.baseUrl),
		explicitEndpoint = !fromEndpoint || (!configuredRegion && !ambientProfile);
	const identity = options.identity,
		agentMode = identity?.userAgent ?? "detailed";
	const config: BedrockRuntimeClientConfig = {
		profile: explicitProfile || env("AWS_PROFILE"),
		customUserAgent:
			typeof agentMode === "object"
				? agentMode.custom
				: agentMode === "short"
					? [["evu"]]
					: [["evu", getClientVersion(identity)]],
		...(explicitEndpoint ? { endpoint: model.baseUrl } : {}),
		...(options.maxRetries === undefined ? {} : { maxAttempts: options.maxRetries + 1 }),
	};
	const skipAuth = env("AWS_BEDROCK_SKIP_AUTH") === "1",
		token = options.bearerToken || options.apiKey || env("AWS_BEARER_TOKEN_BEDROCK");
	if (typeof process !== "undefined" && process.versions?.node) {
		const arn = /^arn:aws(?:-[a-z0-9-]+)?:bedrock:([a-z0-9-]+):/.exec(model.id);
		const region =
			arn?.[1] ||
			configuredRegion ||
			(explicitEndpoint ? fromEndpoint : undefined) ||
			(!ambientProfile ? "us-east-1" : undefined);
		if (region) config.region = region;
		if (skipAuth) config.credentials = { accessKeyId: "dummy-access-key", secretAccessKey: "dummy-secret-key" };
		const accessKeyId = env("AWS_ACCESS_KEY_ID"),
			secretAccessKey = env("AWS_SECRET_ACCESS_KEY"),
			sessionToken = env("AWS_SESSION_TOKEN");
		if (!skipAuth && !explicitProfile && accessKeyId && secretAccessKey)
			config.credentials = { accessKeyId, secretAccessKey, ...(sessionToken ? { sessionToken } : {}) };
		if (
			!skipAuth &&
			!token &&
			!config.credentials &&
			!config.profile &&
			(options.env?.AWS_CONTAINER_CREDENTIALS_FULL_URI || options.env?.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI)
		)
			config.credentials = fromHttp({
				awsContainerCredentialsFullUri: options.env.AWS_CONTAINER_CREDENTIALS_FULL_URI,
				awsContainerCredentialsRelativeUri: options.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI,
				awsContainerAuthorizationToken: options.env.AWS_CONTAINER_AUTHORIZATION_TOKEN,
				awsContainerAuthorizationTokenFile: options.env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE,
			});
		const proxy = resolveHttpProxyUrlForTarget(model.baseUrl, options.env);
		if (proxy) {
			const requestHandler = new NodeHttpHandler({
				httpAgent: new HttpProxyAgent(proxy),
				httpsAgent: new HttpsProxyAgent(proxy) as unknown as Agent,
			});
			config.requestHandler = requestHandler;
		} else if (env("AWS_BEDROCK_FORCE_HTTP1") === "1") config.requestHandler = new NodeHttpHandler();
		const scopedEnv = options.env;
		if (
			proxy ||
			(scopedEnv &&
				[
					"AWS_SHARED_CREDENTIALS_FILE",
					"AWS_CONFIG_FILE",
					"AWS_WEB_IDENTITY_TOKEN_FILE",
					"AWS_ROLE_ARN",
					"AWS_ROLE_SESSION_NAME",
				].some((name) => Boolean(scopedEnv[name])))
		)
			config.credentialDefaultProvider = (init: NonNullable<Parameters<typeof defaultProvider>[0]>) =>
				defaultProvider({
					...init,
					filepath: scopedEnv?.AWS_SHARED_CREDENTIALS_FILE || init.filepath,
					configFilepath: scopedEnv?.AWS_CONFIG_FILE || init.configFilepath,
					webIdentityTokenFile: scopedEnv?.AWS_WEB_IDENTITY_TOKEN_FILE || init.webIdentityTokenFile,
					roleArn: scopedEnv?.AWS_ROLE_ARN || init.roleArn,
					roleSessionName: scopedEnv?.AWS_ROLE_SESSION_NAME || init.roleSessionName,
					clientConfig: {
						...init.clientConfig,
						...(config.requestHandler ? { requestHandler: config.requestHandler } : {}),
					},
				});
	} else config.region = configuredRegion || (explicitEndpoint ? fromEndpoint : undefined) || "us-east-1";
	if (token !== undefined && !skipAuth) {
		config.token = { token };
		config.authSchemePreference = ["httpBearerAuth"];
	}
	return config;
}
function httpResponse(value: unknown): value is HttpResponse {
	return (
		value !== null &&
		typeof value === "object" &&
		"statusCode" in value &&
		typeof value.statusCode === "number" &&
		"headers" in value &&
		value.headers !== null &&
		typeof value.headers === "object"
	);
}
export function bedrockClient(
	model: Model<"bedrock-converse-stream">,
	options: BedrockOptions,
): { client: BedrockRuntimeClient; observedResponse: () => boolean } {
	const client = new BedrockRuntimeClient(configuration(model, options));
	let observed = false;
	if (options.onResponse) {
		const onResponse = options.onResponse;
		const middleware: DeserializeMiddleware<object, MetadataBearer> = (next) => async (args) => {
			const result = await next(args);
			if (httpResponse(result.response)) {
				observed = true;
				await onResponse({ status: result.response.statusCode, headers: { ...result.response.headers } }, model);
			}
			return result;
		};
		client.middlewareStack.add(middleware, { step: "deserialize", name: "evu-ai-response-headers" });
	}
	const headers = providerHeadersToRecord(options.headers);
	if (headers) {
		const middleware: BuildMiddleware<object, MetadataBearer> = (next) => async (args) => {
			if (args.request && typeof args.request === "object" && "headers" in args.request) {
				const target = args.request.headers as Record<string, string>;
				for (const [name, value] of Object.entries(headers))
					if (!/^(?:authorization|host)$|^x-amz-/i.test(name)) target[name] = value;
			}
			return next(args);
		};
		client.middlewareStack.add(middleware, { step: "build", name: "evu-ai-custom-headers", priority: "low" });
	}
	return { client, observedResponse: () => observed };
}
