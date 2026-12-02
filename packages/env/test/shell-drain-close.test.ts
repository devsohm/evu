import * as childProcess from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { expect, test, vi } from "vitest";
import { getOrThrow, ok } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

vi.mock("node:child_process", async (original) => {
	const module = await original<typeof childProcess>();
	return { ...module, spawn: vi.fn(module.spawn) };
});

test("closing a child while spill acquisition is pending drains the retained bytes before returning", async () => {
	const native = await vi.importActual<typeof childProcess>("node:child_process");
	const cwd = await mkdtemp(join(tmpdir(), "evu-shell-drain-")),
		path = join(cwd, "retained.log"),
		env = new NodeExecutionEnv({ cwd });
	const childReady = Promise.withResolvers<childProcess.ChildProcess>(),
		acquiring = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	vi.mocked(childProcess.spawn).mockImplementation((program, args, options) => {
		const child = native.spawn(program, args, options);
		if (program === process.execPath) childReady.resolve(child);
		return child;
	});
	vi.spyOn(env, "createTempFile").mockImplementationOnce(async () => {
		acquiring.resolve();
		await release.promise;
		return ok(path);
	});
	const running = env.exec(
		[process.execPath, "-e", 'process.stdout.write("A"); setInterval(() => {}, 1000)'],
		{ timeout: 5, spill: { afterBytes: 0, afterLines: 0 } },
		context,
	);
	try {
		await Promise.race([
			acquiring.promise,
			running.then(() => {
				throw new Error("The command ended before its spill acquisition");
			}),
		]);
		const child = await childReady.promise,
			closed = once(child, "close");
		child.stdout?.destroy();
		child.stderr?.destroy();
		expect(child.kill("SIGKILL")).toBe(true);
		await closed;
		release.resolve();
		const result = getOrThrow(await running);
		expect(result.exitCode).toBeGreaterThan(0);
		expect(result.spillPath).toBe(path);
		expect(await readFile(path, "utf8")).toBe("A");
		expect(getOrThrow(await env.exec([process.execPath, "-e", ""], undefined, context)).exitCode).toBe(0);
	} finally {
		release.resolve();
		await env.cleanup(context);
		await running;
		vi.restoreAllMocks();
		await rm(cwd, { recursive: true, force: true });
	}
});

test.each([false, true])(
	"an output callback can consume buffered stderr, termination failure=%s",
	async (failedKill) => {
		const native = await vi.importActual<typeof childProcess>("node:child_process");
		const cwd = await mkdtemp(join(tmpdir(), "evu-shell-reentrant-")),
			gate = join(cwd, "stdout-ready"),
			path = join(cwd, "retained.log"),
			env = new NodeExecutionEnv({ cwd });
		const ready = Promise.withResolvers<void>();
		const failure = Object.assign(new Error("The operating system denied child termination"), { code: "EPERM" });
		let child: childProcess.ChildProcess | undefined;
		vi.mocked(childProcess.spawn).mockImplementation((program, args, options) => {
			const running = native.spawn(program, args, options);
			if (program === process.execPath) {
				child = running;
				if (failedKill)
					vi.spyOn(running, "kill").mockImplementationOnce(() => {
						// ChildProcess.kill emits an error synchronously when its native kill returns EPERM.
						running.emit("error", failure);
						return false;
					});
				// Keep readable mode until the stdout callback consumes the actual pipe data.
				running.stderr?.pause();
				let notified = false;
				running.stderr?.on("readable", () => {
					if (notified || !running.stderr?.readableLength) return;
					notified = true;
					void writeFile(gate, "ready").then(ready.resolve, ready.reject);
				});
			}
			return running;
		});
		vi.spyOn(env, "createTempFile").mockResolvedValueOnce(ok(path));
		const seen: { stream: string | undefined; text: string }[] = [];
		const program = `
const fs = require("node:fs");
fs.writeSync(2, "ERR");
const timer = setInterval(() => {
  if (!fs.existsSync(${JSON.stringify(gate)})) return;
  clearInterval(timer);
  fs.writeSync(1, "OUT");
}, 5);
`;
		const running = env.exec(
			[process.execPath, "-e", program],
			{
				timeout: 5,
				spill: { afterBytes: 0, afterLines: 0 },
				onOutput(text, _context, metadata) {
					seen.push({ stream: metadata?.stream, text });
					if (metadata?.stream === "stdout") {
						if (failedKill) expect(child?.kill()).toBe(false);
						expect(child?.stderr?.read()?.toString()).toBe("ERR");
					}
				},
			},
			context,
		);
		try {
			await Promise.race([
				ready.promise,
				running.then(() => {
					throw new Error("The command ended before buffering stderr");
				}),
			]);
			const result = await running;
			if (failedKill) {
				expect(result).toMatchObject({ ok: false, error: { code: "spawn_error", cause: failure } });
				expect(seen).toEqual([{ stream: "stdout", text: "OUT" }]);
			} else {
				expect(getOrThrow(result)).toEqual({ exitCode: 0, spillPath: path });
				expect(seen).toEqual([
					{ stream: "stdout", text: "OUT" },
					{ stream: "stderr", text: "ERR" },
				]);
				expect(await readFile(path, "utf8")).toMatch(/^(ERROUT|OUTERR)$/);
			}
			expect(getOrThrow(await env.exec([process.execPath, "-e", ""], undefined, context))).toEqual({ exitCode: 0 });
		} finally {
			await env.cleanup(context);
			await running;
			vi.restoreAllMocks();
			await rm(cwd, { recursive: true, force: true });
		}
	},
);
