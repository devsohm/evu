# Evu architecture

Evu is a modular, pure TypeScript toolkit for durable agent applications. Applications choose the execution engine, storage driver, models, extensions, execution environment, and user interface. The 9 workspace packages separate those responsibilities through explicit contracts.

## Package ownership

The dependency column lists workspace dependencies declared in each package manifest. Platform adapters stay in dedicated subpath exports so portable modules do not import Node or platform APIs.

| Package          | Owns                                                                                                                                                                                                              | Required Evu packages            |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| `@evu/telemetry` | Trace contracts, metrics, and local recording                                                                                                                                                                     | None                             |
| `@evu/core`      | Cancellation contexts, strict JSON helpers, and bounded output utilities                                                                                                                                          | Telemetry                        |
| `@evu/env`       | Portable `ExecutionEnv` contracts, UTF-8 decoders, line scanning, local `NodeExecutionEnv`, pure-TS remote RPC (`./remote`, `./server`, `evu-env` CLI), and conformance suite                                     | Core                             |
| `@evu/engine`    | `EvuEngine` contract, `createEngine()`, 6 storage backends (Memory, SQLite Node/DO, Postgres, JSONL, IndexedDB), delta docs (`./docs`), `defineStateMachine`, checkpointing `StreamSink`, and 17-case conformance | Core, Env, Telemetry             |
| `@evu/ai`        | Models, provider adapters, authentication, request encoding, and response streams                                                                                                                                 | Telemetry                        |
| `@evu/images`    | Image validation, EXIF orientation, fitting helpers (`./fit`), and Photon WASM adapters (`./node`, `./cloudflare`)                                                                                                | AI                               |
| `@evu/codemode`  | QuickJS script VMs, host calls, execution limits, and deterministic delivery                                                                                                                                      | None                             |
| `@evu/agent`     | Engine-agnostic agent runtime, deterministic turn loop, submission lifecycle, compaction, extensions, views, workflow helpers (`./workflow`), optional Code Mode (`./codemode`), and presets                      | Core, Env, Engine, AI, Telemetry |
| `@evu/tools`     | Optional file and shell tools (`read`, `write`, `edit`, `bash`, `powershell`) and canonical mutation queue                                                                                                        | Core, Env, Images, Agent         |

`scripts/check-packages.mjs` enforces the dependency DAG, rejects forbidden cross-package imports, forbids static `node:*` imports inside portable `@evu/engine` and `@evu/agent` modules, forbids static optional-package imports inside core `@evu/agent` modules, and rejects non-deterministic `Promise.race` and `Promise.any` inside `packages/agent/src/`.

```mermaid
flowchart LR
	App["Application"] --> Evu["@evu/agent (createEvu, presets, views)"]
	Evu --> Contract["@evu/engine (EvuEngine = events + execution)"]
	Evu --> EnvContract["@evu/env (ExecutionEnv = FileSystem + Shell)"]

	Contract --> Mem["Memory Backend / Direct Engine"]
	Contract --> Sqlite["SQLite (Node WAL & Cloudflare DO)"]
	Contract --> Pg["PostgreSQL (Multi-node Leases)"]
	Contract --> Jsonl["JSONL (Compaction & Read-only Viewer)"]
	Contract --> Idb["IndexedDB (Browser Offline)"]
	Contract --> ExtEng["External Adapter Targets (implement EvuEngine for Temporal, DBOS, Restate, Custom)"]

	Contract --> Docs["@evu/engine/docs (RFC 6902 Delta Docs & Snapshots)"]
	Contract --> Fsm["defineStateMachine & getRunGraph"]
	Contract --> Sink["StreamSink & Checkpointing Sink"]

	EnvContract --> LocalEnv["NodeExecutionEnv (Local FS, Shell, .gitignore listFiles)"]
	EnvContract --> RemoteEnv["RemoteExecutionEnv (Pure-TS Framed JSON-RPC)"]
	RemoteEnv --> Transports["stdio / SSH / Docker / Authenticated WebSocket (evu-env CLI)"]
```

See the [package index](api.md) for package READMEs, exports, and specifications.

## Follow one agent run

1. The application selects an `EvuEngine` (`await memoryEngine()`, `createDirectEngine()`, `await createEngine(backend)`, or an external adapter) and passes it with `models` and optional extensions to `createEvu()` or a preset (`createCodingAgent`, `createBrowserAgent`, `createServerAgent`, `createWorkflowApp`).
2. `evu.createConversation()` initializes conversation state and creates a lineage-tracked event stream in `engine.events`.
3. `evu.submit()` validates admission (`steer`, `followUp`, `reject`), records the submission in `engine.events` records using CAS, and starts or wakes the conversation's durable turn run.
4. The deterministic turn handler ([run-turn.ts](../packages/agent/src/turn/run-turn.ts)) executes model requests and tool calls inside `ctx.step(...)` boundaries, streams ephemeral chunks to the configured `StreamSink`, and suspends cleanly on `ctx.gate(...)`, `ctx.sleep(...)`, or `ctx.waitForSignal(...)`.
5. Committed entries append atomically to `engine.events`, snapshots persist in `engine.events` snapshots, and subscribed UI views hydrate from committed events plus ephemeral stream deltas.

