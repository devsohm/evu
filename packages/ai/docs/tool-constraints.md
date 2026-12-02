# Tool input constraints

Set a tool's `constrainedSampling` field to request provider-side input constraints. Omit it or set it to `false` for ordinary tool sampling. The selected model and transport determine which constraints they can enforce.

## JSON schemas

Use `{ type: "json_schema", strict: "prefer" }` to use strict sampling where supported. Unsupported schemas or transports fall back to ordinary sampling. Use `strict: "require"` when the request must fail before sending if strict sampling is unavailable.

Strict conversion clones the input schema. It never modifies the tool definition. The root must be an object schema. Every nested node needs a type, an enum or a supported `anyOf`. A bare constant or an empty schema does not meet that requirement.

Converted object schemas declare every property as required and set `additionalProperties: false`. An originally optional property accepts null unless it already does. Nested arrays and object properties are converted recursively.

References, definitions, intersections, exclusive unions, tuple items, structured object or array unions, conditional schemas and schema-valued additional properties are unsupported. Provider adapters may reject more keywords. A provider keyword validator's unexpected exception propagates; it is not treated as an unsupported-schema fallback.

## Grammars

Grammar tools use `{ type: "grammar", variants: { openai_lark: grammar } }` or an `openai_regex` variant. A nonempty Lark variant takes precedence when both are supplied. An unsupported transport uses the ordinary function-tool path. A grammar-capable transport rejects a declaration without a usable variant.

The parameter schema must be an object with exactly one required string property. That property's value is the grammar input. Native grammar calls are represented as custom tool calls on supporting OpenAI transports. History replay extracts the string argument and preserves the corresponding tool result.

Streaming escapes only each new chunk when building the JSON argument text. The final input must continue the prefix already received. Closing again with the same final input is harmless. Appending after close, changing the final value after close or replacing an existing prefix fails.

## Strict-tool capacity fallback

Anthropic and Bedrock share a bounded record of sessions that exceeded provider strict-tool capacity. A later request for a recorded session sends preferred strict tools without strict sampling. Required strict tools remain required.

GitHub Copilot enables strict tools for its Claude Messages models and its Responses models. Responses tools always include an explicit `strict` value. Ordinary tools send `false`, preserving optional arguments; supported strict sampling sends `true`. A model being listed does not establish account access or live provider acceptance.

The record keeps at most 10,000 session IDs. The oldest insertion is evicted when the limit is exceeded. Marking an existing session does not refresh its insertion order. Requests without a session ID create no record. `cleanupSessionResources(sessionId)` clears one session, and cleanup without a session ID clears all retained entries.

The application owns session lifetime and cleanup. This capacity fallback is separate from rate limiting, authentication failures and general invalid tool inputs.
