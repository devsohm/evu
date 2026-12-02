import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { getOrThrow } from "@evu/env";
import { createLocalEnv } from "@evu/env/node";
import { createMemoryTransportPair, createRemoteEnv } from "@evu/env/remote";
import { serveEnv } from "@evu/env/server";
import { expect, test } from "vitest";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"a remote chunked write to an existing write-only file preserves its writable mode",
	async () => {
		const cwd = await makeTempDir("evu-write-only-");
		const pair = createMemoryTransportPair();
		const served = serveEnv(createLocalEnv({ cwd }), pair.server);
		const remote = createRemoteEnv(pair.client, { cwd, chunkBytes: 4 });
		for (const name of ["direct", "chunked"]) {
			await writeFile(join(cwd, name), "old contents");
			await chmod(join(cwd, name), 0o200);
		}
		try {
			getOrThrow(await remote.writeFile("direct", "updated contents", context));
			getOrThrow(await remote.writeFile("chunked", new TextEncoder().encode("updated contents"), context));
			for (const name of ["direct", "chunked"]) {
				expect((await stat(join(cwd, name))).mode & 0o777).toBe(0o200);
				await chmod(join(cwd, name), 0o600);
				expect(await readFile(join(cwd, name), "utf8")).toBe("updated contents");
			}
		} finally {
			await remote.close();
			await served.close();
		}
	},
);

test.skipIf(process.platform === "win32")("local and remote listings match Git's literal glob escapes", async () => {
	const cwd = await makeTempDir("evu-ignore-literals-");
	const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
	execFileSync("git", ["init", "--quiet", cwd], { env: gitEnv });
	await writeFile(
		join(cwd, ".gitignore"),
		"literal\\*.txt\nfile\\?.txt\nbracket\\[one\\].txt\n\\\\backslash.txt\n\\#hash\n\\!bang\nspace\\ \n\\**/**/hidden.txt\ntrailing\\\n",
	);
	const names = [
		"literal*.txt",
		"literalX.txt",
		"file?.txt",
		"fileX.txt",
		"bracket[one].txt",
		"bracketo.txt",
		"\\backslash.txt",
		"#hash",
		"!bang",
		"space ",
		"*prefix/nested/hidden.txt",
		"prefix/nested/hidden.txt",
		"trailing\\",
	];
	for (const name of names) {
		await mkdir(dirname(join(cwd, name)), { recursive: true });
		await writeFile(join(cwd, name), "regular controlled file");
	}
	const ignored = execFileSync(
		"git",
		["-C", cwd, "-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "-z", "--stdin"],
		{ env: gitEnv, input: `${names.join("\0")}\0`, encoding: "utf8" },
	)
		.split("\0")
		.filter(Boolean);
	expect(ignored).toEqual([
		"literal*.txt",
		"file?.txt",
		"bracket[one].txt",
		"\\backslash.txt",
		"#hash",
		"!bang",
		"space ",
		"*prefix/nested/hidden.txt",
	]);
	const local = createLocalEnv({ cwd });
	const pair = createMemoryTransportPair();
	const served = serveEnv(local, pair.server);
	const remote = createRemoteEnv(pair.client, { cwd });
	try {
		for (const env of [local, remote]) {
			const entries = getOrThrow(await env.listFiles!(".", undefined, context)).entries.map((entry) => entry.path);
			expect(entries.filter((path) => names.includes(path)).sort()).toEqual(
				names.filter((name) => !ignored.includes(name)).sort(),
			);
		}
	} finally {
		await remote.close();
		await served.close();
	}
});

test.each([
	{ kind: "unrecognized", marker: "old worktree metadata\n" },
	{ kind: "dangling", marker: "gitdir: missing-worktree\n" },
])("honors local ignores with a $kind .git marker", async ({ marker }) => {
	const cwd = await makeTempDir("evu-ignore-broken-worktree-");
	await writeFile(join(cwd, ".git"), marker);
	await writeFile(join(cwd, ".gitignore"), "draft.txt\n");
	await writeFile(join(cwd, "draft.txt"), "local draft");
	await writeFile(join(cwd, "notes.txt"), "visible notes");
	const env = createLocalEnv({ cwd });
	const listing = getOrThrow(await env.listFiles(".", undefined, context));
	expect(listing.entries.map((entry) => entry.path)).toEqual([".gitignore", "notes.txt"]);
});

test.skipIf(process.platform === "win32")(
	"linked worktree listings match Git for exclude files, BOMs, and digit classes",
	async () => {
		const main = await makeTempDir("evu-ignore-main-");
		const cwd = await makeTempDir("evu-ignore-worktree-");
		const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
		execFileSync("git", ["init", "--quiet", main], { env: gitEnv });
		const gitDir = join(main, ".git", "worktrees", "linked");
		await mkdir(gitDir, { recursive: true });
		await writeFile(join(cwd, ".git"), `gitdir: ${relative(cwd, gitDir)}\n`);
		await writeFile(join(gitDir, "HEAD"), "ref: refs/heads/linked\n");
		await writeFile(join(gitDir, "commondir"), "../..\n");
		await writeFile(join(main, ".git", "info", "exclude"), "/shared.log\n/keep.log\n");
		await writeFile(
			join(cwd, ".gitignore"),
			"\uFEFFbom.log\nlog[[:digit:]].txt\nmix[[:digit:]ab].txt\nnonnum[![:digit:]].txt\n!keep.log\n",
		);
		const paths = [
			"bom.log",
			"log1.txt",
			"logX.txt",
			"log١.txt",
			"mix9.txt",
			"mixa.txt",
			"mixX.txt",
			"nonnum1.txt",
			"nonnumX.txt",
			"shared.log",
			"keep.log",
		];
		for (const path of paths) await writeFile(join(cwd, path), "ordinary fixture");
		const ignored = execFileSync(
			"git",
			["-C", cwd, "-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "-z", "--stdin"],
			{ env: gitEnv, input: `${paths.join("\0")}\0`, encoding: "utf8" },
		)
			.split("\0")
			.filter(Boolean);
		expect(ignored).toEqual(["bom.log", "log1.txt", "mix9.txt", "mixa.txt", "nonnumX.txt", "shared.log"]);
		const local = createLocalEnv({ cwd });
		const pair = createMemoryTransportPair();
		const served = serveEnv(local, pair.server);
		const remote = createRemoteEnv(pair.client, { cwd });
		try {
			for (const env of [local, remote]) {
				const entries = getOrThrow(await env.listFiles!(".", undefined, context)).entries.map((entry) => entry.path);
				expect
					.soft(entries.filter((path) => paths.includes(path)).sort())
					.toEqual(paths.filter((path) => !ignored.includes(path)).sort());
			}
		} finally {
			await remote.close();
			await served.close();
		}
	},
);
