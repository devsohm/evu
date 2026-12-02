# @evu/tools Specification

`@evu/tools` provides optional coding tools for `@evu/agent` built over `@evu/env`'s portable `ExecutionEnv` contract.

## Provided Tools

- `createReadTool(options)`: Bounded file reader supporting line offset/limit, UTF-8 byte truncation (`DEFAULT_MAX_BYTES`, `DEFAULT_MAX_LINES`), continuation metadata, and image attachment detection (optionally using `@evu/images/fit`).
- `createWriteTool()`: Creates or overwrites files through canonical path resolution and per-file mutation serialization.
- `createEditTool()`: Applies single or batch fuzzy/exact text replacements with preserved BOM and line endings (`LF`/`CRLF`), returning both human-readable diffs and unified patches.
- `createBashTool(options)` and `createPowerShellTool(options)`: Bounded shell execution with cancellation, timeout, streaming output callbacks, and full-output spill files when output exceeds retention limits.
- `createCodingTools(options)` and `coreToolsExtension(options)`: Convenience factories bundling `read`, `write`, `edit`, `bash`, optional `powershell`, and optional `tool_search`.

## Concurrency and Replay Semantics

- `withFileMutationQueue(env, targetPath, fn, context)` resolves symlinks to canonical paths before serializing concurrent writes and edits to the same underlying file.
- `read` declares `reads(args)` and `write`/`edit` declare `mutates(args)` so `@evu/agent`'s tool wave planner serializes overlapping reads and writes to the same path while allowing concurrent reads and disjoint writes; `bash` and `powershell` declare `executionMode: "sequential"`.
- `read` uses `replay: "safe"`, while `write`, `edit`, `bash`, and `powershell` use `replay: "once"` because external filesystem and shell effects cannot share a database transaction with engine checkpoints.

See [API reference](api.md).
