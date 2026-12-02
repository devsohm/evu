import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
	copyFile,
	link,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	rename,
	rm,
	symlink,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { runCoverageFull } from "../scripts/coverage-full.mjs";
import { coverageProofs } from "../scripts/coverage-proofs.mjs";

const run = promisify(execFile),
	root = fileURLToPath(new URL("..", import.meta.url));
const location = (line, column = 0, end = column + 1) => ({
	start: { line, column },
	end: { line, column: end },
});
const json = (file, data) => writeFile(file, JSON.stringify(data));
const lifecycleProofs = coverageProofs.filter(
	(proof) =>
		!["refresh-loop-error", "streaming-json-private-root", "json-control-character", "response-id-splits"].includes(
			proof.id,
		),
);
function measured(file, line) {
	return {
		path: file,
		statementMap: { 0: location(line) },
		s: { 0: 1 },
		fnMap: { 0: { name: "live", decl: location(line), loc: location(line) } },
		f: { 0: 1 },
		branchMap: {
			0: {
				type: "if",
				loc: location(line),
				locations: [location(line), location(line)],
			},
		},
		b: { 0: [1, 1] },
	};
}
const proofCounterId = (proof, index) => {
	const counter = proof.counters[index];
	const first =
		counter.metric === "branches"
			? proof.counters.findIndex(
					(other) =>
						other.metric === "branches" &&
						JSON.stringify([other.start, other.end]) === JSON.stringify([counter.start, counter.end]),
				)
			: index;
	return (
		100 +
		coverageProofs.slice(0, coverageProofs.indexOf(proof)).reduce((sum, prior) => sum + prior.counters.length, 0) +
		first
	);
};
let sharedBasePromise;
async function getSharedBase() {
	if (sharedBasePromise) return sharedBasePromise;
	sharedBasePromise = (async () => {
		const directory = await mkdtemp(join(tmpdir(), "evu-full-coverage-base-"));
		for (const folder of ["scripts", "packages/sample/src", "packages/ai/src/utils", "packages/ai/src/auth/oauth"])
			await mkdir(join(directory, folder), { recursive: true });
		for (const file of ["coverage-full.mjs", "coverage-proofs.mjs"])
			await copyFile(join(root, "scripts", file), join(directory, "scripts", file));
		await mkdir(join(directory, "node_modules"));
		await symlink(
			join(root, "node_modules/istanbul-lib-coverage"),
			join(directory, "node_modules/istanbul-lib-coverage"),
			process.platform === "win32" ? "junction" : "dir",
		);
		await json(join(directory, "package.json"), {
			workspaces: ["packages/env", "packages/sample", "packages/ai"],
		});
		const relData = {};
		const addFile = async (relative, content) => {
			const target = join(directory, relative);
			await mkdir(join(target, ".."), { recursive: true });
			if (content !== undefined) await writeFile(target, content);
			else await copyFile(join(root, relative), target);
			if (relative.endsWith(".ts")) relData[relative] = measured(relative, 1);
		};
		await addFile("packages/sample/src/main.ts", "export const read = () => 42;\n");
		const parser = "packages/ai/src/utils/streaming-json.ts";
		await addFile(parser);
		for (const [id, line, column, left, right, values] of [
			[20, 111, 20, 48, 56, [1, 0]],
			[21, 117, 35, 62, 81, [1, 0]],
		]) {
			relData[parser].branchMap[id] = {
				type: "cond-expr",
				loc: location(line, column, null),
				locations: [location(line, left, right), location(line, right, null)],
			};
			relData[parser].b[id] = values;
		}
		relData[parser].branchMap[22] = {
			type: "if",
			loc: location(266, 1, null),
			locations: [location(266, 1, null), { start: {}, end: {} }],
		};
		relData[parser].b[22] = [0, 1];
		relData[parser].statementMap[20] = location(266, 31, null);
		relData[parser].s[20] = 0;
		const jsonRepair = "packages/ai/src/utils/json-parse.ts";
		await addFile(jsonRepair);
		relData[jsonRepair].branchMap[1] = {
			type: "binary-expr",
			loc: location(17, 16, 76),
			locations: [location(17, 16, 76), { start: {}, end: {} }],
		};
		relData[jsonRepair].b[1] = [1, 0];
		const responseIds = "packages/ai/src/api/openai/responses-shared.ts",
			messageTypes = "packages/ai/src/types.ts";
		await addFile(responseIds);
		await addFile(messageTypes);
		const responseProof = coverageProofs.find((proof) => proof.id === "response-id-splits");
		assert(responseProof);
		for (const [index, counter] of responseProof.counters.entries()) {
			const loc = { start: counter.start, end: counter.end };
			const kind = index === 3 ? "binary-expr" : "default-arg";
			relData[responseIds].branchMap[index + 1] = {
				type: kind,
				loc,
				locations: kind === "default-arg" ? [loc] : [loc, loc],
			};
			relData[responseIds].b[index + 1] = kind === "default-arg" ? [0] : [1, 0];
		}
		const refresh = "packages/ai/src/auth/oauth/kimi-coding.ts";
		await addFile(refresh);
		relData[refresh].branchMap[1] = {
			type: "binary-expr",
			loc: location(122, 7, null),
			locations: [location(122, 7, 15), location(122, 15, null)],
		};
		relData[refresh].b[1] = [1, 0];
		for (const proof of lifecycleProofs) {
			for (const source of [proof, ...(proof.dependencies ?? [])]) {
				if (relData[source.file]) continue;
				await addFile(source.file);
			}
			const target = proof.file;
			for (const [index, counter] of proof.counters.entries()) {
				const id = proofCounterId(proof, index),
					loc = { start: counter.start, end: counter.end };
				if (counter.metric === "functions") {
					relData[target].fnMap[id] = { name: counter.name, decl: loc, loc };
					relData[target].f[id] = 0;
				} else if (counter.metric === "statements") {
					relData[target].statementMap[id] = loc;
					relData[target].s[id] = 0;
				} else {
					const arms = Math.max(
						2,
						...proof.counters.flatMap((other, otherIndex) =>
							other.metric === "branches" && proofCounterId(proof, otherIndex) === id ? [other.arm + 1] : [],
						),
					);
					relData[target].branchMap[id] ??= {
						type: arms > 2 ? "switch" : "binary-expr",
						loc,
						locations: Array.from({ length: arms }, () => loc),
					};
					relData[target].b[id] ??= Array.from({ length: arms }, () => 1);
					relData[target].b[id][counter.arm] = 0;
				}
			}
		}
		return { directory, relData: JSON.stringify(relData) };
	})();
	return sharedBasePromise;
}

