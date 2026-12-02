import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

async function fixture(use) {
	const root = await mkdtemp(join(tmpdir(), "evu-package-boundary-"));
	try {
		const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
		await writeFile(join(root, "package.json"), JSON.stringify(manifest));
		await mkdir(join(root, "scripts"));
		await copyFile(new URL("../scripts/check-packages.mjs", import.meta.url), join(root, "scripts/check-packages.mjs"));
		for (const workspace of manifest.workspaces) {
			await mkdir(join(root, workspace, "src"), { recursive: true });
			await copyFile(new URL(`../${workspace}/package.json`, import.meta.url), join(root, workspace, "package.json"));
		}
		await use(root, () =>
			spawnSync(process.execPath, [join(root, "scripts/check-packages.mjs")], { encoding: "utf8" }),
		);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

test("the package graph passes its dependency check", async () => {
	await fixture(async (_root, run) => assert.equal(run().status, 0));
});

test("package boundary checks ignore imports shown in comments", async () => {
	await fixture(async (root, run) => {
		await writeFile(
			join(root, "packages/telemetry/src/examples.ts"),
			'// A consumer can import { createEngine } from "@evu/engine".\nexport const api = 1;\n',
		);
		await writeFile(
			join(root, "packages/agent/src/examples.ts"),
			'/*\nexport { postgresBackend } from "@evu/engine/postgres";\nimport "node:fs";\n*/\nexport const api = 1;\n',
		);
		await writeFile(
			join(root, "packages/engine/src/examples.ts"),
			'/*\nimport "node:fs";\n*/\nexport const api = 1;\n',
		);
		const result = run();
		assert.equal(result.status, 0, result.stderr);
	});
});

for (const [owner, dependency] of [
	["telemetry", "core"],
	["core", "ai"],
	["core", "engine"],
	["env", "engine"],
	["env", "agent"],
	["engine", "ai"],
	["engine", "agent"],
	["images", "engine"],
	["codemode", "core"],
	["agent", "tools"],
	["tools", "engine"],
	["tools", "codemode"],
]) {
	test(`${owner} cannot import ${dependency} source`, async () => {
		await fixture(async (root, run) => {
			const file = join(root, "packages", owner, "src/forbidden.ts");
			await mkdir(dirname(file), { recursive: true });
			await writeFile(file, `import "@evu/${dependency}";`);
			const result = run();
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, new RegExp(`forbidden source dependency @evu/${dependency}`));
		});
	});
}

for (const [owner, dependency, field] of [
	["ai", "engine", "peerDependencies"],
	["core", "engine", "optionalDependencies"],
]) {
	test(`${owner} cannot declare ${dependency} in ${field}`, async () => {
		await fixture(async (root, run) => {
			const file = join(root, "packages", owner, "package.json");
			const manifest = JSON.parse(await readFile(file, "utf8"));
			manifest[field] = { ...manifest[field], [`@evu/${dependency}`]: manifest.version };
			await writeFile(file, JSON.stringify(manifest));
			const result = run();
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, new RegExp(`forbidden ${field} entry @evu/${dependency}`));
		});
	});
}

test("agent source rejects non-deterministic Promise.race and Promise.any", async () => {
	await fixture(async (root, run) => {
		const file = join(root, "packages/agent/src/nondet.ts");
		await writeFile(file, "export const x = Promise.race([Promise.resolve(1)]);\n");
		const result = run();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /forbidden non-deterministic Promise\.race\/Promise\.any/);
	});
	await fixture(async (root, run) => {
		const file = join(root, "packages/agent/src/nondet-any.ts");
		await writeFile(file, "export const x = Promise.any([Promise.resolve(1)]);\n");
		const result = run();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /forbidden non-deterministic Promise\.race\/Promise\.any/);
	});
	await fixture(async (root, run) => {
		const file = join(root, "packages/agent/src/comment-ok.ts");
		await writeFile(file, '// Promise.race is forbidden\nexport const msg = "Promise.race";\n');
		assert.equal(run().status, 0);
	});
});

