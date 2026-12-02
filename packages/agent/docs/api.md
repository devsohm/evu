# @evu/agent API

Public exports across package entrypoints. Linked `.d.ts` files contain exact TypeScript signatures.

## `@evu/agent`

| Export                           | Kind      | Declaration                                                        |
| -------------------------------- | --------- | ------------------------------------------------------------------ |
| `abortSubmissionById`            | function  | [`turn/submissions.d.ts`](../dist/turn/submissions.d.ts)           |
| `addUsageTotals`                 | function  | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `admitSubmissionInTransaction`   | function  | [`turn/submissions.d.ts`](../dist/turn/submissions.d.ts)           |
| `AGENT_SNAPSHOT_KIND`            | const     | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `AGENT_TELEMETRY_SCHEMA`         | const     | [`telemetry.d.ts`](../dist/telemetry.d.ts)                         |
| `AGENT_TURN_HANDLER`             | const     | [`turn/submissions.d.ts`](../dist/turn/submissions.d.ts)           |
| `AgentConfig`                    | interface | [`types.d.ts`](../dist/types.d.ts)                                 |
| `AgentConfigPatch`               | type      | [`types.d.ts`](../dist/types.d.ts)                                 |
| `AgentTurnDeps`                  | interface | [`turn/run-turn.d.ts`](../dist/turn/run-turn.d.ts)                 |
| `AgentTurnInput`                 | interface | [`turn/run-turn.d.ts`](../dist/turn/run-turn.d.ts)                 |
| `AnyRunHandler`                  | interface | [`index.d.ts`](../dist/index.d.ts)                                 |
| `EvuInstance`                    | interface | [`types.d.ts`](../dist/types.d.ts)                                 |
| `EvuOptions`                     | interface | [`types.d.ts`](../dist/types.d.ts)                                 |
| `EvuReadOnlyError`               | class     | [`turn/submissions.d.ts`](../dist/turn/submissions.d.ts)           |
| `EvuReport`                      | interface | [`types.d.ts`](../dist/types.d.ts)                                 |
| `EvuReportType`                  | type      | [`types.d.ts`](../dist/types.d.ts)                                 |
| `AssistantEntry`                 | const     | [`history/entries.d.ts`](../dist/history/entries.d.ts)             |
| `BrowserAgentOptions`            | interface | [`presets.d.ts`](../dist/presets.d.ts)                             |
| `buildContextView`               | function  | [`turn/context.d.ts`](../dist/turn/context.d.ts)                   |
| `buildConversationView`          | function  | [`history/views.d.ts`](../dist/history/views.d.ts)                 |
| `buildPlacementEffects`          | function  | [`turn/submissions.d.ts`](../dist/turn/submissions.d.ts)           |
| `claimSubmissionForPlacement`    | function  | [`turn/submissions.d.ts`](../dist/turn/submissions.d.ts)           |
| `clearContextCache`              | function  | [`turn/context.d.ts`](../dist/turn/context.d.ts)                   |
| `CODEMODE_STORE_SNAPSHOT_KIND`   | const     | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `CodingAgentOptions`             | interface | [`presets.d.ts`](../dist/presets.d.ts)                             |
| `CommittedEventBus`              | class     | [`history/views.d.ts`](../dist/history/views.d.ts)                 |
| `COMPACTION_HANDLER`             | const     | [`turn/compaction.d.ts`](../dist/turn/compaction.d.ts)             |
| `COMPACTION_STATE_NAMESPACE`     | const     | [`turn/compaction.d.ts`](../dist/turn/compaction.d.ts)             |
| `COMPACTION_USAGE_SNAPSHOT_KIND` | const     | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `CompactionEntry`                | const     | [`history/entries.d.ts`](../dist/history/entries.d.ts)             |
| `configureContextCache`          | function  | [`turn/context.d.ts`](../dist/turn/context.d.ts)                   |
| `ConversationTranscript`         | class     | [`history/views.d.ts`](../dist/history/views.d.ts)                 |
| `createAgentTelemetryMetrics`    | function  | [`telemetry.d.ts`](../dist/telemetry.d.ts)                         |
| `createAgentTurnHandler`         | function  | [`turn/run-turn.d.ts`](../dist/turn/run-turn.d.ts)                 |
| `createEvu`                      | function  | [`create-evu.d.ts`](../dist/create-evu.d.ts)                       |
| `createBrowserAgent`             | function  | [`presets.d.ts`](../dist/presets.d.ts)                             |
| `createCodingAgent`              | function  | [`presets.d.ts`](../dist/presets.d.ts)                             |
| `createCompactionHandler`        | function  | [`turn/compaction.d.ts`](../dist/turn/compaction.d.ts)             |
| `createNestedToolHandler`        | function  | [`turn/tool-runner.d.ts`](../dist/turn/tool-runner.d.ts)           |
| `createRegistry`                 | function  | [`extensions/registry.d.ts`](../dist/extensions/registry.d.ts)     |
| `createServerAgent`              | function  | [`presets.d.ts`](../dist/presets.d.ts)                             |
| `createWorkflowApp`              | function  | [`integrations/workflow.d.ts`](../dist/integrations/workflow.d.ts) |
| `DEFAULT_RUNTIME_IDENTITY`       | const     | [`create-evu.d.ts`](../dist/create-evu.d.ts)                       |
| `defineEntry`                    | function  | [`history/entries.d.ts`](../dist/history/entries.d.ts)             |
| `defineExtension`                | function  | [`extensions/registry.d.ts`](../dist/extensions/registry.d.ts)     |
| `defineTool`                     | function  | [`extensions/registry.d.ts`](../dist/extensions/registry.d.ts)     |
| `defineWorkflow`                 | function  | [`integrations/workflow.d.ts`](../dist/integrations/workflow.d.ts) |
| `Extension`                      | interface | [`types.d.ts`](../dist/types.d.ts)                                 |
| `ExtensionRegistry`              | class     | [`extensions/registry.d.ts`](../dist/extensions/registry.d.ts)     |
| `fitImagesExtension`             | function  | [`extensions/builtin.d.ts`](../dist/extensions/builtin.d.ts)       |
| `getSubmissionHandle`            | function  | [`turn/submissions.d.ts`](../dist/turn/submissions.d.ts)           |
| `hook`                           | function  | [`extensions/registry.d.ts`](../dist/extensions/registry.d.ts)     |
| `LIVE_PARTIAL_SNAPSHOT_KIND`     | const     | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `NESTED_TOOL_HANDLER`            | const     | [`turn/tool-runner.d.ts`](../dist/turn/tool-runner.d.ts)           |
| `planSystemEntries`              | function  | [`turn/prompt.d.ts`](../dist/turn/prompt.d.ts)                     |
| `PostgresClient`                 | interface | [`index.d.ts`](../dist/index.d.ts)                                 |
| `PostgresExecutor`               | interface | [`index.d.ts`](../dist/index.d.ts)                                 |
| `PostgresPool`                   | interface | [`index.d.ts`](../dist/index.d.ts)                                 |
| `PostgresQueryResult`            | interface | [`index.d.ts`](../dist/index.d.ts)                                 |
| `QueueMode`                      | type      | [`types.d.ts`](../dist/types.d.ts)                                 |
| `rankDocuments`                  | function  | [`history/search.d.ts`](../dist/history/search.d.ts)               |
| `readAgentConfig`                | function  | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `readAllUsageTotals`             | function  | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `readCompactionUsageTotals`      | function  | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `readForegroundUsageTotals`      | function  | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `readLivePartial`                | function  | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `readLiveProgress`               | function  | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `readModelContext`               | function  | [`turn/context.d.ts`](../dist/turn/context.d.ts)                   |
| `readSubmissionRecord`           | function  | [`turn/submissions.d.ts`](../dist/turn/submissions.d.ts)           |
| `readUsageTotals`                | function  | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `recordAgentSpanEvent`           | function  | [`telemetry.d.ts`](../dist/telemetry.d.ts)                         |
| `renderSections`                 | function  | [`turn/prompt.d.ts`](../dist/turn/prompt.d.ts)                     |
| `ResetEntry`                     | const     | [`history/entries.d.ts`](../dist/history/entries.d.ts)             |
| `section`                        | function  | [`extensions/registry.d.ts`](../dist/extensions/registry.d.ts)     |
| `selectCompactionCut`            | function  | [`turn/compaction.d.ts`](../dist/turn/compaction.d.ts)             |
| `ServerAgentOptions`             | interface | [`presets.d.ts`](../dist/presets.d.ts)                             |
| `subagentExtension`              | function  | [`extensions/builtin.d.ts`](../dist/extensions/builtin.d.ts)       |
| `submitToStream`                 | function  | [`turn/submissions.d.ts`](../dist/turn/submissions.d.ts)           |
| `subscribeToConversation`        | function  | [`history/views.d.ts`](../dist/history/views.d.ts)                 |
| `sumUsageTotals`                 | function  | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |
| `SystemEntry`                    | const     | [`history/entries.d.ts`](../dist/history/entries.d.ts)             |
| `toolNamespace`                  | function  | [`extensions/registry.d.ts`](../dist/extensions/registry.d.ts)     |
| `ToolResultEntry`                | const     | [`history/entries.d.ts`](../dist/history/entries.d.ts)             |
| `toolSearchExtension`            | function  | [`extensions/builtin.d.ts`](../dist/extensions/builtin.d.ts)       |
| `UserEntry`                      | const     | [`history/entries.d.ts`](../dist/history/entries.d.ts)             |
| `wrapSection`                    | function  | [`extensions/registry.d.ts`](../dist/extensions/registry.d.ts)     |
| `wrapTool`                       | function  | [`extensions/registry.d.ts`](../dist/extensions/registry.d.ts)     |
| `writeAgentConfig`               | function  | [`history/snapshots.d.ts`](../dist/history/snapshots.d.ts)         |

