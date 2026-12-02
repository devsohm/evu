# @evu/agent

Engine-agnostic Evu agent runtime organized into `turn/` (`run-turn`, `model-step`, `tool-runner`, `tool-waves`, `hooks`, `submissions`, `context`, `prompt`, `compaction`), `history/`, `extensions/`, and `integrations/` (`codemode/`, `workflow`), with deterministic `RunHandler` turn execution, parallel and path-conflict-serialized tool wave scheduling, prompt builder, compaction, submission lifecycle (`steer`, `followUp`, `reject`), UI hydration views, built-in extensions (`subagentExtension`, `toolSearchExtension`, `fitImagesExtension`), optional Code Mode integration (`@evu/agent/codemode`), workflow runtime (`@evu/agent/workflow`), and declarative presets (`createEvu`, `createCodingAgent`, `createBrowserAgent`, `createServerAgent`, `createWorkflowApp`).

## Documentation

- [Specification](docs/spec.md)
- [API reference](docs/api.md)

## Exports

- `@evu/agent`: `createEvu`, `EvuReadOnlyError`, `DEFAULT_RUNTIME_IDENTITY`, `createCodingAgent`, `createBrowserAgent`, `createServerAgent`, `defineWorkflow`, `createWorkflowApp`, `WorkflowValidationError`, `createAgentTurnHandler`, `createNestedToolHandler`, `AGENT_TELEMETRY_SCHEMA`, `createAgentTelemetryMetrics`, `recordAgentSpanEvent`, `createRegistry`, `defineTool`, `defineExtension`, `toolNamespace`, `hook`, `section`, `wrapTool`, `wrapSection`, `subagentExtension`, `toolSearchExtension`, `fitImagesExtension`, `buildConversationView`, `subscribeToConversation`, `ConversationTranscript`, `configureContextCache`, `clearContextCache`, `readAllUsageTotals`, `readLiveProgress`, `abortSubmissionById`, `admitSubmissionInTransaction`, `getSubmissionHandle`, entry/usage helpers, and types.
- `@evu/agent/workflow`: `defineWorkflow`, `createWorkflowApp`, `WorkflowValidationError`, `WorkflowApp`, `WorkflowAppOptions`, `WorkflowDefinition`, `WorkflowHandle`, `WorkflowOutcome`, and workflow typing helpers.
- `@evu/agent/codemode`: `CODEMODE_TOOL_NAME`, `createCodemodeTool`, `createCodemodeExtension`, `namespacesOf`, `CodemodeExtensionOptions`, `CodemodeCustomGlobal` (uses optional dependency `@evu/codemode`).
