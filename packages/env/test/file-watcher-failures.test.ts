import type { FSWatcher, PathLike, WatchListener, WatchOptionsWithStringEncoding } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { afterEach, expect, test, vi } from "vitest";
import { getOrThrow, type FileChange, type FileWatcher } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

const os = vi.hoisted(
	(): {
		failNext: string | undefined;
		handles: FSWatcher[];
		callbacks: WatchListener<string>[];
		inspect?: (operation: "stat" | "lstat" | "readdir", path: PathLike) => void;
		ignoreEvents: boolean;
	} => ({
		failNext: undefined,
		handles: [],
		callbacks: [],
		ignoreEvents: false,
	}),
);
vi.mock("node:fs", async (original) => {
	const actual = await original<typeof import("node:fs")>();
	return {
		...actual,
		watch(path: PathLike, options: WatchOptionsWithStringEncoding, callback: WatchListener<string>) {
			if (os.failNext !== undefined) {
				const code = os.failNext;
				os.failNext = undefined;
				throw Object.assign(new Error("Native watch resources exhausted"), { code });
			}
			const handle = actual.watch(path, options, (...args) => {
				if (!os.ignoreEvents) callback(...args);
			});
			os.callbacks.push(callback);
			os.handles.push(handle);
			return handle;
		},
	};
});
vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	return {
		...actual,
		stat: async (...args: Parameters<typeof actual.stat>) => {
			os.inspect?.("stat", args[0]);
			return actual.stat(...args);
		},
		lstat: async (...args: Parameters<typeof actual.lstat>) => {
			os.inspect?.("lstat", args[0]);
			return actual.lstat(...args);
		},
		readdir: async (...args: Parameters<typeof actual.readdir>) => {
			os.inspect?.("readdir", args[0]);
			return actual.readdir(...args);
		},
	};
});
const watchers: FileWatcher[] = [],
	directories: string[] = [];
afterEach(async () => {
	for (const watcher of watchers.splice(0)) await watcher.stop(context);
	for (const handle of os.handles.splice(0)) handle.close();
	os.failNext = undefined;
	os.inspect = undefined;
	os.ignoreEvents = false;
	os.callbacks = [];
	vi.unstubAllGlobals();
	vi.useRealTimers();
	for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});
async function directory() {
	const path = await mkdtemp(join(tmpdir(), "evu-watch-failures-"));
	directories.push(path);
	return path;
}

test("a denied watch root returns its file error even if ancestor metadata also fails", async () => {
	const cwd = await directory();
	let ancestorFailures = 0;
	os.inspect = (operation, path) => {
		if (operation === "lstat" && String(path) !== cwd) {
			ancestorFailures++;
			throw Object.assign(new Error("Ancestor metadata unavailable"), { code: "EIO", path: String(path) });
		}
		if (operation === "stat" && path === cwd)
			throw Object.assign(new Error("Watch root denied"), { code: "EACCES", path: cwd });
	};
	const env = new NodeExecutionEnv({ cwd, watch: { mode: "native" } });
	expect(await env.watch([{ path: ".", recursive: true }], () => {}, context)).toMatchObject({
		ok: false,
		error: { code: "permission_denied", path: cwd },
	});
	expect(ancestorFailures).toBeGreaterThan(0);
	expect(os.handles).toEqual([]);
});

test.each([
	["root", "ENOENT"],
	["root", "ENOTDIR"],
	["child", "ENOENT"],
	["child", "ENOTDIR"],
	["child", "EACCES"],
	["child", "EPERM"],
] as const)("a transient %s directory scan failure (%s) preserves later polling changes", async (kind, code) => {
	const cwd = await directory(),
		nested = join(cwd, "nested"),
		path = join(nested, "watched.txt");
	await mkdir(nested);
	await writeFile(path, "before");
	const chosen = kind === "root" ? cwd : nested;
	let failures = 0;
	os.inspect = (operation, observed) => {
		if (!failures && operation === "readdir" && observed === chosen) {
			failures++;
			throw Object.assign(new Error("Directory scan temporarily unavailable"), { code });
		}
	};
	const changes: FileChange[] = [];
	const watcher = getOrThrow(
		await new NodeExecutionEnv({ cwd, watch: { mode: "polling", pollIntervalMs: 5 } }).watch(
			[{ path: ".", recursive: true }],
			(change) => changes.push(change),
			context,
		),
	);
	watchers.push(watcher);
	expect(failures).toBe(1);
	await writeFile(path, "after directory recovery");
	await vi.waitFor(() =>
		expect(changes.flatMap((change) => (change.kind === "paths" ? change.paths : []))).toContain(path),
	);
	expect(changes.some((change) => change.kind === "failed")).toBe(false);
});

