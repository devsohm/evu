import * as childProcess from "node:child_process";
import * as filesystem from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { afterEach, expect, test, vi } from "vitest";
import { getOrThrow } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

vi.mock("node:child_process", async (original) => {
	const module = await original<typeof childProcess>();
	return { ...module, spawn: vi.fn(module.spawn) };
});
vi.mock("node:fs/promises", async (original) => {
	const module = await original<typeof filesystem>();
	return { ...module, access: vi.fn(module.access) };
});
afterEach(() => {
	vi.resetAllMocks();
	vi.unstubAllEnvs();
});

test("a legacy shell closing its input pipe preserves the exit result and leaves the environment usable", async () => {
	const native = await vi.importActual<typeof childProcess>("node:child_process"),
		fs = await vi.importActual<typeof filesystem>("node:fs/promises");
	const directory = await fs.mkdtemp(join(tmpdir(), "evu-shell-input-close-")),
		launcher = "C:\\Windows\\System32\\bash.exe";
	const env = new NodeExecutionEnv({ cwd: directory, shellPath: launcher });
	const inputErrors: unknown[] = [];
	vi.stubEnv("SystemRoot", "C:\\Windows");
	vi.mocked(filesystem.access).mockImplementation(async (path, mode) => {
		if (String(path) !== launcher) await fs.access(path, mode);
	});
	vi.mocked(childProcess.spawn).mockImplementation((executable, args, options) => {
		if (executable !== launcher) return native.spawn(executable, args, options);
		expect(args).toEqual(["-s"]);
		const child = native.spawn(
			process.execPath,
			["-e", 'require("node:fs").closeSync(0); process.stdout.write("launcher stopped"); process.exitCode = 23'],
			options,
		);
		child.stdin?.on("error", (error) => inputErrors.push(error));
		return child;
	});
	let output = "";
	try {
		const result = await env.exec(
			"#" + "x".repeat(2 * 1024 * 1024),
			{
				timeout: 5,
				onOutput: (text) => {
					output += text;
				},
			},
			context,
		);
		expect(getOrThrow(result).exitCode).toBe(23);
		expect(output).toBe("launcher stopped");
		const pipeClosed = process.platform === "win32" ? /^(?:EPIPE|EOF)$/ : /^EPIPE$/;
		expect(inputErrors).toEqual([
			expect.objectContaining({ code: expect.stringMatching(pipeClosed), syscall: "write" }),
		]);
		expect(getOrThrow(await env.exec([process.execPath, "-e", ""], undefined, context)).exitCode).toBe(0);
	} finally {
		await env.cleanup(context);
		await fs.rm(directory, { recursive: true, force: true });
	}
});
