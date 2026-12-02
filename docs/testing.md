# Test the toolkit

Evu's tests use owned source, local fixtures, and disposable processes. They run without model-provider credentials. The [behavior map](test-coverage.json) links package behavior to its tests. A passing test establishes its assertions, not all possible behavior.

## Run the complete local check

Use npm with Node.js 22.19 or later in the 22.x series, 24.x, or 26 and later. CI pins Node.js 22.19.0, 24.20.0, and 26.10.0.

Install workspace and local Workers test dependencies:

```sh
npm ci
npm ci --prefix test/workers --ignore-scripts
VITEST_MAX_WORKERS=2 npm run verify
```

`verify` checks formatting, builds, TypeScript types, package boundaries, replay determinism, tooling, source coverage capture (`test:coverage` and `coverage:capture`), local Cloudflare `workerd` execution, offline runnable examples, and installed package archives. It stops on a failed stage. Run `npm run test:coverage:full` to enforce 100% adjusted coverage across all 9 workspace packages.

Set `VITEST_MAX_WORKERS=2` to limit parallel workers. If the operating system temporary directory has space or path-length limits, set `TMPDIR` to a short writable path.

## Run one package or check

Run these commands from the workspace root:

```sh
npm test -- packages/engine/test
npm test -- packages/env/test
npm test -- packages/agent/test
npm run check
npm run test:tooling
npm run test:coverage
npm run test:coverage:full
npm run coverage:gaps -- packages/agent/src 50
npm run test:workers
npm run test:examples
```

`npm run check` runs TypeScript typechecking and `scripts/check-packages.mjs`. The boundary check verifies workspace dependency edges, matching package versions, undeclared package directories, portable `node:*` import isolation in `@evu/engine` and `@evu/agent`, optional-dependency isolation in `@evu/agent`, and structural replay determinism (forbidding `Promise.race` and `Promise.any` inside `packages/agent/src/`).

Builds remove stale `dist` directories before compiling. Installed-package verification packs all 9 tarballs, installs them into a clean consumer directory, checks exports, compiled declarations (`tsc --strict --skipLibCheck false`), markdown links, `evu-env` remote RPC tools, Code Mode worker bundling, images, `@evu/engine`, and `@evu/agent`, verifies a minimal 6-package consumer and clean browser bundle, then uninstalls them cleanly.

## Read the package checks

| Package          | Main behavior under test                                                                                                                                                                                                            |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@evu/telemetry` | Span lifetimes, typed schemas, metrics, propagation, in-memory recording, and adapter conformance                                                                                                                                   |
| `@evu/core`      | Cancellation contexts, strict JSON validation/copying, and bounded output utilities                                                                                                                                                 |
| `@evu/env`       | Portable filesystem/shell contracts, UTF-8 decoding, line scanning, file watches, output spilling, `NodeExecutionEnv`, `.gitignore` `listFiles`, pure-TS remote RPC, and conformance                                                |
| `@evu/engine`    | 17-case `EvuEngine` conformance across Memory, SQLite (Node & Cloudflare DO), PostgreSQL, JSONL, and IndexedDB, SIGKILL recovery, delta docs, FSM tasks, checkpointing sink, and JSONL reader                                       |
| `@evu/ai`        | Provider request encoding, streaming responses, tool arguments, retries, typed catalogs, authentication, and transport boundaries                                                                                                   |
| `@evu/images`    | Header validation, EXIF orientation, dimension/byte fitting, Photon WASM, and Node worker-thread lifecycle                                                                                                                          |
| `@evu/codemode`  | QuickJS execution, tool calls, limits, cancellation, deterministic delivery, source declarations, and portable executors                                                                                                            |
| `@evu/agent`     | Deterministic turn loop, parallel and sequential tool waves, path barriers, tool replay policies, hooks, submissions, compaction, forks, UI views, subagents, tool search, workflow helpers, Code Mode, presets, and custom engines |
| `@evu/tools`     | Bounded `read`, `write`, `edit` diffs, canonical mutation serialization, `bash`, and `powershell`                                                                                                                                   |

## Interpret coverage

Reports are written to `coverage/index.html`, `coverage/coverage-summary.json`, and `coverage/coverage-final.json`. `vitest.config.ts` enforces global raw floors (`90%` lines, `78%` branches, `88%` functions, `87%` statements) plus strict `100%` thresholds on `codemode`, `engine`, `agent`, `images`, `tools`, `telemetry`, and selected `@evu/ai` modules, while `npm run test:coverage:full` enforces strict 100% adjusted coverage across all 9 workspace packages.

`test:coverage:full` requires 100% across all four metrics (lines, branches, functions, statements) for every workspace package after applying only the [reviewed counter exceptions](coverage-exceptions.md). Exceptions bind their source and dependencies by SHA-256 hash. Any changed source, executed excluded counter, missing counter, or ambiguous location invalidates the proof. Raw coverage files are never rewritten.

TypeScript percentages measure runtime TypeScript only. Type-only declarations, WebAssembly, and JavaScript evaluated inside QuickJS have separate checks.

## Check platform behavior

The local Workers suite (`npm run test:workers`) runs compiled packages inside Cloudflare `workerd`, testing Durable Object SQLite transactions, `@evu/engine` + `@evu/engine/docs`, `@evu/agent`, `@evu/images/cloudflare`, and inline and remote Code Mode. Live model providers and live SSH/Docker hosts require separate opt-in runs.