test.each(["EACCES", "EPERM", "EIO"])("a root directory scan failure (%s) rejects the initial watch", async (code) => {
	const cwd = await directory();
	os.inspect = (operation, observed) => {
		if (operation === "readdir" && observed === cwd)
			throw Object.assign(new Error("Root directory unavailable"), { code });
	};
	const result = await new NodeExecutionEnv({ cwd, watch: { mode: "polling" } }).watch(
		[{ path: ".", recursive: true }],
		() => {},
		context,
	);
	expect(result).toMatchObject({ ok: false, error: { code: code === "EIO" ? "unknown" : "permission_denied" } });
	expect(os.handles).toEqual([]);
});

test.each([
	[Object.assign(new Error("Read access lost"), { code: "EACCES" }), "permission_denied"],
	[Object.assign(new Error("Read permission lost"), { code: "EPERM" }), "permission_denied"],
	[Object.assign(new Error("Directory I/O failed"), { code: "EIO" }), "invalid"],
	[new Error("Directory provider failed"), "invalid"],
	["Directory scan failed", "invalid"],
] as const)("a later directory scan failure (%s) is normalized to %s and stops delivery", async (failure, code) => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const cwd = await directory(),
		changes: FileChange[] = [];
	const watcher = getOrThrow(
		await new NodeExecutionEnv({ cwd, watch: { mode: "polling", pollIntervalMs: 5 } }).watch(
			[{ path: ".", recursive: true }],
			(change) => changes.push(change),
			context,
		),
	);
	watchers.push(watcher);
	os.inspect = (operation, observed) => {
		if (operation === "readdir" && observed === cwd) throw failure;
	};
	await vi.waitFor(() => expect(changes).toHaveLength(1));
	expect(changes[0]).toMatchObject({
		kind: "failed",
		error: { code, message: failure instanceof Error ? failure.message : failure },
	});
	let rescans = 0;
	os.inspect = () => rescans++;
	await writeFile(join(cwd, "after-failure.txt"), "must not publish");
	await vi.advanceTimersByTimeAsync(5);
	expect(rescans).toBe(0);
	expect(changes).toHaveLength(1);
});

test("late native callbacks after stop cannot rescan or publish changes", async () => {
	const cwd = await directory(),
		changes: FileChange[] = [];
	const watcher = getOrThrow(
		await new NodeExecutionEnv({ cwd, watch: { mode: "native" } }).watch(
			[{ path: ".", recursive: true }],
			(change) => changes.push(change),
			context,
		),
	);
	watchers.push(watcher);
	const callbacks = [...os.callbacks],
		handles = [...os.handles];
	expect(callbacks.length).toBeGreaterThan(0);
	await watcher.stop(context);
	let scans = 0;
	os.inspect = () => {
		scans++;
	};
	for (const callback of callbacks) callback("change", "late.txt");
	for (const handle of handles) handle.emit("error", Object.assign(new Error("Late native failure"), { code: "EIO" }));
	await new Promise<void>((resolve) => setTimeout(resolve, 75));
	expect(scans).toBe(0);
	expect(changes).toEqual([]);
});

test.each(["native", "polling"] as const)("%s watching follows a target beneath a symlinked ancestor", async (mode) => {
	const cwd = await directory(),
		real = join(cwd, "real"),
		nested = join(real, "nested"),
		alias = join(cwd, "alias");
	await mkdir(nested, { recursive: true });
	await symlink(real, alias, "junction");
	const changes: FileChange[] = [],
		path = join(alias, "nested", "watched.txt");
	await writeFile(path, "before");
	const watcher = getOrThrow(
		await new NodeExecutionEnv({ cwd, watch: { mode, pollIntervalMs: 5 } }).watch(
			[{ path: "alias/nested", recursive: true }],
			(change) => changes.push(change),
			context,
		),
	);
	watchers.push(watcher);
	await writeFile(path, "after symlinked ancestor");
	await vi.waitFor(() =>
		expect(changes.flatMap((change) => (change.kind === "paths" ? change.paths : []))).toContain(path),
	);
	expect(changes.some((change) => change.kind === "failed")).toBe(false);
});

