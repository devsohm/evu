# Serialized message transport

The Evu message adapter connects a model to a server that streams assistant events. It sends one JSON request to `<baseUrl>/messages` with `model`, `context` and `options`. Tool execution belongs to the caller.

Import `stream` or `streamSimple` from `@evu/ai/api/evu/messages`. Set `api: "ark-messages"` on the model to select the existing serialized format. Supply an API key and a base URL for your server. The transport sends a bearer authorization header. Explicit request headers can replace or remove generated headers.

The serialized options are `temperature`, `maxTokens`, `reasoning`, `cacheRetention`, `sessionId` and `toolChoice`. Unset fields are omitted from JSON. An explicit retention setting takes precedence over `EVU_CACHE_RETENTION=long`; otherwise the server chooses its default. `debug: true` adds `debug=1` to the URL.

`onPayload` can replace the request body. It cannot change the already selected API key. `onResponse` receives status and headers before status validation. `onProviderStreamEvent` observes each decoded event before conversion. Callback failures finish the stream with an error result.

## Events and completion

The response uses server-sent events. A frame can contain several `data:` lines; the decoder joins them with a newline before parsing JSON. It accepts LF, CRLF or lone CR framing, split UTF-8 characters, and a final frame without a blank-line terminator. Empty frames, JSON `null` and `[DONE]` are ignored. A `done` or `error` event is still required. The decoder scans incoming chunks once instead of rescanning a growing unfinished frame.

Text, thinking and tool-call events update one shared assistant message. Snapshot a partial value if you need to retain its state at that event. A block start can address an existing block or append the next block. Later block events must address an existing block. Negative, fractional, sparse and nonnumeric indexes fail before array access.

Tool arguments appear as incremental JSON previews. A completed tool-call event replaces its preview with the final call. Late argument chunks do not alter a completed call.

Terminal events must supply usage and a stop reason for their event type. Optional response IDs, selected-model names, thinking levels and rewrite metadata are preserved. The result includes elapsed duration when the message began in this stream. A malformed response, missing body, failed callback or premature EOF returns an error. Previously emitted partial events remain observable. Caller cancellation returns `aborted`. If `fetch` is still pending when the request times out, the adapter returns an error and cancels any response body that arrives later.

Non-success HTTP responses include status and structured server error details in diagnostics. Unstructured response bodies are limited to 8,192 characters plus an ellipsis in diagnostics. The displayed error can still contain the full server message. The adapter cancels an open response body on a terminal event and releases the reader lock.

## Workers AI binding

`createAiBindingFetch()` from `@evu/ai/api/cloudflare/ai-binding` adapts a Workers AI binding for any API adapter that accepts `fetch`. It captures the binding's fetch method and owner together. A binding without that method fails during construction.

Use a model base URL that already names the binding route, such as `https://workers-binding.ai/ai-gateway/gateways/<gateway>/anthropic`. The adapter preserves the URL, request options, streaming body and response object. It does not translate API payloads or buffer the stream.

For gateway-stored credentials, set `cf-aig-authorization` to `Bearer ${CLOUDFLARE_GATEWAY_BINDING_AUTH_SENTINEL}` and remove placeholder provider headers with `Authorization: null` and `"x-api-key": null`. Import the sentinel from the binding module. The binding authenticates the in-account request; this adapter does not provision gateway credentials.
