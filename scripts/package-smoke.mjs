import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, traceIn, withTelemetry } from "@evu/core/context";
import { InMemoryTelemetryContext } from "@evu/telemetry";
import { renderTrace } from "@evu/telemetry/render";
import {
	createModels,
	Type,
	fauxProvider,
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	StreamingJsonParser,
} from "@evu/ai";
import { registerLazyOAuthFlows } from "@evu/ai/lazy-oauth";
import { registerLazyBedrockProvider } from "@evu/ai/lazy-bedrock-provider";
import { EVU_AI_VERSION } from "@evu/ai/utils/version";
import { createLocalEnv } from "@evu/env/node";
import { createRemoteEnv } from "@evu/env/remote";
import { createProcessTransport } from "@evu/env/server";
import {
	asStreamId,
	createCheckpointingStreamSink,
	createDirectEngine,
	createEngine,
	defineStateMachine,
	memoryBackend,
	memoryEngine,
	memoryStore,
} from "@evu/engine";
import { createDocStore, defineDoc } from "@evu/engine/docs";
import { openNodeJsonlJournalBackend, openNodeJsonlReader } from "@evu/engine/jsonl/node";
import { postgresBackend } from "@evu/engine/postgres";
import { openNodeSqliteJournalBackend } from "@evu/engine/sqlite/node";
import { createEvu, defineTool, fitImagesExtension, ToolResultEntry } from "@evu/agent";
import { createCodemodeExtension } from "@evu/agent/codemode";
import { coreToolsExtension } from "@evu/tools";
import { createNodePhotonImages } from "@evu/images/node";
import { fitImage, fitImages, imageLimits } from "@evu/images/fit";
import { CodemodeSandbox } from "@evu/codemode";

assert.equal(EVU_AI_VERSION, process.argv[2], "@evu/ai: installed runtime version mismatch");
assert.equal(typeof registerLazyOAuthFlows, "function");
assert.equal(typeof registerLazyBedrockProvider, "function");
assert.equal(typeof postgresBackend, "function");
assert.equal(typeof defineStateMachine, "function");
assert.equal(typeof createCheckpointingStreamSink, "function");

const parser = new StreamingJsonParser();
parser.append('{"text":"one');
const partial = parser.snapshot();
assert.deepEqual(partial, { text: "one" });
parser.append(' two"}');
assert.deepEqual(parser.snapshot(), { text: "one two" });
assert.deepEqual(partial, { text: "one" });

const telemetry = new InMemoryTelemetryContext();
assert.equal(
	renderTrace([
		{
			id: "installed",
			traceId: "installed",
			name: "archive",
			startedMs: 10,
			endedMs: 13,
			attributes: {},
			events: [],
			links: [],
			status: { status: "ok" },
		},
	]),
	"archive (3ms)",
);
const receiver = new InMemoryTelemetryContext();
await traceIn(
	{ name: "installed" },
	async (child) => {
		telemetry.counter("requests").add(1, { mode: "installed" }, child.telemetry);
		const carrier = telemetry.inject(child.telemetry);
		assert.ok(carrier);
		await receiver.extract(JSON.parse(JSON.stringify(carrier))).startSpan({ name: "received" }, () => 42);
	},
	withTelemetry(telemetry, context),
);
assert.deepEqual(
	telemetry.getSpans().map((span) => [span.name, span.settled]),
	[["installed", true]],
);
assert.deepEqual(
	receiver.getSpans().map((span) => span.name),
	["received"],
);
assert.deepEqual(receiver.getSpans()[0].parentContext, telemetry.getSpans()[0].context);
assert.deepEqual(
	telemetry.getMetrics().map((measurement) => [measurement.name, measurement.value]),
	[["requests", 1]],
);

assert.equal("postProviderJson" in (await import("@evu/ai/api/shared/classifier-shared")), false);
assert.equal("openRouterModelSchema" in (await import("@evu/ai/providers/openrouter-api")), false);
assert.equal("isOpenRouterModel" in (await import("@evu/ai/providers/openrouter-api")), false);
const aiExports = JSON.parse(
	await readFile(new URL("../package.json", import.meta.resolve("@evu/ai")), "utf8"),
).exports;
for (const [subpath, target] of Object.entries(aiExports))
	if (target === null)
		assert.throws(() => import.meta.resolve(`@evu/ai/${subpath.slice(2)}`), {
			code: "ERR_PACKAGE_PATH_NOT_EXPORTED",
		});

const cwd = await mkdtemp(join(tmpdir(), "evu-public-"));
const models = createModels(),
	faux = fauxProvider();
