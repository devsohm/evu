import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@evu/ai";
import { CODEMODE_STORE_SNAPSHOT_KIND, createEvu } from "@evu/agent";
import { createCodemodeExtension } from "@evu/agent/codemode";
import { CodemodeSandbox } from "@evu/codemode";
import { memoryEngine } from "@evu/engine";
import { createRemoteEnv } from "@evu/env/remote";
import { createProcessTransport } from "@evu/env/server";
import { coreToolsExtension } from "@evu/tools";

const cwd = await mkdtemp(join(tmpdir(), "evu-example-03-"));
const evuEnvBin = fileURLToPath(new URL("../packages/env/bin/evu-env.mjs", import.meta.url));
const transport = createProcessTransport(process.execPath, [evuEnvBin, "--stdio", "--cwd", cwd]);
const remoteEnv = createRemoteEnv(transport, { id: "example:remote", cwd });
const sandbox = new CodemodeSandbox();

const scripted = fauxProvider();
const models = createModels();
models.setProvider(scripted.provider);
const model = scripted.getModel();

const engine = await memoryEngine();
const evu = await createEvu({
	engine,
	models,
	model: { provider: model.provider, modelId: model.id },
	env: remoteEnv,
	extensions: [coreToolsExtension(), createCodemodeExtension({ sandbox })],
});

try {
	await writeFile(join(cwd, "greeting.txt"), "hello world\n");

	scripted.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall(
					"codemode",
					{
						code: 'const src = await tools.read({ path: "greeting.txt" }); await tools.write({ path: "upper.txt", content: src.trim().toUpperCase() }); store("converted", true); return await tools.read({ path: "upper.txt" });',
					},
					{ id: "cm1" },
				),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxText("Wrote upper.txt via remote ExecutionEnv + Code Mode.")]),
	]);

	const streamId = await evu.createConversation();
	const result = await evu.prompt(streamId, "Convert greeting.txt to uppercase.");
	const upper = await readFile(join(cwd, "upper.txt"), "utf8");
	assert.equal(upper.trim(), "HELLO WORLD");
	const storeSnap = await evu.events.getSnapshot(streamId, CODEMODE_STORE_SNAPSHOT_KIND);
	assert.deepEqual(storeSnap?.value, { converted: true });

	console.log(
		JSON.stringify({
			example: "03-coding-agent-remote-env",
			reply: result.text,
			upper: upper.trim(),
		}),
	);
} finally {
	const closeSteps = [
		() => evu.close(),
		() => sandbox.close(),
		() => remoteEnv.close(),
		() => transport.close(),
		() => engine.close(),
		() => rm(cwd, { recursive: true, force: true }),
	];
	const errors = [];
	for (const step of closeSteps) {
		try {
			await step();
		} catch (error) {
			errors.push(error);
		}
	}
	if (errors.length > 0) throw new AggregateError(errors, "Failed to close example resources");
}
