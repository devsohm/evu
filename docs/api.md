# Package documentation

Each package's `package.json` lists its supported subpath exports and TypeScript declaration entry points.

| Package          | Start here                                | API reference                                | Specification                                   |
| ---------------- | ----------------------------------------- | -------------------------------------------- | ----------------------------------------------- |
| `@evu/telemetry` | [README](../packages/telemetry/README.md) | [Exports](../packages/telemetry/docs/api.md) | [Contracts](../packages/telemetry/docs/spec.md) |
| `@evu/core`      | [README](../packages/core/README.md)      | [Exports](../packages/core/docs/api.md)      | [Contracts](../packages/core/docs/spec.md)      |
| `@evu/env`       | [README](../packages/env/README.md)       | [Exports](../packages/env/docs/api.md)       | [Contracts](../packages/env/docs/spec.md)       |
| `@evu/engine`    | [README](../packages/engine/README.md)    | [Exports](../packages/engine/docs/api.md)    | [Contracts](../packages/engine/docs/spec.md)    |
| `@evu/ai`        | [README](../packages/ai/README.md)        | [Exports](../packages/ai/docs/api.md)        | [Contracts](../packages/ai/docs/spec.md)        |
| `@evu/images`    | [README](../packages/images/README.md)    | [Exports](../packages/images/docs/api.md)    | [Contracts](../packages/images/docs/spec.md)    |
| `@evu/codemode`  | [README](../packages/codemode/README.md)  | [Exports](../packages/codemode/docs/api.md)  | [Contracts](../packages/codemode/docs/spec.md)  |
| `@evu/agent`     | [README](../packages/agent/README.md)     | [Exports](../packages/agent/docs/api.md)     | [Contracts](../packages/agent/docs/spec.md)     |
| `@evu/tools`     | [README](../packages/tools/README.md)     | [Exports](../packages/tools/docs/api.md)     | [Contracts](../packages/tools/docs/spec.md)     |

## Tutorials and guides

- Full framework guide: [Evu Framework Guide](guide.md) (what each package owns, runtime lifecycle, extensions, workflows, delta docs, remote environments, and architectures you can build on top).
- Runnable examples: [Evu Examples](../examples/README.md) (5 credential-free runnable scripts).
- Engine adapters: [Build your own EvuEngine adapter](../packages/engine/docs/custom-engine-guide.md) (adapter targets — not shipped: Temporal, DBOS, Restate, Cloudflare Workflows, or custom DB).
- Core: [shared contexts, JSON helpers, and bounded output](../packages/core/docs/guide.md).
- Code Mode: [Cloudflare example](../packages/codemode/examples/cloudflare/README.md).

## Work on the toolkit

Read the [architecture overview](architecture.md), [installation](install.md), [testing](testing.md), [release builds](releases.md), and [contributing](contributing.md).
