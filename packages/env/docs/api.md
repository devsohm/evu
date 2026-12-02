# @evu/env API

Public exports across package entrypoints. Linked `.d.ts` files contain exact TypeScript signatures.

## `@evu/env`

| Export                        | Kind      | Declaration                                |
| ----------------------------- | --------- | ------------------------------------------ |
| `BinaryReader`                | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `createWindowedOutputHandler` | function  | [`window.d.ts`](../dist/window.d.ts)       |
| `DirReader`                   | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `err`                         | const     | [`index.d.ts`](../dist/index.d.ts)         |
| `ExecutionEnv`                | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `ExecutionError`              | class     | [`index.d.ts`](../dist/index.d.ts)         |
| `ExecutionErrorCode`          | typealias | [`index.d.ts`](../dist/index.d.ts)         |
| `FileChange`                  | typealias | [`index.d.ts`](../dist/index.d.ts)         |
| `FileError`                   | class     | [`index.d.ts`](../dist/index.d.ts)         |
| `FileErrorCode`               | typealias | [`index.d.ts`](../dist/index.d.ts)         |
| `FileInfo`                    | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `FileKind`                    | typealias | [`index.d.ts`](../dist/index.d.ts)         |
| `FileListEntry`               | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `FileListing`                 | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `FileSystem`                  | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `FileWatcher`                 | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `getOrThrow`                  | function  | [`index.d.ts`](../dist/index.d.ts)         |
| `getOrUndefined`              | function  | [`index.d.ts`](../dist/index.d.ts)         |
| `InteractiveExit`             | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `InteractiveProcess`          | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `InteractiveProcessOptions`   | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `InteractiveTerminal`         | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `InteractiveTerminalOptions`  | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `LineScan`                    | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `LineScanner`                 | class     | [`line-scan.d.ts`](../dist/line-scan.d.ts) |
| `ListFilesOptions`            | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `ok`                          | const     | [`index.d.ts`](../dist/index.d.ts)         |
| `rangeDecoder`                | function  | [`decode.d.ts`](../dist/decode.d.ts)       |
| `Result`                      | typealias | [`index.d.ts`](../dist/index.d.ts)         |
| `Shell`                       | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `ShellExecOptions`            | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `ShellExecResult`             | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `ShellOutputInfo`             | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `ShellOutputSkip`             | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `ShellOutputWindow`           | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `ShellSpillOptions`           | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `startsWithBom`               | function  | [`decode.d.ts`](../dist/decode.d.ts)       |
| `StreamDecoder`               | class     | [`decode.d.ts`](../dist/decode.d.ts)       |
| `TextLine`                    | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `TextLineReader`              | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `toError`                     | function  | [`index.d.ts`](../dist/index.d.ts)         |
| `WatchTarget`                 | interface | [`index.d.ts`](../dist/index.d.ts)         |
| `WindowedOutputHandler`       | interface | [`window.d.ts`](../dist/window.d.ts)       |
| `wrapEnvWithOutputWindow`     | function  | [`window.d.ts`](../dist/window.d.ts)       |

## `@evu/env/node`

| Export             | Kind      | Declaration                                    |
| ------------------ | --------- | ---------------------------------------------- |
| `createLocalEnv`   | function  | [`local/node.d.ts`](../dist/local/node.d.ts)   |
| `NodeExecutionEnv` | class     | [`local/node.d.ts`](../dist/local/node.d.ts)   |
| `NodeWatchOptions` | interface | [`local/watch.d.ts`](../dist/local/watch.d.ts) |

## `@evu/env/remote`

| Export                       | Kind      | Declaration                                            |
| ---------------------------- | --------- | ------------------------------------------------------ |
| `createMemoryTransportPair`  | function  | [`remote/protocol.d.ts`](../dist/remote/protocol.d.ts) |
| `createRemoteEnv`            | function  | [`remote/client.d.ts`](../dist/remote/client.d.ts)     |
| `createWebSocketTransport`   | function  | [`remote/client.d.ts`](../dist/remote/client.d.ts)     |
| `DEFAULT_BINARY_CHUNK_BYTES` | const     | [`remote/protocol.d.ts`](../dist/remote/protocol.d.ts) |
| `EnvTransport`               | interface | [`remote/protocol.d.ts`](../dist/remote/protocol.d.ts) |
| `RemoteEnvOptions`           | interface | [`remote/client.d.ts`](../dist/remote/client.d.ts)     |
| `RemoteExecutionEnv`         | interface | [`remote/client.d.ts`](../dist/remote/client.d.ts)     |

## `@evu/env/server`