test.each(["root", "child", "file"] as const)(
	"a transient %s metadata failure leaves a polling watch usable",
	async (mode) => {
		const cwd = await directory();
		const path = join(cwd, "watched.txt");
		await writeFile(path, "before");
		let failures = 0;
		os.inspect = (operation, observed) => {
			const chosen = mode === "root" ? cwd : path;
			const kind = mode === "root" ? "stat" : "lstat";
			if (!failures && operation === kind && observed === chosen) {
				failures++;
				throw Object.assign(new Error("Metadata temporarily unavailable"), { code: "EIO", path: chosen });
			}
		};
		const changes: FileChange[] = [];
		const env = new NodeExecutionEnv({ cwd, watch: { mode: "polling", pollIntervalMs: 5 } });
		const watcher = getOrThrow(
			await env.watch(
				[{ path: mode === "file" ? "watched.txt" : ".", recursive: true }],
				(change) => {
					changes.push(change);
				},
				context,
			),
		);
		watchers.push(watcher);
		expect(failures).toBe(1);
		await writeFile(path, "after metadata recovery");
		await vi.waitFor(() =>
			expect(changes.flatMap((change) => (change.kind === "paths" ? change.paths : []))).toContain(path),
		);
		expect(changes.some((change) => change.kind === "failed")).toBe(false);
	},
);

test("macOS startup settling rescans for changes before native events become available", async () => {
	vi.stubGlobal("process", { ...process, platform: "darwin" });
	const cwd = await directory();
	const path = join(cwd, "before-native-event.txt");
	os.ignoreEvents = true;
	const changes: FileChange[] = [];
	const env = new NodeExecutionEnv({ cwd, watch: { mode: "native" } });
	const watcher = getOrThrow(
		await env.watch(
			[{ path: ".", recursive: true }],
			(change) => {
				changes.push(change);
			},
			context,
		),
	);
	watchers.push(watcher);
	expect(watcher.mode).toBe("native");
	await writeFile(path, "created before the first native event");
	await vi.waitFor(
		() => expect(changes.flatMap((change) => (change.kind === "paths" ? change.paths : []))).toContain(path),
		{ timeout: 1800 },
	);
	expect(changes.some((change) => change.kind === "failed")).toBe(false);
});

test("a native watcher error followed by resource exhaustion falls back to polling without losing later changes", async () => {
	const cwd = await directory(),
		path = join(cwd, "watched.txt"),
		changes: FileChange[] = [];
	await writeFile(path, "before");
	const env = new NodeExecutionEnv({ cwd, watch: { mode: "native", pollIntervalMs: 5 } });
	const watcher = getOrThrow(
		await env.watch(
			[{ path: ".", recursive: true }],
			(change) => {
				changes.push(change);
				if (change.kind === "overflow") throw new Error("Observer failure");
			},
			context,
		),
	);
	watchers.push(watcher);
	expect(watcher.mode).toBe("native");
	const handle = os.handles[0];
	if (!handle) throw new Error("No native watcher was installed");
	os.failNext = "ENOSPC";
	handle.emit("error", Object.assign(new Error("Native watcher stopped"), { code: "EIO" }));
	await vi.waitFor(() => expect(watcher.mode).toBe("polling"));
	expect(changes.filter((change) => change.kind === "overflow")).toHaveLength(1);
	await writeFile(path, "after fallback");
	await vi.waitFor(() =>
		expect(changes.flatMap((change) => (change.kind === "paths" ? change.paths : []))).toContain(path),
	);
	expect(changes.some((change) => change.kind === "failed")).toBe(false);
	await watcher.stop(context);
	await watcher.stop(context);
	const before = changes.length;
	await writeFile(path, "after stop");
	await new Promise<void>((resolve) => setTimeout(resolve, 25));
	expect(changes).toHaveLength(before);
});

test("exceeding a polling directory limit reports one failure and stops the watcher", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const cwd = await directory(),
		changes: FileChange[] = [];
	const env = new NodeExecutionEnv({ cwd, watch: { mode: "polling", pollIntervalMs: 5, maxDirectories: 1 } });
	const watcher = getOrThrow(
		await env.watch(
			[{ path: ".", recursive: true }],
			(change) => {
				changes.push(change);
			},
			context,
		),
	);
	watchers.push(watcher);
	await mkdir(join(cwd, "new-directory"));
	await vi.waitFor(() =>
		expect(changes).toContainEqual(
			expect.objectContaining({ kind: "failed", error: expect.objectContaining({ code: "invalid" }) }),
		),
	);
	const failures = changes.filter((change) => change.kind === "failed");
	expect(failures).toHaveLength(1);
	let rescans = 0;
	os.inspect = () => rescans++;
	await writeFile(join(cwd, "new-directory", "later"), "not observed");
	await vi.advanceTimersByTimeAsync(5);
	expect(rescans).toBe(0);
	expect(changes.filter((change) => change.kind === "failed")).toHaveLength(1);
});

test("an initial directory limit failure returns a file error without installing native handles", async () => {
	const cwd = await directory();
	const env = new NodeExecutionEnv({ cwd, watch: { mode: "native", maxDirectories: 0 } });
	expect(await env.watch([{ path: ".", recursive: true }], () => {}, context)).toMatchObject({
		ok: false,
		error: { code: "invalid" },
	});
	expect(os.handles).toEqual([]);
});
