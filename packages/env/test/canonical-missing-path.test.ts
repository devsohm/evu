import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join, parse, sep } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { getOrThrow } from "@evu/env";
import { createLocalEnv } from "@evu/env/node";
import { createMemoryTransportPair, createRemoteEnv } from "@evu/env/remote";
import { serveEnv } from "@evu/env/server";
import { expect, test } from "vitest";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

async function fixture(mode: string) {
	const cwd = await makeTempDir("evu-canonical-missing-");
	const local = createLocalEnv({ cwd });
	const pair = createMemoryTransportPair();
	const served = serveEnv(local, pair.server);
	const remote = createRemoteEnv(pair.client, { cwd });
	return {
		cwd,
		env: mode === "local" ? local : remote,
		async close() {
			await remote.close();
			await served.close();
		},
	};
}

test.each(["local", "remote"])("%s canonicalPath resolves a missing suffix only when requested", async (mode) => {
	const app = await fixture(mode);
	try {
		const root = parse(app.cwd).root;
		expect(getOrThrow(await app.env.canonicalPath(root, context, { allowMissing: true }))).toBe(await realpath(root));
		expect(await app.env.canonicalPath("future/sub/file", context)).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});
		expect(await app.env.canonicalPath("future/sub/file", context, { allowMissing: false })).toMatchObject({
			ok: false,
			error: { code: "not_found" },
		});
		expect(getOrThrow(await app.env.canonicalPath("future/sub/file", context, { allowMissing: true }))).toBe(
			join(await realpath(app.cwd), "future/sub/file"),
		);
		const existing = join(app.cwd, "existing");
		await writeFile(existing, "contents");
		expect(getOrThrow(await app.env.canonicalPath("existing", context, { allowMissing: true }))).toBe(
			await realpath(existing),
		);
	} finally {
		await app.close();
	}
});

test.each(["local", "remote"])("%s accepts an empty path and a cwd with a trailing separator", async (mode) => {
	const app = await fixture(mode);
	try {
		expect(getOrThrow(await app.env.canonicalPath("", context))).toBe(await realpath(app.cwd));
		await writeFile(join(app.cwd, "note.txt"), "from the working directory");
		app.env.cwd = `${app.cwd}${sep}`;
		expect(getOrThrow(await app.env.readTextFile("note.txt", context))).toBe("from the working directory");
	} finally {
		await app.close();
	}
});

test.skipIf(process.platform === "win32").each(["local", "remote"])(
	"%s canonicalPath follows dangling file and directory links before the referent exists",
	async (mode) => {
		const app = await fixture(mode);
		try {
			const canonicalCwd = await realpath(app.cwd);
			await symlink("future/file", join(app.cwd, "link"));
			await symlink("link", join(app.cwd, "second-link"));
			await symlink("future/sub", join(app.cwd, "directory-link"));
			for (const name of ["link", "second-link"]) {
				expect(await app.env.canonicalPath(name, context)).toMatchObject({ ok: false, error: { code: "not_found" } });
				expect(getOrThrow(await app.env.canonicalPath(name, context, { allowMissing: true }))).toBe(
					join(canonicalCwd, "future/file"),
				);
			}
			expect(getOrThrow(await app.env.canonicalPath("directory-link/child", context, { allowMissing: true }))).toBe(
				join(canonicalCwd, "future/sub/child"),
			);
			await mkdir(join(app.cwd, "future/sub"), { recursive: true });
			await writeFile(join(app.cwd, "stage"), "published through link");
			getOrThrow(await app.env.commitStagedFile!("stage", "second-link", context));
			expect(await readFile(join(app.cwd, "future/file"), "utf8")).toBe("published through link");
			expect((await lstat(join(app.cwd, "link"))).isSymbolicLink()).toBe(true);
			expect((await lstat(join(app.cwd, "second-link"))).isSymbolicLink()).toBe(true);
			expect((await readdir(app.cwd)).some((name) => name.includes("evu-upload-"))).toBe(false);
		} finally {
			await app.close();
		}
	},
);