```mermaid
flowchart TD
	Submit["evu.submit (steer / followUp / reject + CAS claim)"] --> Drain["Drain Inbox (atomic user event + inbox.deliver)"]
	Drain --> Prepare["Pin Step Config (model, tools, ceiling, hooks, policy)"]
	Prepare --> SysSync["Render Prompt Sections & Plan Delta System Entries"]
	SysSync --> CompactCheck{"Context >= Threshold?"}
	CompactCheck -->|Blocking| CompactBlock["Spawn Compaction Child & Refresh View"]
	CompactCheck -->|Background| CompactBg["Spawn Background Compaction Child"]
	CompactCheck -->|Below| BeforeReq["beforeRequest & beforeProviderRequest Hooks"]
	CompactBlock --> BeforeReq
	CompactBg --> BeforeReq
	BeforeReq --> ModelCall["Model Call (streamSimple + live StreamSink + Deferred Poll)"]
	ModelCall -->|Context Overflow| OverflowCompact["Overflow Compaction & Retry"]
	OverflowCompact --> BeforeReq
	ModelCall -->|Committed Assistant| AfterResp["afterResponse Hook & Usage Snapshot"]
	AfterResp --> HasTools{"Tool Calls?"}
	HasTools -->|Yes| PlanWaves["Plan Parallel/Sequential Waves (Path-Conflict Serialized)"]
	PlanWaves --> Gate["Durable ctx.gate (beforeTool allow / deny / park)"]
	Gate --> ExecTool["Execute Tool (replay safe/once/unsafe, ToolPark, or QuickJS Code Mode)"]
	ExecTool --> AfterTool["afterTool Hooks -> Output Limits -> Commit toolResult"]
	AfterTool --> Control["Apply ToolControl (addTools, handoff + CAS reset, terminate)"]
	Control --> AfterTools["afterTools Hook & Steer Drain"]
	AfterTools --> Prepare
	HasTools -->|No| OnYield["onYield Hook & Follow-Up Drain"]
	OnYield -->|Continue| Prepare
	OnYield -->|Stop| PostCompact["Post-Turn Compaction Check & afterRun Cleanup"]
```

| Question                                          | Source owner                                                                                                                                                                                                                           | Tests to read first                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What must every durable engine guarantee?         | [Engine contract](../packages/engine/src/types.ts), [Runner](../packages/engine/src/runner/step-context.ts), and [Conformance](../packages/engine/src/conformance/index.ts)                                                            | [Engine core](../packages/engine/test/engine.test.ts), [Direct admission](../packages/engine/test/direct-engine-admission-and-gates.test.ts), [Direct steps & outbox](../packages/engine/test/direct-engine-steps-and-outbox.test.ts)                                                                                                                     |
| How does zero-server journal replay work?         | [createEngine](../packages/engine/src/create-engine.ts), [Step exec](../packages/engine/src/runner/step-exec.ts), and [SQLite store](../packages/engine/src/stores/sqlite/store.ts)                                                    | [Store conformance](../packages/engine/test/stores-conformance.test.ts), [PostgreSQL conformance](../packages/engine/test/postgres-conformance.test.ts), [SIGKILL](../packages/engine/test/stores-sigkill.test.ts)                                                                                                                                        |
| How do delta docs, FSMs, and JSONL viewing work?  | [Docs](../packages/engine/src/docs.ts), [FSM](../packages/engine/src/state-machine.ts), [JSONL reader](../packages/engine/src/stores/jsonl/reader.ts)                                                                                  | [Docs & FSM](../packages/engine/test/docs-and-state-machine.test.ts), [JSONL store & reader](../packages/engine/test/jsonl-store-and-reader.test.ts)                                                                                                                                                                                                      |
| How does pure-TS local and remote execution work? | [Local env](../packages/env/src/local/node.ts) and [Remote RPC](../packages/env/src/remote/client.ts)                                                                                                                                  | [Env conformance](../packages/env/test/env-conformance.test.ts), [Remote RPC](../packages/env/test/remote-rpc-protocol.test.ts), [Node env](../packages/env/test/node-environment.test.ts)                                                                                                                                                                |
| How does the agent turn loop execute and recover? | [Turn handler](../packages/agent/src/turn/run-turn.ts), [Tool waves](../packages/agent/src/turn/tool-waves.ts), [Tool runner](../packages/agent/src/turn/tool-runner.ts), and [Submissions](../packages/agent/src/turn/submissions.ts) | [Agent core](../packages/agent/test/agent-core.test.ts), [Turn tools & waves](../packages/agent/test/turn-tools-and-waves.test.ts), [Turn parking & hooks](../packages/agent/test/turn-parking-and-hooks.test.ts), [Submissions](../packages/agent/test/submissions-lifecycle.test.ts), [Compaction](../packages/agent/test/compaction-lifecycle.test.ts) |

