# Authentication

A provider declares its supported login methods. A `Models` collection resolves credentials for model requests. The application supplies the credential store and the interface that shows login prompts.

## Login and credential storage

`models.login(providerId, "oauth", { prompt, notify, signal })` starts the provider's OAuth flow and stores its returned credential. Providers with API-key login use `"api_key"`. A cancelled prompt does not save its response.

`prompt` receives selections, text, secret input or a manual authorization code. `notify` receives a browser URL, device code or progress message. The application displays these events and opens the browser. The AI library does not implement a terminal interface or launch the browser itself.

`getAuth()` resolves a usable credential and returns the request authentication. Concurrent refreshes share the credential store's update operation. The store writes the replacement before later callers use it. The in-memory store keeps credentials only for the current process. A file store survives restarts.

The `evu-ai login <provider>` command uses `auth.json` in its current directory. Applications that use the library choose their own store location. Secrets do not belong in session messages or telemetry.

The command preserves other saved entries and restricts the file to its owner's access. Invalid JSON syntax is treated as an empty record. A file containing `null` or another scalar fails without being overwritten.

## Supported OAuth flows

| Provider       | Login                                        | Renewal                                                                          |
| -------------- | -------------------------------------------- | -------------------------------------------------------------------------------- |
| Legacy Codex   | Browser callback or device code              | Refresh token, with an account ID read from the access token                     |
| Anthropic      | Browser callback or copied code              | Refresh token                                                                    |
| GitHub Copilot | Device code, with optional Enterprise domain | Renewed account token and account-specific model catalog                         |
| OpenRouter     | Browser callback or pasted code              | Permanent API key, with no periodic token refresh                                |
| Kimi Code      | Device code                                  | Refresh token, with bounded retries for transient failures                       |
| Meta           | Device code followed by an API-key exchange  | A new API key minted from the saved identity token                               |
| xAI            | Device code                                  | Refresh token, retaining the previous token when the response does not rotate it |

Meta's identity token cannot renew itself. A rejected identity requires another login. Copilot filters models through the authenticated account's capabilities and policies. Its login can enable known, eligible models. A credential refresh does not retry a throttled catalog request. Login and refresh store `availableModelIds` for chat and `availableClassifierModelIds` for decision models. A valid empty list hides that model type; an absent or malformed list leaves its catalog available.

## Callbacks and cancellation

Browser flows use a local HTTP callback server. The server checks the callback path and state when the provider supports state. It claims one callback before exchanging a code. A second callback cannot repeat that exchange.

The callback can race with a manual prompt. A completed browser login cancels the unused prompt. Pasting a code cancels an unclaimed callback. Each flow closes its listener after success or failure. Callback failures reject the login and produce an error page.

Legacy Codex uses its registered port, 1455. If that port is occupied, the manual prompt remains available. Anthropic first tries port 53692, then an available port. OpenRouter uses an available port and a random callback path. `EVU_OAUTH_CALLBACK_HOST` selects the listening host for these flows.

Device flows honor the server's polling interval and expiry. A slow-down reply updates the interval. Cancellation stops the waiting period. A failed server reply does not create credentials.

## Runtime loading

OAuth modules load when needed. Node callback modules stay outside browser-facing imports. A Node bundle can call `registerLazyOAuthFlows()` from `@evu/ai/lazy-oauth` to retain literal dynamic imports as lazy chunks. Normal installed packages use their default module loaders.

The toolkit includes legacy Codex authentication. It excludes the newer ChatGPT and partner authentication flows.

## Provider configuration

API-key providers prefer a stored key, then their declared environment variables in order. Request-scoped `env` values override ambient variables. The default authentication context ignores blank ambient values. The application chooses the credential store; the adapters do not create another store.

Qwen Token Plan separates Team and Individual keys in each region. Team uses `QWEN_TOKEN_PLAN_TEAM_API_KEY` or `QWEN_TOKEN_PLAN_TEAM_CN_API_KEY`. Individual uses `QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY` or `QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY`. Each plan falls back to the older `QWEN_TOKEN_PLAN_API_KEY` or `QWEN_TOKEN_PLAN_CN_API_KEY` for its region.

Anthropic resolves a stored key before `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_OAUTH_TOKEN` and `ANTHROPIC_API_KEY`. The auth token becomes a bearer header. Workload identity federation is the fallback after those credentials. It needs the federation rule ID, organization ID and identity-token file. Optional service-account and workspace IDs travel as provider configuration.

Amazon Bedrock accepts a bearer token, a saved or ambient AWS profile, access keys, container credentials or web identity. Its login can store a bearer token or profile selection, or use the existing AWS credential chain. The runtime SDK resolves the actual AWS credentials. A detected credential source is configuration evidence; it does not prove service access.

Google Vertex accepts `GOOGLE_CLOUD_API_KEY` or Application Default Credentials. ADC also needs a project and location. Configure `GOOGLE_CLOUD_PROJECT` or `GCLOUD_PROJECT`, plus `GOOGLE_CLOUD_LOCATION`. A saved credentials-file path overrides `GOOGLE_APPLICATION_CREDENTIALS`; otherwise the default gcloud ADC path is checked. The setup flow can save project, location and a service-account file path.

Cloudflare Workers AI needs an API key and account ID. AI Gateway also needs a gateway ID. Stored fields merge individually with environment values, so a saved key can use an ambient account or gateway. Gateway authentication uses `cf-aig-authorization` and removes ordinary provider authorization headers. Endpoint placeholders are filled from the resolved account and gateway without changing the catalog model.

Azure uses its own API key and endpoint configuration. Endpoint and deployment errors appear in the returned stream. A deployment override changes the outgoing request's model name while retaining the catalog model ID. OpenCode routing adds `x-opencode-session` when a session ID exists, unless the caller already supplied that header in any letter case.

OpenRouter's account-specific catalog helper requests `/models/user`. It keeps permitted chat models, applies reported limits and prices, and retains image and classifier models. Missing authentication leaves the catalog unchanged. A 401, 403 or 404 also preserves it. Other failures reject the refresh. Zero or absent reported limits retain catalog defaults, and invalid or negative base prices become zero.