test.skipIf(process.platform === "win32").each(["local", "remote"])(
	"%s canonicalPath preserves non-directory and link-loop errors with allowMissing",
	async (mode) => {
		const app = await fixture(mode);
		try {
			await writeFile(join(app.cwd, "file"), "regular file");
			await symlink("cycle-b", join(app.cwd, "cycle-a"));
			await symlink("cycle-a", join(app.cwd, "cycle-b"));
			expect(await app.env.canonicalPath("file/child", context, { allowMissing: true })).toMatchObject({
				ok: false,
				error: { code: "not_directory" },
			});
			expect(await app.env.canonicalPath("cycle-a", context, { allowMissing: true })).toMatchObject({
				ok: false,
				error: { code: "unknown" },
			});
		} finally {
			await app.close();
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
	"allowMissing preserves a native parent permission failure",
	async () => {
		const app = await fixture("remote");
		const locked = join(app.cwd, "locked");
		await mkdir(locked);
		await chmod(locked, 0o000);
		try {
			expect(await app.env.canonicalPath("locked/child", context, { allowMissing: true })).toMatchObject({
				ok: false,
				error: { code: "permission_denied" },
			});
		} finally {
			await chmod(locked, 0o700);
			await app.close();
		}
	},
);

test.skipIf(process.platform === "win32").each(["local", "remote"])(
	"%s file operations preserve a required relative directory before ..",
	async (mode) => {
		const app = await fixture(mode);
		try {
			await writeFile(join(app.cwd, "existing"), "original");
			await writeFile(join(app.cwd, "stage"), "replacement");
			const path = "missing/../existing";
			const missing = { ok: false, error: { code: "not_found" } };
			await expect(readFile(`${app.cwd}/${path}`)).rejects.toMatchObject({ code: "ENOENT" });
			expect.soft(await app.env.canonicalPath(path, context)).toMatchObject(missing);
			expect.soft(await app.env.canonicalPath(path, context, { allowMissing: true })).toMatchObject(missing);
			expect.soft(await app.env.readTextFile(path, context)).toMatchObject(missing);
			expect.soft(await app.env.commitStagedFile!("stage", path, context)).toMatchObject(missing);
			expect.soft(await readFile(join(app.cwd, "existing"), "utf8")).toBe("original");
			expect.soft(await readFile(join(app.cwd, "stage"), "utf8").catch(() => undefined)).toBe("replacement");
		} finally {
			await app.close();
		}
	},
);

test.skipIf(process.platform === "win32").each(["local", "remote"])(
	"%s resolves .. from the directory reached through a symlink",
	async (mode) => {
		const app = await fixture(mode);
		try {
			await mkdir(join(app.cwd, "nested", "child"), { recursive: true });
			await writeFile(join(app.cwd, "target"), "original sibling");
			await writeFile(join(app.cwd, "nested", "target"), "nested entry");
			await writeFile(join(app.cwd, "stage"), "replacement");
			await symlink("nested/child", join(app.cwd, "alias"), "dir");
			const path = "alias/../target";
			const nativePath = `${app.cwd}/${path}`;
			const contents = await readFile(nativePath, "utf8");
			expect.soft(getOrThrow(await app.env.canonicalPath(path, context))).toBe(await realpath(nativePath));
			expect.soft(getOrThrow(await app.env.readTextFile(path, context))).toBe(contents);
			expect.soft(getOrThrow(await app.env.readTextLines(path, undefined, context))).toEqual([contents]);
			expect.soft(new TextDecoder().decode(getOrThrow(await app.env.readBinaryFile(path, context)))).toBe(contents);
			getOrThrow(await app.env.commitStagedFile!("stage", path, context));
			expect.soft(await readFile(join(app.cwd, "target"), "utf8")).toBe("original sibling");
			expect.soft(await readFile(join(app.cwd, "nested", "target"), "utf8")).toBe("replacement");
		} finally {
			await app.close();
		}
	},
);

test.skipIf(process.platform === "win32").each(["local", "remote"])(
	"%s file mutations follow the same symlink parent traversal as reads",
	async (mode) => {
		const app = await fixture(mode);
		try {
			await mkdir(join(app.cwd, "nested", "child"), { recursive: true });
			await writeFile(join(app.cwd, "target"), "sibling contents");
			await symlink("nested/child", join(app.cwd, "alias"), "dir");
			const path = "alias/../target";
			getOrThrow(await app.env.writeFile(path, "before", context));
			expect(getOrThrow(await app.env.readTextFile(path, context))).toBe("before");
			getOrThrow(await app.env.appendFile(path, " after", context));
			getOrThrow(await app.env.truncateFile(path, 8, context));
			getOrThrow(await app.env.flushFile(path, context));
			expect(await readFile(join(app.cwd, "nested", "target"), "utf8")).toBe("before a");
			const directory = "alias/../result";
			getOrThrow(await app.env.createDir(directory, undefined, context));
			getOrThrow(await app.env.renameFile(path, directory + "/file", context));
			expect(await readFile(join(app.cwd, "nested", "result", "file"), "utf8")).toBe("before a");
			getOrThrow(await app.env.remove(directory, { recursive: true }, context));
			expect(await readdir(join(app.cwd, "nested"))).toEqual(["child"]);
			expect(await readFile(join(app.cwd, "target"), "utf8")).toBe("sibling contents");
		} finally {
			await app.close();
		}
	},
);

test.skipIf(process.platform === "win32").each(["local", "remote"])(
	"%s preserves native traversal before publishing through a missing component followed by ..",
	async (mode) => {
		const app = await fixture(mode);
		try {
			await writeFile(join(app.cwd, "existing"), "old contents");
			await writeFile(join(app.cwd, "stage"), "published contents");
			await symlink("missing/../existing", join(app.cwd, "alias"));
			await expect(writeFile(join(app.cwd, "alias"), "native write")).rejects.toMatchObject({ code: "ENOENT" });
			expect(await app.env.canonicalPath("alias", context, { allowMissing: true })).toMatchObject({
				ok: false,
				error: { code: "not_found" },
			});
			expect(await app.env.commitStagedFile!("stage", "alias", context)).toMatchObject({
				ok: false,
				error: { code: "not_found" },
			});
			expect(await readFile(join(app.cwd, "existing"), "utf8")).toBe("old contents");
			expect(await readFile(join(app.cwd, "stage"), "utf8")).toBe("published contents");
			await mkdir(join(app.cwd, "missing"));
			expect(getOrThrow(await app.env.canonicalPath("alias", context, { allowMissing: true }))).toBe(
				await realpath(join(app.cwd, "alias")),
			);
			getOrThrow(await app.env.commitStagedFile!("stage", "alias", context));
			expect(await readFile(join(app.cwd, "existing"), "utf8")).toBe("published contents");
			expect((await lstat(join(app.cwd, "alias"))).isSymbolicLink()).toBe(true);
		} finally {
			await app.close();
		}
	},
);

test.skipIf(process.platform === "win32")(
	"hidden link cycles settle within the bounded child lifetime",
	async () => {
		const cwd = await makeTempDir("evu-canonical-loop-");
		await symlink("missing/../link", join(cwd, "link"));
		const source = `
import { BACKGROUND_CONTEXT as context } from '@evu/core/context';
import { createLocalEnv } from '@evu/env/node';
import { createMemoryTransportPair, createRemoteEnv } from '@evu/env/remote';
import { serveEnv } from '@evu/env/server';
const local = createLocalEnv({ cwd: ${JSON.stringify(cwd)} });
const pair = createMemoryTransportPair();
const served = serveEnv(local, pair.server);
const remote = createRemoteEnv(pair.client, { cwd: ${JSON.stringify(cwd)} });
const results = [];
try {
 for (const env of [local, remote]) for (const path of ['link', 'link/child']) {
  const result = await env.canonicalPath(path, context, { allowMissing: true });
  results.push(result.ok ? { ok: true } : { ok: false, code: result.error.code });
 }
} finally { await remote.close(); await served.close(); }
process.stdout.write(JSON.stringify(results));
`;
		const child = spawnSync(process.execPath, ["--conditions=source", "--input-type=module", "-e", source], {
			cwd: process.cwd(),
			timeout: 10_000,
			encoding: "utf8",
		});
		expect(child.error).toBeUndefined();
		expect(child.status, child.stderr).toBe(0);
		expect(JSON.parse(child.stdout)).toEqual(Array.from({ length: 4 }, () => ({ ok: false, code: "invalid" })));
		const local = createLocalEnv({ cwd });
		const pair = createMemoryTransportPair();
		const served = serveEnv(local, pair.server);
		const remote = createRemoteEnv(pair.client, { cwd });
		try {
			for (const env of [local, remote])
				for (const path of ["link", "link/child"])
					expect(await env.canonicalPath(path, context, { allowMissing: true })).toMatchObject({
						ok: false,
						error: { code: "invalid" },
					});
		} finally {
			await remote.close();
			await served.close();
		}
	},
	15_000,
);

test.skipIf(process.platform === "win32").each(["local", "remote"])(
	"%s staged commits retain native directory requirements in dangling link targets",
	async (mode) => {
		const app = await fixture(mode);
		try {
			for (const { name, linkTarget } of [
				{ name: "dot", linkTarget: "dot-directory/." },
				{ name: "slash", linkTarget: "slash-directory/" },
			]) {
				await symlink(linkTarget, join(app.cwd, name));
				await writeFile(join(app.cwd, "stage"), "retained staged contents");
				await expect(writeFile(join(app.cwd, name), "native write")).rejects.toMatchObject({
					code: expect.stringMatching(/^(ENOENT|EISDIR)$/),
				});
				expect(await app.env.commitStagedFile!("stage", name, context)).toMatchObject({
					ok: false,
					error: { code: "not_found" },
				});
				expect(await readFile(join(app.cwd, "stage"), "utf8")).toBe("retained staged contents");
				await mkdir(join(app.cwd, `${name}-directory`));
				expect(await app.env.commitStagedFile!("stage", name, context)).toMatchObject({
					ok: false,
					error: { code: "is_directory" },
				});
				expect((await lstat(join(app.cwd, name))).isSymbolicLink()).toBe(true);
			}
		} finally {
			await app.close();
		}
	},
);
