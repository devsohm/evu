import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { err, FileError } from "@evu/env";
import { NodeExecutionEnv } from "@evu/env/node";
import { describe, expect, it, vi } from "vitest";
import {
	createReadTool,
	formatSize,
	resolveReadToolPath,
	resolveToolPath,
	truncateHead,
	truncateHeadOf,
} from "../src/index.ts";
import { dummyCall, makeToolApi, useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/tools output truncation and path resolution", () => {
	it("formats sizes and truncates head across lines, bytes, and oversized first lines", () => {
		expect(formatSize(512)).toBe("512B");
		expect(formatSize(2048)).toBe("2.0KB");
		expect(formatSize(2 * 1048576)).toBe("2.0MB");

		expect(truncateHead("")).toMatchObject({ content: "", truncated: false, totalLines: 0 });
		expect(truncateHead("a\nb\n")).toMatchObject({ content: "a\nb\n", truncated: false, totalLines: 2 });

		const byLines = truncateHead("1\n2\n3\n4\n", { maxLines: 2, maxBytes: 100 });
		expect(byLines).toMatchObject({
			content: "1\n2",
			truncated: true,
			truncatedBy: "lines",
			outputLines: 2,
		});

		const byBytes = truncateHead("abcd\nefgh\nijkl\n", { maxLines: 10, maxBytes: 7 });
		expect(byBytes).toMatchObject({
			content: "abcd",
			truncated: true,
			truncatedBy: "bytes",
			outputLines: 1,
		});

		const firstExceeds = truncateHead("0123456789\nshort", { maxLines: 10, maxBytes: 5 });
		expect(firstExceeds).toMatchObject({
			content: "",
			truncated: true,
			truncatedBy: "bytes",
			firstLineExceedsLimit: true,
			outputLines: 0,
		});
		expect(truncateHeadOf("", { lines: 5, bytes: 100 }, { maxLines: 2, maxBytes: 100 })).toMatchObject({
			truncated: true,
			truncatedBy: "lines",
		});
		expect(truncateHeadOf("a\nb", { lines: 2, bytes: 1000 }, { maxLines: 10, maxBytes: 100 })).toMatchObject({
			truncated: true,
			truncatedBy: "bytes",
		});
	});

	it("resolves tool paths with @ prefix, NBSP, and missing read fallback", async () => {
		const dir = await makeTempDir("evu-path-utils-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const resolved = await resolveToolPath(env, "@sub\u00a0dir/file.txt", BACKGROUND_CONTEXT);
		expect(resolved).toBe(path.join(dir, "sub dir/file.txt"));

		const missing = await resolveReadToolPath(env, "does-not-exist.txt", BACKGROUND_CONTEXT);
		expect(missing).toBe(path.join(dir, "does-not-exist.txt"));
	});

	it("reads the exact Unicode filename and falls back when the exact spelling is absent", async () => {
		const dir = await makeTempDir("evu-read-exact-path-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const { api } = makeToolApi(env);
		const read = createReadTool();
		const signal = new AbortController().signal;
		const literal = path.join(dir, "weekly\u00a0report.txt");
		const ascii = path.join(dir, "weekly report.txt");
		await writeFile(literal, "literal");
		await writeFile(ascii, "normalized");

		const result = await read.execute({ path: literal }, api, dummyCall, signal);
		expect(result.structured).toBe("literal");

		await rm(literal);
		const fallback = await read.execute({ path: "@weekly\u00a0report.txt" }, api, dummyCall, signal);
		expect(fallback.structured).toBe("normalized");

		const denial = new FileError("permission_denied", "Permission denied", literal);
		vi.spyOn(env, "fileInfo").mockResolvedValueOnce(err(denial));
		await expect(read.execute({ path: literal }, api, dummyCall, signal)).rejects.toBe(denial);
	});

	it.skipIf(process.platform === "win32")(
		"reads through a directory symlink before applying a parent segment",
		async () => {
			const dir = await makeTempDir("evu-read-native-path-");
			const { api } = makeToolApi(new NodeExecutionEnv({ cwd: dir }));
			const nested = path.join(dir, "target", "nested");
			const name = "weekly\u00a0report.txt";
			await mkdir(nested, { recursive: true });
			await symlink(nested, path.join(dir, "alias"));
			await writeFile(path.join(dir, "target", name), "native file");
			await writeFile(path.join(dir, name), "lexical sibling");

			const result = await createReadTool().execute(
				{ path: "alias/../" + name },
				api,
				dummyCall,
				new AbortController().signal,
			);
			expect(result.structured).toBe("native file");
		},
	);
});
