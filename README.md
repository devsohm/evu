# Evu

Evu is a TypeScript framework for durable agents and deterministic workflows. It connects models, tools, extensions, storage, and execution environments through explicit interfaces. A durable engine records work so it can resume after a restart.

Use the full runtime or import individual packages for tasks such as calling models, running code in QuickJS, or recording spans. The framework ships nine packages. Your application owns its interface, access control, credentials, and deployment.

## Start here

- Build the packages and run the five [offline examples](examples/README.md).
- Choose an engine and storage backend in the [framework guide](docs/guide.md).
- Install package archives in your own application with the [installation guide](docs/install.md).
- Find a package's README, exports, and specifications in the [API index](docs/api.md).
- Trace commits and recovery in the [architecture guide](docs/architecture.md).
- Run the release checks and inspect coverage with the [testing guide](docs/testing.md).

## Packages and dependencies

| Package                                          | What it provides                                                                                                                                                                                                                                                                    | Required Evu packages            |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| [`@evu/telemetry`](packages/telemetry/README.md) | Trace and metric contracts, typed schemas, adapters, and local recording.                                                                                                                                                                                                           | None                             |
| [`@evu/core`](packages/core/README.md)           | Cancellation contexts, strict JSON helpers, and bounded output utilities.                                                                                                                                                                                                           | Telemetry                        |
| [`@evu/env`](packages/env/README.md)             | Portable `ExecutionEnv` contracts, stream decoders, line scanner, local `NodeExecutionEnv` (`.gitignore`-aware `listFiles`), pure-TS remote RPC (`./remote`, `./server`, `evu-env` CLI over stdio/SSH/Docker/WebSocket), and conformance suite.                                     | Core                             |
| [`@evu/engine`](packages/engine/README.md)       | Pluggable `EvuEngine` contract, `createEngine()`, lineage-aware `EventStore`, SQLite (Node & Cloudflare DO), PostgreSQL, JSONL (with compaction + read-only viewer), IndexedDB, versioned delta docs (`./docs`), `defineStateMachine`, checkpointing `StreamSink`, and conformance. | Core, Env, Telemetry             |
| [`@evu/ai`](packages/ai/README.md)               | Model catalogs, provider requests, streaming replies, authentication, image generation, classifiers, and scripted providers.                                                                                                                                                        | Telemetry                        |
| [`@evu/images`](packages/images/README.md)       | Optional image validation, EXIF orientation, fitting helpers (`./fit`), and Photon WebAssembly adapters (`./node`, `./cloudflare`).                                                                                                                                                 | AI                               |
| [`@evu/codemode`](packages/codemode/README.md)   | JavaScript execution in QuickJS, tool calls, execution limits, output, and deterministic delivery.                                                                                                                                                                                  | None                             |
| [`@evu/agent`](packages/agent/README.md)         | Engine-agnostic agent runtime, deterministic turn handler, compaction, extensions, UI views, workflow helpers (`./workflow`), optional Code Mode (`./codemode`), and presets (`createEvu`, `createCodingAgent`, `createBrowserAgent`, `createServerAgent`, `createWorkflowApp`).    | Core, Env, Engine, AI, Telemetry |
| [`@evu/tools`](packages/tools/README.md)         | Optional core file and shell tools (`read`, `write`, `edit`, `bash`, `powershell`) with canonical file mutation serialization.                                                                                                                                                      | Core, Env, Images, Agent         |

`@evu/agent` depends only on `@evu/engine`, `@evu/core`, `@evu/env`, `@evu/ai`, `@evu/telemetry`, and `typebox`. It has zero required dependency on `@evu/tools`, `@evu/images`, or `@evu/codemode`. Shipped storage backends cover Memory, SQLite (Node and Cloudflare Durable Objects), PostgreSQL, JSONL, and IndexedDB; external platforms such as Temporal, DBOS, Restate, and Cloudflare Workflows are adapter targets for the `EvuEngine` contract rather than shipped integrations (see the [Custom Engine Guide](packages/engine/docs/custom-engine-guide.md)). Platform imports stay isolated in subpaths such as `@evu/engine/sqlite/node`, `@evu/engine/sqlite/cloudflare`, `@evu/engine/jsonl/node`, `@evu/engine/postgres`, `@evu/env/node`, `@evu/env/server`, `@evu/images/node`, `@evu/images/cloudflare`, and `@evu/codemode/cloudflare`.

