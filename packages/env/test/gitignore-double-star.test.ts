import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { getOrThrow } from "@evu/env";
import { createLocalEnv } from "@evu/env/node";
import { createMemoryTransportPair, createRemoteEnv } from "@evu/env/remote";
import { serveEnv } from "@evu/env/server";
import { expect, test } from "vitest";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

test.skipIf(process.platform === "win32").each([
	{
		pattern: "src/a**b/file.txt",
		paths: ["src/ab/file.txt", "src/axb/file.txt", "src/a/b/file.txt", "src/a/deep/b/file.txt"],
	},
	{
		pattern: "src/prefix**/file.txt",
		paths: ["src/prefix/file.txt", "src/prefixX/file.txt", "src/prefix/deep/file.txt"],
	},
	{
		pattern: "src/**/file.txt",
		paths: ["src/file.txt", "src/nested/file.txt", "src/deep/nested/file.txt", "other/file.txt"],
	},
])("local and remote listings match Git for $pattern", async ({ pattern, paths }) => {
	const cwd = await makeTempDir("evu-ignore-double-star-");
	const gitEnv = { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
	execFileSync("git", ["init", "--quiet", cwd], { env: gitEnv });
	await writeFile(join(cwd, ".gitignore"), `${pattern}\n`);
	for (const path of paths) {
		await mkdir(dirname(join(cwd, path)), { recursive: true });
		await writeFile(join(cwd, path), "ordinary fixture");
	}
	const ignored = execFileSync(
		"git",
		["-C", cwd, "-c", "core.excludesFile=/dev/null", "check-ignore", "--no-index", "-z", "--stdin"],
		{ env: gitEnv, input: `${paths.join("\0")}\0`, encoding: "utf8" },
	)
		.split("\0")
		.filter(Boolean);
	const expected = paths.filter((path) => !ignored.includes(path)).sort();
	const local = createLocalEnv({ cwd });
	const pair = createMemoryTransportPair();
	const served = serveEnv(local, pair.server);
	const remote = createRemoteEnv(pair.client, { cwd });
	try {
		for (const env of [local, remote]) {
			const listed = getOrThrow(await env.listFiles!(".", undefined, context)).entries.map((entry) => entry.path);
			expect(listed.filter((path) => paths.includes(path)).sort()).toEqual(expected);
		}
	} finally {
		await remote.close();
		await served.close();
	}
});
