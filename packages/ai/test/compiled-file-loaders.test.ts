import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { expect, test } from "vitest";
import { bundleCoverage } from "../../../scripts/coverage-instrument.ts";

test("compiled lazy loaders resolve their neighboring JavaScript modules before any provider request", async () => {
	const directory = await mkdtemp(join(tmpdir(), "evu-compiled-loaders-"));
	const collector = bundleCoverage(process.env.EVU_COVERAGE_DIRECTORY);
	const flows = ["anthropic", "openai-codex", "github-copilot", "openrouter", "kimi-coding", "meta", "xai"];
	try {
		await symlink(
			fileURLToPath(new URL("../../../node_modules", import.meta.url)),
			join(directory, "node_modules"),
			process.platform === "win32" ? "junction" : "dir",
		);
		await writeFile(join(directory, "package.json"), '{"type":"module"}');
		const files = [
			"api/bedrock/converse-stream.lazy",
			"api/bedrock/converse-stream",
			"auth/oauth/load",
			...flows.map((flow) => `auth/oauth/${flow}`),
		];
		await build({
			entryPoints: Object.fromEntries(
				files.map((file) => [file, fileURLToPath(new URL(`../src/${file}.ts`, import.meta.url))]),
			),
			outdir: directory,
			bundle: true,
			format: "esm",
			platform: "node",
			packages: "external",
			plugins: [collector.plugin],
		});
		await writeFile(
			join(directory, "run.mjs"),
			`
import * as oauth from './auth/oauth/load.js';
import {bedrockConverseStreamApi} from './api/bedrock/converse-stream.lazy.js';
const loaders=['loadAnthropicOAuth','loadOpenAICodexOAuth','loadGitHubCopilotOAuth','loadOpenRouterOAuth','loadKimiCodingOAuth','loadMetaOAuth','loadXaiOAuth'];
const flows=[];
for (const name of loaders) {
 const flow=await oauth[name]();
 flows.push({name:flow.name,methods:['login','refresh','toAuth'].map(method=>typeof flow[method])});
}
const model={id:'compiled-model',name:'Compiled',api:'bedrock-converse-stream',provider:'amazon-bedrock',baseUrl:'http://127.0.0.1:1',reasoning:false,input:['text'],contextWindow:100,maxTokens:10,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
let payload;
const result=await bedrockConverseStreamApi().stream(model,{messages:[{role:'user',content:'hello',timestamp:0}]},{env:{AWS_BEDROCK_SKIP_AUTH:'1'},onPayload(body){payload=body;throw new Error('Stopped at the request boundary');}}).result();
console.log(JSON.stringify({flows,payload,result,coverage:globalThis.__VITEST_COVERAGE__??{}}));
`,
		);
		const { stdout } = await promisify(execFile)(process.execPath, [join(directory, "run.mjs")], {
			timeout: 10_000,
			maxBuffer: 8 * 1024 * 1024,
		});
		const { flows: loaded, payload, result, coverage } = JSON.parse(stdout);
		expect(loaded).toEqual(
			[
				"Anthropic (Claude Pro/Max)",
				"OpenAI (ChatGPT Plus/Pro)",
				"GitHub Copilot",
				"OpenRouter OAuth",
				"Kimi Code (subscription)",
				"Meta (Muse subscription)",
				"xAI (Grok/X subscription)",
			].map((name) => ({ name, methods: ["function", "function", "function"] })),
		);
		expect(payload).toMatchObject({
			modelId: "compiled-model",
			messages: [{ role: "user", content: [{ text: "hello" }] }],
		});
		expect(result).toMatchObject({ stopReason: "error", errorMessage: "Stopped at the request boundary" });
		if (process.env.EVU_COVERAGE_DIRECTORY) collector.write(coverage);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}, 20_000);
