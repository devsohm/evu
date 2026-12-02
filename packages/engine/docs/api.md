# @evu/engine API

Public exports across package entrypoints. Linked `.d.ts` files contain exact TypeScript signatures.

## `@evu/engine`

| Export                          | Kind      | Declaration                                                      |
| ------------------------------- | --------- | ---------------------------------------------------------------- |
| `acknowledgeCachedScope`        | function  | [`context-capabilities.d.ts`](../dist/context-capabilities.d.ts) |
| `AdmitResult`                   | typealias | [`types.d.ts`](../dist/types.d.ts)                               |
| `allWithContext`                | function  | [`context-capabilities.d.ts`](../dist/context-capabilities.d.ts) |
| `AnyRunHandler`                 | interface | [`types.d.ts`](../dist/types.d.ts)                               |
| `EvuEngine`                     | interface | [`types.d.ts`](../dist/types.d.ts)                               |
| `asInboxId`                     | function  | [`types.d.ts`](../dist/types.d.ts)                               |
| `asRequestId`                   | function  | [`types.d.ts`](../dist/types.d.ts)                               |
| `asRunId`                       | function  | [`types.d.ts`](../dist/types.d.ts)                               |
| `asStepKey`                     | function  | [`types.d.ts`](../dist/types.d.ts)                               |
| `asStreamId`                    | function  | [`types.d.ts`](../dist/types.d.ts)                               |
| `composeMiddleware`             | function  | [`middleware.d.ts`](../dist/middleware.d.ts)                     |
| `createBroadcastStreamSink`     | function  | [`stream-sink.d.ts`](../dist/stream-sink.d.ts)                   |
| `createCheckpointingStreamSink` | function  | [`stream-sink.d.ts`](../dist/stream-sink.d.ts)                   |
| `createDirectEngine`            | function  | [`direct-engine.d.ts`](../dist/direct-engine.d.ts)               |
| `createEffectsOutbox`           | function  | [`outbox.d.ts`](../dist/outbox.d.ts)                             |
| `createEngine`                  | function  | [`create-engine.d.ts`](../dist/create-engine.d.ts)               |
| `createEngineTelemetryMetrics`  | function  | [`telemetry.d.ts`](../dist/telemetry.d.ts)                       |
| `createMemoryOutboxStore`       | function  | [`outbox.d.ts`](../dist/outbox.d.ts)                             |
| `createMemoryStreamSink`        | function  | [`stream-sink.d.ts`](../dist/stream-sink.d.ts)                   |
| `createNoopStreamSink`          | function  | [`stream-sink.d.ts`](../dist/stream-sink.d.ts)                   |
| `defineSignal`                  | function  | [`signals.d.ts`](../dist/signals.d.ts)                           |
| `defineStateMachine`            | function  | [`state-machine.d.ts`](../dist/state-machine.d.ts)               |
| `directEngine`                  | function  | [`index.d.ts`](../dist/index.d.ts)                               |
| `ENGINE_TELEMETRY_SCHEMA`       | const     | [`telemetry.d.ts`](../dist/telemetry.d.ts)                       |
| `EngineCapabilities`            | interface | [`types.d.ts`](../dist/types.d.ts)                               |
| `EventStore`                    | interface | [`types.d.ts`](../dist/types.d.ts)                               |
| `ExecutionDriver`               | interface | [`types.d.ts`](../dist/types.d.ts)                               |
| `getRunGraph`                   | function  | [`state-machine.d.ts`](../dist/state-machine.d.ts)               |
| `JournalBackend`                | interface | [`types.d.ts`](../dist/types.d.ts)                               |
| `JournalEngineImpl`             | class     | [`create-engine.d.ts`](../dist/create-engine.d.ts)               |
| `memoryBackend`                 | function  | [`index.d.ts`](../dist/index.d.ts)                               |
| `memoryEngine`                  | function  | [`index.d.ts`](../dist/index.d.ts)                               |
| `MemoryJournalBackend`          | class     | [`stores/memory.d.ts`](../dist/stores/memory.d.ts)               |
| `memoryStore`                   | function  | [`index.d.ts`](../dist/index.d.ts)                               |
| `PostgresClient`                | interface | [`stores/postgres/ddl.d.ts`](../dist/stores/postgres/ddl.d.ts)   |
| `PostgresExecutor`              | interface | [`stores/postgres/ddl.d.ts`](../dist/stores/postgres/ddl.d.ts)   |
| `PostgresPool`                  | interface | [`stores/postgres/ddl.d.ts`](../dist/stores/postgres/ddl.d.ts)   |
| `PostgresQueryResult`           | interface | [`stores/postgres/ddl.d.ts`](../dist/stores/postgres/ddl.d.ts)   |
| `recordSpanEvent`               | function  | [`telemetry.d.ts`](../dist/telemetry.d.ts)                       |
| `RunHandler`                    | interface | [`types.d.ts`](../dist/types.d.ts)                               |
| `StepContext`                   | interface | [`types.d.ts`](../dist/types.d.ts)                               |
| `StreamSink`                    | interface | [`types.d.ts`](../dist/types.d.ts)                               |
| `TransactionalJournalBackend`   | interface | [`create-engine.d.ts`](../dist/create-engine.d.ts)               |
| `waitForAnySignal`              | function  | [`signals.d.ts`](../dist/signals.d.ts)                           |
| `watchRunGraph`                 | function  | [`state-machine.d.ts`](../dist/state-machine.d.ts)               |

