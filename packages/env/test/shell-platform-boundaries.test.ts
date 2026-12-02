import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import * as childProcess from "node:child_process";
import * as filesystem from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, expect, test, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@evu/core/context";
import { NodeExecutionEnv } from "../src/local/node.ts";
import { terminate } from "../src/local/shell.ts";
import { getOrThrow } from "../src/index.ts";

vi.mock("node:child_process", async (importOriginal) => {
	const original = await importOriginal<typeof childProcess>();
	return { ...original, spawn: vi.fn(original.spawn) };
});
vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof filesystem>();
	return { ...original, access: vi.fn(original.access) };
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.resetAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

async function fixture(shellPath?: string) {
	const cwd = await filesystem.mkdtemp(join(tmpdir(), "evu-shell-platform-")),
		env = new NodeExecutionEnv({ cwd, shellPath });
	return {
		cwd,
		env,
		async [Symbol.asyncDispose]() {
			await env.cleanup(context);
			await filesystem.rm(cwd, { recursive: true, force: true });
		},
	};
}
function windows() {
	const original = process;
	vi.stubGlobal(
		"process",
		new Proxy(original, {
			get(target, key) {
				return key === "platform" ? "win32" : Reflect.get(target, key);
			},
		}),
	);
	vi.stubEnv("ProgramFiles", "C:\\Programs");
	vi.stubEnv("ProgramFiles(x86)", "C:\\Programs32");
	vi.stubEnv("SystemRoot", "C:\\Windows");
}

test.each(["C:\\Programs\\Git\\bin\\bash.exe", "C:\\Programs32\\Git\\bin\\bash.exe", "C:\\Tools\\bash.exe"])(
	"Windows shell discovery selects %s without executing a Windows program",
	async (selected) => {
		await using app = await fixture();
		const original = await vi.importActual<typeof childProcess>("node:child_process"),
			fs = await vi.importActual<typeof filesystem>("node:fs/promises");
		windows();
		vi.mocked(filesystem.access).mockImplementation(async (path, mode) => {
			if (String(path).endsWith("bash.exe")) {
				if (String(path) !== selected) throw Object.assign(new Error("absent"), { code: "ENOENT" });
				return;
			}
			return fs.access(path, mode);
		});
		const requests: { executable: string; args: readonly string[] }[] = [];
		vi.mocked(childProcess.spawn).mockImplementation((executable, args, options) => {
			requests.push({ executable, args: [...(args ?? [])] });
			return original.spawn(
				process.execPath,
				[
					"-e",
					executable === "where"
						? args?.[0] === "git.exe"
							? "process.exit(1)"
							: `process.stdout.write(${JSON.stringify(selected + "\r\nignored\r\n")})`
						: 'process.stdout.write("ran")',
				],
				{ ...options, stdio: ["ignore", "pipe", "pipe"] },
			);
		});
		let output = "";
		expect(
			getOrThrow(
				await app.env.exec(
					"printf requested",
					{
						onOutput: (text) => {
							output += text;
						},
					},
					context,
				),
			).exitCode,
		).toBe(0);
		expect(output).toBe("ran");
		expect(requests.at(-1)).toEqual({ executable: selected, args: ["-c", "printf requested"] });
		if (selected.includes("Tools"))
			expect(requests.slice(0, 2)).toEqual([
				{ executable: "where", args: ["git.exe"] },
				{ executable: "where", args: ["bash.exe"] },
			]);
		else expect(requests).toHaveLength(1);
	},
);

test("a failed Windows lookup reports the searched locations and never starts the requested command", async () => {
	await using app = await fixture();
	windows();
	vi.mocked(filesystem.access).mockRejectedValue(Object.assign(new Error("absent"), { code: "ENOENT" }));
	vi.mocked(childProcess.spawn).mockImplementation(() => {
		throw new Error("lookup refused");
	});
	const result = await app.env.exec("requested", undefined, context);
	expect(result).toMatchObject({
		ok: false,
		error: { code: "shell_unavailable", message: expect.stringContaining("C:\\Programs\\Git\\bin\\bash.exe") },
	});
	expect(childProcess.spawn).toHaveBeenCalledTimes(2);
});

