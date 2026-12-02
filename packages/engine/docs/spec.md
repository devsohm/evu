# @evu/engine Specification

`@evu/engine` defines the pluggable durable execution contract (`EvuEngine`) shared by `@evu/agent` and custom workflow runtimes, and ships built-in zero-server storage backends, delta documents, FSM helpers, checkpointing stream sinks, and a 17-case conformance suite.

## Core Contracts

### `EvuEngine`

An `EvuEngine` bundles four parts:

- `capabilities: EngineCapabilities` declaring durability (`durable: boolean`, independent of `atomicEffects`), atomic commit effects, durability markers (`fsync` or `os-cache`), timer ownership (`in-process` or `external`), multi-node lease support, transactional admission, lineage forks, and replay divergence checks.
- `events: EventStore` providing lineage-aware append-only event streams, point-in-time snapshots, and compare-and-set (CAS) namespaced key-value records.
- `execution: ExecutionDriver` managing handler registration, inbox admission and withdrawal (`withdrawInbox`), run lifecycle, signals, cancellation, wake scheduling, and fault resolution.
- Optional `schedules`, `queues`, `inspect`, and `close()`.

### `StepContext` and Non-Throwing Suspension

Handlers (`RunHandler<I, R>`) execute deterministically over `StepContext`:

- `step(key, policy, fn, options)` executes `fn` once, persists its JSON outcome and optional `CommitEffect[]` atomically, and replays the stored `StepOutcome` (`value`, `startedAt`, `completedAt`, `headSeq`, `appendRanges`) on subsequent attempts.
- `"safe"` policy allows automatic re-execution if a crash occurs before step completion commits. `{ kind: "once", reconcile? }` records a durable start marker before executing `fn`; an interrupted `"once"` step transitions to `{ status: "uncertain" }` unless `reconcile` proves completion or non-application.
- `gate(key, fn)` evaluates a gate callback; returning `{ decision: "allow" }` or `{ decision: "deny" }` commits a `ResolvedGateDecision`, while returning `{ decision: "park", signals, until? }` suspends the run until a matching signal, timer, or registry change occurs.
- `sleep`, `sleepUntil`, `waitForSignal`, `waitForSignals`, and `waitChildren` suspend the run durably without drifting deadlines across restarts; `suspendSignal` notifies in-flight helpers when a durable invocation suspends.
- **Non-throwing suspension**: Suspending a run does not throw an exception across handler `try`/`catch`/`finally` blocks.
- `all(branches)` and `scope(scopeName, fn)` support structured deterministic concurrency with scoped step keys.
- `allWithContext(ctx, branches)` supplies each branch with its parallel context. Use that context for nested work that must run in browsers or workers without async-local storage. Existing `ctx.all` callbacks keep their Node async-local behavior; ambiguous captured-context calls on a host without it fail with an error that names the portable helper.
- `now`, `randomSeed`, `uuid`, and `patched` keep non-deterministic inputs and benign code evolution replay-safe.

A parked signal wait uses its recorded deadline even after the worker claims it. At or after the deadline a new signal can satisfy another open wait for the same name. A receipt admitted before the deadline remains eligible when the worker resumes later. The stores preserve historical signal receipts and the original outcomes of older JSONL and IndexedDB commands.

Before successful same-version completion, the engine checks for unvisited unresolved steps and for skipped root steps. The bundled journals record root ownership for new top-level steps outside a parallel branch or another step, including work committed before the first suspension. Earlier suspension checkpoints still count. Await journal work directly or use `ctx.all` to manage parallel branches. Cancelled branches and explicit version migrations retain their existing behavior. For older or nested records without ownership metadata, a settled step may belong to a cached callback. The engine can still check those histories for skipped unresolved steps.

An integration that independently persists a terminal result for a child scope can call `acknowledgeCachedScope(ctx, scopeName)` after reading or committing that result. The acknowledgement covers that child scope and its descendants in the current invocation. Code Mode uses it when reopening a previously cancelled or completed tool call.

Portable parallel work keeps the supplied context through awaits and nested calls:

```ts
await allWithContext(ctx, [
	async (branch) => {
		await loadInput();
		return branch.scope("first", (scoped) => scoped.sleep(asStepKey("ready"), 10));
	},
	(branch) => allWithContext(branch, nestedBranches),
]);
```

Child-wait journal dependencies belong to the lease epoch that published them. Replaying a still-live parked child wait republishes it for the new lease before checking for concurrent cycles. Rows from earlier invocations cannot create a dependency after a cached scope has retired that work.

### Built-In Stores and Higher-Level Helpers

