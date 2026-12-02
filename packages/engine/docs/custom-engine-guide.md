# Build Your Own `EvuEngine` Adapter

`@evu/agent` depends only on the `EvuEngine` contract from `@evu/engine`. Evu ships 6 built-in storage backends (Memory, Node SQLite, Cloudflare DO SQLite, PostgreSQL, JSONL, and IndexedDB). External platforms such as Temporal, DBOS, Restate, and Cloudflare Workflows are **adapter targets** rather than shipped integrations — you can plug any of them (or a custom database engine) in by implementing `EvuEngine` or `JournalBackend`.

## Choose an Integration Level

1. **Implement `JournalBackend` + `createEngine(backend)`** when you own a database or storage engine (PostgreSQL, MySQL, DynamoDB, Turso, FoundationDB) and want `@evu/engine`'s built-in replay runner, lease manager, middleware, and divergence checker for free.
2. **Implement `EvuEngine` (`events` + `execution`) directly** when adapting an external durable execution platform (such as Temporal, DBOS, Restate, or Cloudflare Workflows) that already owns workflow scheduling, step replay, signals, and timers.

To support the completed-root replay check with a custom `JournalBackend`, store `rootRevisitVersion` with the associated step when supplied by the runner. Preserve it across status changes and return it from `getJournal`. Treat older rows without this field as having unknown ownership.

## Option 1: Minimal `EvuEngine` Checklist

An `EvuEngine` provides:

1. **`capabilities`** describing exact backend guarantees (`durable`, `atomicEffects`, `durableMarkers`, `timers`, `multiNodeLeases`, `supportsForks`, `supportsReplayDivergence`). Declare `durable` independently of `atomicEffects`: `createEvu({ engine })` uses `capabilities.durable` to decide whether to invoke `engine.execution.resume()` on startup.
2. **`events: EventStore`**:
   - Lineage-aware `createStream` / `getStream` / `append` / `read` / `findLast` (forked streams record `forkParentHeadSeq` at fork time, read ancestor events up to `forkSeq`, and allocate new events starting at `forkSeq + 1`).
   - Lineage-aware `getSnapshot` / `putSnapshot` (never reading parent snapshots with `seq > forkSeq`).
   - Namespaced CAS records (`getRecord`, `compareAndSetRecord`, `listRecords`).
3. **`execution: ExecutionDriver`**:
   - `registerHandler`, `submit`, `startRun`, `signal`, `cancel`, `resume`, `inspect`, `getRun`, `waitForRun`, `listInbox`, `wake`, and optional `cancelStream`, `withdrawInbox`, `notifyRegistryChanged`, `resolveFault`.

## Critical Implementation Invariants

Four subtle details frequently trip up new engine adapters:

1. **Non-throwing suspension**: When `ctx.gate` returns `{ decision: "park" }`, or when `ctx.waitForSignal`, `ctx.sleep`, or `ctx.waitChildren` suspends a run, do **not** reject or throw an exception into handler code. Handlers like `@evu/agent`'s turn loop use `try { ... } finally { ... }` to settle submissions and run `afterRun` teardown hooks; throwing on suspension would falsely settle active submissions as unanswered. Persist the wait state, end your worker's execution attempt, and leave the awaited step promise unsettled.
2. **Persist `headSeq` and `appendRanges` in step journal records**: On replay of a completed step, `StepOutcome` must return the original `headSeq` and `appendRanges` committed on the first execution so callers know the committed sequence range without re-reading the full stream.
3. **Default `snapshot` effect sequence**: When a `CommitEffect` of kind `"snapshot"` omits `seq`, bind it to the stream's current head sequence after applying any preceding `"append"` effect in the same commit batch.
   Declare `supportsConditionalSnapshots` when your engine can compare a `snapshot` effect's `expectedSnapshot` with the latest effective snapshot before applying the batch. Use `null` to expect absence. Reject a mismatch with `PreconditionFailedError` and leave the batch unapplied. A direct engine can apply one guarded snapshot at the current head through `tryWriteStreamSnapshot`. The outbox rejects guarded snapshots before recording the batch.
4. **Atomic or outbox-backed `CommitEffect`s**: If your external workflow platform recovers across crashes but cannot commit `EventStore` writes inside the same database transaction as its step record (for example Temporal or Cloudflare Workflows), set `capabilities.durable = true` and `capabilities.atomicEffects = false`, and use `createEffectsOutbox` from `@evu/engine` to apply idempotent effects via `(runId, stepKey, effectIdx)`.
   For recorded CAS effects, implement `OutboxStore.markCasApplied` and persist the greatest acknowledged effect index as `appliedCasThrough` on the pending step. The outbox records this progress before applying later effects, so replay can recover after a later CAS supersedes or deletes the record. Stores without this optional method can recover older pending chains when the final visible version and value match the recorded updates.
   Recorded application and reopen replay are serialized per run when adapters share the same `OutboxStore` object in one process. With separate store handles or processes, coordinate a single writer per run in your adapter.

## Mapping to External Workflow Platforms

| `@evu/engine` Primitive               | Temporal                                             | DBOS                                   | Cloudflare Workflows                      |
| ------------------------------------- | ---------------------------------------------------- | -------------------------------------- | ----------------------------------------- |
| `RunHandler`                          | Workflow function                                    | `@DBOS.workflow`                       | `WorkflowEntrypoint.run`                  |
| `ctx.step`                            | Activity (`proxyActivities`)                         | `@DBOS.step`                           | `step.do(key, fn)`                        |
| `ctx.sleep` / `ctx.sleepUntil`        | `sleep(ms)`                                          | `DBOS.sleep`                           | `step.sleep` / `step.sleepUntil`          |
| `ctx.waitForSignal`                   | `defineSignal` + `condition`                         | `DBOS.recv(topic, timeout)`            | `step.waitForEvent(key, { type })`        |
| `ctx.gate` (park)                     | Wait on approval/registry signal loop                | `DBOS.recv` loop                       | `step.waitForEvent` loop                  |
| `ctx.spawnChild` / `ctx.waitChildren` | `startChild` / `child.result()`                      | `DBOS.startWorkflow`                   | Child workflow binding + event            |
| `engine.events`                       | Postgres/SQLite `EventStore` + `createEffectsOutbox` | Shared Postgres `@evu/engine/postgres` | DO SQLite `@evu/engine/sqlite/cloudflare` |

## Verify Your Adapter with the 17-Case Conformance Suite

Every engine adapter should pass `@evu/engine/conformance` before wiring it to `@evu/agent`:

```ts
import { runEngineConformance } from "@evu/engine/conformance";

const results = await runEngineConformance({
	createHarness: async () => openMyHarness(),
});
```

Then verify full agent integration by passing `{ engine }` directly to `createEvu({ engine, models })`. For a complete standalone `EvuEngine` reference implementation written from scratch, see `packages/agent/test/custom-engine-swappability.test.ts` in the source repository, along with the [specification](spec.md) and [API reference](api.md).