models.setProvider(faux.provider);
const sandbox = new CodemodeSandbox();
let counter = 0;
let evu, firstEngine, engine, direct, memEng, jsonlEng, jsonlReader, remoteEnv, transport;
try {
	await writeFile(join(cwd, ".gitignore"), "ignored.log\n");
	await writeFile(join(cwd, "kept.txt"), "hello\n");
	await writeFile(join(cwd, "ignored.log"), "skip\n");
	const localEnv = createLocalEnv({ cwd });
	const listed = await localEnv.listFiles(cwd, { gitignore: true }, context);
	assert.equal(listed.ok, true);
	if (listed.ok) {
		assert.equal(
			listed.value.entries.some((e) => e.path === "kept.txt"),
			true,
		);
		assert.equal(
			listed.value.entries.some((e) => e.path === "ignored.log"),
			false,
		);
	}
	await localEnv.cleanup(context);

	const evuEnvBin = fileURLToPath(new URL("./node_modules/@evu/env/bin/evu-env.mjs", import.meta.url));
	transport = createProcessTransport(process.execPath, [evuEnvBin, "--stdio", "--cwd", cwd]);
	remoteEnv = createRemoteEnv(transport, { id: "installed:remote", cwd });

	direct = createDirectEngine(memoryStore());
	const directStream = asStreamId("smoke-direct");
	await direct.events.createStream(directStream);
	await direct.events.append(directStream, [{ type: "smoke", schemaVersion: 1, payload: { ok: true } }]);
	assert.equal((await direct.events.read(directStream)).length, 1);

	memEng = await memoryEngine();
	const docStream = asStreamId("smoke-docs");
	await memEng.events.createStream(docStream);
	const CounterDoc = defineDoc({ kind: "smoke.counter", version: 1, initial: () => ({ count: 0 }) });
	const docs = createDocStore(memEng.events);
	await docs.mutate(docStream, CounterDoc, (draft) => {
		draft.count += 5;
	});
	assert.equal((await docs.get(docStream, CounterDoc)).count, 5);

	const jsonlDir = join(cwd, "jsonl-store");
	const jsonlBackend = await openNodeJsonlJournalBackend(jsonlDir);
	jsonlEng = await createEngine(jsonlBackend);
	const jStream = asStreamId("smoke-jsonl");
	await jsonlEng.events.createStream(jStream);
	await jsonlEng.events.append(jStream, [{ type: "smoke", schemaVersion: 1, payload: { n: 1 } }]);
	jsonlReader = await openNodeJsonlReader(jsonlDir);
	assert.equal((await jsonlReader.readEvents(jStream)).length, 1);
	await jsonlBackend.compact();
	await jsonlReader.refresh();
	assert.equal((await jsonlReader.readEvents(jStream)).length, 1);

	const dbPath = join(cwd, "engine.sqlite");
	firstEngine = await createEngine(await openNodeSqliteJournalBackend(dbPath));
	const persistedStream = asStreamId("smoke-persisted");
	await firstEngine.events.createStream(persistedStream);
	await firstEngine.events.append(persistedStream, [{ type: "boot", schemaVersion: 1, payload: { ok: true } }]);
	await firstEngine.close();
	firstEngine = undefined;

	engine = await createEngine(await openNodeSqliteJournalBackend(dbPath));
	assert.equal((await engine.events.read(persistedStream)).length, 1);
	evu = await createEvu({
		engine,
		models,
		env: remoteEnv,
		extensions: [
			coreToolsExtension(),
			createCodemodeExtension({ sandbox, models: false }),
			{
				name: "counter",
				tools: [
					defineTool({
						name: "increment",
						description: "Increment the counter",
						parameters: Type.Object({ by: Type.Number() }),
						structuredOutputSchema: Type.Object({ count: Type.Number() }),
						callers: ["model", "codemode"],
						execute: async (args) => {
							counter += args.by;
							return { structured: { count: counter }, output: [{ type: "text", text: String(counter) }] };
						},
					}),
				],
			},
		],
	});
	const streamId = await evu.createConversation({
		config: { model: { provider: "faux", modelId: "faux-1" } },
	});
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall(
					"codemode",
					{
						code: 'const a=await tools.increment({by:1}); const b=await tools.increment({by:2}); await tools.write({path:"saved.txt",content:String(b.count)}); text([a.count,b.count,await tools.read({path:"saved.txt"})]);store("finished",true);',
					},
					{ id: "script" },
				),
			],
			{ stopReason: "toolUse" },
		),
		fauxAssistantMessage([fauxText("done")]),
	]);
	const sub = await evu.submit(streamId, "run");
	assert.equal((await sub.wait()).state, "done");
	assert.equal(counter, 3);
	assert.equal(await readFile(join(cwd, "saved.txt"), "utf8"), "3");
	const events = await engine.events.read(streamId);
	const result = events.find(ToolResultEntry.is);
	assert.ok(result);

	const images = await createNodePhotonImages({ idleMs: 10 });
	const gif = "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
	assert.deepEqual(
		await images.prepare(Uint8Array.from(Buffer.from(gif, "base64")), "image/gif", {
			maxWidth: 2000,
			maxHeight: 2000,
			maxBytes: 100000,
		}),
		{ data: gif, mimeType: "image/gif" },
	);
	const attachment = { type: "image", data: gif, mimeType: "image/gif" };
	assert.deepEqual(
		await fitImage(Uint8Array.from(Buffer.from(gif, "base64")), "image/gif", imageLimits(undefined), images),
		{
			kind: "fitted",
			image: attachment,
			notes: [],
		},
	);
	assert.deepEqual(await fitImages([attachment], imageLimits(undefined), images), { kind: "unchanged" });
	assert.equal(fitImagesExtension(images).name, "fit-images");
	assert.equal(typeof memoryBackend, "function");
	console.log(JSON.stringify({ counter: 3, installed: true }));
} finally {
	const teardownErrors = [];
	for (const step of [
		() => evu?.close(),
		() => sandbox.close(),
		() => remoteEnv?.close(),
		() => transport?.close(),
		() => firstEngine?.close(),
		() => engine?.close(),
		() => jsonlReader?.close(),
		() => jsonlEng?.close(),
		() => memEng?.close(),
		() => direct?.close(),
	]) {
		try {
			await step();
		} catch (error) {
			teardownErrors.push(error);
		}
	}
	await rm(cwd, { recursive: true, force: true });
	if (teardownErrors.length > 0) {
		throw new AggregateError(teardownErrors, "Installed package smoke teardown failed");
	}
}
