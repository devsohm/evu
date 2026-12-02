# Evu Examples

Every example below runs offline on Node.js 22.19+ with zero API keys (the agent examples `01`, `03`, and `05` use `@evu/ai`'s scripted `fauxProvider`; `02` and `04` use no model provider at all). Build the workspace once (`npm run build`), then run all examples with `npm run test:examples` or run any script individually:

```sh
node examples/01-basic-agent.mjs
node examples/02-durable-sqlite-and-docs.mjs
node examples/03-coding-agent-remote-env.mjs
node examples/04-workflows-and-fsm.mjs
node examples/05-custom-engine.mjs
```

| Example                                                            | What it demonstrates                                                                                                                                                                   |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`01-basic-agent.mjs`](01-basic-agent.mjs)                         | `createEvu`, `defineTool`, `defineExtension`, prompt `section`, `beforeTool` / `afterTool` hooks, live `subscribe()`, and `forkConversation()`.                                        |
| [`02-durable-sqlite-and-docs.mjs`](02-durable-sqlite-and-docs.mjs) | Durable SQLite (`@evu/engine/sqlite/node`), reopen recovery, JSONL `compact()` + `openNodeJsonlReader`, and versioned `@evu/engine/docs` (`mutate()`, `snapshotAsOf()`, `watchDoc()`). |
| [`03-coding-agent-remote-env.mjs`](03-coding-agent-remote-env.mjs) | `@evu/tools` (`coreToolsExtension`) backed by pure-TS remote `evu-env --stdio` RPC (`@evu/env/remote` + `@evu/env/server`) plus QuickJS `@evu/agent/codemode`.                         |
| [`04-workflows-and-fsm.mjs`](04-workflows-and-fsm.mjs)             | Non-LLM `createWorkflowApp` (`@evu/agent/workflow`), explicit `defineStateMachine` with durable `sleep` and validated external approval `signal`, and `getRunGraph()`.                 |
| [`05-custom-engine.mjs`](05-custom-engine.mjs)                     | Wrapping and swapping `EvuEngine` implementations (`createDirectEngine` vs `memoryEngine`) with transparent observability and zero changes to agent extensions or tools.               |
