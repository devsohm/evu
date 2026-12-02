# Core API

The declaration files contain the exact public signatures and types. Package exports define the supported imports; internal source paths are not public APIs.

| Import              | Declaration                           | Main names                                                                                                                                                        |
| ------------------- | ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@evu/core`         | [Root](../dist/index.d.ts)            | Context functions, `JsonValue`, `copyJson`, `isJsonValue`                                                                                                         |
| `@evu/core/context` | [Context](../dist/context/index.d.ts) | `Context`, `BACKGROUND_CONTEXT`, `withCancel`, `withAbortSignal`, `withoutAbortSignal`, `withContextValue`, `withTelemetry`, `cancellationSource`, `forwardAbort` |
| `@evu/core/json`    | [JSON](../dist/json.d.ts)             | `JsonValue`, `JsonRepresentation`, `CopyJsonOptions`, `copyJson`, `isJsonValue`                                                                                   |
| `@evu/core/output`  | [Output](../dist/output.d.ts)         | Output limits, bounded text, UTF-8 helpers, and progress buffering                                                                                                |

The [specification](spec.md) describes ownership and invariants. The [guide](guide.md) shows cancellation, JSON validation, and bounded output.
