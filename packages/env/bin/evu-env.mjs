#!/usr/bin/env node
import { runEnvCli } from "../dist/remote/cli.js";

const started = await runEnvCli(process.argv.slice(2));
const shutdown = () => {
	void started.close().finally(() => process.exit(0));
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);
if (started.url) {
	process.stdout.write(`${JSON.stringify({ ready: true, url: started.url })}\n`);
}
