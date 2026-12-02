# @evu/agent Specification

`@evu/agent` implements Evu's engine-agnostic agent runtime, deterministic turn handler, prompt pipeline, compaction, submission lifecycle, UI hydration views, extensions, workflow app helper, and presets.

## Engine Independence and Browser Portability

- `@evu/agent` depends only on `@evu/engine`, `@evu/ai`, `@evu/core`, `@evu/env`, `@evu/telemetry`, and `typebox`.
- It has zero required dependency on `@evu/tools`, `@evu/images`, or `@evu/codemode`.
- Optional packages (`@evu/images`, `@evu/codemode`) and Node-only store/env subpaths (`@evu/engine/sqlite/node`, `@evu/engine/jsonl/node`, `@evu/engine/postgres`, `@evu/env/node`, `@evu/env/server`) are loaded dynamically only when explicitly requested by a preset or storage target, and structural types (`PostgresPool`/`PostgresClient`/`PostgresExecutor`/`PostgresQueryResult` re-exported from `@evu/engine`, with `Postgres*Like` aliases, plus `ImageProcessorLike`) prevent optional-package leaks in `.d.ts` files.
- Core modules in `packages/agent/src/` forbid static `node:*` imports and forbid non-deterministic `Promise.race` and `Promise.any` (enforced by `scripts/check-packages.mjs`).

## Source Layout

- `create-evu.ts`, `presets.ts`, `resolve-engine.ts`, `telemetry.ts`, `types.ts`: Public entrypoints, engine/storage resolution (deriving `durable` from `engine.capabilities.durable` for caller-supplied engines unless overridden — independent of `atomicEffects`, defaulting `multiNode: true` for PostgreSQL targets, and forwarding worker lease options `multiNode`/`ownerId`/`leaseMs`/`leaseRenewMs`/`pollIntervalMs`), lazy `models`/`config` options, guarded `onReport`, read-only inspection (`readOnly: true`), structured telemetry (`AGENT_TELEMETRY_SCHEMA`), and presets.
- `turn/`: `run-turn.ts`, `model-step.ts`, `tool-runner.ts`, `tool-waves.ts`, `hooks.ts`, `submissions.ts`, `context.ts`, `prompt.ts`, `compaction.ts`.
- `history/`: `entries.ts`, `snapshots.ts`, `views.ts`, `search.ts`.
- `extensions/`: `registry.ts`, `builtin.ts`.
- `integrations/`: `codemode/{describe,models,output,index}.ts`, `codemode.ts`, `workflow.ts`.

## Turn Execution and Replay Determinism

1. `createAgentTurnHandler(deps)` executes each conversation turn as a deterministic `RunHandler` (`ark.agent_turn`) over `StepContext`.
2. Pending inbox submissions (`steer`, `followUp`, `write`, `continue`, or transactional `admitInTransaction`) are drained and committed atomically with user events, retry on `ExpectedHeadMismatchError`, and CAS submission state updates (`queued -> placed -> done | unanswered`).
3. System prompt sections render deterministically from conversation config, active extensions, and wrappers (`wrapSection`); `configureContextCache` bounds cached model context projections.
4. Model requests execute inside recorded `ctx.step` boundaries while forwarding live text/thinking/tool deltas to ephemeral `StreamSink`, throttled `LIVE_PARTIAL_SNAPSHOT_KIND` snapshots, and `LiveProgress` callbacks; `evu.usage()` aggregates per-conversation and total usage across foreground and compaction runs.
5. Tool calls are grouped into execution waves by `planToolWaves` (`turn/tool-waves.ts`): concurrent reads and disjoint paths execute in parallel via `ctx.all`, overlapping `mutates`/`reads` paths (normalized against `cwd`) serialize across waves, and `executionMode: "sequential"` or `config.toolExecution: "sequential"` enforces strict sequential execution. Each tool evaluates `beforeTool` hooks inside `ctx.gate` (`allow`, `deny`, argument rewrites, or durable `park`), executes under its replay policy (`safe`, `once`, or `unsafe`), supports tool-level durable parking (`ToolPark`), passes results through `afterTool` hooks, and commits `toolResult` events in assistant tool-call order.
6. Generation hooks (`beforeRequest`, `beforeProviderRequest`, `afterResponse`, `onYield`, `afterTools`, `afterRun`) and `beforeCompact` execute deterministically across restarts.

New durable tool calls use `unsafe` replay by default. Set `defaultToolReplay` to change the conversation default. A tool's explicit replay policy takes precedence. Use `safe` for operations that can repeat without duplicating side effects.

A tool round ends the turn by tool control when every result sets `terminate`. Reaching `maxStepsPerTurn` before an answer settles the placed submissions as `unanswered` with reason `turn_limit`.

The built-in journal engines compare the conversation configuration snapshot when committing a tool handoff. If another caller changes it first, the handoff retries against the new configuration. A handoff with a reset commits the configuration, reset event, and compaction record together. Direct execution with an atomic compare-and-write store commits any reset first and retries the configuration snapshot separately.

## Presets and Subpaths

- `createEvu(options)` opens a full `EvuInstance` over an explicit `EvuEngine` or resolved storage target (`durable: false` direct mode or `durable: true` durable mode), supporting `readOnly`, lazy `models`/`config` getters, `multiNode`/`ownerId`/`leaseMs`/`leaseRenewMs`/`pollIntervalMs`, `submission`, `abortSubmission`, `admitInTransaction`, `usage`, `onWake`, `setTimer`, `ownerRunId`, per-conversation or runtime-wide `waitForIdle(streamId?, signal?)`, and `forkConversation(parentId, forkSeq, { config? })`.
- `createCodingAgent(options)` attaches `NodeExecutionEnv` and local `.evu/sessions` storage defaults with **no tools registered by default** (pass `extensions: [coreToolsExtension()]` from `@evu/tools` to register `read`, `write`, `edit`, `bash`, and optional `powershell`).
- `createBrowserAgent(options)` defaults to IndexedDB storage with zero Node built-ins (enforcing one writable tab per database via Web Locks while allowing concurrent `readOnly: true` tabs).
- `createServerAgent(options)` defaults to `durable: true` and `multiNode: true` (lease-fenced multi-worker recovery) over PostgreSQL, shared SQLite, or an explicit `EvuEngine`.
- `@evu/agent/workflow` (`defineWorkflow`, `createWorkflowApp`, `WorkflowValidationError`) runs arbitrary non-agent workflows over any `EvuEngine`. `defineWorkflow` binds each workflow name to TypeBox input and output schemas so `app.start(name, input)` and `handle.join()` follow the registered handler's types strictly and validate inputs and outputs with TypeBox on start, execution, replay, and completion.
- `@evu/agent/codemode` (`createCodemodeExtension`) integrates `@evu/codemode` QuickJS execution with recorded nested tool calls, optional durable tool parking (`allowToolParking`), `models.*` helpers (`classify`, `generateImages`, `completeModel`), namespace discovery, and atomic conversation store commits.

See [API reference](api.md).
