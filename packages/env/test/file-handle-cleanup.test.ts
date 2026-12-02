import type { Dir, Dirent } from "node:fs";
import { mkdtemp, readFile, rm, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context, withAbortSignal, type Context } from "@evu/core/context";
import { afterEach, expect, test, vi } from "vitest";
import {
	getOrThrow,
	type BinaryReader,
	type DirReader,
	FileError,
	type Result,
	type TextLineReader,
} from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

const boundary = vi.hoisted(
	(): {
		file?: (handle: FileHandle) => void;
		directory?: (dir: Dir) => void;
		stat?: (path: string) => void;
	} => ({}),
);
vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		async open(...args: Parameters<typeof fs.open>) {
			const handle = await fs.open(...args);
			const action = boundary.file;
			boundary.file = undefined;
			action?.(handle);
			return handle;
		},
		async opendir(...args: Parameters<typeof fs.opendir>) {
			const dir = await fs.opendir(...args);
			const action = boundary.directory;
			boundary.directory = undefined;
			action?.(dir);
			return dir;
		},
		async lstat(...args: Parameters<typeof fs.lstat>) {
			boundary.stat?.(String(args[0]));
			return fs.lstat(...args);
		},
	};
});

const directories: string[] = [];
afterEach(async () => {
	boundary.file = undefined;
	boundary.directory = undefined;
	boundary.stat = undefined;
	vi.restoreAllMocks();
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function fixture() {
	const cwd = await mkdtemp(join(tmpdir(), "evu-file-cleanup-"));
	directories.push(cwd);
	await writeFile(join(cwd, "data"), "saved data");
	return { cwd, env: new NodeExecutionEnv({ cwd }) };
}
function failingClose(resource: { close(): Promise<void> }) {
	const close = resource.close.bind(resource);
	return vi.spyOn(resource, "close").mockImplementation(async () => {
		await close();
		throw new Error("Close acknowledgement failed");
	});
}
const kinds = ["lines", "bytes", "directory"] as const;
type Kind = (typeof kinds)[number];
function reader(
	env: NodeExecutionEnv,
	kind: Kind,
	invocation: Context,
): Promise<Result<TextLineReader | BinaryReader | DirReader, FileError>> {
	if (kind === "lines") return env.openTextLineReader("data", invocation);
	if (kind === "bytes") return env.openBinaryReader("data", undefined, invocation);
	return env.openDirReader(".", invocation);
}

test.each(kinds)("a %s reader stays closed when its native close acknowledgement fails", async (kind) => {
	const { env } = await fixture();
	const closes: ReturnType<typeof failingClose>[] = [];
	boundary.file = boundary.directory = (resource: { close(): Promise<void> }) => {
		closes.push(failingClose(resource));
	};
	const value = getOrThrow(await reader(env, kind, context));
	await value.close(context);
	await value.close(context);
	expect(closes).toHaveLength(1);
	expect(closes[0]).toHaveBeenCalledOnce();
	const result =
		"readLine" in value
			? await value.readLine(context)
			: "info" in value
				? await value.info(context)
				: await value.next(1, context);
	expect(result).toMatchObject({ ok: false, error: { code: "invalid", message: expect.stringContaining("closed") } });
});

test.each(kinds)("a %s reader cancelled during acquisition is released even when close rejects", async (kind) => {
	const { env } = await fixture(),
		abort = new AbortController();
	const closes: ReturnType<typeof failingClose>[] = [];
	boundary.file = boundary.directory = (resource: { close(): Promise<void> }) => {
		closes.push(failingClose(resource));
		abort.abort(new Error("Caller left during acquisition"));
	};
	expect(await reader(env, kind, withAbortSignal(abort.signal, context))).toMatchObject({
		ok: false,
		error: { code: "aborted" },
	});
	expect(closes).toHaveLength(1);
	expect(closes[0]).toHaveBeenCalledOnce();
});

test("a failed binary-file inspection retains its error when cleanup also fails", async () => {
	const { env } = await fixture();
	const cause = Object.assign(new Error("File metadata unavailable"), { code: "EACCES" });
	let opened: FileHandle | undefined;
	boundary.file = (handle) => {
		opened = handle;
		failingClose(handle);
		vi.spyOn(handle, "stat").mockRejectedValue(cause);
	};
	expect(await env.openBinaryReader("data", undefined, context)).toMatchObject({
		ok: false,
		error: { code: "permission_denied", cause },
	});
	expect(opened?.fd).toBe(-1);
});

test("readTextLines returns a file read failure and closes its acquired handle", async () => {
	const { env, cwd } = await fixture();
	const cause = Object.assign(new Error("File data unavailable"), { code: "EIO", path: join(cwd, "data") });
	let opened: FileHandle | undefined;
	boundary.file = (handle) => {
		opened = handle;
		vi.spyOn(handle, "read").mockRejectedValueOnce(cause);
	};
	try {
		const result = await env.readTextLines("data", undefined, context);
		expect(result).toMatchObject({ ok: false, error: { code: "unknown", path: join(cwd, "data") } });
		if (result.ok) throw new Error("Expected line reading to fail");
		expect(result.error).toBeInstanceOf(FileError);
		expect(result.error.cause).toBe(cause);
		expect(opened?.fd).toBe(-1);
		expect(getOrThrow(await env.readTextLines("data", undefined, context))).toEqual(["saved data"]);
	} finally {
		await opened?.close();
	}
});

test.each(["flush", "truncate"] as const)(
	"a completed file %s retains its result when handle cleanup rejects",
	async (operation) => {
		const { env, cwd } = await fixture();
		const closes: ReturnType<typeof failingClose>[] = [];
		boundary.file = (handle) => closes.push(failingClose(handle));
		expect(
			operation === "flush" ? await env.flushFile("data", context) : await env.truncateFile("data", 5, context),
		).toEqual({ ok: true, value: undefined });
		expect(closes[0]).toHaveBeenCalledOnce();
		expect(await readFile(join(cwd, "data"), "utf8")).toBe(operation === "flush" ? "saved data" : "saved");
	},
);

test.each(["disappeared", "denied"] as const)(
	"a paged directory read handles an entry that becomes %s before inspection",
	async (mode) => {
		const { env, cwd } = await fixture();
		if (mode === "disappeared")
			boundary.directory = (dir) => {
				const read: () => Promise<Dirent | null> = dir.read.bind(dir);
				vi.spyOn(dir, "read").mockImplementation(async () => {
					const entry = await read();
					if (entry?.name === "data") await rm(join(cwd, "data"));
					return entry;
				});
			};
		else
			boundary.stat = (path) => {
				if (path === join(cwd, "data")) throw Object.assign(new Error("Entry is private"), { code: "EACCES" });
			};
		const listing = getOrThrow(await env.openDirReader(".", context));
		try {
			expect(await listing.next(10, context)).toMatchObject(
				mode === "disappeared"
					? { ok: true, value: { entries: [], done: true } }
					: { ok: false, error: { code: "permission_denied", path: join(cwd, "data") } },
			);
		} finally {
			await listing.close(context);
		}
	},
);
