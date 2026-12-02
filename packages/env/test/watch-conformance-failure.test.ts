import { describe, expect, it, vi } from "vitest";
import { createEnvConformance } from "../src/conformance/index.ts";
import { FileError, type FileChange, getOrThrow, ok } from "../src/index.ts";
import { createLocalEnv } from "../src/local/node.ts";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/env watch conformance failures", () => {
	it("rejects on an observer failure and cleans up the watcher and harness", async () => {
		const cwd = await makeTempDir("evu-conformance-watch-fail-");
		const env = createLocalEnv({ cwd });
		const failure = new FileError("unknown", "fixture watcher failed");
		const stop = vi.fn(async () => {});
		const cleanup = vi.fn(async () => {});
		const writeFile = env.writeFile.bind(env);
		let onChange: ((change: FileChange) => void) | undefined;
		vi.spyOn(env, "watch").mockImplementation(async (_, callback) => {
			onChange = callback;
			return ok({ mode: "native", stop });
		});
		vi.spyOn(env, "writeFile").mockImplementation(async (...args) => {
			const result = await writeFile(...args);
			onChange?.({ kind: "failed", error: failure });
			return result;
		});

		const testCase = createEnvConformance(async () => ({ env, cleanup })).find((item) =>
			item.name.startsWith("watches "),
		);
		expect(testCase).toBeDefined();
		const timeout = Promise.withResolvers<string>();
		const timer = setTimeout(() => timeout.resolve("watch case hung"), 1000);
		try {
			await expect(Promise.race([testCase!.run(), timeout.promise])).rejects.toBe(failure);
			expect(stop).toHaveBeenCalledTimes(2);
			expect(cleanup).toHaveBeenCalledOnce();
		} finally {
			clearTimeout(timer);
		}
	});

	it("reports a failure after the last expected event and stops the watcher", async () => {
		const cwd = await makeTempDir("evu-conformance-watch-late-failure-");
		const env = createLocalEnv({ cwd, watch: { mode: "polling", pollIntervalMs: 10 } });
		const failure = new FileError("unknown", "fixture watcher failed after the last change");
		const stop = vi.fn();
		const cleanup = vi.fn(async () => {});
		const watch = env.watch.bind(env);
		const absolutePath = env.absolutePath.bind(env);
		let onChange: ((change: FileChange) => void) | undefined;

		vi.spyOn(env, "watch").mockImplementation(async (targets, callback, context) => {
			onChange = callback;
			const watcher = getOrThrow(await watch(targets, callback, context));
			return ok({
				mode: watcher.mode,
				async stop(context) {
					await watcher.stop(context);
					stop();
				},
			});
		});
		vi.spyOn(env, "absolutePath").mockImplementation((path, context) => {
			// The exclusions are checked after the last path arrives and before the watcher stops.
			if (path === "watched/.hidden") onChange?.({ kind: "failed", error: failure });
			return absolutePath(path, context);
		});

		const testCase = createEnvConformance(async () => ({ env, cleanup })).find((item) =>
			item.name.startsWith("watches "),
		);
		expect(testCase).toBeDefined();
		await expect(testCase!.run()).rejects.toBe(failure);
		expect(stop).toHaveBeenCalledTimes(2);
		expect(cleanup).toHaveBeenCalledOnce();
	});

	it("times out and cleans up when a watcher stays silent", async () => {
		const cwd = await makeTempDir("evu-conformance-watch-silent-");
		const env = createLocalEnv({ cwd });
		const stop = vi.fn(async () => {});
		const cleanup = vi.fn(async () => {});
		const writing = Promise.withResolvers<void>();
		const writeFile = env.writeFile.bind(env);
		vi.spyOn(env, "watch").mockResolvedValue(ok({ mode: "native", stop }));
		vi.spyOn(env, "writeFile").mockImplementation(async (...args) => {
			const result = await writeFile(...args);
			if (args[0] === "watched/sub/b.txt") writing.resolve();
			return result;
		});
		const testCase = createEnvConformance(async () => ({ env, cleanup })).find((item) =>
			item.name.startsWith("watches "),
		);
		expect(testCase).toBeDefined();
		vi.useFakeTimers();
		try {
			const outcome = testCase!.run().catch((error: unknown) => error);
			await writing.promise;
			await vi.advanceTimersByTimeAsync(5000);
			expect(await outcome).toMatchObject({
				message:
					"Timed out waiting for watch events for watched/modified.txt, watched/replaced.txt, watched/removed.txt, watched/sub/b.txt",
			});
			expect(stop).toHaveBeenCalledTimes(2);
			expect(cleanup).toHaveBeenCalledOnce();
		} finally {
			vi.useRealTimers();
		}
	});
});