See [`index.d.ts`](../dist/index.d.ts) for the complete export list.

## `@evu/agent/codemode`

| Export                           | Kind      | Declaration                                                        |
| -------------------------------- | --------- | ------------------------------------------------------------------ |
| `CODEMODE_TOOL_NAME`             | const     | [`integrations/codemode.d.ts`](../dist/integrations/codemode.d.ts) |
| `CodemodeCustomGlobal`           | interface | [`integrations/codemode.d.ts`](../dist/integrations/codemode.d.ts) |
| `CodemodeExtensionOptions`       | interface | [`integrations/codemode.d.ts`](../dist/integrations/codemode.d.ts) |
| `createCodemodeExtension`        | function  | [`integrations/codemode.d.ts`](../dist/integrations/codemode.d.ts) |
| `createCodemodeTool`             | function  | [`integrations/codemode.d.ts`](../dist/integrations/codemode.d.ts) |
| `DEFAULT_CODEMODE_INLINE_BUDGET` | const     | [`integrations/codemode.d.ts`](../dist/integrations/codemode.d.ts) |
| `DEFAULT_MAX_CONCURRENT_MODELS`  | const     | [`integrations/codemode.d.ts`](../dist/integrations/codemode.d.ts) |
| `DEFAULT_MAX_OUTPUT_TOKENS`      | const     | [`integrations/codemode.d.ts`](../dist/integrations/codemode.d.ts) |
| `namespacesOf`                   | function  | [`integrations/codemode.d.ts`](../dist/integrations/codemode.d.ts) |

## `@evu/agent/workflow`

| Export                    | Kind      | Declaration                                                        |
| ------------------------- | --------- | ------------------------------------------------------------------ |
| `createWorkflowApp`       | function  | [`integrations/workflow.d.ts`](../dist/integrations/workflow.d.ts) |
| `defineWorkflow`          | function  | [`integrations/workflow.d.ts`](../dist/integrations/workflow.d.ts) |
| `WorkflowApp`             | interface | [`integrations/workflow.d.ts`](../dist/integrations/workflow.d.ts) |
| `WorkflowAppOptions`      | interface | [`integrations/workflow.d.ts`](../dist/integrations/workflow.d.ts) |
| `WorkflowDefinition`      | interface | [`integrations/workflow.d.ts`](../dist/integrations/workflow.d.ts) |
| `WorkflowHandle`          | interface | [`integrations/workflow.d.ts`](../dist/integrations/workflow.d.ts) |
| `WorkflowOutcome`         | type      | [`integrations/workflow.d.ts`](../dist/integrations/workflow.d.ts) |
| `WorkflowValidationError` | class     | [`integrations/workflow.d.ts`](../dist/integrations/workflow.d.ts) |
