import type { PathLike, WatchListener, WatchOptionsWithStringEncoding } from "node:fs";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { afterEach, expect, test, vi } from "vitest";
import { getOrThrow, type FileChange } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

const os = vi.hoisted(() => ({
	listeners: new Map<string, WatchListener<string>>(),
	afterRead: undefined as ((path: string) => Promise<void>) | undefined,
}));
vi.mock("node:fs", async (original) => {
	const actual = await original<typeof import("node:fs")>();
	return {
		...actual,
		watch(path: PathLike, options: WatchOptionsWithStringEncoding, listener: WatchListener<string>) {
			os.listeners.set(String(path), listener);
			return actual.watch(path, options, () => {});
		},
	};
});
vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	return {
		...actual,
		async readdir(...args: Parameters<typeof actual.readdir>) {
			const names = await actual.readdir(...args);
			await os.afterRead?.(String(args[0]));
			return names;
		},
	};
});
afterEach(() => {
	os.afterRead = undefined;
	os.listeners.clear();
	vi.useRealTimers();
});

test("a second native notification during a scan retains a file absent from the first directory snapshot", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const directory = await mkdtemp(join(tmpdir(), "evu-watch-overlap-")),
		entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>(),
		changes: FileChange[] = [];
	const watcher = getOrThrow(
		await new NodeExecutionEnv({ cwd: directory, watch: { mode: "native" } }).watch(
			[{ path: "." }],
			(change) => changes.push(change),
			context,
		),
	);
	try {
		let pending = true;
		os.afterRead = async (path) => {
			if (path === directory && pending) {
				pending = false;
				entered.resolve();
				await release.promise;
			}
		};
		const listener = os.listeners.get(directory);
		if (!listener) throw new Error("The operating system did not receive a directory listener");
		const first = join(directory, "first.txt"),
			second = join(directory, "second.txt");
		await writeFile(first, "before the directory snapshot");
		listener("rename", "first.txt");
		await vi.advanceTimersByTimeAsync(50);
		await entered.promise;
		await writeFile(second, "after the directory snapshot");
		listener("rename", "second.txt");
		await vi.advanceTimersByTimeAsync(50);
		expect(changes).toEqual([]);
		release.resolve();
		await vi.waitFor(() => {
			const paths = changes.flatMap((change) => (change.kind === "paths" ? change.paths : []));
			expect(paths).toContain(first);
			expect(paths).toContain(second);
		});
		expect(changes.some((change) => change.kind === "failed")).toBe(false);
	} finally {
		release.resolve();
		await watcher.stop(context);
		await rm(directory, { recursive: true, force: true });
	}
});

test("stopping during a failing directory read suppresses the late error and waits for cleanup", async () => {
	const directory = await mkdtemp(join(tmpdir(), "evu-watch-stop-error-")),
		entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>(),
		changes: FileChange[] = [];
	const watcher = getOrThrow(
		await new NodeExecutionEnv({ cwd: directory, watch: { mode: "polling", pollIntervalMs: 5 } }).watch(
			[{ path: "." }],
			(change) => changes.push(change),
			context,
		),
	);
	try {
		os.afterRead = async (path) => {
			if (path !== directory) return;
			entered.resolve();
			await release.promise;
			throw Object.assign(new Error("Directory became unreadable"), { code: "EIO" });
		};
		await entered.promise;
		let stopped = false;
		const stopping = watcher.stop(context).then(() => {
			stopped = true;
		});
		await Promise.resolve();
		expect(stopped).toBe(false);
		release.resolve();
		await stopping;
		expect(stopped).toBe(true);
		expect(changes).toEqual([]);
		await watcher.stop(context);
	} finally {
		release.resolve();
		await watcher.stop(context);
		await rm(directory, { recursive: true, force: true });
	}
});

test("an unnamed ancestor notification is reported against the watched target", async () => {
	const directory = await mkdtemp(join(tmpdir(), "evu-watch-ancestor-")),
		changes: FileChange[] = [];
	const watcher = getOrThrow(
		await new NodeExecutionEnv({ cwd: directory, watch: { mode: "native" } }).watch(
			[{ path: "." }],
			(change) => changes.push(change),
			context,
		),
	);
	try {
		const listener = os.listeners.get(parse(directory).root);
		if (!listener) throw new Error("No root ancestor listener was installed");
		listener("rename", null);
		await vi.waitFor(() => {
			expect(changes.flatMap((change) => (change.kind === "paths" ? change.paths : []))).toContain(directory);
		});
		expect(changes.some((change) => change.kind === "failed")).toBe(false);
	} finally {
		await watcher.stop(context);
		await rm(directory, { recursive: true, force: true });
	}
});

test("a missing target behind a regular-file ancestor becomes watchable after the ancestor is replaced", async () => {
	const directory = await mkdtemp(join(tmpdir(), "evu-watch-replaced-ancestor-")),
		parent = join(directory, "parent"),
		target = join(parent, "child.txt"),
		changes: FileChange[] = [];
	await writeFile(parent, "not a directory yet");
	const watcher = getOrThrow(
		await new NodeExecutionEnv({ cwd: directory, watch: { mode: "native" } }).watch(
			[{ path: "parent/child.txt" }],
			(change) => changes.push(change),
			context,
		),
	);
	try {
		await unlink(parent);
		await mkdir(parent);
		await writeFile(target, "now reachable");
		const listener = os.listeners.get(directory);
		if (!listener) throw new Error("No containing-directory listener was installed");
		listener("rename", "parent");
		await vi.waitFor(() => {
			expect(changes.flatMap((change) => (change.kind === "paths" ? change.paths : []))).toContain(target);
		});
		expect(changes.some((change) => change.kind === "failed")).toBe(false);
	} finally {
		await watcher.stop(context);
		await rm(directory, { recursive: true, force: true });
	}
});
