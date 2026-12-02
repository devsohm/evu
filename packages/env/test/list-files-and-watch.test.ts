import { execFileSync } from "node:child_process";
import { chmod, mkdir, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { describe, expect, it, vi } from "vitest";
import { getOrThrow, type FileChange } from "../src/index.ts";
import { createLocalEnv } from "../src/local/node.ts";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/env listFiles, scanLines, and filesystem watching", () => {
	it("respects gitignore globs, symlinks, exclude, maxBytes, timeout, and non-directory errors", async () => {
		const dir = await makeTempDir("evu-env-list-");
		const env = createLocalEnv({ cwd: dir });
		await writeFile(
			join(dir, ".gitignore"),
			"# comment\n\n**/nested/*.tmp\ndocs/**\nfile?.bak\nfoo+bar.txt\n/root-only.txt\n!\n",
		);
		getOrThrow(await env.writeFile("a/nested/skip.tmp", "x", BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("a/nested/keep.txt", "x", BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("docs/sub/page.md", "x", BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("file1.bak", "x", BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("foo+bar.txt", "x", BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("root-only.txt", "x", BACKGROUND_CONTEXT));
		getOrThrow(await env.writeFile("skip-me/inside.txt", "x", BACKGROUND_CONTEXT));
		await symlink(join(dir, "a/nested/keep.txt"), join(dir, "link.txt"));

		const listed = getOrThrow(await env.listFiles(".", { exclude: ["skip-me"] }, BACKGROUND_CONTEXT));
		const paths = listed.entries.map((e) => e.path);
		expect(paths).toContain("a/nested/keep.txt");
		expect(paths).toContain("link.txt");
		expect(paths).not.toContain("a/nested/skip.tmp");
		expect(paths).not.toContain("docs/sub/page.md");
		expect(paths).not.toContain("file1.bak");
		expect(paths).not.toContain("foo+bar.txt");
		expect(paths).not.toContain("root-only.txt");
		expect(paths).not.toContain("skip-me");

		const byBytes = getOrThrow(await env.listFiles(".", { maxBytes: 40 }, BACKGROUND_CONTEXT));
		expect(byBytes.truncated).toBe(true);

		const invalidTimeout = await env.listFiles(".", { timeoutMs: -1 }, BACKGROUND_CONTEXT);
		expect(invalidTimeout.ok).toBe(false);
		if (!invalidTimeout.ok) expect(invalidTimeout.error.code).toBe("invalid");

		const notDir = await env.listFiles("a/nested/keep.txt", undefined, BACKGROUND_CONTEXT);
		expect(notDir.ok).toBe(false);
		if (!notDir.ok) expect(notDir.error.code).toBe("not_directory");
	});

	it("handles scanLines invalid ranges, listFiles deadlines, unlink races, and native watch exclusions", async () => {
		const dir = await makeTempDir("evu-env-local-edges-");
		const env = createLocalEnv({ cwd: dir, watch: { pollIntervalMs: 10 } });

		getOrThrow(await env.writeFile("lines.txt", "a\nb\nc\n", BACKGROUND_CONTEXT));
		const binReader = getOrThrow(await env.openBinaryReader("lines.txt", undefined, BACKGROUND_CONTEXT));
		const badRange = await binReader.scanLines({ startLine: 5, endLine: 2 }, BACKGROUND_CONTEXT);
		expect(badRange.ok).toBe(false);
		await binReader.close(BACKGROUND_CONTEXT);

		const subDir = join(dir, "many");
		await mkdir(subDir);
		for (let i = 0; i < 15; i++) await writeFile(join(subDir, `f-${String(i).padStart(2, "0")}.txt`), "x");
		let nowCalls = 0;
		const realNow = Date.now;
		vi.spyOn(Date, "now").mockImplementation(() => {
			nowCalls++;
			return nowCalls <= 2 ? 1000 : 5000;
		});
		const timedOut = getOrThrow(await env.listFiles("many", { timeoutMs: 10 }, BACKGROUND_CONTEXT));
		expect(timedOut.truncated).toBe(true);
		vi.restoreAllMocks();
		expect(Date.now).toBe(realNow);

		const raceDir = join(dir, "race");
		const nestedA = join(raceDir, "a");
		await mkdir(nestedA, { recursive: true });
		for (let i = 0; i < 200; i++) await writeFile(join(nestedA, `nested-${String(i).padStart(3, "0")}.txt`), "x");
		await writeFile(join(raceDir, "z-vanish.txt"), "gone");
		const listPromise = env.listFiles("race", { gitignore: false }, BACKGROUND_CONTEXT);
		await new Promise((r) => setTimeout(r, 1));
		await unlink(join(raceDir, "z-vanish.txt")).catch(() => {});
		const raced = getOrThrow(await listPromise);
		expect(raced.entries.some((e) => e.path === "z-vanish.txt")).toBe(false);

		const watchRoot = join(dir, "wroot");
		const watchSub = join(watchRoot, "sub");
		await mkdir(watchSub, { recursive: true });
		await writeFile(join(watchRoot, ".hidden"), "h");
		await writeFile(join(watchRoot, "skip.txt"), "s");
		const realTarget = join(dir, "real-file.txt");
		await writeFile(realTarget, "v1");
		const linkTarget = join(dir, "link-file.txt");
		await symlink(realTarget, linkTarget);

		const changes: FileChange[] = [];
		const watcher = getOrThrow(
			await env.watch(
				[{ path: watchRoot, recursive: true, exclude: { hidden: true, names: ["skip.txt"] } }, { path: linkTarget }],
				(c) => changes.push(c),
				BACKGROUND_CONTEXT,
			),
		);
		const excluded = [join(watchRoot, "skip.txt"), join(watchRoot, ".hidden"), join(dir, "sibling-outside.txt")];
		const reportedPaths = () => changes.flatMap((change) => (change.kind === "paths" ? change.paths : []));
		try {
			for (const path of excluded) await writeFile(path, "excluded change");
			await writeFile(realTarget, "changed target");
			await rm(watchSub, { recursive: true, force: true });
			await expect.poll(reportedPaths).toEqual(expect.arrayContaining([linkTarget, watchSub]));
			expect(reportedPaths().filter((path) => excluded.includes(path))).toEqual([]);
			expect(changes.some((change) => change.kind === "failed")).toBe(false);
		} finally {
			await watcher.stop(BACKGROUND_CONTEXT);
			await env.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("handles anchored gitignores, symlinked roots, directory permissions, FIFOs, and broken symlink ancestors", async () => {
		const windows = process.platform === "win32";
		const dir = await makeTempDir("evu-env-nested-list-");
		await mkdir(join(dir, ".git"), { recursive: true });
		await writeFile(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
		await mkdir(join(dir, "sub", "deep"), { recursive: true });
		await writeFile(join(dir, ".gitignore"), "**/**/**/ignored-glob.tmp\n");
		await writeFile(join(dir, "sub", ".gitignore"), "/only-here.txt\n");
		await writeFile(join(dir, "only-here.txt"), "root-kept\n");
		await writeFile(join(dir, "sub", "only-here.txt"), "sub-ignored\n");
		await writeFile(join(dir, "sub", "deep", "only-here.txt"), "deep-kept\n");
		await writeFile(join(dir, "sub", "deep", "ignored-glob.tmp"), "skip\n");
		await mkdir(join(dir, "sub", "no-read"), { recursive: true });
		await writeFile(join(dir, "sub", "no-read", "secret.txt"), "x\n");
		await mkdir(join(dir, "sub", "deep", ".gitignore"), { recursive: true });
		const linkRoot = join(dir, "symlink-root");
		await symlink(dir, linkRoot);
		const unreadableRoot = join(dir, "unreadable-root");
		await mkdir(unreadableRoot, { recursive: true });
		await writeFile(join(unreadableRoot, "present.txt"), "x\n");
		if (!windows) {
			await chmod(join(dir, "sub", "no-read"), 0o000);
			await chmod(unreadableRoot, 0o000);
		}
		const envForList = createLocalEnv({ cwd: dir });
		try {
			const listed = getOrThrow(
				await envForList.listFiles(linkRoot, { hidden: true, gitignore: true }, BACKGROUND_CONTEXT),
			);
			const paths = listed.entries.map((e) => e.path);
			expect(paths).toContain("only-here.txt");
			expect(paths).not.toContain("sub/only-here.txt");
			expect(paths).toContain("sub/deep/only-here.txt");
			expect(paths).not.toContain("sub/deep/ignored-glob.tmp");
			expect(paths).not.toContain(".git");
			const truncNested = getOrThrow(
				await envForList.listFiles(join(dir, "sub"), { maxEntries: 2, gitignore: false }, BACKGROUND_CONTEXT),
			);
			expect(truncNested.truncated).toBe(true);
			const nativeNames = await readdir(unreadableRoot).catch((error: unknown) => {
				expect(error).toMatchObject({ code: expect.stringMatching(/^(EACCES|EPERM)$/) });
			});
			const rootListing = await envForList.listFiles(unreadableRoot, undefined, BACKGROUND_CONTEXT);
			if (nativeNames) {
				expect(getOrThrow(rootListing).entries.map((entry) => entry.path)).toEqual(nativeNames);
			} else {
				expect(rootListing).toMatchObject({ ok: false, error: { code: "permission_denied" } });
			}
		} finally {
			if (!windows) {
				await chmod(join(dir, "sub", "no-read"), 0o755);
				await chmod(unreadableRoot, 0o755);
			}
			await envForList.cleanup(BACKGROUND_CONTEXT);
		}

		const dir2 = await makeTempDir("evu-env-fifo-");
		const sub = join(dir2, "sub");
		await mkdir(sub, { recursive: true });
		await writeFile(join(sub, "hello.txt"), "hi");
		const fifoPath = join(dir2, "pipe.fifo");
		if (!windows) execFileSync("mkfifo", [fifoPath]);

		const local = createLocalEnv({ cwd: dir2 });
		expect((await local.listFiles(dir2, { maxEntries: -1 }, BACKGROUND_CONTEXT)).ok).toBe(false);
		expect((await local.listFiles(dir2, { maxBytes: -1 }, BACKGROUND_CONTEXT)).ok).toBe(false);
		const listed = getOrThrow(await local.listFiles(dir2, {}, BACKGROUND_CONTEXT));
		expect(listed.entries.map((entry) => entry.path)).toEqual(["sub", "sub/hello.txt"]);
		for (let i = 0; i < 40; i++) {
			await mkdir(join(dir2, `d${i}`), { recursive: true });
			await writeFile(join(dir2, `d${i}`, "f.txt"), "x");
		}
		const nowSpy = vi.spyOn(Date, "now");
		nowSpy.mockReturnValueOnce(1000).mockReturnValueOnce(2000);
		try {
			const immediateTimeout = getOrThrow(await local.listFiles(dir2, { timeoutMs: 0 }, BACKGROUND_CONTEXT));
			expect(immediateTimeout.truncated).toBe(true);
		} finally {
			nowSpy.mockRestore();
		}

		const linkSub = join(dir2, "link-sub");
		await symlink(sub, linkSub);
		const brokenAncestor = join(dir2, "broken-link");
		await symlink(join(dir2, "nonexistent-target"), brokenAncestor);
		const targets = [{ path: join(linkSub, "hello.txt") }, { path: join(brokenAncestor, "file.txt") }];
		if (!windows) targets.push({ path: fifoPath });
		const w1 = getOrThrow(await local.watch(targets, () => {}, BACKGROUND_CONTEXT));
		await w1.stop(BACKGROUND_CONTEXT);
		await local.cleanup(BACKGROUND_CONTEXT);
	});

	it("walks ancestor .gitignore up to .git root, loads .git/info/exclude, and matches glob character classes", async () => {
		const repo = await makeTempDir("evu-env-git-ancestors-");
		await mkdir(join(repo, ".git", "info"), { recursive: true });
		await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
		await writeFile(join(repo, ".git", "info", "exclude"), "secret.txt\n/packages/app/excluded-anchored.txt\n");
		await writeFile(
			join(repo, ".gitignore"),
			[
				"*.tmp",
				"/packages/app/root-anchored.txt",
				"item[abc].log",
				"num[0-9].log",
				"nonum[!0-9].log",
				"caret[^a-c].log",
				"literal[unclosed.txt",
			].join("\n"),
		);
		await mkdir(join(repo, "packages", "app", "sub"), { recursive: true });
		await writeFile(join(repo, "packages", ".gitignore"), "/app/parent-anchored.txt\n");
		await writeFile(join(repo, "packages", "app", ".gitignore"), "!secret.txt\n");
		await writeFile(join(repo, "packages", "app", "secret.txt"), "re-included by child");
		await writeFile(join(repo, "packages", "app", "excluded-anchored.txt"), "excluded");
		await writeFile(join(repo, "packages", "app", "root-anchored.txt"), "ignored by git root");
		await writeFile(join(repo, "packages", "app", "parent-anchored.txt"), "ignored by packages/.gitignore");
		await writeFile(join(repo, "packages", "app", "drop.tmp"), "ignored");
		await writeFile(join(repo, "packages", "app", "itemb.log"), "ignored");
		await writeFile(join(repo, "packages", "app", "itemz.log"), "kept");
		await writeFile(join(repo, "packages", "app", "num7.log"), "ignored");
		await writeFile(join(repo, "packages", "app", "numx.log"), "kept");
		await writeFile(join(repo, "packages", "app", "nonuma.log"), "ignored");
		await writeFile(join(repo, "packages", "app", "nonum5.log"), "kept");
		await writeFile(join(repo, "packages", "app", "caretz.log"), "ignored");
		await writeFile(join(repo, "packages", "app", "caretb.log"), "kept");
		await writeFile(join(repo, "packages", "app", "literal[unclosed.txt"), "ignored");
		await writeFile(join(repo, "packages", "app", "sub", "ok.ts"), "kept");

		const env = createLocalEnv({ cwd: join(repo, "packages", "app") });
		const listed = getOrThrow(await env.listFiles(".", undefined, BACKGROUND_CONTEXT));
		const paths = listed.entries.map((e) => e.path);

		expect(paths).toContain("secret.txt");
		expect(paths).toContain("itemz.log");
		expect(paths).toContain("numx.log");
		expect(paths).toContain("nonum5.log");
		expect(paths).toContain("caretb.log");
		expect(paths).toContain("sub/ok.ts");

		expect(paths).not.toContain("excluded-anchored.txt");
		expect(paths).not.toContain("root-anchored.txt");
		expect(paths).not.toContain("parent-anchored.txt");
		expect(paths).not.toContain("drop.tmp");
		expect(paths).not.toContain("itemb.log");
		expect(paths).not.toContain("num7.log");
		expect(paths).not.toContain("nonuma.log");
		expect(paths).not.toContain("caretz.log");
		expect(paths).not.toContain("literal[unclosed.txt");

		await env.cleanup(BACKGROUND_CONTEXT);
	});

	it("returns empty for gitignored ancestor roots and handles .gitignore backslash escapes", async () => {
		const repo = await makeTempDir("evu-env-git-esc-");
		await mkdir(join(repo, ".git"), { recursive: true });
		await writeFile(join(repo, ".git", "HEAD"), "ref: refs/heads/main\n");
		await writeFile(
			join(repo, ".gitignore"),
			"build/\n\\#note.txt\n\\!bang.txt\nkeep-space\\ \ntrail-space   \n\\\\bs.txt\n",
		);
		await mkdir(join(repo, "build", "nested"), { recursive: true });
		await writeFile(join(repo, "build", "out.js"), "ignored");
		await writeFile(join(repo, "build", "nested", "deep.js"), "ignored");
		await writeFile(join(repo, "#note.txt"), "ignored");
		await writeFile(join(repo, "!bang.txt"), "ignored");
		await writeFile(join(repo, "keep-space "), "ignored");
		await writeFile(join(repo, "trail-space"), "ignored");
		await writeFile(join(repo, "bs.txt"), "kept");
		if (process.platform !== "win32") await writeFile(join(repo, "\\bs.txt"), "ignored");
		await writeFile(join(repo, "visible.txt"), "kept");

		const env = createLocalEnv({ cwd: repo });
		try {
			expect(getOrThrow(await env.listFiles("build", undefined, BACKGROUND_CONTEXT)).entries).toEqual([]);
			expect(getOrThrow(await env.listFiles("build/nested", undefined, BACKGROUND_CONTEXT)).entries).toEqual([]);
			expect(getOrThrow(await env.listFiles(".git", { hidden: true }, BACKGROUND_CONTEXT)).entries).toEqual([]);
			const rootPaths = getOrThrow(await env.listFiles(".", undefined, BACKGROUND_CONTEXT)).entries.map((e) => e.path);
			expect(rootPaths).toEqual([".gitignore", "bs.txt", "visible.txt"]);
			const noHiddenPaths = getOrThrow(await env.listFiles(".", { hidden: false }, BACKGROUND_CONTEXT)).entries.map(
				(e) => e.path,
			);
			expect(noHiddenPaths).toEqual(["bs.txt", "visible.txt"]);
			const noGitignorePaths = getOrThrow(
				await env.listFiles(".", { gitignore: false }, BACKGROUND_CONTEXT),
			).entries.map((e) => e.path);
			expect(noGitignorePaths.some((p) => p === ".git" || p.startsWith(".git/"))).toBe(false);
		} finally {
			await env.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it.skipIf(process.platform === "win32")("matches a literal backslash in a rooted ignore rule", async () => {
		const repo = await makeTempDir("evu-env-git-backslash-");
		await mkdir(join(repo, ".git"));
		await mkdir(join(repo, "nested"));
		await writeFile(join(repo, ".gitignore"), "/nested/ignored\\\\name.txt\n");
		await writeFile(join(repo, "nested", "ignored\\name.txt"), "ignored");
		await writeFile(join(repo, "nested", "visible.txt"), "visible");
		const env = createLocalEnv({ cwd: repo });
		try {
			const paths = getOrThrow(await env.listFiles(".", undefined, BACKGROUND_CONTEXT)).entries.map(
				(entry) => entry.path,
			);
			expect(paths).toEqual([".gitignore", "nested", "nested/visible.txt"]);
		} finally {
			await env.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("budgets maxBytes as utf8 path length plus two bytes per entry", async () => {
		const dir = await makeTempDir("evu-env-bytes-");
		await writeFile(join(dir, "a"), "1");
		await writeFile(join(dir, "b"), "2");
		await writeFile(join(dir, "c"), "3");
		const env = createLocalEnv({ cwd: dir });
		try {
			const exactTwo = getOrThrow(await env.listFiles(".", { maxBytes: 6 }, BACKGROUND_CONTEXT));
			expect(exactTwo.entries.map((e) => e.path)).toEqual(["a", "b"]);
			expect(exactTwo.truncated).toBe(true);

			const exactThree = getOrThrow(await env.listFiles(".", { maxBytes: 9 }, BACKGROUND_CONTEXT));
			expect(exactThree.entries.map((e) => e.path)).toEqual(["a", "b", "c"]);
			expect(exactThree.truncated).toBe(false);
		} finally {
			await env.cleanup(BACKGROUND_CONTEXT);
		}
	});
});