after(async () => {
	if (sharedBasePromise) {
		const base = await sharedBasePromise;
		await rm(base.directory, { recursive: true, force: true });
	}
});

const dirLinkType = process.platform === "win32" ? "junction" : "dir";
async function mirrorDir(srcDir, dstDir, mutatePath, prefix = "") {
	await mkdir(dstDir, { recursive: true });
	const entries = await readdir(srcDir, { withFileTypes: true });
	await Promise.all(
		entries.map(async (entry) => {
			const src = join(srcDir, entry.name),
				dst = join(dstDir, entry.name),
				rel = prefix ? `${prefix}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				await mirrorDir(src, dst, mutatePath, rel);
			} else if (rel === mutatePath || process.platform === "win32") {
				await copyFile(src, dst);
			} else {
				await link(src, dst);
			}
		}),
	);
}

async function fixture(mutateRelative) {
	const base = await getSharedBase();
	const directory = await mkdtemp(join(tmpdir(), "evu-full-coverage-"));
	await mkdir(join(directory, "coverage"));
	await mkdir(join(directory, "scripts"));
	await copyFile(join(base.directory, "package.json"), join(directory, "package.json"));
	await copyFile(join(base.directory, "scripts/coverage-full.mjs"), join(directory, "scripts/coverage-full.mjs"));
	await copyFile(join(base.directory, "scripts/coverage-proofs.mjs"), join(directory, "scripts/coverage-proofs.mjs"));
	await symlink(join(base.directory, "node_modules"), join(directory, "node_modules"), dirLinkType);
	if (mutateRelative) {
		await mirrorDir(join(base.directory, "packages"), join(directory, "packages"), mutateRelative, "packages");
	} else {
		await symlink(join(base.directory, "packages"), join(directory, "packages"), dirLinkType);
	}
	const parsed = JSON.parse(base.relData);
	const data = {};
	for (const [relative, entry] of Object.entries(parsed)) {
		const full = join(directory, relative);
		entry.path = full;
		data[full] = entry;
	}
	const coverage = join(directory, "coverage/coverage-final.json");
	await json(coverage, data);
	return {
		directory,
		nodeEnv: join(directory, "packages/env/src/local/node.ts"),
		sample: join(directory, "packages/sample/src/main.ts"),
		parser: join(directory, "packages/ai/src/utils/streaming-json.ts"),
		jsonRepair: join(directory, "packages/ai/src/utils/json-parse.ts"),
		responseIds: join(directory, "packages/ai/src/api/openai/responses-shared.ts"),
		messageTypes: join(directory, "packages/ai/src/types.ts"),
		refresh: join(directory, "packages/ai/src/auth/oauth/kimi-coding.ts"),
		data,
		coverage,
		command: join(directory, "scripts/coverage-full.mjs"),
	};
}

test("the full gate reports reviewed exceptions while retaining raw coverage", async () => {
	const f = await fixture();
	try {
		const before = await readFile(f.coverage, "utf8");
		await run(process.execPath, [f.command]);
		const report = JSON.parse(await readFile(join(f.directory, "coverage/full-coverage.json")));
		const modules = Object.keys(f.data).length;
		assert.equal(report.passed, true);
		assert.equal(report.measuredModules, modules);
		assert.equal(report.raw.total.functions.total, modules);
		assert.equal(report.raw.total.functions.covered, modules);
		assert.equal(report.adjusted.total.functions.total, modules);
		assert.deepEqual(
			report.exemptions.filter((item) => item.metric === "functions"),
			[],
		);
		assert.deepEqual(report.missing, {
			lines: 0,
			branches: 0,
			functions: 0,
			statements: 0,
		});
		assert.equal(
			report.exemptions.length,
			coverageProofs.reduce((total, proof) => total + proof.counters.length, 0),
		);
		for (const metrics of Object.values(report.adjusted.packages))
			for (const metric of ["lines", "branches", "functions", "statements"]) assert.equal(metrics[metric].pct, 100);
		assert.equal(await readFile(f.coverage, "utf8"), before);
		assert.match(
			await readFile(join(f.directory, "coverage/full-coverage.md"), "utf8"),
			/Raw coverage files are unchanged/,
		);
	} finally {
		await rm(f.directory, { recursive: true, force: true });
	}
});

for (const metric of ["s", "f", "b"])
	test(`the gate still fails for an unapproved ${metric} gap in another package`, async () => {
		const f = await fixture();
		try {
			if (metric === "b") f.data[f.sample].b[0][1] = 0;
			else f.data[f.sample][metric][0] = 0;
			await json(f.coverage, f.data);
			await assert.rejects(run(process.execPath, [f.command]), (error) => error.code === 1);
			const report = JSON.parse(await readFile(join(f.directory, "coverage/full-coverage.json")));
			assert.equal(report.passed, false);
			assert.equal(
				report.exemptions.length,
				coverageProofs.reduce((total, proof) => total + proof.counters.length, 0),
			);
			assert.equal(report.missing[metric === "s" ? "statements" : metric === "f" ? "functions" : "branches"], 1);
		} finally {
			await rm(f.directory, { recursive: true, force: true });
		}
	});

describe("coverage proof lifecycle checks", { concurrency: true }, () => {
	for (const proof of lifecycleProofs)
		for (const { defect, index } of [
			{ defect: "source changed", index: 0 },
			...proof.counters.map((_, index) => ({
				defect: "counter executed",
				index,
			})),
		])
			test(`${proof.id} rejects ${defect} (${index})`, async () => {
				const f = await fixture(defect === "source changed" ? proof.file : undefined);
				try {
					assert.equal(runCoverageFull(f.directory, { silent: true }).passed, true);
					const target = join(f.directory, proof.file);
					if (defect === "source changed") await writeFile(target, "changed");
					else {
						const counter = proof.counters[index],
							id = proofCounterId(proof, index);
						if (counter.metric === "functions") f.data[target].f[id] = 1;
						else if (counter.metric === "statements") f.data[target].s[id] = 1;
						else f.data[target].b[id][counter.arm] = 1;
						await json(f.coverage, f.data);
					}
					assert.throws(
						() => runCoverageFull(f.directory, { silent: true }),
						defect === "source changed" ? /source changed/ : /counter executed/,
					);
					await assert.rejects(readFile(join(f.directory, "coverage/full-coverage.json")), { code: "ENOENT" });
				} finally {
					await rm(f.directory, { recursive: true, force: true });
				}
			});
});

for (const id of [
	"shell-private-serialized-write-admission",
	"line-scanner-private-selected-range",
	"completions-single-grammar-close",
	"anthropic-strict-error-inheritance",
	"completions-private-cache-content",
	"repaired-streaming-json-null-result",
	"anthropic-final-block-variants",
	"completions-final-block-variants",
	"catalog-generation-timestamp",
	"kimi-native-json-credential-errors",
])
	test(`${id} rejects each changed dependency`, async () => {
		const proof = coverageProofs.find((item) => item.id === id);
		assert(proof);
		const f = await fixture();
		try {
			for (const dependency of proof.dependencies) {
				const target = join(f.directory, dependency.file),
					source = await readFile(target),
					original = await readFile(join(root, dependency.file));
				await writeFile(target, "changed");
				assert.deepEqual(await readFile(join(root, dependency.file)), original);
				await assert.rejects(run(process.execPath, [f.command]), (error) => error.code === 1);
				await writeFile(target, source);
				await run(process.execPath, [f.command]);
			}
		} finally {
			await rm(f.directory, { recursive: true, force: true });
		}
	});

test("an open regular file retains its kind and contents after its pathname is replaced and removed", async () => {
	const directory = await mkdtemp(join(tmpdir(), "evu-file-kind-"));
	const original = join(directory, "original");
	const moved = join(directory, "moved");
	await writeFile(original, "original contents");
	const handle = await open(original, "r");
	try {
		const before = await handle.stat();
		expectRegular(before);
		await rename(original, moved);
		await writeFile(original, "replacement contents");
		await unlink(moved);
		const after = await handle.stat();
		expectRegular(after);
		assert.equal(after.ino, before.ino);
		assert.equal(after.size, Buffer.byteLength("original contents"));
		assert.equal(await handle.readFile("utf8"), "original contents");
		assert.equal(await readFile(original, "utf8"), "replacement contents");
	} finally {
		await handle.close();
		await rm(directory, { recursive: true, force: true });
	}
	function expectRegular(stat) {
		assert.equal(stat.isFile(), true);
		assert.equal(stat.isDirectory(), false);
		assert.equal(stat.isSymbolicLink(), false);
	}
});

describe("invalid coverage rejection checks", { concurrency: true }, () => {
	for (const [scenario, message] of [
		["changed source", /source changed/],
		["executed target", /counter executed/],
		["missing proof counter", /missing or ambiguous/],
		["ambiguous proof counter", /missing or ambiguous/],
		["missing module", /every runtime source/],
		["negative count", /Invalid coverage counter/],
		["incomplete map", /Counter map mismatch/],
		["incomplete branch", /Branch counter map mismatch/],
		["changed refresh loop", /source changed/],
		["executed refresh fallback", /counter executed/],
		["changed ID converter", /source changed/],
		["changed ID contract", /source changed/],
		["executed ID fallback 0", /counter executed/],
		["executed ID fallback 1", /counter executed/],
		["executed ID fallback 2", /counter executed/],
		["executed ID fallback 3", /counter executed/],
		["changed character caller", /source changed/],
		["executed character fallback", /counter executed/],
		["changed parser invariants", /source changed/],
		["executed parser root fallback", /counter executed/],
		["executed parser root return", /counter executed/],
	])
		test(`invalid coverage rejects ${scenario} and removes an earlier passing report`, async () => {
			const mutated = {
				"changed source": "packages/env/src/local/node.ts",
				"changed refresh loop": "packages/ai/src/auth/oauth/kimi-coding.ts",
				"changed ID converter": "packages/ai/src/api/openai/responses-shared.ts",
				"changed ID contract": "packages/ai/src/types.ts",
				"changed character caller": "packages/ai/src/utils/json-parse.ts",
				"changed parser invariants": "packages/ai/src/utils/streaming-json.ts",
			}[scenario];
			const f = await fixture(mutated);
			try {
				assert.equal(runCoverageFull(f.directory, { silent: true }).passed, true);
				const flushProof = lifecycleProofs.find((proof) => proof.id === "native-flush-handle-kind");
				assert(flushProof);
				const flushStmtCounter = proofCounterId(flushProof, 1);
				if (scenario === "changed source") await writeFile(f.nodeEnv, (await readFile(f.nodeEnv, "utf8")) + "\n");
				if (scenario === "executed target") f.data[f.nodeEnv].s[flushStmtCounter] = 1;
				if (scenario === "missing proof counter") {
					delete f.data[f.nodeEnv].s[flushStmtCounter];
					delete f.data[f.nodeEnv].statementMap[flushStmtCounter];
				}
				if (scenario === "ambiguous proof counter") {
					f.data[f.nodeEnv].statementMap[18] = f.data[f.nodeEnv].statementMap[flushStmtCounter];
					f.data[f.nodeEnv].s[18] = 0;
				}
				if (scenario === "missing module") delete f.data[f.sample];
				if (scenario === "negative count") f.data[f.sample].s[0] = -1;
				if (scenario === "incomplete map") delete f.data[f.sample].s[0];
				if (scenario === "incomplete branch") f.data[f.sample].b[0].pop();
				if (scenario === "changed refresh loop") await writeFile(f.refresh, "changed");
				if (scenario === "executed refresh fallback") f.data[f.refresh].b[1][1] = 1;
				if (scenario === "changed ID converter") await writeFile(f.responseIds, "changed");
				if (scenario === "changed ID contract") await writeFile(f.messageTypes, "changed");
				for (let index = 0; index < 4; index++)
					if (scenario === "executed ID fallback " + index) f.data[f.responseIds].b[index + 1][index === 3 ? 1 : 0] = 1;

				if (scenario === "changed character caller") await writeFile(f.jsonRepair, "changed");
				if (scenario === "executed character fallback") f.data[f.jsonRepair].b[1][1] = 1;
				if (scenario === "changed parser invariants") await writeFile(f.parser, "changed");
				if (scenario === "executed parser root fallback") f.data[f.parser].b[20][1] = 1;
				if (scenario === "executed parser root return") f.data[f.parser].s[20] = 1;
				await json(f.coverage, f.data);
				assert.throws(() => runCoverageFull(f.directory, { silent: true }), message);
				await assert.rejects(readFile(join(f.directory, "coverage/full-coverage.json")), { code: "ENOENT" });
				await assert.rejects(readFile(join(f.directory, "coverage/full-coverage.md")), { code: "ENOENT" });
			} finally {
				await rm(f.directory, { recursive: true, force: true });
			}
		});
});
