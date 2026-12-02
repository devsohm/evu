# @evu/env

Portable filesystem and shell execution contracts, error helpers, UTF-8 stream decoders, line scanning, output pacing windows, local `NodeExecutionEnv` with `.gitignore`-aware `listFiles()`, pure TypeScript remote execution RPC (`./remote`, `./server`, `evu-env` CLI over stdio/SSH/Docker/WebSocket with chunked transfers, reconnects, interactive processes, Unix Python `pty` terminals with automatic piped stdio fallback, and SSH host-key verification), and the `@evu/env/conformance` test suite. Zero native binary dependencies.

## Documentation

- [Specification](docs/spec.md)
- [API reference](docs/api.md)

## Exports

- `@evu/env`: `ExecutionEnv`, `FileSystem`, `Shell`, `FileError`, `ExecutionError`, `Result`, `ok`, `err`, `getOrThrow`, `getOrUndefined`, `toError`, `StreamDecoder`, `rangeDecoder`, `startsWithBom`, `LineScanner`, `createWindowedOutputHandler`, `wrapEnvWithOutputWindow`, interactive process/terminal interfaces.
- `@evu/env/node`: `NodeExecutionEnv`, `createLocalEnv`, `NodeWatchOptions`.
- `@evu/env/remote`: `createRemoteEnv`, `RemoteExecutionEnv`, `RemoteEnvOptions`, `EnvTransport`, `EnvRpcMessage`, `createWebSocketTransport`, `createMemoryTransportPair`, `DEFAULT_BINARY_CHUNK_BYTES`.
- `@evu/env/server`: `serveEnv`, `openLocalProcess`, `openLocalTerminal`, `scanHostKey`, `acceptHostKey`, `forgetHostKey`, `detectPlatform`, `bootstrapRemoteEnv`, `buildStrictSshArgs`, `createStreamTransport`, `createProcessTransport`, `createSshTransport`, `createDockerTransport`, `listenEnvWebSocket`, `parseEnvCliArgs`, `runEnvCli`.
- `@evu/env/conformance`: `createEnvConformance`, `EnvConformanceCase`, `EnvConformanceHarness`.
- CLI binary: `evu-env` (`--stdio`, `--listen`, `--cwd`, `--host`, `--port`, `--token`).
