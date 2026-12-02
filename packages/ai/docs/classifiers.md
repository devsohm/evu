# Classification

`models.classify(model, context, options)` answers named questions about JSON state and optional images. A decision model uses the classifier interfaces below. Chat and image-generation methods do not run that API.

## Questions and results

`ClassifierContext` contains `state`, `questions` and optional `images`. Every question has instructions and criteria. A choice question names possible answers. A score question lists ordered levels. A boolean question describes its true and false meanings.

Results preserve question names. Choice answers contain the selected name, probabilities and confidence. Score answers contain a score and confidence. A boolean answer contains its true probability. A fractional score represents a weighted position between levels.

`stopReason` is `stop`, `error` or `aborted`. Provider and response failures normally return an error result with empty answers and an error message. A failed question does not leave earlier answers in the result. Unexpected callback failures can reject the call.

When a service reports token counts, `usage` retains the counts and their cost. Catalog prices supply the estimate unless the adapter accepts a reported bill. A malformed or refused answer still retains billed usage. A local llama.cpp classifier reports no usage. Authentication is resolved through the selected model's provider.

`responseId` contains a nonempty identifier reported by a service. System One reads it from the response's `id` field. The Evu decision protocol reads `responseId`. Both adapters retain the identifier if answer validation later fails.

For Responses-style usage, `input_tokens` includes cached tokens. The adapter reports cache reads and writes separately and subtracts them from uncached input. Cache reads cannot exceed total input, and cache writes cannot exceed the remainder. Invalid counts become zero. `totalTokens` includes each input token once plus output tokens.

## Evu decision protocol

The `ark-decision` API sends one JSON request to `<baseUrl>/decision`. The body contains `model`, `context` and optional `options.sessionId`. The context contains the JSON state, named questions and any supplied images. Empty image lists are omitted. Models without image input reject images before sending a request.

Import `evuDecisionApi` from `@evu/ai/api/evu/decision.lazy` and register it in a provider's `classifiers` map under `ark-decision`. Supply that provider's models and authentication. The direct adapter is available at `@evu/ai/api/evu/decision`.

A successful response contains `answers`, keyed by question name, and optional `usage` and `responseId`. Every requested question must have an answer of the declared type. Probabilities and confidence stay between zero and one. A score stays between zero and the final criterion index. Choice names must be own keys of that question's criteria. Any malformed answer fails the complete result while retaining reported usage and the response identifier.

This protocol accepts normalized usage fields such as `input`, `output`, `cacheRead` and `cacheWrite`. Invalid counts become zero. A missing total is derived from those counts. Finite provider costs take precedence over catalog prices. Without provider costs, the catalog supplies the price.

## System One

System One sends structured state and named questions. Its wire format represents a boolean as `noul`. The adapter maps that representation to the public boolean probability. Temperature does not change these requests.

OpenRouter System One uses the reported bill for `usage.cost.total` and sets `totalFromProvider` to `true` when its accounting is complete. With `is_byok: false`, the total is the reported cost. With `is_byok: true`, the adapter adds the upstream inference cost to the reported fee. Missing or invalid accounting retains the catalog estimate. Individual cost components retain their catalog estimates. The provider ID or an OpenRouter endpoint identifies this accounting, including a custom endpoint for the `openrouter` provider.

Image input depends on model capabilities and `compat.imageInput`:

- `assets` sends named PNG or JPEG assets and places their names before the state.
- `images` sends up to four PNG, JPEG or WebP data URLs alongside the state.
- `state-image-urls` places image URL parts before the state.

The adapter rejects unsupported asset MIME types before sending a request.

`compat.sendImageOptInHeader` controls TypeSafe's experimental image header. Requests without images do not add it. Provider and endpoint detection supplies both defaults from one selection. Explicit compatibility settings retain the chosen format behind a proxy.

The Cloudflare transport wraps the same input in its account-scoped REST request. It accepts direct model output or a completed run envelope. An incomplete run or service error returns an error result.

## Decisions

The Decisions API sends JSON state as text. Image input uses one user message containing that text followed by image data URLs, with at most 128 images. Boolean questions become predicates. Choice and score questions retain their corresponding wire types.

GitHub Copilot's `gpt-6-luna-decisions` uses the account's `/v1/decisions` endpoint, supports text and images, and accepts up to 872,000 input tokens. OAuth stores decision models separately from chat picker models. Availability follows that stored list when present; an empty list exposes no classifiers. Credentials without a valid classifier list retain the full catalog. The catalog price follows OpenAI Decisions rates and does not establish a particular Copilot account's bill or entitlement.

Responses are matched by question name rather than answer order. A refusal fails the complete result. Gateway timeouts are not retried. Other retryable failures follow the request retry policy. This API requires a provider API key.

## llama.cpp

The llama.cpp adapter turns chat-model token probabilities into classifier answers. It calls `/tokenize`, `/apply-template` and `/completion`. A trailing `/v1` in the server URL is removed. The model ID is sent on each request.

Choice questions support 2 to 62 options. Score questions support 2 to 10 levels. Boolean labels are `Yes` and `No`. Every label must map to one distinct reply token. Label lookup is cached per server, model and label. A failed lookup can retry on a later call.

All question shapes are checked before the first request. Each question uses a shared prompt prefix and its own final labeled question. Missing labels cause deeper probability reads before the call fails. Temperature must be finite and positive. It divides label log-probabilities before normalization.

The adapter sends request hooks for probability reads. Tokenization and template requests do not invoke those hooks. A timeout applies separately to every HTTP attempt. Caller cancellation ends the caller's request. Retry policies do not make external requests exactly once.