test("agent core source rejects static imports of optional leaf packages, node-only subpaths, and Node built-ins", async () => {
	await fixture(async (root, run) => {
		const file = join(root, "packages/agent/src/bad-opt.ts");
		await writeFile(
			file,
			'import { openNodeSqliteJournalBackend } from "@evu/engine/sqlite/node";\nexport const s = openNodeSqliteJournalBackend;\n',
		);
		const result = run();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /static import of optional\/node-only dependency @evu\/engine\/sqlite\/node/);
	});
	await fixture(async (root, run) => {
		const file = join(root, "packages/agent/src/bad-opt-type.ts");
		await writeFile(file, 'import type { PostgresPool } from "@evu/engine/postgres";\nexport type P = PostgresPool;\n');
		const result = run();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /static import of optional\/node-only dependency @evu\/engine\/postgres/);
	});
	await fixture(async (root, run) => {
		const file = join(root, "packages/agent/src/bad-node.ts");
		await writeFile(file, 'import { randomUUID } from "node:crypto";\nexport const id = () => randomUUID();\n');
		const result = run();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /static Node built-in import node:crypto/);
	});
	await fixture(async (root, run) => {
		const file = join(root, "packages/agent/src/good-opt.ts");
		await writeFile(file, 'export const load = () => import("@evu/engine/postgres");\n');
		assert.equal(run().status, 0);
	});
});

test("engine portable source rejects static Node built-in imports outside node/conformance subpaths", async () => {
	await fixture(async (root, run) => {
		const file = join(root, "packages/engine/src/bad-node.ts");
		await writeFile(file, 'import { readFileSync } from "node:fs";\nexport const r = readFileSync;\n');
		const result = run();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /static Node built-in import node:fs breaks portable @evu\/engine/);
	});
});

test("package verification checks the complete declared archive inventory before installing", async () => {
	const root = await mkdtemp(join(tmpdir(), "evu-package-checksums-"));
	try {
		await mkdir(join(root, "packages"));
		const names = ["packages/one.tgz", "packages/two.tgz", "packages/extra.tgz"];
		await writeFile(
			join(root, "package.json"),
			JSON.stringify({ dependencies: { "@evu/one": `file:./${names[0]}`, "@evu/two": `file:./${names[1]}` } }),
		);
		const sums = await Promise.all(
			names.map(async (name) => {
				const content = `Fixture bytes for ${name}`;
				await writeFile(join(root, name), content);
				return `${createHash("sha256").update(content).digest("hex")}  ${name}`;
			}),
		);
		const installer = join(root, "fixture-installer.mjs");
		await writeFile(installer, 'console.log("fixture install reached"); process.exit(42);\n');
		const script = new URL("../scripts/verify-packages.mjs", import.meta.url);
		const verify = async (checksums) => {
			await writeFile(join(root, "SHA256SUMS"), checksums.join("\n") + "\n");
			return spawnSync(process.execPath, [fileURLToPath(script), root], {
				cwd: root,
				encoding: "utf8",
				env: { ...process.env, npm_execpath: installer, TMPDIR: root },
			});
		};
		const complete = await verify(sums.slice(0, 2));
		assert.match(complete.stdout, /fixture install reached/, complete.stderr);
		assert.match(complete.stderr, /Verification failed with exit code 42/);
		for (const [checksums, error] of [
			[[sums[0]], /Missing archive checksums/],
			[[], /Missing archive checksums/],
			[[sums[0], sums[1], sums[1]], /Unexpected or duplicate archive checksum/],
			[sums, /Unexpected or duplicate archive checksum/],
			[[sums[0], `${"0".repeat(64)}  ${names[1]}`], /AssertionError.*packages\/two\.tgz/],
		]) {
			const rejected = await verify(checksums);
			assert.equal(rejected.status, 1);
			assert.doesNotMatch(rejected.stdout, /fixture install reached/);
			assert.match(rejected.stderr, error);
		}
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
