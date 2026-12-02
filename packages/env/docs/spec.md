# @evu/env Specification

`@evu/env` defines Evu's portable filesystem and shell execution contracts plus a pure TypeScript local runtime (`NodeExecutionEnv`) and framed NDJSON JSON-RPC remote execution layer (`@evu/env/remote`, `@evu/env/server`, and the `evu-env` CLI).

## Entrypoints

- `@evu/env`: Portable contracts (`ExecutionEnv`, `FileSystem`, `Shell`, `FileInfo`, `BinaryReader`, `DirReader`, `FileWatcher`, `ShellExecResult`, `InteractiveProcess`, `InteractiveTerminal`), typed errors (`FileError`, `ExecutionError`), `Result` helpers (`ok`, `err`, `getOrThrow`, `getOrUndefined`, `toError`), incremental UTF-8 `StreamDecoder` / `rangeDecoder`, `LineScanner`, and shell output pacing windows (`createWindowedOutputHandler`, `wrapEnvWithOutputWindow`). Zero `node:*` imports.
- `@evu/env/node`: `NodeExecutionEnv` and `createLocalEnv` implementing `ExecutionEnv` over Node `fs` and `child_process`, including streaming file readers, paged directory scans, `.gitignore`-aware recursive `listFiles()`, polling/native file watches, output retention limits, and raw output spilling.
- `@evu/env/remote`: Browser-safe `RemoteExecutionEnv` client implementing `ExecutionEnv` plus `openProcess` and `openTerminal` over any `EnvTransport` (`createWebSocketTransport` or `createMemoryTransportPair`), with chunked binary transfers and automatic reconnect + watch recovery. Zero `node:*` imports.
- `@evu/env/server`: `serveEnv` RPC server, `openLocalProcess` / `openLocalTerminal` (uses a Python `pty` helper on Unix reporting `mode: "pty"` when `python3` is available, and falls back to piped stdio reporting `mode: "piped"` when Python is unavailable or on Windows), strict SSH host-key verification and remote bootstrap (`scanHostKey`, `acceptHostKey`, `forgetHostKey`, `detectPlatform`, `bootstrapRemoteEnv`, `buildStrictSshArgs`), `listenEnvWebSocket` RFC 6455 WebSocket server with optional bearer-token and origin checks, `createStreamTransport`, `createProcessTransport`, `createSshTransport`, `createDockerTransport`, and the `evu-env` CLI runner (`parseEnvCliArgs`, `runEnvCli`).
- `@evu/env/conformance`: `createEnvConformance` verifying filesystem CRUD, binary/line readers, directory pagination, `.gitignore`-aware `listFiles()`, shell execution, and cancellation against any `ExecutionEnv`.

## Contracts

- All file and shell operations accept an `@evu/core/context` `Context` for cooperative cancellation.
- `canonicalPath` requires an existing path by default. The optional third argument `{ allowMissing: true }` resolves existing symlinks and a missing suffix for destination identity; the remote layer forwards this option to the backend.
- `LineScanner` reports exact raw byte offsets and decoded line counts without buffering entire files in memory.
- Remote RPC frames preserve typed `FileError` and `ExecutionError` codes, base64 binary payloads, incremental shell output notifications, watch event notifications, and bearer token checks.
- Chunked binary writes stage data until atomic publication. Backends can implement `FileSystem.commitStagedFile` to retain destination metadata and symlink behavior. Node commits preserve existing permission bits and update the symlink referent. Backends without that operation retain the atomic `renameFile` fallback described in the [API reference](api.md#staged-file-commits-and-json-rpc-writes).

See [API reference](api.md).