## `@evu/engine/docs`

| Export                   | Kind      | Declaration                      |
| ------------------------ | --------- | -------------------------------- |
| `applyJsonPatch`         | function  | [`docs.d.ts`](../dist/docs.d.ts) |
| `createDocStore`         | function  | [`docs.d.ts`](../dist/docs.d.ts) |
| `defineDoc`              | function  | [`docs.d.ts`](../dist/docs.d.ts) |
| `defineDocFamily`        | function  | [`docs.d.ts`](../dist/docs.d.ts) |
| `diffJsonPatch`          | function  | [`docs.d.ts`](../dist/docs.d.ts) |
| `DOC_RETIRE_EVENT`       | const     | [`docs.d.ts`](../dist/docs.d.ts) |
| `DocCheckpointInfo`      | interface | [`docs.d.ts`](../dist/docs.d.ts) |
| `DocCheckpointPredicate` | typealias | [`docs.d.ts`](../dist/docs.d.ts) |
| `DocForkMode`            | typealias | [`docs.d.ts`](../dist/docs.d.ts) |
| `sessionDocStreamId`     | function  | [`docs.d.ts`](../dist/docs.d.ts) |
| `taskDocStreamId`        | function  | [`docs.d.ts`](../dist/docs.d.ts) |

## Storage backend subpaths

| Subpath                         | Main exports                                                                                                                                                                        | Declaration                                                              |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `@evu/engine/sqlite`            | `SqliteDatabase`, `SqliteExecutor`, `SqliteJournalBackend`, `sqliteBackend`, `sqliteStore`, migrations                                                                              | [`stores/sqlite/index.d.ts`](../dist/stores/sqlite/index.d.ts)           |
| `@evu/engine/sqlite/node`       | `NodeSqliteDatabase`, `openNodeSqliteDatabase`, `openNodeSqliteJournalBackend`, `openNodeSqliteStore`                                                                               | [`stores/sqlite/node.d.ts`](../dist/stores/sqlite/node.d.ts)             |
| `@evu/engine/sqlite/cloudflare` | `DurableObjectSqliteDatabase`, `openDurableObjectSqliteJournalBackend`, `openDurableObjectSqliteStore`                                                                              | [`stores/sqlite/cloudflare.d.ts`](../dist/stores/sqlite/cloudflare.d.ts) |
| `@evu/engine/postgres`          | `PostgresJournalBackend`, `postgresBackend`, `postgresStore`                                                                                                                        | [`stores/postgres/store.d.ts`](../dist/stores/postgres/store.d.ts)       |
| `@evu/engine/jsonl`             | `JsonlJournalBackend`, `JsonlJournalReader`, `openJsonlReader`, `jsonlBackend`, `jsonlStore`, `JsonlJournalLockedError`, `JsonlJournalReadOnlyError`, `JsonlJournalCorruptionError` | [`stores/jsonl/index.d.ts`](../dist/stores/jsonl/index.d.ts)             |
| `@evu/engine/jsonl/node`        | `openNodeJsonlJournalBackend`, `openNodeJsonlReader`, `openNodeJsonlStore`, `JsonlJournalLockedError`                                                                               | [`stores/jsonl/node.d.ts`](../dist/stores/jsonl/node.d.ts)               |
| `@evu/engine/indexeddb`         | `IndexedDbJournalBackend`, `IndexedDbJournalLockedError`, `IndexedDbJournalReadOnlyError`, `IndexedDbLockManager`, `indexedDbBackend`, `indexedDbStore`                             | [`stores/indexeddb.d.ts`](../dist/stores/indexeddb.d.ts)                 |
| `@evu/engine/conformance`       | `runEngineConformance`, `createEngineConformance`, `ConformanceHarness`, `ENGINE_BENCHMARK_SCALES`, `seedEngineBenchmark`, `runEngineBenchmark`                                     | [`conformance/index.d.ts`](../dist/conformance/index.d.ts)               |
