# @evu/tools API

Public exports across package entrypoints. Linked `.d.ts` files contain exact TypeScript signatures.

## `@evu/tools`

| Export                          | Kind      | Declaration                                                    |
| ------------------------------- | --------- | -------------------------------------------------------------- |
| `applyEditsToNormalizedContent` | function  | [`edit-diff.d.ts`](../dist/edit-diff.d.ts)                     |
| `BashExecution`                 | interface | [`bash.d.ts`](../dist/bash.d.ts)                               |
| `BashPrepare`                   | typealias | [`bash.d.ts`](../dist/bash.d.ts)                               |
| `BashToolInput`                 | typealias | [`bash.d.ts`](../dist/bash.d.ts)                               |
| `BashToolOptions`               | interface | [`bash.d.ts`](../dist/bash.d.ts)                               |
| `coreToolsExtension`            | function  | [`index.d.ts`](../dist/index.d.ts)                             |
| `CoreToolsOptions`              | interface | [`index.d.ts`](../dist/index.d.ts)                             |
| `createBashTool`                | function  | [`bash.d.ts`](../dist/bash.d.ts)                               |
| `createCodingTools`             | function  | [`index.d.ts`](../dist/index.d.ts)                             |
| `createEditTool`                | function  | [`edit.d.ts`](../dist/edit.d.ts)                               |
| `createPowerShellTool`          | function  | [`bash.d.ts`](../dist/bash.d.ts)                               |
| `createReadTool`                | function  | [`read.d.ts`](../dist/read.d.ts)                               |
| `createWriteTool`               | function  | [`write.d.ts`](../dist/write.d.ts)                             |
| `DEFAULT_MAX_BYTES`             | const     | [`truncate.d.ts`](../dist/truncate.d.ts)                       |
| `DEFAULT_MAX_LINES`             | const     | [`truncate.d.ts`](../dist/truncate.d.ts)                       |
| `detectLineEnding`              | function  | [`edit-diff.d.ts`](../dist/edit-diff.d.ts)                     |
| `Edit`                          | interface | [`edit-diff.d.ts`](../dist/edit-diff.d.ts)                     |
| `EditToolDetails`               | interface | [`edit.d.ts`](../dist/edit.d.ts)                               |
| `EditToolInput`                 | typealias | [`edit.d.ts`](../dist/edit.d.ts)                               |
| `formatSize`                    | function  | [`truncate.d.ts`](../dist/truncate.d.ts)                       |
| `fuzzyFindText`                 | function  | [`edit-diff.d.ts`](../dist/edit-diff.d.ts)                     |
| `generateDiffString`            | function  | [`edit-diff.d.ts`](../dist/edit-diff.d.ts)                     |
| `generateUnifiedPatch`          | function  | [`edit-diff.d.ts`](../dist/edit-diff.d.ts)                     |
| `normalizeForFuzzyMatch`        | function  | [`edit-diff.d.ts`](../dist/edit-diff.d.ts)                     |
| `normalizeToLF`                 | const     | [`edit-diff.d.ts`](../dist/edit-diff.d.ts)                     |
| `PowerShellToolInput`           | typealias | [`bash.d.ts`](../dist/bash.d.ts)                               |
| `PowerShellToolOptions`         | interface | [`bash.d.ts`](../dist/bash.d.ts)                               |
| `ReadToolDetails`               | interface | [`read.d.ts`](../dist/read.d.ts)                               |
| `ReadToolInput`                 | typealias | [`read.d.ts`](../dist/read.d.ts)                               |
| `ReadToolOptions`               | interface | [`read.d.ts`](../dist/read.d.ts)                               |
| `resolveReadToolPath`           | function  | [`path-utils.d.ts`](../dist/path-utils.d.ts)                   |
| `resolveToolPath`               | function  | [`path-utils.d.ts`](../dist/path-utils.d.ts)                   |
| `restoreLineEndings`            | const     | [`edit-diff.d.ts`](../dist/edit-diff.d.ts)                     |
| `ShellStructuredOutput`         | typealias | [`bash.d.ts`](../dist/bash.d.ts)                               |
| `stripBom`                      | function  | [`edit-diff.d.ts`](../dist/edit-diff.d.ts)                     |
| `truncateHead`                  | function  | [`truncate.d.ts`](../dist/truncate.d.ts)                       |
| `truncateHeadOf`                | function  | [`truncate.d.ts`](../dist/truncate.d.ts)                       |
| `TruncationOptions`             | interface | [`truncate.d.ts`](../dist/truncate.d.ts)                       |
| `TruncationResult`              | interface | [`truncate.d.ts`](../dist/truncate.d.ts)                       |
| `withFileMutationQueue`         | function  | [`file-mutation-queue.d.ts`](../dist/file-mutation-queue.d.ts) |
| `WriteToolInput`                | typealias | [`write.d.ts`](../dist/write.d.ts)                             |