## Build and install

Evu uses ECMAScript modules. The package archives require Node.js 22.19 or later. To build and verify the workspace, use Node.js 22.19 or later in the 22.x series, 24.x, or 26 and later.

From this repository, build and typecheck all 9 packages with:

```sh
npm ci
npm run build
npm run check
```

To create and verify installable package archives, run:

```sh
npm run pack -- release/packages
npm run verify:packages -- release/packages
```

The output directory must be empty before packing. It receives 9 package archives, a local-file dependency manifest, installation instructions, and SHA-256 checksums. See [release builds](docs/releases.md) for installed-consumer checks.

## Run an agent without credentials

This example runs a complete conversation with the scripted provider and `memoryEngine()`. It requires no provider account, server, or network request.

```ts
import { createModels, fauxAssistantMessage, fauxProvider } from "@evu/ai";
import { createEvu } from "@evu/agent";
import { memoryEngine } from "@evu/engine";

const scripted = fauxProvider();
scripted.setResponses([fauxAssistantMessage("Hello from Evu.")]);

const models = createModels();
models.setProvider(scripted.provider);
const model = scripted.getModel();

const engine = await memoryEngine();
const evu = await createEvu({ engine, models });

try {
	const streamId = await evu.createConversation({
		config: { model: { provider: model.provider, modelId: model.id } },
	});
	const submission = await evu.submit(streamId, "Say hello.");
	const result = await submission.wait();
	console.log(result.state);
} finally {
	await evu.close();
	await engine.close();
}
```

Expected output:

```text
done
```

Swap `await memoryEngine()` for any `EvuEngine` without changing application or agent code:

- `await createEngine(await openNodeSqliteJournalBackend("./agent.sqlite"))` from `@evu/engine` and `@evu/engine/sqlite/node`
- `await createEngine(await postgresBackend(pool))` from `@evu/engine` and `@evu/engine/postgres`
- `await createEngine(await openNodeJsonlJournalBackend("./agent-log"))` from `@evu/engine` and `@evu/engine/jsonl/node`
- `await createEngine(await indexedDbBackend("evu-app"))` from `@evu/engine` and `@evu/engine/indexeddb`
- `createDirectEngine(store)` from `@evu/engine` for non-durable direct execution over any `EventStore`

## How the pluggable runtime works

```mermaid
flowchart TD
	App[Your application] --> Agent["@evu/agent (turn loop, tools, hooks, views)"]
	Agent --> AI["@evu/ai (models, providers, auth)"]
	Agent --> Tools["@evu/tools / @evu/codemode / @evu/images (optional)"]
	Agent --> Env["@evu/env (local Node or pure-TS remote RPC)"]
	Agent --> Engine["@evu/engine (EvuEngine contract)"]
	Engine --> BuiltIn["createEngine (shipped: Memory, SQLite, Postgres, JSONL, IndexedDB, DO)"]
	Engine --> Direct["createDirectEngine"]
	Engine --> External["External adapter targets (implement EvuEngine for Temporal, DBOS, Restate, Cloudflare Workflows, custom)"]
```

Each layer owns one job:

