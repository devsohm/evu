import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, globSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import coverage from "istanbul-lib-coverage";
import { coverageProofs, verifyCoverageProof } from "./coverage-proofs.mjs";

const defaultRoot = fileURLToPath(new URL("..", import.meta.url));
const { createCoverageMap } = coverage;
const metrics = ["lines", "branches", "functions", "statements"];
const locationKey = (location) =>
	JSON.stringify([location.start.line, location.start.column, location.end.line, location.end.column]);

export function runCoverageFull(root = defaultRoot, { silent = false } = {}) {
	const read = (file) => JSON.parse(readFileSync(path.join(root, file), "utf8"));
	const resultsFile = path.join(root, "coverage/full-coverage.json");
	const reportFile = path.join(root, "coverage/full-coverage.md");
	rmSync(resultsFile, { force: true });
	rmSync(reportFile, { force: true });
	const { workspaces } = read("package.json");
	const sourceFiles = globSync(
		workspaces.map((directory) => `${directory}/src/**/*.ts`),
		{ cwd: root },
	)
		.filter((file) => !file.endsWith(".d.ts"))
		.map((file) => path.resolve(root, file))
		.sort();
	assert(sourceFiles.length > 0, "No workspace runtime sources found");
	const rawText = readFileSync(path.join(root, "coverage/coverage-final.json"), "utf8");
	const raw = JSON.parse(rawText);
	assert.deepEqual(Object.keys(raw).sort(), sourceFiles, "Coverage must include every runtime source module");
	for (const [file, data] of Object.entries(raw)) {
		assert.equal(data.path, file, `Coverage path mismatch: ${file}`);
		for (const [counts, locations] of [
			[data.s, data.statementMap],
			[data.f, data.fnMap],
			[data.b, data.branchMap],
		]) {
			assert.deepEqual(Object.keys(counts).sort(), Object.keys(locations).sort(), `Counter map mismatch: ${file}`);
			for (const count of Object.values(counts))
				for (const value of Array.isArray(count) ? count : [count])
					assert(Number.isSafeInteger(value) && value >= 0, `Invalid coverage counter: ${file}`);
		}
		for (const [id, counts] of Object.entries(data.b))
			assert.equal(counts.length, data.branchMap[id].locations.length, `Branch counter map mismatch: ${file}`);
	}
	const adjusted = JSON.parse(rawText),
		exemptions = [],
		used = new Set(),
		branchArms = new Map();
	const localPartialJson = path.resolve(root, "node_modules/partial-json/dist/index.js");
	const partialJsonEntry = existsSync(localPartialJson)
		? localPartialJson
		: createRequire(path.join(root, "packages/ai/package.json")).resolve("partial-json");
	const localAnthropicSdk = path.resolve(root, "node_modules/@anthropic-ai/sdk");
	const anthropicSdkRoot = existsSync(path.join(localAnthropicSdk, "package.json"))
		? localAnthropicSdk
		: path.dirname(fileURLToPath(import.meta.resolve("@anthropic-ai/sdk")));
	const proofInputs = new Set([
		...sourceFiles,
		path.resolve(root, "packages/ai/src/providers/data/.manifest.json"),
		path.resolve(root, "package-lock.json"),
		...[
			"package.json",
			"build/value/index.mjs",
			"build/value/value.mjs",
			"build/value/pointer/index.mjs",
			"build/schema/pointer/index.mjs",
			"build/schema/pointer/pointer.mjs",
			"build/guard/index.mjs",
			"build/guard/guard.mjs",
		].map((file) => path.resolve(root, "node_modules/typebox", file)),
		...["package.json", "libesm/index.js", "libesm/diff/line.js", "libesm/diff/base.js", "libesm/util/params.js"].map(
			(file) => path.resolve(root, "node_modules/diff", file),
		),
		...workspaces.map((workspace) => path.resolve(root, workspace, "package.json")),
		...["package.json", "index.mjs", "client.mjs", "core/error.mjs"].map((file) => path.join(anthropicSdkRoot, file)),
		path.resolve(root, "node_modules/esbuild/lib/main.js"),
		path.resolve(root, "node_modules/esbuild/package.json"),
		partialJsonEntry,
		path.join(path.dirname(partialJsonEntry), "options.js"),
		path.resolve(path.dirname(partialJsonEntry), "../package.json"),
	]);
	const sourceCache = new Map();
	const hashCache = new Map();
	const readSource = (relative) => {
		let content = sourceCache.get(relative);
		if (content === undefined) {
			const pathName = path.resolve(root, relative);
			assert(
				proofInputs.has(pathName),
				`Proof input is not runtime source, source data or a bound dependency: ${relative}`,
			);
			content = readFileSync(pathName, "utf8");
			sourceCache.set(relative, content);
		}
		return content;
	};
	const hashOf = (relative) => {
		let digest = hashCache.get(relative);
		if (digest === undefined) {
			digest = createHash("sha256").update(readSource(relative)).digest("hex");
			hashCache.set(relative, digest);
		}
		return digest;
	};
	for (const proof of coverageProofs) {
		const file = path.resolve(root, proof.file);
		assert(sourceFiles.includes(file), `Proof source is not a measured runtime module: ${proof.file}`);
		const sources = Object.fromEntries(
			[proof, ...(proof.dependencies ?? [])].map((expected) => [expected.file, readSource(expected.file)]),
		);
		verifyCoverageProof(proof, sources, hashOf);
		const data = adjusted[file];
		for (const target of proof.counters) {
			const fields = { functions: ["f", "fnMap"], statements: ["s", "statementMap"], branches: ["b", "branchMap"] }[
				target.metric
			];
			assert(fields, `Unsupported proof metric: ${target.metric}`);
			const [countField, mapField] = fields;
			const ids = Object.entries(raw[file][mapField])
				.filter(([, meta]) => locationKey(target.metric === "statements" ? meta : meta.loc) === locationKey(target))
				.map(([id]) => id);
			assert.equal(ids.length, 1, `Proof counter is missing or ambiguous: ${proof.file}:${target.start.line}`);
			const [id] = ids,
				key = `${file}\0${target.metric}\0${id}\0${target.arm ?? ""}`;
			assert(!used.has(key), `Duplicate proof counter: ${key}`);
			used.add(key);
			let count = raw[file][countField][id];
			if (target.metric === "branches") {
				assert(
					Number.isSafeInteger(target.arm) && target.arm >= 0 && target.arm < count.length,
					"Invalid proof branch arm",
				);
				count = count[target.arm];
				const arms = branchArms.get(file) ?? new Map();
				branchArms.set(file, arms);
				const excluded = arms.get(id) ?? new Set();
				arms.set(id, excluded);
				excluded.add(target.arm);
			} else {
				delete data[mapField][id];
				delete data[countField][id];
			}
			assert.equal(count, 0, `Proven-unreachable counter executed: ${proof.file}:${target.start.line}`);
			exemptions.push({
				proof: proof.id,
				file: proof.file,
				metric: target.metric,
				...(target.metric === "branches" ? { arm: target.arm } : {}),
				name: target.name,
				location: { start: target.start, end: target.end },
				sha256: proof.sha256,
				dependencies: proof.dependencies ?? [],
				reason: proof.reason,
			});
		}
	}
	for (const [file, entries] of branchArms)
		for (const [id, excluded] of entries) {
			const data = adjusted[file];
			data.b[id] = data.b[id].filter((_, index) => !excluded.has(index));
			data.branchMap[id].locations = data.branchMap[id].locations.filter((_, index) => !excluded.has(index));
			if (data.b[id].length === 0) {
				delete data.b[id];
				delete data.branchMap[id];
			}
		}
	function summarize(data) {
		const map = createCoverageMap(data);
		const packages = Object.fromEntries(
			workspaces.map((directory) => {
				const files = Object.fromEntries(
					Object.entries(data).filter(([file]) =>
						path.relative(root, file).replaceAll("\\", "/").startsWith(`${directory}/`),
					),
				);
				assert(Object.keys(files).length > 0, `Package has no measured source: ${directory}`);
				return [directory, createCoverageMap(files).getCoverageSummary().toJSON()];
			}),
		);
		return { total: map.getCoverageSummary().toJSON(), packages };
	}
	const original = summarize(raw),
		eligible = summarize(adjusted);
	const missing = Object.fromEntries(
		metrics.map((metric) => [metric, eligible.total[metric].total - eligible.total[metric].covered]),
	);
	const passed = Object.values(missing).every((count) => count === 0);
	const result = {
		passed,
		measuredModules: sourceFiles.length,
		raw: original,
		adjusted: eligible,
		missing,
		exemptions,
	};
	writeFileSync(resultsFile, JSON.stringify(result, null, 2) + "\n");
	const report = [
		"# Full coverage gate",
		"",
		`Gate: ${passed ? "passed" : "not reached"}. All ${sourceFiles.length} runtime TypeScript modules remain measured.`,
		"",
		"| Metric | Raw | After proven exceptions | Remaining counters |",
		"| --- | ---: | ---: | ---: |",
		...metrics.map(
			(metric) =>
				`| ${metric} | ${original.total[metric].pct}% | ${eligible.total[metric].pct}% | ${missing[metric]} |`,
		),
		"",
		"## Proven exceptions",
		"",
		"Each exception is bound to the reviewed source hash. An executed counter, changed source or missing counter rejects the proof. Raw coverage files are unchanged.",
		"",
		"| Source | Counter | Proof |",
		"| --- | --- | --- |",
		...exemptions.map(
			(entry) => `| ${entry.file}:${entry.location.start.line} | ${entry.metric}: ${entry.name} | ${entry.proof} |`,
		),
		"",
		"Only the listed counters are exempt. Every other gap remains in the gate.",
		"",
	];
	writeFileSync(reportFile, report.join("\n"));
	if (!silent)
		console.log(
			JSON.stringify({
				passed,
				measuredModules: result.measuredModules,
				exemptions: exemptions.length,
				raw: Object.fromEntries(metrics.map((metric) => [metric, original.total[metric].pct])),
				adjusted: Object.fromEntries(metrics.map((metric) => [metric, eligible.total[metric].pct])),
				missing,
			}),
		);
	return result;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
	if (!runCoverageFull().passed) process.exitCode = 1;
}
