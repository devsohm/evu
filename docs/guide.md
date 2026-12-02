# Evu Framework Guide

Evu is a modular, pure TypeScript framework for durable AI agents, coding assistants, sandboxed tool execution, and deterministic workflows. It ships as 9 composable workspace packages with zero native binary dependencies and runs across Node.js, browsers, and Cloudflare Workers.

Start with the [credential-free agent](../README.md#run-an-agent-without-credentials) if you want to see a complete turn. Use [the SQLite and documents example](../examples/02-durable-sqlite-and-docs.mjs) to watch state survive a reopen, or [the workflow example](../examples/04-workflows-and-fsm.mjs) if your application only needs deterministic execution.

## 1. What each package owns

Evu splits responsibilities into strict, acyclic layers enforced by `npm run check` (`scripts/check-packages.mjs`).

```mermaid
flowchart TD
	App["Your Application (CLI, Web UI, API Server, Worker)"]
	Tools["@evu/tools (read, write, edit, bash, powershell)"]
	Agent["@evu/agent (turn loop, hooks, submissions, compaction, views, presets)"]
	Codemode["@evu/codemode (QuickJS sandbox)"]
	Images["@evu/images (validation, EXIF, Photon WASM)"]
	AI["@evu/ai (models, providers, streaming, auth)"]
	Engine["@evu/engine (EvuEngine, 6 stores, docs, FSM, sink, conformance)"]
	Env["@evu/env (ExecutionEnv, Node FS/shell, pure-TS remote RPC)"]
	Core["@evu/core (contexts, strict JSON, bounded output)"]
	Telemetry["@evu/telemetry (spans, metrics, recorders)"]

	App --> Agent
	App --> Tools
	Tools --> Agent
	Tools --> Env
	Tools --> Images
	Tools --> Core
	Agent --> Engine
	Agent --> AI
	Agent --> Env
	Agent --> Core
	Agent --> Telemetry
	Agent -. optional .-> Codemode
	Agent -. optional .-> Images
	Engine --> Core
	Engine --> Env
	Engine --> Telemetry
	Env --> Core
	AI --> Telemetry
	Images --> AI
	Core --> Telemetry
```

| Package                                             | Role                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Optional or Core                    |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- |
| [`@evu/telemetry`](../packages/telemetry/README.md) | Span and metric contracts, typed schemas, context propagation, in-memory/noop recorders, trace rendering, adapter conformance.                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Core                                |
| [`@evu/core`](../packages/core/README.md)           | Cooperative cancellation (`BACKGROUND_CONTEXT`, `withCancel`, `withAbortSignal`, `awaitWithContext`), strict JSON validation and cloning (`copyJson`, `isJsonValue`), bounded text/ring output buffers.                                                                                                                                                                                                                                                                                                                                                                              | Core                                |
| [`@evu/env`](../packages/env/README.md)             | Portable `ExecutionEnv` contracts (`FileSystem`, `Shell`), UTF-8 decoders, line scanning, local `NodeExecutionEnv` with `.gitignore`-aware `listFiles()`, pure-TS remote RPC over stdio/SSH/Docker/WebSocket (`@evu/env/remote`, `@evu/env/server`, `evu-env` CLI), and `@evu/env/conformance`.                                                                                                                                                                                                                                                                                      | Core                                |
| [`@evu/engine`](../packages/engine/README.md)       | Pluggable `EvuEngine` contract, zero-server `createEngine()`, 6 storage backends (Memory, Node SQLite, Cloudflare DO SQLite, PostgreSQL, JSONL with compaction and concurrent read-only viewer, IndexedDB), direct non-durable mode (`createDirectEngine`), versioned delta documents (`@evu/engine/docs`), explicit FSM tasks (`defineStateMachine`, `getRunGraph`), live + checkpointing `StreamSink`, middleware, effects outbox, and 17-case conformance suite.                                                                                                                  | Core                                |
| [`@evu/ai`](../packages/ai/README.md)               | Model catalog, provider adapters (Anthropic, OpenAI, Google, Bedrock, Mistral, OpenRouter, etc.), streaming assistant responses, OAuth/credential flows, classifiers, image generation, and `fauxProvider` for deterministic offline testing.                                                                                                                                                                                                                                                                                                                                        | Core                                |
| [`@evu/agent`](../packages/agent/README.md)         | Engine-agnostic agent runtime (`createEvu`), deterministic turn loop (`createAgentTurnHandler`), submission queue (`steer`, `followUp`, `reject`), compaction (`createCompactionHandler`), 9 lifecycle hooks, wrappers, UI hydration views (`buildConversationView`, `subscribeToConversation`, `ConversationTranscript`), built-in extensions (`subagentExtension`, `toolSearchExtension`, `fitImagesExtension`), Code Mode bridge (`@evu/agent/codemode`), workflow runtime (`@evu/agent/workflow`), and presets (`createCodingAgent`, `createBrowserAgent`, `createServerAgent`). | Core                                |
| [`@evu/tools`](../packages/tools/README.md)         | Coding tools (`read`, `write`, `edit`, `bash`, `powershell`) with fuzzy diff edits, line-ending preservation, bounded output truncation, and per-canonical-path file mutation serialization.                                                                                                                                                                                                                                                                                                                                                                                         | Optional                            |
| [`@evu/images`](../packages/images/README.md)       | Image format detection, EXIF orientation parsing, provider limit fitting (`@evu/images/fit`), and Photon WebAssembly adapters for Node worker threads (`@evu/images/node`) and Cloudflare Workers (`@evu/images/cloudflare`).                                                                                                                                                                                                                                                                                                                                                        | Optional (required by `@evu/tools`) |
| [`@evu/codemode`](../packages/codemode/README.md)   | QuickJS WASM sandbox for executing model-authored JavaScript with typed host tool declarations, execution budgets, deterministic delivery, and Cloudflare Workers support.                                                                                                                                                                                                                                                                                                                                                                                                           | Optional                            |

### Minimal 6-package install vs full 9-package install

`@evu/agent` depends only on `@evu/telemetry`, `@evu/core`, `@evu/env`, `@evu/engine`, `@evu/ai`, and `typebox`. Applications that do not need coding tools, image resizing, or QuickJS scripting can install only those 6 packages with `npm install --omit=optional`. Browser applications use the split ESM bundle configuration below to keep Node adapters and optional integrations outside the initial module graph.

### Bundle a browser application

The package entry points contain lazy imports for Node storage, local environments, and optional integrations. Unconfigured esbuild resolves those imports during bundling and reports unresolved Node built-ins, even when the application imports only `createBrowserAgent`. Configure those paths as external and enable ESM code splitting. A single-file externalized bundle can hoist optional Code Mode imports into its initial module and fail browser loading with an unresolved bare module specifier.

Install `esbuild@0.28.2` as an application build dependency. Save this as `build-browser.mjs`, with your browser entry in `browser.mjs`:

```js
import { build } from "esbuild";

await build({
	entryPoints: ["browser.mjs"],
	outdir: "public/evu",
	bundle: true,
	splitting: true,
	platform: "browser",
	format: "esm",
	target: "es2024",
	external: [
		"@evu/engine/sqlite/node",
		"@evu/engine/jsonl/node",
		"@evu/engine/postgres",
		"@evu/env/node",
		"@evu/env/server",
		"@evu/images/node",
		"@evu/images/fit",
		"@evu/codemode",
		"node:path",
		"pg",
	],
});
```

Run `node build-browser.mjs`. Serve `public` over HTTP or HTTPS and load `<script type="module" src="./evu/browser.js"></script>`. Deploy all emitted chunks with the entry file; opening the HTML through `file://` does not provide the same module-loading environment.

Use `createBrowserAgent({ db: "my-agent", models, model, durable: true })` to keep the step journal and conversation in IndexedDB. Close the instance before reopening the same database. One writable instance owns the database through Web Locks; concurrent `readOnly: true` viewers remain available. The preset defaults to direct execution when `durable` is omitted.

The external list leaves Node-only storage and environment adapters unavailable in the browser. Optional image fitting or Code Mode needs its own browser-compatible module and WASM setup before those integration paths are called. This configuration covers the core browser agent and IndexedDB path. The installed-package check validates the initial static output graph; browser execution requires its own acceptance run.

## 2. How the runtime works

Every conversation lives on an append-only, lineage-tracked `EventStore` stream. Every agent turn runs as a deterministic `RunHandler` (`ark.agent_turn`) driven by `StepContext`.

```mermaid
sequenceDiagram
	participant App as Application / UI
	participant Evu as @evu/agent (createEvu)
	participant Eng as @evu/engine (EvuEngine)
	participant AI as @evu/ai (Provider)
	participant Tool as Tool / @evu/env

	App->>Evu: submit(streamId, "Fix failing test", { whenBusy: "steer" })
	Evu->>Eng: CAS request claim + submitInbox + startRun("ark.agent_turn")
	Eng->>Evu: run(ctx, { streamId })
	Evu->>Eng: ctx.step("inbox:init") -> atomic user event + inbox.deliver
	Evu->>Eng: ctx.step("step:0:model") -> stream model response
	Evu->>AI: streamSimple(model, context)
	AI-->>App: ephemeral text_delta / thinking_delta via StreamSink
	AI-->>Evu: AssistantMessage (with toolCalls)
	Evu->>Eng: commit assistant event + usage snapshot atomically
	Evu->>Eng: ctx.gate("before_tool") -> allow / deny / park for approval
	Evu->>Tool: execute(args, api, call, signal) inside ctx.step
	Tool-->>Evu: ToolResult (or durable ToolPark sleep/wait)
	Evu->>Eng: commit toolResult event atomically
	Evu-->>App: committed events via subscribe() + final ConversationView
```

### Key runtime invariants

1. **Deterministic replay**: Non-deterministic side effects (model calls, tool executions, clocks via `ctx.now`, randomness via `ctx.randomSeed` / `ctx.uuid`) run inside recorded `ctx.step` boundaries. If a process crashes mid-turn, `createEvu()` automatically invokes `engine.execution.resume()` when `evu.durable` is `true` (derived from `engine.capabilities.durable` unless explicitly overridden, independent of `atomicEffects`), replaying completed steps from storage without re-invoking the model or completed tools and resuming at the exact next uncommitted step or suspended wait point.
2. **Non-throwing suspension**: Waiting on a timer (`ctx.sleep`, `ctx.sleepUntil`), an external signal (`ctx.waitForSignal`), an approval gate (`ctx.gate` returning `{ decision: "park" }`), or child runs (`ctx.waitChildren`) suspends the run cleanly without throwing exceptions through `try`/`finally` blocks.
3. **Atomic commit effects**: Appending stream events, updating snapshots, delivering/withdrawing inbox items, and emitting signals can commit in one atomic step transaction (`CommitEffect[]`), or via `createEffectsOutbox` when an external engine sets `capabilities.durable = true` and `capabilities.atomicEffects = false`.
4. **Lineage-aware forks**: `evu.forkConversation(parentId, forkSeq, { config? })` creates a zero-copy branch at `forkSeq` with an optional config override. Reads, snapshots, and `@evu/engine/docs` queries walk parent lineage up to `forkSeq` while isolating subsequent writes on parent and child streams.
5. **Live streaming plus crash-safe partials**: `StreamSink` forwards tokens with zero storage latency. Wrapping a sink with `createCheckpointingStreamSink` keeps 0ms live delivery while flushing throttled `live_partial` snapshots at the current `headSeq`.

## 3. Choosing an engine and storage backend

Application and agent code never change when swapping engines. Shipped backends are listed first; external workflow platforms are adapter targets for the `EvuEngine` contract, not shipped integrations.

| Target                                    | Import                                                                                    | Durability                                                 | Multi-node                                                        | Best for                                                                                |
| ----------------------------------------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| Direct in-memory                          | `createDirectEngine(memoryStore())` from `@evu/engine`                                    | In-memory, no step journal (`durable: false`)              | No                                                                | Tests, stateless scripts, lowest latency                                                |
| Durable in-memory                         | `await memoryEngine()` from `@evu/engine`                                                 | Full step journal in RAM (`durable: true`)                 | Single process                                                    | Unit tests, replay/crash tests, prototypes                                              |
| Local SQLite (Node)                       | `openNodeSqliteJournalBackend("./app.sqlite")` from `@evu/engine/sqlite/node`             | WAL SQLite (`synchronous=FULL` default, optional `NORMAL`) | Single node, or lease-fenced multi-worker (`multiNode: true`)     | CLI agents, desktop apps, local dev servers                                             |
| Cloudflare Durable Objects                | `openDurableObjectSqliteJournalBackend(ctx.storage)` from `@evu/engine/sqlite/cloudflare` | Durable Object SQLite                                      | Per-DO single writer                                              | Edge agents on Cloudflare Workers                                                       |
| PostgreSQL                                | `postgresBackend(pool)` from `@evu/engine/postgres`                                       | ACID PostgreSQL + leases                                   | Yes (multi-node leases; default `multiNode: true`)                | Multi-tenant SaaS servers, horizontal workers                                           |
| Local JSONL log                           | `openNodeJsonlJournalBackend("./dir")` from `@evu/engine/jsonl/node`                      | Append-only JSONL + atomic `compact()`                     | Single writer (`.writer.lock`) + concurrent `openNodeJsonlReader` | Inspectable audit logs, lightweight CLIs, live tail viewers                             |
| Browser IndexedDB                         | `indexedDbBackend("db")` from `@evu/engine/indexeddb`                                     | Browser IndexedDB                                          | One writable tab per database (Web Locks) + concurrent `readOnly` | Offline-first browser assistants                                                        |
| Custom / External Engine (adapter target) | Implement `EvuEngine` (`@evu/engine`)                                                     | Owned by adapter (`capabilities.durable`)                  | Owned by adapter                                                  | Adapter targets (not shipped): Temporal, DBOS, Restate, Cloudflare Workflows, custom DB |

Verify any custom engine implementation with the 17-case conformance suite in `@evu/engine/conformance` (`runEngineConformance`). See the [Custom Engine Guide](../packages/engine/docs/custom-engine-guide.md) for a step-by-step adapter walkthrough.

### Declarative presets and `storage` shorthand

`createEvu` also resolves storage strings automatically via `resolveStorageEngine`:

- `storage: ":memory:"` (default): in-memory engine
- `storage: "./agent.sqlite"` (`.sqlite`, `.db`, `.sqlite3`): Node SQLite
- `storage: "./sessions-dir"`: Node JSONL directory
- `storage: "postgres://..."` or `pool`: PostgreSQL (defaults to `multiNode: true` unless explicitly `false`)
- `storage: "indexeddb://my-app"`: Browser IndexedDB

Use the same database path, log directory, or IndexedDB name when reopening existing state. If you store several runtimes in one PostgreSQL database, keep each runtime's table prefix with its configuration. Keep the same handler and extension names for in-flight work.

Built-in presets configure common setups in one call:

- `createCodingAgent({ cwd, model, models, extensions })`: attaches `NodeExecutionEnv` and local `.evu/sessions` storage. It registers **no tools by default** — pass `extensions: [coreToolsExtension()]` from `@evu/tools` to enable `read`, `write`, `edit`, `bash`, and optional `powershell`.
- `createBrowserAgent({ db, model, models })`: uses `indexeddb://<db>` with zero Node built-ins, enforcing one writable tab per database via Web Locks (rejecting a second writable tab with `IndexedDbJournalLockedError` while allowing concurrent `readOnly: true` tabs).
- `createServerAgent({ databaseUrl, pool, model, models })`: defaults to `durable: true` and `multiNode: true` so opening additional server workers against shared SQLite or PostgreSQL uses lease-fenced recovery instead of treating live turns owned by other workers as crashes.
- `createWorkflowApp({ engine, workflows, handlers })` (`@evu/agent/workflow`): runs arbitrary deterministic workflows with no LLM required, with TypeBox-typed `defineWorkflow(...)` contracts validated on start, execution, and replay.

## 4. Extending the agent loop

### Tools, replay policies, parking, and tool control

Define typed tools with TypeBox schemas via `defineTool`:

```ts
import { Type } from "@evu/ai";
import { defineExtension, defineTool } from "@evu/agent";

const deployTool = defineTool({
	name: "deploy_release",
	description: "Deploys a release tag after approval.",
	parameters: Type.Object({ tag: Type.String() }),
	structuredOutputSchema: Type.Object({ deployedTag: Type.String() }),
	callers: ["model", "codemode"],
	replay: "unsafe",
	async execute({ tag }) {
		return {
			structured: { deployedTag: tag },
			output: [{ type: "text", text: `Deployed ${tag}` }],
		};
	},
});

const opsExtension = defineExtension({ name: "ops", tools: [deployTool] });
```

- **Replay policy**: `"safe"` (default for direct engines) re-executes if a crash occurs before the step commits; `"once"` records a durable start marker first and invokes optional `reconcile()` to verify whether an interrupted side effect completed; `"unsafe"` (default for durable engines) records a durable start marker without reconciliation so an interrupted side effect transitions directly to `"uncertain"`.
- **Parallel and sequential execution**: By default (`toolExecution: "parallel"`), independent tool calls in the same assistant response run concurrently in waves via `ctx.all(...)`. Tools declare touched paths via `reads(args)` and `mutates(args)` (normalized against `config.cwd`), and Evu automatically splits overlapping `write -> read`, `read -> write`, and `write -> write` pairs into sequential waves while letting disjoint paths and concurrent reads overlap. Set `executionMode: "sequential"` on a tool (used by `bash`, `powershell`, and `codemode`) or `config.toolExecution: "sequential"` on a conversation to serialize every tool call strictly. Tool results always commit in original assistant tool-call order.
- **Durable parking (`ToolPark`)**: A tool can return `{ park: { kind: "sleep", until, checkpoint } }` (where `until` is an epoch timestamp in milliseconds), `{ park: { kind: "sleep", signals: ["approval"], until, checkpoint } }`, or `{ park: { kind: "wait", on: [childRunId], policy: "allSettled", checkpoint } }`. When resumed, `call.checkpoint` carries the saved state and resolved signals or child outcomes.
- **Turn control (`ToolControl`)**: A tool can return `control: { addTools: ["..."] }` to expose deferred tools on the next model call, `control: { handoff: { ... } }` to update model/system prompt/active tools mid-turn, or `control: { terminate: true | "reason" }` to stop the turn cleanly.

### All 9 lifecycle hooks and wrappers

Extensions register prompt sections (`sections`), wrappers (`toolWrappers`, `sectionWrappers`), and hooks (`generationHooks`, `toolHooks`, `compactionHooks`) inside `defineExtension({ name, tools, sections, toolWrappers, sectionWrappers, generationHooks, toolHooks, compactionHooks })`:

| Hook / Primitive           | When it runs                                    | What it can do                                                                                                                                            |
| -------------------------- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `section({ key, render })` | Before each model request                       | Contribute tagged or raw system prompt sections; unchanged sections preserve prompt caching.                                                              |
| `wrapSection(fn)`          | Around section rendering                        | Redact, transform, or append context around any section.                                                                                                  |
| `wrapTool(fn)`             | Around tool execution                           | Add logging, metrics, rate limits, argument normalization, or sandboxing across all tools.                                                                |
| `beforeRequest`            | Before preparing model call                     | Modify messages, tools, model, thinking level, or append extra events.                                                                                    |
| `beforeProviderRequest`    | Immediately before provider HTTP/SDK call       | Tune `SimpleStreamOptions`, provider headers, or final message payload.                                                                                   |
| `afterResponse`            | After model response commits                    | Append events or terminate the turn early.                                                                                                                |
| `beforeTool`               | Inside durable `ctx.gate` before each tool call | Return `{ decision: "allow", args? }`, `{ decision: "deny", reason }`, or `{ decision: "park", signals, until? }` for durable human-in-the-loop approval. |
| `afterTool`                | After tool completes                            | Transform output (for example `fitImagesExtension` resizes returned images), redact secrets, or add diagnostics.                                          |
| `afterTools`               | After all tool calls in a step finish           | Spawn background tasks, append events, or terminate the turn.                                                                                             |
| `onYield`                  | When model stops with no tool calls             | Return `{ action: "continue" }` to keep iterating, or spawn follow-up tasks.                                                                              |
| `afterRun`                 | When a turn completes, fails, or cancels        | Run cleanup, notifications, or accounting with bounded cancellation timeout.                                                                              |
| `beforeCompact`            | Before context compaction summarizes history    | Decline compaction, supply a custom summary, or inspect the cut point.                                                                                    |

### Built-in extensions and optional capabilities

- **`subagentExtension(options)`**: Spawns isolated child conversations (`background: false` parks the parent durably via `ToolPark`; `background: true` launches asynchronously), enforces `maxDepth` (default 8) and `allowedTools` ceilings (also respected by `tool_search`).
- **`toolSearchExtension()`**: Exposes `tool_search` with BM25 ranking over deferred tool descriptions, JSON Schema property names, and namespaces, dynamically loading matching tools via `control.addTools`.
- **`fitImagesExtension(processor)`**: Fits tool-returned images to the active model's pixel and byte limits using `@evu/images`.
- **`createCodemodeExtension({ sandbox })` (`@evu/agent/codemode`)**: Lets the model execute multi-step JavaScript inside QuickJS with durable recorded `await tools.<name>(args)` calls, rewindable conversation-scoped `store(k, v)` / `load(k)` snapshots, `searchTools`, `describeTool`, `describeNamespace`, and optional `completeModel`.
- **`coreToolsExtension(options)` (`@evu/tools`)**: Adds `read`, `write`, `edit`, `bash`, and `powershell` backed by any `ExecutionEnv` (local or remote).

### Submissions, compaction, and UI hydration

- **Submissions and lifecycle helpers**: `evu.submit(streamId, content, options)` supports `whenBusy: "steer" | "followUp" | "reject"`, `whenIdle: "start" | "reject"`, `kind: "input" | "write" | "continue"`, optimistic concurrency (`expectedHeadSeq`), idempotent retries (`requestId`), failure/abort policies (`onAbort`, `afterFailedRun`), completion notifications (`notify`), and pre-placement cancellation (`handle.abort()`). For single-shot request/response flows, `evu.prompt(streamId, content, options)` submits, awaits settlement, reloads the `ConversationView`, and returns `{ submission, view, text }`. Manage active conversations with `evu.reset(streamId)`, `evu.waitForIdle(streamId?, signal?)` (per conversation or runtime-wide), `evu.forkConversation(parentId, forkSeq, { config? })`, and `evu.closeConversation()`. `options.models` and `options.config` may also be supplied as lazy getter functions. Check `evu.durable` to inspect whether the instance is backed by a durable step-journal engine.
- **Compaction**: Configure automatic threshold and overflow compaction via `config.compaction`, or trigger manual compaction via `evu.compact(streamId, { instructions, background })`.
- **UI views**: Hydrate initial state with `evu.view(streamId)`, subscribe to ordered committed events plus live ephemeral stream chunks with `evu.subscribe(streamId, { afterSeq, onEvent, onStreamEvent, onError })`, and paginate long histories with `evu.transcript(streamId, { pageSize })`.

## 5. Beyond agents: workflows, state machines, and delta documents

### Deterministic workflows (`@evu/agent/workflow`)

`defineWorkflow({ name, input, output, run | handler })` ties each workflow name to TypeBox input and output schemas. Passing registered workflows to `createWorkflowApp({ engine, workflows })` enforces each workflow's input and result types at compile time and validates both inputs and outputs at runtime when starting (`app.start(name, input)`), executing or replaying, and joining (`handle.join()`), throwing `WorkflowValidationError` on schema violations. Deliver external signals via `await app.signal(handle.runId, name, payload)` and shut down with `await app.close()`. Handlers compose `ctx.step`, `ctx.sleep`, `ctx.waitForSignal`, `ctx.gate`, `ctx.all`, `ctx.scope`, and `ctx.spawnChild`.

### Explicit state machines (`defineStateMachine` + `getRunGraph`)

`defineStateMachine` from `@evu/engine` compiles typed phase transitions (`next`, `sleep`, `signal`, `done`) into a deterministic `RunHandler` with scoped step keys and transition bounds. `getRunGraph(engine, { streamId })` materializes live parent/child run trees for dashboards and orchestration UIs.

### Versioned delta documents (`@evu/engine/docs`)

`@evu/engine/docs` stores structured JSON documents directly on `EventStore` streams using RFC 6902 JSON patches and periodic checkpoints:

- `defineDoc({ kind, version, initial, migrate?, checkpointEvery?, checkpointWhen?, fork? })` and `defineDocFamily(...)`, where `fork` selects `"asOf"` (parent state at `forkSeq`), `"current"` (parent state captured at the moment the fork is created, isolated from subsequent parent writes), or `"initial"` (fresh initial state on the child)
- `createDocStore(engine.events)`:
  - `get(streamId, token)` reconciles snapshots with any trailing committed patch/checkpoint events
  - `update(streamId, token, fn)` and mutable draft `mutate(streamId, token, draft => { ... })` serialize concurrent updates per stream
  - `snapshotAsOf(streamId, token, seq)` rewinds any document to any historical sequence number (and forks inherit parent state according to `fork` mode)
  - `watchDoc(streamId, token, listener, { signal })` observes updates with isolated error handling

## 6. Local and remote execution environments (`@evu/env`)

Tools and code runners depend only on the portable `ExecutionEnv` interface (`FileSystem` + `Shell`).

- **Local Node**: `createLocalEnv({ cwd })` / `NodeExecutionEnv` from `@evu/env/node` provides bounded file readers, binary line scanning, file watching, shell execution with output spilling, and `.gitignore`-aware recursive `listFiles()`.
- **Pure-TS remote RPC**: After installing the Evu package archives on the target Node.js host, start the server via `npm exec --no -- evu-env --stdio --cwd /workspace` (or `node ./node_modules/@evu/env/bin/evu-env.mjs --listen --host 127.0.0.1 --port 8787` with `EVU_ENV_TOKEN=<secret>` in the environment rather than passing secrets on argv). `evu-env` binds loopback (`127.0.0.1`) by default and refuses non-loopback hosts unless a token is configured; terminate TLS (`wss://`) in front of any non-loopback listener. Connect with `createRemoteEnv(transport, { id, cwd })` from `@evu/env/remote` paired with a transport from `@evu/env/server` or `@evu/env/remote`:
  - `createProcessTransport` (`@evu/env/server`, local subprocess over stdio)
  - `createSshTransport` (`@evu/env/server`, remote Linux/macOS host over SSH stdio with flag-injection protection)
  - `createDockerTransport` (`@evu/env/server`, Docker/Podman container over `exec -i`)
  - `listenEnvWebSocket` (`@evu/env/server`) + `createWebSocketTransport` (`@evu/env/remote`, constant-time Bearer auth, `Origin` allowlisting, frame size caps; use `wss://` across networks)
- **Interactive terminals**: `openLocalTerminal` (`@evu/env/server`) and remote `env.openTerminal(...)` use a lightweight Python `pty` bridge on Unix (`mode: "pty"`, requiring `python3` on the target host) to stay free of native compiled addons, and automatically fall back to piped stdio (`mode: "piped"`) when Python is unavailable or on Windows.

Every custom `ExecutionEnv` can be verified with `createEnvConformance` from `@evu/env/conformance`.

## 7. What you can build on top of Evu

| Application                                      | Recommended stack                                                                                                      | Key Evu primitives                                                                                                                                                      |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Local Coding Agent / IDE Assistant**           | `@evu/agent` + `@evu/tools` + `@evu/engine/sqlite/node` + `@evu/env/node`                                              | `createCodingAgent` + `coreToolsExtension`, `subagentExtension`, `toolSearchExtension`, `forkConversation`, `subscribe()`                                               |
| **Remote / Containerized Dev Sandbox Agent**     | `@evu/agent` + `@evu/tools` + `@evu/env/remote` + `evu-env` CLI                                                        | `createDockerTransport` or `createSshTransport` or `createWebSocketTransport` feeding `env` into `createEvu`                                                            |
| **Offline-First Browser Assistant**              | `@evu/agent` + `@evu/engine/indexeddb` + `@evu/ai`                                                                     | `createBrowserAgent({ db })`, zero Node imports, `ConversationTranscript`, client-side `EventStore`                                                                     |
| **Multi-Tenant SaaS Agent Platform**             | `@evu/agent` + `@evu/engine/postgres` + `@evu/telemetry`                                                               | `createServerAgent({ pool })`, multi-node leases, CAS submissions (`requestId`, `expectedHeadSeq`), `beforeTool` approval gates, `afterRun` billing                     |
| **Edge Agent on Cloudflare Workers**             | `@evu/agent` + `@evu/engine/sqlite/cloudflare` + `@evu/images/cloudflare` + `@evu/codemode/cloudflare`                 | `openDurableObjectSqliteJournalBackend(ctx.storage)`, `@evu/engine/docs`, QuickJS WASM Code Mode                                                                        |
| **Durable Approval & Ops Workflow Engine**       | `@evu/agent/workflow` + `@evu/engine` (`defineStateMachine`, `@evu/engine/docs`)                                       | `createWorkflowApp`, `defineStateMachine`, `ctx.waitForSignal`, `ctx.sleep`, `getRunGraph`, `createDocStore`                                                            |
| **Programmatic Multi-Tool / Code Mode Platform** | `@evu/agent` + `@evu/agent/codemode` + `@evu/codemode`                                                                 | `createCodemodeExtension`, rewindable `store`/`load` snapshots, `toolNamespace`, `completeModel`                                                                        |
| **Custom Durable Runtime Integration**           | `@evu/agent` + your `EvuEngine` adapter (adapter targets: Temporal, DBOS, Restate, Cloudflare Workflows — not shipped) | Implement `EvuEngine`, declare `capabilities.durable` independently of `atomicEffects`, validate with `@evu/engine/conformance`, reuse `@evu/agent` turn loop unchanged |

## 8. Runnable examples

Explore the working, credential-free examples in [`examples/`](../examples/README.md):

1. [`examples/01-basic-agent.mjs`](../examples/01-basic-agent.mjs): tools, hooks, prompt sections, live streaming, and conversation forking.
2. [`examples/02-durable-sqlite-and-docs.mjs`](../examples/02-durable-sqlite-and-docs.mjs): durable SQLite persistence, JSONL compaction + live reader, and `@evu/engine/docs` (`mutate`, `snapshotAsOf`, `watchDoc`).
3. [`examples/03-coding-agent-remote-env.mjs`](../examples/03-coding-agent-remote-env.mjs): `@evu/tools` + pure-TS remote `evu-env --stdio` RPC + `@evu/agent/codemode` QuickJS execution.
4. [`examples/04-workflows-and-fsm.mjs`](../examples/04-workflows-and-fsm.mjs): `createWorkflowApp`, `defineStateMachine` with durable signal/sleep, and `getRunGraph()`.
5. [`examples/05-custom-engine.mjs`](../examples/05-custom-engine.mjs): swapping in a custom `EvuEngine` with zero changes to agent code.

## 9. Next steps

- [Architecture overview](architecture.md)
- [Package API index](api.md)
- [Custom Engine Guide](../packages/engine/docs/custom-engine-guide.md)
- [Installation and release archives](install.md)
- [Testing and 100% coverage verification](testing.md)
