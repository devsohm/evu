# @evu/engine

Pluggable durable execution engine contracts (`EvuEngine`, `ExecutionDriver`, `EventStore`, `StepContext`, `RunHandler`), built-in zero-server `createEngine(backend)` across 6 storage backends (Memory, Node SQLite, Cloudflare DO SQLite, PostgreSQL, JSONL with compaction and concurrent read-only viewer, IndexedDB), versioned delta documents (`@evu/engine/docs`), explicit FSM tasks (`defineStateMachine` + `getRunGraph`), live + crash-checkpointing `StreamSink`, middleware, direct mode, effects outbox, and the 17-case conformance suite (`@evu/engine/conformance`).

PostgreSQL prefixes can contain up to 45 ASCII letters, digits, or underscores and must start with a letter or underscore. PostgreSQL folds these names to lowercase.

## Documentation

- [Specification](docs/spec.md)
- [API reference](docs/api.md)
- [Build your own EvuEngine adapter](docs/custom-engine-guide.md)

## Subpath exports

- `@evu/engine`: `EvuEngine`, `createEngine`, `createDirectEngine`, `directEngine`, `memoryEngine`, `memoryStore`, `memoryBackend`, `MemoryJournalBackend`, `defineSignal`, `waitForAnySignal`, `defineStateMachine`, `getRunGraph`, `watchRunGraph`, `ENGINE_TELEMETRY_SCHEMA`, `createEngineTelemetryMetrics`, `recordSpanEvent`, `createCheckpointingStreamSink`, `createBroadcastStreamSink`, `createMemoryStreamSink`, `createNoopStreamSink`, `composeMiddleware`, `createEffectsOutbox`, and typed identifiers.
- `@evu/engine/docs`: `defineDoc`, `defineDocFamily`, `createDocStore` (`get`, `update`, `mutate`, `retire`, `commitDocs`, `snapshotAsOf`, `watchDoc`), `sessionDocStreamId`, `taskDocStreamId`, `DOC_CHECKPOINT_EVENT`, `DOC_PATCH_EVENT`, `DOC_RETIRE_EVENT`, `diffJsonPatch`, `applyJsonPatch`.
- `@evu/engine/sqlite`: `SqliteDatabase`, `SqliteExecutor`, `SqliteJournalBackend`, `sqliteBackend`, `sqliteStore`, migrations, and schema validation.
- `@evu/engine/sqlite/node`: `NodeSqliteDatabase`, `openNodeSqliteDatabase`, `openNodeSqliteJournalBackend`, `openNodeSqliteStore`.
- `@evu/engine/sqlite/cloudflare`: `DurableObjectSqliteDatabase`, `openDurableObjectSqliteJournalBackend`, `openDurableObjectSqliteStore`.
- `@evu/engine/postgres`: `PostgresJournalBackend`, `postgresBackend`, `postgresStore`.
- `@evu/engine/jsonl`: `JsonlJournalBackend` (single-writer lock + `compact()`), `JsonlJournalReader`, `openJsonlReader`, `jsonlBackend`, `jsonlStore`, `JsonlJournalCorruptionError`, `JsonlJournalLockedError`, `JsonlJournalReadOnlyError`.
- `@evu/engine/jsonl/node`: `openNodeJsonlJournalBackend` (requires Node `>=22.19.0` for built-in `node:sqlite`; enforces in-process + OS-kernel `.writer.lock.db` and PID/token-verified `.writer.lock` on local filesystems; upgrade all writers sharing a directory together), `openNodeJsonlReader`, `openNodeJsonlStore`, `JsonlJournalLockedError`.
- `@evu/engine/indexeddb`: `IndexedDbJournalBackend` (one writable tab/handle per database via Web Locks + in-process guard), `IndexedDbJournalLockedError`, `IndexedDbJournalReadOnlyError`, `IndexedDbLockManager`, `indexedDbBackend`, `indexedDbStore`.
- `@evu/engine/conformance`: `runEngineConformance`, `createEngineConformance`, `ENGINE_BENCHMARK_SCALES`, `seedEngineBenchmark`, `runEngineBenchmark`.