| Layer         | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@evu/engine` | Deterministic step execution (`step`, `waitForSignal`, `sleep`, `gate`, `spawnChild`, `all`), lineage-aware `EventStore`, `createEngine()` across 6 shipped backends, versioned delta docs (`@evu/engine/docs` with `asOf`/`current`/`initial` fork modes and `checkpointWhen`), explicit FSM tasks (`defineStateMachine`), checkpointing `StreamSink`, concurrent JSONL reader/compaction, middleware, outbox, and 17-case conformance suite.                                                                                                                                                                                                                                    |
| `@evu/env`    | Portable `ExecutionEnv` contracts, local `NodeExecutionEnv` with `.gitignore`-aware `listFiles()`, pure-TS framed JSON-RPC remote execution over stdio/SSH/Docker/WebSocket (`evu-env` CLI; interactive terminals use a Python `pty` helper on Unix with automatic piped stdio fallback when `python3` is absent or on Windows), and conformance suite.                                                                                                                                                                                                                                                                                                                           |
| `@evu/agent`  | Engine-agnostic agent runtime (`createEvu`), deterministic `RunHandler`, parallel and path-serialized tool wave scheduler, submission lifecycle (`steer`, `followUp`, `reject`), compaction, extensions (`subagentExtension`, `toolSearchExtension`, `fitImagesExtension`, `@evu/agent/codemode`), UI views, schema-typed workflows (`defineWorkflow`, `createWorkflowApp`, `WorkflowValidationError`), and declarative presets (`createCodingAgent` registers no tools by default, pass `coreToolsExtension()` from `@evu/tools`; `createBrowserAgent` enforces one writable tab per IndexedDB database; `createServerAgent` defaults to `durable: true` and `multiNode: true`). |

## Durability, replay determinism, and recovery

Every agent turn executes as a deterministic `RunHandler` over `StepContext`. Non-deterministic effects (model requests, tool calls, timestamps, random IDs, approvals) occur inside recorded `ctx.step(...)` boundaries or `ctx.gate(...)` / `ctx.sleep(...)` / `ctx.waitForSignal(...)` suspension points.

`npm run check` runs TypeScript typechecking and `scripts/check-packages.mjs`, which enforces workspace dependency boundaries, forbids static runtime imports of optional leaf packages or Node built-ins inside portable `@evu/agent` and `@evu/engine` modules, and rejects `Promise.race` and `Promise.any` inside `packages/agent/src/`.

Durability does not make an external effect exactly once. A process can stop after a remote action succeeds and before its checkpoint commits. Tools declare whether replay is safe (`replay: "safe" | "once" | "unsafe"`), and external services still require idempotency keys where duplicate effects would be harmful.

## Work on the framework

```text
packages/
  agent/       Engine-agnostic agent runtime (turn/, history/, extensions/, integrations/, presets)
  ai/          Model runtime, provider adapters, auth, catalogs
  codemode/    QuickJS execution and host-call protocols
  core/        Contexts, strict JSON helpers, bounded output
  engine/      EvuEngine contract, createEngine(), 6 storage backends, delta docs, FSM, JSONL reader, conformance
  env/         Portable ExecutionEnv contract, local Node runtime, pure-TS remote RPC client/server/CLI, conformance
  images/      Optional image validation, fitting helpers, and Photon WASM adapters
  telemetry/   Spans, metrics, recording, adapter contracts
  tools/       Optional file and shell coding tools (read, write, edit, bash, powershell)

docs/          Architecture, installation, tests, releases, coverage exceptions
scripts/       Build, package, boundary/determinism, and coverage checks
test/          Tooling, Cloudflare Workers, and installed-runtime checks
```

Prepare the isolated Workers test dependencies, then run the complete local verification:

```sh
npm ci --prefix test/workers --ignore-scripts
npm run verify
```

Use narrower commands during development:

```sh
npm run check
npm test -- packages/engine/test
npm test -- packages/agent/test
npm run test:tooling
npm run test:workers
npm run test:examples
npm run test:coverage:full
npm run format:check
```

Read [testing](docs/testing.md) for prerequisites and coverage proofs, [contributing](docs/contributing.md) for change scope and comment guidelines, and [release builds](docs/releases.md) for archive verification.

## License

Evu is distributed under the [MIT license](LICENSE). Third-party dependencies retain their own licenses.