| Export                   | Kind      | Declaration                                                  |
| ------------------------ | --------- | ------------------------------------------------------------ |
| `acceptHostKey`          | function  | [`remote/ssh.d.ts`](../dist/remote/ssh.d.ts)                 |
| `bootstrapRemoteEnv`     | function  | [`remote/ssh.d.ts`](../dist/remote/ssh.d.ts)                 |
| `buildDockerCommand`     | function  | [`remote/transports.d.ts`](../dist/remote/transports.d.ts)   |
| `buildSshCommand`        | function  | [`remote/transports.d.ts`](../dist/remote/transports.d.ts)   |
| `buildStrictSshArgs`     | function  | [`remote/ssh.d.ts`](../dist/remote/ssh.d.ts)                 |
| `createDockerTransport`  | function  | [`remote/transports.d.ts`](../dist/remote/transports.d.ts)   |
| `createProcessTransport` | function  | [`remote/transports.d.ts`](../dist/remote/transports.d.ts)   |
| `createSshTransport`     | function  | [`remote/transports.d.ts`](../dist/remote/transports.d.ts)   |
| `createStreamTransport`  | function  | [`remote/transports.d.ts`](../dist/remote/transports.d.ts)   |
| `detectPlatform`         | function  | [`remote/ssh.d.ts`](../dist/remote/ssh.d.ts)                 |
| `forgetHostKey`          | function  | [`remote/ssh.d.ts`](../dist/remote/ssh.d.ts)                 |
| `HostKeyChangedError`    | class     | [`remote/ssh.d.ts`](../dist/remote/ssh.d.ts)                 |
| `HostKeyUnknownError`    | class     | [`remote/ssh.d.ts`](../dist/remote/ssh.d.ts)                 |
| `InteractiveRuntime`     | interface | [`remote/interactive.d.ts`](../dist/remote/interactive.d.ts) |
| `listenEnvWebSocket`     | function  | [`remote/transports.d.ts`](../dist/remote/transports.d.ts)   |
| `openLocalProcess`       | function  | [`remote/interactive.d.ts`](../dist/remote/interactive.d.ts) |
| `openLocalTerminal`      | function  | [`remote/interactive.d.ts`](../dist/remote/interactive.d.ts) |
| `parseEnvCliArgs`        | function  | [`remote/cli.d.ts`](../dist/remote/cli.d.ts)                 |
| `runEnvCli`              | function  | [`remote/cli.d.ts`](../dist/remote/cli.d.ts)                 |
| `scanHostKey`            | function  | [`remote/ssh.d.ts`](../dist/remote/ssh.d.ts)                 |
| `serveEnv`               | function  | [`remote/server.d.ts`](../dist/remote/server.d.ts)           |
| `SshCommandError`        | class     | [`remote/ssh.d.ts`](../dist/remote/ssh.d.ts)                 |

## `@evu/env/conformance`

| Export                  | Kind      | Declaration                                                |
| ----------------------- | --------- | ---------------------------------------------------------- |
| `createEnvConformance`  | function  | [`conformance/index.d.ts`](../dist/conformance/index.d.ts) |
| `EnvConformanceCase`    | interface | [`conformance/index.d.ts`](../dist/conformance/index.d.ts) |
| `EnvConformanceHarness` | interface | [`conformance/index.d.ts`](../dist/conformance/index.d.ts) |

## Canonical destination paths

`canonicalPath(path, context)` requires the path to exist. Call `canonicalPath(path, context, { allowMissing: true })` to resolve existing symlinks, including dangling links, and retain a missing suffix. Node resolves the nearest existing directory before appending missing path components. A symlink and its intended referent therefore share a canonical path before the referent is created. Permission failures, non-directory components, and symbolic-link loops still return errors. A required missing directory followed by `.` or `..` remains a missing-path error rather than being normalized away. This option identifies a path; it does not create it.

The remote client forwards the optional argument as `fs.canonicalPath` with `{ path, cwd?, options?: { allowMissing?: boolean } }`. Backends that implement only the original two-argument signature remain compatible and may keep returning `not_found` for missing paths.

## Staged file commits and JSON-RPC writes

`FileSystem.commitStagedFile(stagedPath, destinationPath, context)` is optional. It publishes the staged contents atomically and consumes the staged file on success. Errors before the final rename leave the destination unchanged. The backend owns destination resolution and supported file metadata.

`NodeExecutionEnv` resolves destination symlinks at commit time, including links to a missing final file. It copies the staged contents into a private temporary directory beside the resolved destination, flushes the copy, and renames it into place. The copy uses native `copyFile`, so the file contents do not pass through a whole-file JavaScript buffer. Existing destinations retain their permission bits (`mode & 0o777`). New files retain the staged file's default permissions. The commit replaces the destination inode and does not promise to preserve hard links, ownership, or ACLs. A write requires permission to replace the destination entry in its parent directory. Cancellation after the final rename cannot undo the published write.

The remote client exposes the operation through `fs.commitStagedFile` with `{ stagedPath, destinationPath, cwd? }`. A server whose backend omits `commitStagedFile` uses `renameFile` instead. This fallback keeps atomic replacement but uses the backend's rename semantics, which can replace a destination symlink or change its permissions. Adapters that need to retain those properties implement `commitStagedFile`.

Large binary `writeFile` calls use these JSON-RPC operations:

| Method                 | Parameters                                       | Result           |
| ---------------------- | ------------------------------------------------ | ---------------- |
| `fs.writeBinaryBegin`  | `{ path, cwd? }`                                 | `{ transferId }` |
| `fs.writeBinaryChunk`  | `{ transferId, bytes }`, where `bytes` is base64 | `null`           |
| `fs.writeBinaryCommit` | `{ transferId }`                                 | `null`           |
| `fs.writeBinaryAbort`  | `{ transferId }`                                 | `null`           |

Chunks remain in a staging file until commit. The server flushes that file and calls the backend's `commitStagedFile`, or its `renameFile` fallback. Abort, transfer failure, and connection teardown remove uncommitted staging files. `RemoteEnvOptions.chunkBytes` bounds each binary chunk, with a default of 256 KiB. The commit path does not assemble the uploaded contents in JavaScript memory.
