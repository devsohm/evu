# Install Evu

Install Evu from the package archives produced by a release build. The archives contain 9 modular, pure TypeScript libraries for agent applications.

## Install the packages

Use Node.js 22.19 or later. Extract the archive set, open the extracted directory, and run:

```sh
npm install
```

The local `package.json` installs all 9 Evu archives together without requiring an npm registry release. External dependencies download from the npm registry.

To add Evu to an existing application, copy the `packages` directory into it. Add the `file:./packages/...` entries for the packages you use and their required Evu dependencies from the release `package.json`, then run `npm install`.

For an application that needs only `@evu/env`, add the local entries for `@evu/env`, `@evu/core`, and `@evu/telemetry`.

## Import a package

```js
import { createModels, fauxAssistantMessage, fauxProvider } from "@evu/ai";
import { createEvu } from "@evu/agent";
import { memoryEngine } from "@evu/engine";

const scripted = fauxProvider();
scripted.setResponses([fauxAssistantMessage("Ready.")]);

const models = createModels();
models.setProvider(scripted.provider);
const model = scripted.getModel();

const engine = await memoryEngine();
const evu = await createEvu({ engine, models });
try {
	const streamId = await evu.createConversation({
		config: { model: { provider: model.provider, modelId: model.id } },
	});
	const sub = await evu.submit(streamId, "Hello");
	console.log((await sub.wait()).state);
} finally {
	await evu.close();
	await engine.close();
}
```

Applications choose their engine (`@evu/engine` built-in backends or an external engine adapter), models (`@evu/ai`), tools (`@evu/tools`), images (`@evu/images`), Code Mode (`@evu/codemode`), execution environment (`@evu/env`), and user interface.

## Local and remote execution environments

`@evu/env` runs in pure TypeScript with no native binary dependencies. Use `createLocalEnv` / `NodeExecutionEnv` from `@evu/env/node` for local Node filesystems and shells, or run the installed `evu-env` binary (`npm exec --no -- evu-env --stdio` or `EVU_ENV_TOKEN=<secret> npm exec --no -- evu-env --listen --host 127.0.0.1 --port 8787`) with `createRemoteEnv` from `@evu/env/remote` and transports from `@evu/env/server` / `@evu/env/remote` over stdio, SSH, Docker, or WebSocket (`wss://` behind TLS termination for non-loopback networks).

## Remove the packages

Run this command in the application that installed Evu:

```sh
npm uninstall @evu/telemetry @evu/core @evu/env @evu/engine @evu/ai @evu/images @evu/codemode @evu/agent @evu/tools
```

Application-owned databases and credentials remain in place.