## Modular source layout

`@evu/engine` and `@evu/agent` separate runtime subsystems into single-responsibility modules:

- **`packages/engine/src/`**: `create-engine.ts` + `runner/{invocation,step-exec,step-context}.ts`, `direct-engine.ts` + `direct/step-context.ts`, `conformance/{types,cases-steps,cases-lifecycle,cases-evolution,benchmark,index}.ts`, `stores/{journal-frames,run-policy,signal-admission,sql-rows}.ts`, `stores/memory/{state,events,journal}.ts`, `stores/sqlite/{ddl,events,journal,store,node,cloudflare}.ts`, `stores/postgres/{ddl,events,journal,store}.ts`, `stores/jsonl/{store,reader,node}.ts`, `stores/indexeddb.ts`, `effects.ts`, `signals.ts`, `telemetry.ts`, `docs.ts`, `state-machine.ts`, `stream-sink.ts`, and `outbox.ts`.
- **`packages/agent/src/`**: `create-evu.ts`, `resolve-engine.ts`, `presets.ts`, `telemetry.ts`, `turn/{run-turn,model-step,tool-runner,tool-waves,hooks,submissions,context,prompt,compaction}.ts`, `history/{entries,snapshots,views,search}.ts`, `extensions/{registry,builtin}.ts`, `integrations/codemode/{describe,models,output,index}.ts`, and `integrations/workflow.ts`.

Tool calls in each assistant response are partitioned into waves by [tool-waves.ts](../packages/agent/src/turn/tool-waves.ts). Read-only and disjoint-path tools run concurrently inside a wave; tools declaring overlapping `mutates(args)` and `reads(args)` paths (normalized against `cwd`) automatically serialize across waves. Individual tools can require isolation with `executionMode: "sequential"`, and conversations can force strict sequential execution via `config.toolExecution: "sequential"`. Committed `toolResult` events always preserve assistant tool-call order.

## Visibility, replay, and crash recovery

In `createEngine(backend)`, every completed `ctx.step` result persists before the next step begins. On restart after a crash or process kill, replay returns recorded step outputs in order without re-executing completed steps, resuming directly at the uncommitted step or suspended wait point. In multi-worker deployments (`multiNode: true`, enabled by default in `createServerAgent()` and PostgreSQL targets), lease-fenced recovery reclaims only expired leases so starting another worker on shared SQLite or PostgreSQL does not interrupt an active turn on another worker.

Live streaming uses `StreamSink` for zero-latency ephemeral deltas. When crash-survivable partial progress is needed during long generations or tool runs, `createCheckpointingStreamSink` forwards every event live with 0ms delay while periodically flushing throttled `live_partial` snapshots into `EventStore`.

A step checkpoint and a remote side effect cannot share one database transaction. A process can stop after an external API or shell command succeeds and before its step result is persisted. Tools declare explicit replay policies (`safe`, `once`, or `unsafe`), and idempotency keys remain required for non-idempotent external systems.

## Documents and extensions

Versioned delta documents live in `@evu/engine/docs` (`defineDoc`, `defineDocFamily`, `createDocStore`). Documents store RFC 6902 patches (`add`, `replace`, `remove`, `appendText`) and periodic full snapshots inside `EventStore` (controlled via `checkpointEvery` or custom `checkpointWhen`), support pure `update()`, mutable `mutate(draft => ...)`, `retire()`, atomic multi-doc `commitDocs()`, fork modes (`asOf`, `current` captured at fork time without drifting on later parent writes, and `initial`), historical `snapshotAsOf(streamId, token, seq)` queries, and `watchDoc()` listeners.

Extensions in `@evu/agent` contribute tools, hooks (`beforeRequest`, `beforeProviderRequest`, `afterResponse`, `onYield`, `afterTools`, `afterRun`, `beforeTool`, `afterTool`, `beforeCompact`), prompt sections, and wrappers. Built-in optional extensions include `subagentExtension`, `toolSearchExtension`, `fitImagesExtension`, `createCodemodeExtension` (`@evu/agent/codemode`), and `coreToolsExtension` (`@evu/tools`).

## Change the owner of the behavior

Start with the owning package's contract and closest existing test. Run the 17-case conformance suite in `@evu/engine/conformance` for any new `EvuEngine` adapter, and `@evu/env/conformance` for any new `ExecutionEnv` implementation. See [testing](testing.md) and [contributing](contributing.md) for verification commands and code guidelines.
