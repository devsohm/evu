# Core

`@evu/core` contains the shared cancellation contexts, strict JSON helpers, and bounded output utilities used across Evu packages. It depends only on `@evu/telemetry` and has no dependency on engines, models, or UI runtimes.

| Import              | Provides                                               |
| ------------------- | ------------------------------------------------------ |
| `@evu/core`         | Context functions and strict JSON helpers              |
| `@evu/core/context` | Cancellation, scoped values, and telemetry propagation |
| `@evu/core/json`    | JSON types, validation, and detached copies            |
| `@evu/core/output`  | Bounded text, streaming UTF-8 decoding, and pacing     |

Read the [guide](docs/guide.md), [API reference](docs/api.md), [specification](docs/spec.md), and [output reference](docs/output.md).

Run the package tests from the workspace root with `npx vitest run packages/core/test`.
