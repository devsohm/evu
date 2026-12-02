import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const projectLicense = readFileSync(path.join(root, "LICENSE"));
const directory = path.resolve(process.argv[2] ?? "");
const manifest = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run this script with npm run verify:packages.");
const consumer = mkdtempSync(path.join(tmpdir(), "evu-packages-"));
function run(args, cwd) {
	const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`Verification failed with exit code ${result.status}.`);
}
try {
	const dependencies = Object.fromEntries(
		Object.entries(manifest.dependencies).map(([name, file]) => [
			name,
			"file:" + path.resolve(directory, file.slice(5)),
		]),
	);
	const pending = new Set(Object.values(dependencies).map((file) => file.slice(5)));
	const sums = readFileSync(path.join(directory, "SHA256SUMS"), "utf8").trim();
	for (const line of sums ? sums.split(/\r?\n/) : []) {
		const match = /^([a-f0-9]{64})  (.+)$/.exec(line);
		assert.ok(match, "Invalid archive checksum entry");
		const [, expected, filename] = match;
		const archive = path.resolve(directory, filename);
		assert.ok(pending.delete(archive), `Unexpected or duplicate archive checksum: ${filename}`);
		assert.equal(createHash("sha256").update(readFileSync(archive)).digest("hex"), expected, filename);
	}
	assert.equal(
		pending.size,
		0,
		`Missing archive checksums: ${Array.from(pending, (file) => path.relative(directory, file)).join(", ")}`,
	);
	const nodeTypes = JSON.parse(readFileSync(path.join(root, "package.json"))).devDependencies["@types/node"];
	writeFileSync(
		path.join(consumer, "package.json"),
		JSON.stringify({
			private: true,
			type: "module",
			dependencies,
			devDependencies: { "@types/node": nodeTypes },
		}),
	);
	run([npm, "install", "--ignore-scripts", "--no-audit", "--no-fund"], consumer);
	for (const workspace of JSON.parse(readFileSync(path.join(root, "package.json"))).workspaces) {
		const pkg = JSON.parse(readFileSync(path.join(root, workspace, "package.json")));
		const installed = path.join(consumer, "node_modules", pkg.name);
		assert.ok(realpathSync(installed).startsWith(realpathSync(consumer) + path.sep));
		assert.ok(
			readFileSync(path.join(installed, "LICENSE")).equals(projectLicense),
			`${pkg.name}: incomplete license notice`,
		);
		const entrypoints = JSON.parse(readFileSync(path.join(installed, "package.json")));
		assert.equal(entrypoints.version, manifest.version, `${pkg.name}: installed package version mismatch`);
		for (const target of Object.values(pkg.exports)) {
			if (target && typeof target === "object") delete target.source;
		}
		assert.deepEqual(entrypoints.exports, pkg.exports, `${pkg.name}: package exports changed`);
		for (const field of ["main", "types"]) {
			assert.equal(typeof entrypoints[field], "string", `${pkg.name}: missing ${field} entrypoint`);
			assert.ok(existsSync(path.resolve(installed, entrypoints[field])), `${pkg.name}: missing ${field} file`);
		}
		if (pkg.name === "@evu/engine") {
			assert.equal(existsSync(path.join(installed, "dist/conformance/index.js")), true);
		}
		if (pkg.name === "@evu/env") {
			assert.equal(existsSync(path.join(installed, "bin/evu-env.mjs")), true);
			assert.equal(existsSync(path.join(installed, "dist/conformance/index.js")), true);
		}
		if (pkg.name === "@evu/ai") {
			const data = path.join(installed, "dist/providers/data");
			const catalog = JSON.parse(readFileSync(path.join(data, ".manifest.json"), "utf8"));
			for (const [file, digest] of Object.entries(catalog.files))
				assert.equal(
					createHash("sha256")
						.update(readFileSync(path.join(data, file)))
						.digest("hex"),
					digest,
					`${pkg.name}: installed catalog hash mismatch for ${file}`,
				);
		}
		for (const file of readdirSync(path.join(root, workspace, "dist"), {
			recursive: true,
		})) {
			if (/\.(?:js|d\.ts|json|map)$/.test(file))
				assert.deepEqual(
					readFileSync(path.join(installed, "dist", file)),
					readFileSync(path.join(root, workspace, "dist", file)),
					`${pkg.name}/${file}`,
				);
		}
		if (pkg.files.includes("docs")) {
			for (const file of readdirSync(path.join(root, workspace, "docs"), {
				recursive: true,
			})) {
				if (file.endsWith(".md"))
					assert.deepEqual(
						readFileSync(path.join(installed, "docs", file)),
						readFileSync(path.join(root, workspace, "docs", file)),
						`${pkg.name}/docs/${file}`,
					);
			}
		}
		for (const file of readdirSync(installed, { recursive: true })) {
			if (!file.endsWith(".md") || (file !== "README.md" && !["docs", "examples"].includes(file.split(path.sep)[0])))
				continue;
			const markdown = readFileSync(path.join(installed, file), "utf8");
			for (const [, target] of markdown.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
				if (target.startsWith("#") || /^[a-z][a-z\d+.-]*:/i.test(target)) continue;
				const destination = path.resolve(installed, path.dirname(file), target.split("#")[0]);
				assert.ok(existsSync(destination), `${pkg.name}/${file}: missing linked file ${target}`);
			}
		}
	}
	copyFileSync(path.join(root, "scripts/package-smoke.mjs"), path.join(consumer, "smoke.mjs"));
	run([path.join(consumer, "smoke.mjs"), manifest.version], consumer);
	run(
		[
			"--conditions=source",
			"--input-type=module",
			"--eval",
			Object.keys(dependencies)
				.map((name) => `import ${JSON.stringify(name)};`)
				.join("\n"),
		],
		consumer,
	);
	const compiler = JSON.parse(readFileSync(path.join(root, "package.json"))).devDependencies.esbuild;
	run([npm, "install", "--ignore-scripts", "--no-audit", "--no-fund", `esbuild@${compiler}`], consumer);
	writeFileSync(path.join(consumer, "codemode-worker-entry.mjs"), 'import "@evu/codemode/worker";');
	writeFileSync(
		path.join(consumer, "codemode-bundle-smoke.mjs"),
		`
import assert from "node:assert/strict";
import { build } from "esbuild";
import { CodemodeSandbox } from "@evu/codemode";
await build({entryPoints:["codemode-worker-entry.mjs"],outfile:"codemode-worker.mjs",bundle:true,platform:"node",format:"esm",external:["quickjs-wasi"]});
const sandbox = new CodemodeSandbox({workerUrl:new URL("./codemode-worker.mjs",import.meta.url)});
try {
 const result = await sandbox.execute("return 42;");
 assert.equal(result.ok,true,JSON.stringify(result));
 assert.equal(result.value,42);
} finally { await sandbox.close(); }
`,
	);
	run([path.join(consumer, "codemode-bundle-smoke.mjs")], consumer);
	const cli = spawnSync(process.execPath, [path.join(consumer, "node_modules/@evu/ai/dist/cli.js"), "--help"], {
		cwd: consumer,
		encoding: "utf8",
	});
	assert.equal(cli.status, 0, cli.stderr);
	assert.match(cli.stdout, /Usage: evu-ai/);
	assert.match(cli.stdout, /openai-codex/);
	assert.equal(existsSync(path.join(consumer, "auth.json")), false);
	writeFileSync(
		path.join(consumer, "types.ts"),
		`
import * as ai from "@evu/ai";
import * as core from "@evu/core";
import type { Context } from "@evu/core/context";
import { registerLazyOAuthFlows } from "@evu/ai/lazy-oauth";
import { registerLazyBedrockProvider } from "@evu/ai/lazy-bedrock-provider";
import * as codemode from "@evu/codemode";
import * as engine from "@evu/engine";
import * as engineDocs from "@evu/engine/docs";
import * as engineSqlite from "@evu/engine/sqlite/node";
import * as engineJsonl from "@evu/engine/jsonl/node";
import * as enginePostgres from "@evu/engine/postgres";
import * as engineIdb from "@evu/engine/indexeddb";
import * as agent from "@evu/agent";
import * as agentCodemode from "@evu/agent/codemode";
import * as agentWorkflow from "@evu/agent/workflow";
import * as tools from "@evu/tools";
import * as images from "@evu/images";
import * as env from "@evu/env";
import * as envNode from "@evu/env/node";
import * as envRemote from "@evu/env/remote";
import * as envServer from "@evu/env/server";
import * as telemetry from "@evu/telemetry";
export const packages = [
	ai,
	core,
	codemode,
	engine,
	engineDocs,
	engineSqlite,
	engineJsonl,
	enginePostgres,
	engineIdb,
	agent,
	agentCodemode,
	agentWorkflow,
	tools,
	images,
	env,
	envNode,
	envRemote,
	envServer,
	telemetry,
];
export const parse = new ai.StreamingJsonParser();
export const assistantStream = new ai.AssistantMessageEventStream();
export const coreCtx: Context = core.BACKGROUND_CONTEXT;
export const newEntries = [registerLazyOAuthFlows, registerLazyBedrockProvider];
`,
	);
	run(
		[
			path.join(path.dirname(fileURLToPath(import.meta.resolve("typescript/package.json"))), "bin/tsc"),
			"--noEmit",
			"--strict",
			"--skipLibCheck",
			"false",
			"--module",
			"NodeNext",
			"--target",
			"ES2024",
			"--types",
			"node",
			"types.ts",
		],
		consumer,
	);
	run([npm, "uninstall", ...Object.keys(dependencies), "--no-audit", "--no-fund"], consumer);
	for (const name of Object.keys(dependencies))
		assert.equal(existsSync(path.join(consumer, "node_modules", name)), false, name);

	const minimalConsumer = mkdtempSync(path.join(tmpdir(), "evu-minimal-"));
	try {
		const minimalDeps = Object.fromEntries(
			["@evu/telemetry", "@evu/core", "@evu/env", "@evu/engine", "@evu/ai", "@evu/agent"].map((name) => [
				name,
				dependencies[name],
			]),
		);
		writeFileSync(
			path.join(minimalConsumer, "package.json"),
			JSON.stringify({
				private: true,
				type: "module",
				dependencies: minimalDeps,
				devDependencies: { "@types/node": nodeTypes },
			}),
		);
		run([npm, "install", "--ignore-scripts", "--no-audit", "--no-fund", "--omit=optional"], minimalConsumer);
		for (const absent of ["@evu/tools", "@evu/images", "@evu/codemode"]) {
			assert.equal(existsSync(path.join(minimalConsumer, "node_modules", absent)), false, `${absent} must be absent`);
		}
		writeFileSync(
			path.join(minimalConsumer, "minimal-types.ts"),
			`
import { createModels, fauxAssistantMessage, fauxProvider, Type } from "@evu/ai";
import { createEvu, createBrowserAgent, defineTool, type EvuInstance } from "@evu/agent";
import { createDirectEngine, memoryEngine, memoryStore, type EvuEngine } from "@evu/engine";
export type Check = [EvuInstance, EvuEngine];
export const refs = [createModels, fauxAssistantMessage, fauxProvider, Type, createEvu, createBrowserAgent, defineTool, createDirectEngine, memoryEngine, memoryStore];
`,
		);
		run(
			[
				path.join(path.dirname(fileURLToPath(import.meta.resolve("typescript/package.json"))), "bin/tsc"),
				"--noEmit",
				"--strict",
				"--skipLibCheck",
				"false",
				"--module",
				"NodeNext",
				"--target",
				"ES2024",
				"--types",
				"node",
				"minimal-types.ts",
			],
			minimalConsumer,
		);
		writeFileSync(
			path.join(minimalConsumer, "minimal-smoke.mjs"),
			`
import assert from "node:assert/strict";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, Type } from "@evu/ai";
import { createEvu, defineTool } from "@evu/agent";
import { createDirectEngine, memoryEngine, memoryStore } from "@evu/engine";

for (const makeEngine of [async () => createDirectEngine(memoryStore()), async () => memoryEngine()]) {
	const engine = await makeEngine();
	const faux = fauxProvider();
	faux.setResponses([
		fauxAssistantMessage([fauxToolCall("triple", { n: 7 }, { id: "t1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("21")]),
	]);
	const models = createModels();
	models.setProvider(faux.provider);
	const model = faux.getModel();
	const evu = await createEvu({
		engine,
		models,
		model: { provider: model.provider, modelId: model.id },
		extensions: [{
			name: "triple-ext",
			tools: [defineTool({
				name: "triple",
				description: "Triples n",
				parameters: Type.Object({ n: Type.Number() }),
				execute: async ({ n }) => ({ output: [{ type: "text", text: String(n * 3) }] }),
			})],
		}],
	});
	try {
		const streamId = await evu.createConversation();
		const res = await evu.prompt(streamId, "triple 7");
		assert.equal(res.text, "21");
	} finally {
		await evu.close();
		await engine.close?.();
	}
}
console.log(JSON.stringify({ minimalConsumerVerified: true }));
`,
		);
		run([path.join(minimalConsumer, "minimal-smoke.mjs")], minimalConsumer);

		run([npm, "install", "--ignore-scripts", "--no-audit", "--no-fund", `esbuild@${compiler}`], minimalConsumer);
		writeFileSync(
			path.join(minimalConsumer, "browser-entry.mjs"),
			`
import { createEvu, createBrowserAgent, defineTool, createRegistry } from "@evu/agent";
import { createDirectEngine, memoryEngine, memoryStore } from "@evu/engine";
export { createEvu, createBrowserAgent, defineTool, createRegistry, createDirectEngine, memoryEngine, memoryStore };
`,
		);
		writeFileSync(
			path.join(minimalConsumer, "browser-bundle-check.mjs"),
			`
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { build } from "esbuild";
const result = await build({
	entryPoints: ["browser-entry.mjs"],
	outdir: "browser-bundle",
	bundle: true,
	splitting: true,
	platform: "browser",
	format: "esm",
	target: "es2024",
	metafile: true,
	external: [
		"@evu/engine/sqlite/node",
		"@evu/engine/jsonl/node",
		"@evu/engine/postgres",
		"@evu/env/node",
		"@evu/env/server",
		"@evu/images/node",
		"@evu/images/fit",
		"@evu/codemode",
		"node:path",
		"pg",
	],
});
const entry = Object.entries(result.metafile.outputs).find(([, output]) => output.entryPoint === "browser-entry.mjs")?.[0];
assert.ok(entry, "Browser entry output is missing");
const visited = new Set();
let bytes = 0;
function visit(file) {
	if (visited.has(file)) return;
	visited.add(file);
	const output = result.metafile.outputs[file];
	assert.ok(output, "Browser static import has no output: " + file);
	const text = readFileSync(file, "utf8");
	bytes += text.length;
	assert.equal(/from\\s+["']node:/.test(text), false, "Browser bundle must not contain static node:* imports");
	for (const imported of output.imports) {
		if (imported.kind !== "import-statement") continue;
		assert.notEqual(imported.external, true, "Browser initial graph has a static external import: " + imported.path);
		visit(imported.path);
	}
}
visit(entry);
console.log(JSON.stringify({ browserBundleClean: true, staticOutputs: visited.size, bytes }));
`,
		);
		run([path.join(minimalConsumer, "browser-bundle-check.mjs")], minimalConsumer);
	} finally {
		rmSync(minimalConsumer, { recursive: true, force: true });
	}
} finally {
	rmSync(consumer, { recursive: true, force: true });
}