- `createEngine(backend, options)` turns any `JournalBackend` or `TransactionalJournalBackend` into a full `EvuEngine` (with optional `multiNode`, `ownerId`, `leaseMs`, `leaseRenewMs`, `pollIntervalMs`, `closeBackendOnClose`, `setTimer`, and `telemetry`). Register wake listeners through `engine.execution.onWake`. Built-in backends live under `./sqlite`, `./sqlite/node`, `./sqlite/cloudflare`, `./postgres`, `./jsonl`, `./jsonl/node`, and `./indexeddb`.
- `@evu/engine/docs` (`defineDoc`, `defineDocFamily`, `createDocStore`, `sessionDocStreamId`, `taskDocStreamId`) layers versioned delta documents on top of `EventStore` using RFC 6902 patches (`add`, `replace`, `remove`, `appendText`), periodic checkpoints (`checkpointEvery` or custom `checkpointWhen`), pure `update()`, mutable draft `mutate(draft => ...)`, `retire()`, atomic multi-doc `commitDocs()`, fork modes (`asOf`, `current` captured at fork time without drifting on later parent updates, and `initial`), historical `snapshotAsOf()`, and `watchDoc()` (push and optional polling).
- `defineSignal` and `waitForAnySignal` provide typed signal validation, migration, and multi-signal waits; `defineStateMachine` builds an explicit state-machine `RunHandler` with optional durable `abort` cleanup and version `migrate`; `getRunGraph` (including `blockedReason`) and `watchRunGraph` materialize and observe parent/child run trees.
- `ENGINE_TELEMETRY_SCHEMA`, `createEngineTelemetryMetrics`, and `recordSpanEvent` emit structured run/step spans, events, and metric instruments.
- `createCheckpointingStreamSink` forwards every stream event immediately with zero latency while throttling durable `live_partial` snapshots into `EventStore`.
- `JsonlJournalBackend` enforces one writable handle per directory and `compact()` atomically rewrites compacted log state via temporary file plus rename. `readOnly: true` handles and `openJsonlReader` / `openNodeJsonlReader` provide concurrent read-only log inspection with torn-tail tolerance, `refresh()`, and `tail()`.
  - `openNodeJsonlJournalBackend` requires Node `>=22.19.0` (built-in `node:sqlite`) and holds a SQLite write transaction on `.writer.lock.db` paired with a PID- and token-verified `.writer.lock`. It throws `JsonlJournalLockedError` on a writer conflict and safely reclaims stale locks across concurrently restarting processes, including after container PID 1 reuse.
  - Upgrade all writers sharing a directory together, run on local filesystems with advisory locking (not NFS/SMB/FUSE), avoid opening `.writer.lock.db` directly in-process, and delete `.writer.lock.db` only while no writer is active if externally corrupted.
  - Upgrade readers alongside writers when using the newer signal receipt format.
- `IndexedDbJournalBackend` enforces one writable tab or handle per database via the Web Locks API (`navigator.locks` or `options.locks`, plus an in-process per-factory guard), throwing `IndexedDbJournalLockedError` on conflict while allowing concurrent `readOnly: true` readers.
- `createDirectEngine(events, options)` executes handlers directly without step journals; `createEffectsOutbox` and `composeMiddleware` support external engines and cross-cutting instrumentation.

### Source Layout

- Core runtime: `create-engine.ts`, `runner/{invocation,step-exec,step-context}.ts`, `direct-engine.ts`, `direct/step-context.ts`, `effects.ts`, `errors.ts`, `middleware.ts`, `outbox.ts`, `signals.ts`, `telemetry.ts`, `stream-sink.ts`, `state-machine.ts`, `docs.ts`, `types.ts`.
- Storage backends use `stores/{journal-frames,run-policy,signal-admission,sql-rows}.ts` for shared behavior. The implementations live in `stores/memory.ts` and `stores/memory/`, `stores/sqlite/`, `stores/postgres/`, `stores/jsonl/`, and `stores/indexeddb.ts`.
- Conformance and benchmarks: `conformance/{types,cases-steps,cases-lifecycle,cases-evolution,benchmark,index}.ts`.

### Conformance Suite (`@evu/engine/conformance`)

`runEngineConformance(adapter)` verifies 17 engine invariants covering crash replay, `"once"` step uncertainty and reconciliation, atomic commit effects, transactional admission rollback, request deduplication, early/duplicate/expired signals, drift-free durable sleep, multi-node lease fencing, parallel branch determinism, parked gate re-evaluation, fork isolation under concurrent parent appends, compaction/inbox abort policies, replay divergence faulting, and `ctx.patched` evolution.

See [API reference](api.md) and the [Custom Engine Guide](custom-engine-guide.md).
