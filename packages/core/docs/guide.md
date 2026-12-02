# Use shared runtime utilities

Use `@evu/core` when code needs cancellation scopes, strict JSON validation, or bounded output buffering without starting an engine or agent runtime.

Create a cancellation scope for a group of operations:

```ts
import { BACKGROUND_CONTEXT, withCancel } from "@evu/core/context";

const scope = withCancel(BACKGROUND_CONTEXT);
try {
	await runOperation(scope.context);
} finally {
	scope.cancel();
}
```

`runOperation` is application code and must honor `scope.context.abortSignal`. A scope does not forcibly stop JavaScript that ignores cancellation.

Validate and detach JSON inputs before storing or passing them across boundaries:

```ts
import { copyJson, isJsonValue } from "@evu/core/json";

const value: unknown = { count: 1, tags: ["a", "b"] };
if (isJsonValue(value)) {
	const detached = copyJson(value);
	console.log(detached);
}
```

For database adapters (`NodeSqliteDatabase`, `DurableObjectSqliteDatabase`) and versioned delta documents, use `@evu/engine/sqlite/*` and `@evu/engine/docs`.