test.each(["D:/Custom Git/usr/bin/sh.exe", "d:\\custom git\\USR\\BIN\\SH.EXE"])(
	"Windows discovers the Git Bash launcher through git.exe: %s",
	async (reported) => {
		await using app = await fixture();
		const original = await vi.importActual<typeof childProcess>("node:child_process");
		windows();
		const git = "D:\\Custom Git\\cmd\\git.exe";
		vi.mocked(filesystem.access).mockImplementation(async (path) => {
			if (
				[app.cwd.toLowerCase(), git.toLowerCase(), "d:\\custom git\\bin\\bash.exe"].includes(String(path).toLowerCase())
			)
				return;
			throw Object.assign(new Error("absent"), { code: "ENOENT" });
		});
		const requests: { executable: string; args: readonly string[] }[] = [];
		vi.mocked(childProcess.spawn).mockImplementation((executable, args, options) => {
			requests.push({ executable, args: args ?? [] });
			const output = executable === "where" ? git : executable === git ? reported : "ran";
			return original.spawn(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(output)})`], {
				...options,
				stdio: ["ignore", "pipe", "pipe"],
			});
		});
		expect(getOrThrow(await app.env.exec("echo ready", undefined, context)).exitCode).toBe(0);
		expect(requests.slice(0, 2)).toEqual([
			{ executable: "where", args: ["git.exe"] },
			{ executable: git, args: ["var", "GIT_SHELL_PATH"] },
		]);
		expect(requests.at(-1)?.executable.toLowerCase()).toBe("d:\\custom git\\bin\\bash.exe");
		expect(requests.at(-1)?.args).toEqual(["-c", "echo ready"]);
	},
);

test.each([undefined, "", "D:/Other/sh.exe", "D:/Git/usr/bin/sh.exe"])(
	"Windows falls back when Git's reported shell cannot supply a launcher: %j",
	async (reported) => {
		await using app = await fixture();
		const original = await vi.importActual<typeof childProcess>("node:child_process");
		windows();
		const git = "D:\\Git\\cmd\\git.exe",
			bash = "D:\\Standalone\\bash.exe";
		vi.mocked(filesystem.access).mockImplementation(async (path) => {
			if ([app.cwd, git, bash].includes(String(path))) return;
			throw Object.assign(new Error("absent"), { code: "ENOENT" });
		});
		const requests: string[] = [];
		vi.mocked(childProcess.spawn).mockImplementation((executable, args, options) => {
			requests.push(executable);
			const output =
				executable === "where" ? (args?.[0] === "git.exe" ? git : bash) : executable === git ? reported : "ran";
			return original.spawn(
				process.execPath,
				["-e", output === undefined ? "process.exit(1)" : `process.stdout.write(${JSON.stringify(output)})`],
				{ ...options, stdio: ["ignore", "pipe", "pipe"] },
			);
		});
		expect(getOrThrow(await app.env.exec("echo ready", undefined, context)).exitCode).toBe(0);
		expect(requests).toEqual(["where", git, "where", bash]);
	},
);

test("a legacy Windows launcher receives the unmodified command on stdin", async () => {
	const selected = "C:\\Windows\\System32\\bash.exe";
	await using app = await fixture(selected);
	const original = await vi.importActual<typeof childProcess>("node:child_process"),
		fs = await vi.importActual<typeof filesystem>("node:fs/promises");
	windows();
	vi.mocked(filesystem.access).mockImplementation(async (path, mode) => {
		if (path === selected) return;
		return fs.access(path, mode);
	});
	let arguments_: readonly string[] | undefined;
	vi.mocked(childProcess.spawn).mockImplementation((executable, args, options) => {
		expect(executable).toBe(selected);
		arguments_ = args;
		return original.spawn(process.execPath, ["-e", 'process.stdin.on("data",data=>process.stdout.write(data))'], {
			...options,
			stdio: "pipe",
		});
	});
	const command = "printf 'a\nb'\nprintf '界'",
		output: string[] = [];
	expect(
		getOrThrow(
			await app.env.exec(
				command,
				{
					onOutput: (text) => {
						output.push(text);
					},
				},
				context,
			),
		).exitCode,
	).toBe(0);
	expect(arguments_).toEqual(["-s"]);
	expect(output.join("")).toBe(command);
});

test.each([new Error("spawn refused"), "spawn refused"])(
	"a synchronous spawn failure %j leaves the environment reusable",
	async (failure) => {
		await using app = await fixture();
		vi.mocked(childProcess.spawn).mockImplementationOnce(() => {
			throw failure;
		});
		expect(await app.env.exec([process.execPath, "-e", ""], undefined, context)).toMatchObject({
			ok: false,
			error: { code: "spawn_error", message: "spawn refused" },
		});
		expect(getOrThrow(await app.env.exec([process.execPath, "-e", ""], undefined, context)).exitCode).toBe(0);
	},
);

test("a child whose spawn failed has no PID and cannot become a signal target", async () => {
	await using app = await fixture();
	const original = await vi.importActual<typeof childProcess>("node:child_process");
	const child = original.spawn(join(app.cwd, "missing-program"), [], { stdio: "ignore" });
	await new Promise<void>((resolve) => child.once("error", () => resolve()));
	const kill = vi.spyOn(process, "kill"),
		childKill = vi.spyOn(child, "kill");
	expect(child.pid).toBeUndefined();
	terminate(child);
	expect(kill).not.toHaveBeenCalled();
	expect(childKill).not.toHaveBeenCalled();
});

test.skipIf(process.platform === "win32")(
	"an abort between spawning and listener attachment still terminates the owned child",
	async () => {
		await using app = await fixture();
		const original = await vi.importActual<typeof childProcess>("node:child_process"),
			controller = new AbortController();
		vi.mocked(childProcess.spawn).mockImplementationOnce((executable, args, options) => {
			const child = original.spawn(executable, args, options);
			controller.abort(new Error("Caller left during startup"));
			return child;
		});
		expect(
			await app.env.exec(
				[process.execPath, "-e", "setInterval(()=>{},1000)"],
				undefined,
				withAbortSignal(controller.signal, context),
			),
		).toMatchObject({ ok: false, error: { code: "aborted" } });
		expect(getOrThrow(await app.env.exec([process.execPath, "-e", ""], undefined, context)).exitCode).toBe(0);
	},
);

test.each(["/usr/bin/sh.exe", "/msys/usr/bin/sh.exe"])(
	"Windows skips drive-less Git Bash path %s even if relative launchers exist",
	async (reportedShell) => {
		await using app = await fixture();
		const original = await vi.importActual<typeof childProcess>("node:child_process");
		windows();
		const git = "C:\\cmd\\git.exe";
		const fallbackBash = "C:\\Tools\\bash.exe";
		vi.mocked(filesystem.access).mockImplementation(async (path) => {
			const text = String(path).toLowerCase();
			if (
				[
					app.cwd.toLowerCase(),
					git.toLowerCase(),
					fallbackBash.toLowerCase(),
					"bin\\bash.exe",
					"\\bin\\bash.exe",
					"\\msys\\bin\\bash.exe",
				].includes(text)
			)
				return;
			throw Object.assign(new Error("absent"), { code: "ENOENT" });
		});
		const requests: { executable: string; args: readonly string[] }[] = [];
		vi.mocked(childProcess.spawn).mockImplementation((executable, args, options) => {
			requests.push({ executable, args: args ?? [] });
			const output =
				executable === "where"
					? args?.[0] === "git.exe"
						? git
						: fallbackBash
					: executable === git
						? reportedShell
						: "ran";
			return original.spawn(process.execPath, ["-e", `process.stdout.write(${JSON.stringify(output)})`], {
				...options,
				stdio: ["ignore", "pipe", "pipe"],
			});
		});
		expect(getOrThrow(await app.env.exec("echo root", undefined, context)).exitCode).toBe(0);
		expect(requests.at(-1)?.executable.toLowerCase()).toBe(fallbackBash.toLowerCase());
	},
);

test.each([
	{ exitCode: null, signal: null, expected: 1, label: "null exit code without signal" },
	{ exitCode: null, signal: "SIG_UNKNOWN_CUSTOM" as NodeJS.Signals, expected: 1, label: "unmapped signal name" },
])("exec maps $label to exitCode $expected", async ({ exitCode, signal, expected }) => {
	await using app = await fixture();
	vi.mocked(childProcess.spawn).mockImplementationOnce(() => {
		const stdout = new PassThrough();
		const stderr = new PassThrough();
		const fake = Object.assign(new EventEmitter(), {
			pid: 424242,
			stdout,
			stderr,
			stdin: null,
			kill: vi.fn(),
		}) as unknown as childProcess.ChildProcess;
		setImmediate(() => {
			stdout.end();
			stderr.end();
			fake.emit("exit", exitCode, signal);
			fake.emit("close", exitCode, signal);
		});
		return fake;
	});
	expect(getOrThrow(await app.env.exec([process.execPath, "-e", ""], undefined, context)).exitCode).toBe(expected);
});
