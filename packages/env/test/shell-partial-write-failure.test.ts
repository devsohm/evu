import * as fs from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { expect, test, vi } from "vitest";
import { getOrThrow, ok } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

interface CloseGate {
	release: Promise<void>;
	entered?: () => void;
	failure?: Error;
}

const disk = vi.hoisted((): { fail: boolean; failure: Error; closeGate?: CloseGate } => ({
	fail: false,
	failure: new Error("The spill device failed after its first write"),
}));

vi.mock("node:fs", async (importOriginal) => {
	const original = await importOriginal<typeof fs>();
	return {
		...original,
		createWriteStream(
			path: Parameters<typeof fs.createWriteStream>[0],
			options: Parameters<typeof fs.createWriteStream>[1],
		) {
			const stream = original.createWriteStream(path, {
					...(typeof options === "string" ? { encoding: options } : options),
					fs: {
						...original,
						close(fd, callback) {
							original.close(fd, (error) => {
								const gate = disk.closeGate;
								if (gate === undefined) return callback(error);
								gate.entered?.();
								void gate.release.then(() => callback(error ?? gate.failure ?? null));
							});
						},
					},
				}),
				write = stream.write.bind(stream);
			type Callback = (error?: Error | null) => void;
			function replace(chunk: Uint8Array | string, callback?: Callback): boolean;
			function replace(chunk: Uint8Array | string, encoding: BufferEncoding, callback?: Callback): boolean;
			function replace(chunk: Uint8Array | string, encoding?: BufferEncoding | Callback, callback?: Callback): boolean {
				const done = typeof encoding === "function" ? encoding : callback;
				const completed: Callback = (error) => {
					done?.(error);
					if (!error && disk.fail) {
						disk.fail = false;
						stream.destroy(disk.failure);
					}
				};
				return typeof encoding === "string" ? write(chunk, encoding, completed) : write(chunk, completed);
			}
			Object.defineProperty(stream, "write", { value: replace, configurable: true, writable: true });
			return stream;
		},
	};
});

test("a storage failure after one saved prefix chunk reports the incomplete output and leaves the next command usable", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "evu-shell-storage-error-")),
		path = join(cwd, "retained.log"),
		env = new NodeExecutionEnv({ cwd });
	vi.spyOn(env, "createTempFile").mockResolvedValueOnce(ok(path));
	let delivered = 0;
	disk.fail = true;
	const closeGate = Promise.withResolvers<void>();
	disk.closeGate = { release: closeGate.promise };
	const closeDeadline = setTimeout(closeGate.resolve, 1500);
	try {
		const result = await env.exec(
			[process.execPath, "-e", "process.stdout.write(Buffer.alloc(1024 * 1024, 88)); setInterval(() => {}, 1000)"],
			{
				spill: { afterBytes: 128 * 1024, afterLines: 1000000 },
				timeout: 5,
				onOutput(text) {
					delivered += text.length;
				},
			},
			context,
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.error.code).toBe("unknown");
			expect(result.error.cause).toBe(disk.failure);
		}
		const saved = await readFile(path);
		expect(saved.length).toBeGreaterThan(0);
		expect(saved.length).toBeLessThan(delivered);
		expect(getOrThrow(await env.exec([process.execPath, "-e", ""], undefined, context))).toEqual({ exitCode: 0 });
	} finally {
		clearTimeout(closeDeadline);
		closeGate.resolve();
		disk.closeGate = undefined;
		disk.fail = false;
		vi.restoreAllMocks();
		await env.cleanup(context);
		await rm(cwd, { recursive: true, force: true });
	}
});

test.each([
	{ outcome: "successful", failure: undefined },
	{ outcome: "failed", failure: new Error("Spill device failed to close") },
])("a $outcome spill close is observed before the command settles", async ({ failure }) => {
	const cwd = await mkdtemp(join(tmpdir(), "evu-shell-storage-close-")),
		path = join(cwd, "retained.log"),
		env = new NodeExecutionEnv({ cwd }),
		payload = "retained until the spill closes";
	vi.spyOn(env, "createTempFile").mockResolvedValueOnce(ok(path));
	const closeEntered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	disk.closeGate = { release: release.promise, entered: closeEntered.resolve, failure };
	let settled = false;
	const pending = env
		.exec(
			[process.execPath, "-e", `process.stdout.write(${JSON.stringify(payload)})`],
			{ spill: { afterBytes: 0, afterLines: 0 }, timeout: 5 },
			context,
		)
		.then((result) => {
			settled = true;
			return result;
		});
	try {
		await closeEntered.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		const settledBeforeClose = settled;
		release.resolve();
		const result = await pending;
		if (failure === undefined) expect(getOrThrow(result)).toEqual({ exitCode: 0, spillPath: path });
		else expect(result).toMatchObject({ ok: false, error: { code: "unknown", cause: failure } });
		expect(settledBeforeClose).toBe(false);
		expect(await readFile(path, "utf8")).toBe(payload);
	} finally {
		release.resolve();
		disk.closeGate = undefined;
		vi.restoreAllMocks();
		await env.cleanup(context);
		await rm(cwd, { recursive: true, force: true });
	}
});
