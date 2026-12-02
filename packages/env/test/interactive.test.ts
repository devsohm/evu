import type { ChildProcessWithoutNullStreams, spawn as nodeSpawn, SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@evu/core/context";
import { describe, expect, it, vi } from "vitest";
import { err, ExecutionError, getOrThrow } from "../src/index.ts";
import { createLocalEnv } from "../src/local/node.ts";
import { createMemoryTransportPair, createRemoteEnv } from "../src/remote/client.ts";
import { openLocalProcess, openLocalTerminal, serveEnv } from "../src/remote/server-entry.ts";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();
const decoder = new TextDecoder();

function createMockChild(): {
	readonly child: ChildProcessWithoutNullStreams;
	readonly stdout: PassThrough;
	readonly stdinWrites: string[];
	readonly killedSignals: (string | undefined)[];
} {
	const emitter = new EventEmitter();
	const stdin = new PassThrough();
	const stdout = new PassThrough();
	const stderr = new PassThrough();
	const stdinWrites: string[] = [];
	const killedSignals: (string | undefined)[] = [];
	stdin.on("data", (d: Buffer) => stdinWrites.push(d.toString("utf8")));
	const child = Object.assign(emitter, {
		pid: 4242,
		stdin,
		stdout,
		stderr,
		kill(signal?: string) {
			killedSignals.push(signal);
			return true;
		},
	}) as unknown as ChildProcessWithoutNullStreams;
	return { child, stdout, stdinWrites, killedSignals };
}

describe("@evu/env interactive processes and PTY terminals", () => {
	it.each([
		{ comspec: undefined, program: "cmd.exe" },
		{ comspec: "C:\\Program Files\\Windows Shell\\cmd.exe", program: "C:\\Program Files\\Windows Shell\\cmd.exe" },
	])("uses $program for Windows shell strings and default terminals", async ({ comspec, program }) => {
		vi.stubEnv("ComSpec", comspec);
		try {
			const launches: { program: string; args: readonly string[]; shell: SpawnOptions["shell"] }[] = [];
			const launch = (program: string, args: readonly string[], options: SpawnOptions) => {
				launches.push({ program, args, shell: options.shell });
				const { child } = createMockChild();
				queueMicrotask(() => {
					child.emit("spawn");
					child.emit("close", 0, null);
				});
				return child;
			};
			const runtime = { platform: "win32", spawn: launch as unknown as typeof nodeSpawn } as const;
			const command = 'echo "two words" & exit /b 7';
			await openLocalProcess(command, {}, runtime);
			const terminal = await openLocalTerminal({ command }, runtime);
			const defaultTerminal = await openLocalTerminal({}, runtime);
			await openLocalProcess(["fixture.exe", "two words"], {}, runtime);

			expect(terminal.mode).toBe("piped");
			expect(defaultTerminal.mode).toBe("piped");
			expect(launches).toEqual([
				{ program: command, args: [], shell: program },
				{ program: command, args: [], shell: program },
				{ program, args: [], shell: undefined },
				{ program: "fixture.exe", args: ["two words"], shell: undefined },
			]);
		} finally {
			vi.unstubAllEnvs();
		}
	});

	it("openLocalProcess streams stdin/stdout/stderr, isolates env, handles signals, and rejects bad commands", async () => {
		const dir = await makeTempDir("evu-env-proc-");
		await expect(openLocalProcess("")).rejects.toThrow("Command must not be empty");
		await expect(openLocalProcess([])).rejects.toThrow("Empty command argv");
		await expect(openLocalProcess(["evu-env-missing-proc-binary-xyz"])).rejects.toThrow();

		const stdoutChunks: Uint8Array[] = [];
		const stderrChunks: Uint8Array[] = [];
		const proc = await openLocalProcess(
			[
				process.execPath,
				"-e",
				"process.stderr.write('err:' + (process.env.CUSTOM || 'none')); process.stdin.on('data', d => process.stdout.write(d)); process.stdin.on('end', () => process.exit(0));",
			],
			{
				cwd: dir,
				env: { CUSTOM: "val1" },
				inheritEnv: false,
				onStdout: (c) => stdoutChunks.push(c),
				onStderr: (c) => stderrChunks.push(c),
			},
		);
		expect(typeof proc.pid).toBe("number");
		await proc.write("hello ");
		await proc.write(new TextEncoder().encode("world"));
		await proc.closeStdin();
		const exit = await proc.exited;
		expect(exit).toEqual({ exitCode: 0, signal: null });
		expect(decoder.decode(Buffer.concat(stdoutChunks))).toBe("hello world");
		expect(decoder.decode(Buffer.concat(stderrChunks))).toBe("err:val1");

		// Post-exit write/closeStdin/close are safe no-ops
		await proc.write("late");
		await proc.closeStdin();
		await proc.close();

		let shellOutput = "";
		const shell = await openLocalProcess(
			process.platform === "win32" ? "echo shell output & exit /b 7" : "printf 'shell output'; exit 7",
			{ cwd: dir, onStdout: (chunk) => (shellOutput += Buffer.from(chunk).toString("utf8")) },
		);
		expect(await shell.exited).toEqual({ exitCode: 7, signal: null });
		expect(shellOutput.trim()).toBe("shell output");

		const sleeper = await openLocalProcess([process.execPath, "-e", "setTimeout(() => {}, 10000)"], { cwd: dir });
		await sleeper.close("SIGKILL");
		expect(await sleeper.exited).toEqual({ exitCode: null, signal: "SIGKILL" });
	});

	it.skipIf(process.platform === "win32")("resizes and closes a real Python PTY", async () => {
		const dir = await makeTempDir("evu-env-pty-");
		let output = "";
		const ready = Promise.withResolvers<void>();
		const term = await openLocalTerminal({
			cwd: dir,
			cols: 90,
			rows: 30,
			env: { EVU_TERM_TAG: "ok" },
			onData: (text) => {
				output += text;
				if (output.includes("EVU_PTY_READY")) ready.resolve();
			},
		});
		expect(typeof term.pid).toBe("number");
		expect(term.mode).toBe("pty");
		expect(term.cols).toBe(90);
		expect(term.rows).toBe(30);

		await term.write("printf '%s%s\n' EVU_PTY_ READY\n");
		await ready.promise;
		const fg = await term.foreground();
		expect(fg?.pid).toBeGreaterThan(0);
		expect(fg?.command).toBeTypeOf("string");

		await expect(term.resize(0, 10)).rejects.toThrow(RangeError);
		await term.resize(110, 42);
		expect(term.cols).toBe(110);
		expect(term.rows).toBe(42);

		await term.write("stty size; echo TAG=$EVU_TERM_TAG; exit 0\n");
		const exit = await term.exited;
		expect(exit).toEqual({ exitCode: 0, signal: null });
		expect(output).toContain("42 110");
		expect(output).toContain("TAG=ok");

		// Post-exit operations are safe
		expect(await term.foreground()).toBeUndefined();
		await term.write("ignored");
		await term.close();

		// Explicit close kills active interactive PTY cleanly + default no-arg openLocalTerminal()
		const defaultTerm = await openLocalTerminal();
		await defaultTerm.close();
		const longTerm = await openLocalTerminal({
			cwd: dir,
			command: [process.execPath, "-e", "setTimeout(()=>{},10000)"],
		});
		await longTerm.close();
		const closedExit = await longTerm.exited;
		expect(closedExit.exitCode === null || typeof closedExit.exitCode === "number").toBe(true);
	});

	it("openLocalTerminal falls back cleanly to piped terminal and handles mock PTY bridge edges", async () => {
		const dir = await makeTempDir("evu-env-piped-term-");
		await expect(openLocalTerminal({ cols: 0, rows: 24 })).rejects.toThrow(RangeError);
		await expect(openLocalTerminal({ cols: 80, rows: -1 })).rejects.toThrow(RangeError);

		// Fallback via nonexistent pythonBinary (no cwd, stderr text + incomplete UTF-8, stdout incomplete UTF-8)
		let fallbackOut = "";
		const piped = await openLocalTerminal(
			{
				cols: 80,
				rows: 24,
				command: [
					process.execPath,
					"-e",
					"process.stderr.write('err-msg'); process.stderr.write(Buffer.from([0xe2,0x82])); process.stdin.on('data', d => { process.stdout.write(d); process.stdout.write(Buffer.from([0xe2,0x82])); process.exit(0); });",
				],
				onData: (text) => {
					fallbackOut += text;
				},
			},
			{ pythonBinary: "nonexistent-python3-evu-env-xyz" },
		);
		expect(piped.mode).toBe("piped");
		expect(piped.cols).toBe(80);
		expect(piped.rows).toBe(24);
		await piped.resize(100, 35);
		expect(piped.cols).toBe(100);
		expect(piped.rows).toBe(35);
		const pipedFg = await piped.foreground();
		expect(pipedFg?.pid).toBe(piped.pid);
		await piped.write("ping");
		const pipedExit = await piped.exited;
		expect(pipedExit).toEqual({ exitCode: 0, signal: null });
		expect(fallbackOut).toContain("err-msg");
		expect(fallbackOut).toContain("ping");
		expect(fallbackOut).toContain("\uFFFD");
		expect(await piped.foreground()).toBeUndefined();
		await piped.write("after-exit");
		await piped.close();

		// Direct piped terminal on win32 platform + active close()
		const winTerm = await openLocalTerminal(
			{ cwd: dir, command: [process.execPath, "-e", "setTimeout(() => {}, 10000)"] },
			{ platform: "win32" },
		);
		expect(winTerm.mode).toBe("piped");
		await winTerm.close();

		// Deterministic piped-terminal incomplete UTF-8 chunk boundaries on stdout & stderr
		const mockPiped = createMockChild();
		const pipedChunks: string[] = [];
		const openPipedP = openLocalTerminal(
			{ command: ["sh"], onData: (d) => pipedChunks.push(d) },
			{ platform: "win32", spawn: (() => mockPiped.child) as unknown as typeof nodeSpawn },
		);
		mockPiped.child.emit("spawn");
		const mockPipedTerm = await openPipedP;
		mockPiped.child.stdout.emit("data", Buffer.from([0xe2, 0x82]));
		mockPiped.child.stderr.emit("data", Buffer.from([0xe2, 0x82]));
		mockPiped.child.emit("close", 0, null);
		await mockPipedTerm.exited;
		expect(pipedChunks).toEqual(["\uFFFD", "\uFFFD"]);

		// Mock PTY bridge: empty lines, stdin error listener, incomplete UTF-8 flush on exit, null fg pid, unknown fg id, pending fg resolved on close, error before/after ready
		const mock1 = createMockChild();
		const received1: string[] = [];
		const openP1 = openLocalTerminal(
			{ cwd: dir, command: ["sh"], onData: (d) => received1.push(d) },
			{ platform: "linux", spawn: (() => mock1.child) as unknown as typeof nodeSpawn },
		);
		mock1.child.stdin.emit("error", new Error("epipe"));
		mock1.stdout.write('\n{"t":"s","pid":777}\n');
		const term1 = await openP1;
		expect(term1.pid).toBe(777);

		// Unknown foreground id ignored, null pid returns undefined, pid without cmd omits command
		mock1.stdout.write('{"t":"f","id":999,"pid":1,"cmd":"x"}\n');
		const fgNullP = term1.foreground();
		mock1.stdout.write('{"t":"f","id":1,"pid":null,"cmd":null}\n');
		expect(await fgNullP).toBeUndefined();

		const fgNoCmdP = term1.foreground();
		mock1.stdout.write('{"t":"f","id":2,"pid":888,"cmd":null}\n');
		expect(await fgNoCmdP).toEqual({ pid: 888 });

		// Incomplete UTF-8 bytes flushed on exit + pending foreground resolves undefined on exit
		mock1.stdout.write(`{"t":"o","d":"${Buffer.from([0xe2, 0x82]).toString("base64")}"}\n`);
		const fgPending = term1.foreground();
		mock1.child.stdin.end();
		mock1.stdout.write('{"t":"x","code":0,"sig":null}\n');
		mock1.child.emit("close", 0, null);
		expect(await fgPending).toBeUndefined();
		expect(await term1.exited).toEqual({ exitCode: 0, signal: null });
		expect(received1.join("")).toBe("\uFFFD");

		// Mock bridge emitting error after start + bridge closing before ready triggers fallback
		const mock2 = createMockChild();
		const openP2 = openLocalTerminal(
			{ cwd: dir, command: ["sh"] },
			{ platform: "linux", spawn: (() => mock2.child) as unknown as typeof nodeSpawn },
		);
		mock2.stdout.write('{"t":"s","pid":778}\n');
		const term2 = await openP2;
		mock2.child.emit("error", new Error("bridge_broken"));
		expect(await term2.exited).toEqual({ exitCode: null, signal: null });

		// Bridge closes before ready -> falls back to piped terminal cleanly
		const { spawn: realSpawn } = await import("node:child_process");
		let callIdx = 0;
		const recoveredTerm = await openLocalTerminal(
			{ cwd: dir, command: [process.execPath, "-e", "process.stdout.write('ok'); process.exit(0);"] },
			{
				platform: "linux",
				spawn: ((cmd: string, args: readonly string[], opts: Parameters<typeof realSpawn>[2]) => {
					callIdx++;
					if (callIdx === 1) {
						const badBridge = createMockChild();
						queueMicrotask(() => badBridge.child.emit("close", 1, null));
						return badBridge.child;
					}
					return realSpawn(cmd, args, opts);
				}) as unknown as typeof nodeSpawn,
			},
		);
		expect(await recoveredTerm.exited).toEqual({ exitCode: 0, signal: null });
	});

	it("keeps a remote process usable after a close with an invalid signal", async () => {
		const cwd = await makeTempDir("evu-env-proc-retry-");
		const pair = createMemoryTransportPair();
		const served = serveEnv(createLocalEnv({ cwd }), pair.server);
		const remote = createRemoteEnv(pair.client, { cwd });
		try {
			const proc = getOrThrow(await remote.openProcess([process.execPath, "-e", "setTimeout(() => {}, 2000)"]));
			await expect(proc.close("INVALID_SIGNAL")).rejects.toThrow(/unknown signal/i);
			await proc.write("data");
			await proc.close("SIGKILL");
			expect(await proc.exited).toEqual({ exitCode: null, signal: "SIGKILL" });
		} finally {
			await remote.close();
			await served.close();
		}
	});

	it("wires openProcess and openTerminal end-to-end over RPC with handle validation, aborts, and teardown cleanup", async () => {
		const dir = await makeTempDir("evu-env-rpc-interactive-");
		const local = createLocalEnv({ cwd: dir });
		const pair = createMemoryTransportPair();
		const served = serveEnv(local, pair.server);
		const remote = createRemoteEnv(pair.client, { cwd: dir, chunkBytes: 4 });

		// Remote interactive process: stdout, stderr, chunked write (string + Uint8Array), closeStdin, exited
		const pOut: Uint8Array[] = [];
		const pErr: Uint8Array[] = [];
		const rProc = getOrThrow(
			await remote.openProcess(
				[
					process.execPath,
					"-e",
					"process.stderr.write('E1'); process.stdin.on('data', d => process.stdout.write(d)); process.stdin.on('end', () => process.exit(0));",
				],
				{
					cwd: dir,
					env: { R_ENV: "1" },
					inheritEnv: true,
					onStdout: (c) => pOut.push(c),
					onStderr: (c) => pErr.push(c),
				},
				BACKGROUND_CONTEXT,
			),
		);
		expect(typeof rProc.pid).toBe("number");
		await rProc.write("abcdef");
		await rProc.write(new TextEncoder().encode("12345"));
		await rProc.closeStdin();
		expect(await rProc.exited).toEqual({ exitCode: 0, signal: null });
		expect(decoder.decode(Buffer.concat(pOut))).toBe("abcdef12345");
		expect(decoder.decode(Buffer.concat(pErr))).toBe("E1");
		await rProc.write("post-exit");
		await rProc.closeStdin();
		await rProc.close();

		// Remote interactive process explicit close(signal) + default close() + open error
		const rSleeper = getOrThrow(await remote.openProcess([process.execPath, "-e", "setTimeout(()=>{},10000)"]));
		await rSleeper.close("SIGKILL");
		expect((await rSleeper.exited).signal).toBe("SIGKILL");
		const rSleeper2 = getOrThrow(await remote.openProcess([process.execPath, "-e", "setTimeout(()=>{},10000)"]));
		await rSleeper2.close();
		const badProc = await remote.openProcess([]);
		expect(badProc.ok).toBe(false);

		// Remote interactive terminal with default no-arg openTerminal()
		const rDefaultTerm = getOrThrow(await remote.openTerminal());
		if (process.platform === "win32") expect(rDefaultTerm.mode).toBe("piped");
		await rDefaultTerm.close();

		// Remote interactive terminal: write, resize, foreground, exited
		let tOut = "";
		const rTerm = getOrThrow(
			await remote.openTerminal(
				{
					cols: 85,
					rows: 25,
					cwd: dir,
					env: { T_VAL: "yes" },
					inheritEnv: true,
					onData: (text) => {
						tOut += text;
					},
				},
				BACKGROUND_CONTEXT,
			),
		);
		expect(typeof rTerm.pid).toBe("number");
		expect(rTerm.cols).toBe(85);
		expect(rTerm.rows).toBe(25);
		const fg = await rTerm.foreground();
		expect(fg?.pid).toBeTypeOf("number");
		await rTerm.resize(100, 32);
		expect(rTerm.cols).toBe(100);
		expect(rTerm.rows).toBe(32);
		await rTerm.write(
			process.platform === "win32"
				? "echo V=%T_VAL%\r\nexit 0\r\n"
				: "if [ -t 0 ]; then stty size; fi; echo V=$T_VAL; exit 0\n",
		);
		expect(await rTerm.exited).toEqual({ exitCode: 0, signal: null });
		if (rTerm.mode === "pty") expect(tOut).toContain("32 100");
		expect(tOut).toContain("V=yes");
		await rTerm.write("post-exit");
		await rTerm.resize(80, 24);
		expect(await rTerm.foreground()).toBeUndefined();
		await rTerm.close();

		// Remote terminal explicit close + open error
		const rTerm2 = getOrThrow(
			await remote.openTerminal({ command: [process.execPath, "-e", "setTimeout(()=>{},10000)"] }),
		);
		await rTerm2.close();
		const badTerm = await remote.openTerminal({ cols: 0, rows: 10 });
		expect(badTerm.ok).toBe(false);

		// Verify transport close settles open remote proc/term exited promises and server teardown cleans handles
		let procClosedOnTeardown = false;
		let termClosedOnTeardown = false;
		const pair2 = createMemoryTransportPair();
		const served2 = serveEnv(local, pair2.server, {
			openProcess: async () => ({
				write: async () => {},
				closeStdin: async () => {},
				close: async () => {
					procClosedOnTeardown = true;
				},
				exited: new Promise(() => {}),
			}),
			openTerminal: async () => ({
				cols: 80,
				rows: 24,
				write: async () => {},
				resize: async () => {},
				foreground: async () => undefined,
				close: async () => {
					termClosedOnTeardown = true;
				},
				exited: new Promise(() => {}),
			}),
		});
		const remote2 = createRemoteEnv(pair2.client, { cwd: dir });
		const openP = getOrThrow(await remote2.openProcess(["fake"]));
		const openT = getOrThrow(await remote2.openTerminal({}));
		expect(openP.pid).toBeUndefined();
		expect(openT.pid).toBeUndefined();
		expect(await openT.foreground()).toBeUndefined();

		// Invalid handle RPC checks on server
		const rawResponses = new Map<number, { ok: boolean }>();
		pair2.client.onMessage((m) => {
			if (m.kind === "res") rawResponses.set(m.id, m);
		});
		pair2.client.send({ kind: "req", id: 9001, method: "proc.write", params: { handleId: 999, bytes: "" } });
		pair2.client.send({ kind: "req", id: 9002, method: "proc.closeStdin", params: { handleId: 999 } });
		pair2.client.send({ kind: "req", id: 9003, method: "proc.close", params: { handleId: 999 } });
		pair2.client.send({ kind: "req", id: 9004, method: "proc.close", params: { handleId: 2 } });
		pair2.client.send({ kind: "req", id: 9005, method: "term.write", params: { handleId: 999, data: "x" } });
		pair2.client.send({ kind: "req", id: 9006, method: "term.resize", params: { handleId: 999, cols: 80, rows: 24 } });
		pair2.client.send({ kind: "req", id: 9007, method: "term.foreground", params: { handleId: 999 } });
		pair2.client.send({ kind: "req", id: 9008, method: "term.close", params: { handleId: 999 } });
		pair2.client.send({ kind: "req", id: 9009, method: "term.close", params: { handleId: 1 } });
		pair2.client.send({ kind: "req", id: 9010, method: "proc.open", params: { command: ["fake"], channel: "rawp" } });
		pair2.client.send({ kind: "req", id: 9011, method: "term.open", params: { channel: "rawt" } });
		await new Promise((r) => setTimeout(r, 25));
		expect(rawResponses.get(9001)?.ok).toBe(false);
		expect(rawResponses.get(9002)?.ok).toBe(false);
		expect(rawResponses.get(9003)?.ok).toBe(true);
		expect(rawResponses.get(9004)?.ok).toBe(false);
		expect(rawResponses.get(9005)?.ok).toBe(false);
		expect(rawResponses.get(9006)?.ok).toBe(false);
		expect(rawResponses.get(9007)?.ok).toBe(false);
		expect(rawResponses.get(9008)?.ok).toBe(true);
		expect(rawResponses.get(9009)?.ok).toBe(false);
		expect(rawResponses.get(9010)?.ok).toBe(true);
		expect(rawResponses.get(9011)?.ok).toBe(true);

		// Abort during open cleans up late handle on client
		const ac = new AbortController();
		const abortedOpen = remote2.openProcess(["fake"], {}, withAbortSignal(ac.signal, BACKGROUND_CONTEXT));
		ac.abort();
		expect((await abortedOpen).ok).toBe(false);

		await remote2.close();
		expect(await openP.exited).toEqual({ exitCode: null, signal: null });
		expect(await openT.exited).toEqual({ exitCode: null, signal: null });
		await served2.close();
		expect(procClosedOnTeardown).toBe(true);
		expect(termClosedOnTeardown).toBe(true);

		await remote.close();
		await served.close();
		await local.cleanup(BACKGROUND_CONTEXT);
	});

	it.skipIf(process.platform === "win32")("kills POSIX process groups and PTY children without hanging", async () => {
		const dir = await makeTempDir("evu-env-int-fix-");

		// Forked shell command in openLocalProcess terminates process group cleanly on close()
		const procFork = await openLocalProcess("sleep 17; echo done", { cwd: dir }, { killEscalationMs: 40 });
		await new Promise((r) => setTimeout(r, 80));
		const t0 = Date.now();
		await procFork.close();
		expect(Date.now() - t0).toBeLessThan(1500);

		// SIGTERM-ignoring process escalates to SIGKILL cleanly, plus direct SIGKILL close path
		let stubbornReady!: () => void;
		const stubbornReadyP = new Promise<void>((r) => {
			stubbornReady = r;
		});
		const procStubborn = await openLocalProcess(
			[process.execPath, "-e", "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"],
			{
				cwd: dir,
				onStdout: (chunk) => {
					if (new TextDecoder().decode(chunk).includes("READY")) stubbornReady();
				},
			},
			{ killEscalationMs: 30 },
		);
		await stubbornReadyP;
		await procStubborn.close();
		expect((await procStubborn.exited).signal).toBe("SIGKILL");

		// Piped terminal with forked shell command terminates cleanly without hanging
		const pipedFork = await openLocalTerminal(
			{ cwd: dir, command: "sleep 17; echo piped" },
			{ pythonBinary: "evu-env-missing-python-xyz", killEscalationMs: 40 },
		);
		await new Promise((r) => setTimeout(r, 80));
		const t1 = Date.now();
		await pipedFork.close();
		expect(Date.now() - t1).toBeLessThan(1500);

		// PTY terminal where child closes slave PTY descriptors still closes promptly
		const ptyClosedSlave = await openLocalTerminal(
			{ cwd: dir, command: "exec 0</dev/null 1>/dev/null 2>/dev/null; sleep 18" },
			{ killEscalationMs: 80 },
		);
		await new Promise((r) => setTimeout(r, 120));
		const t2 = Date.now();
		await ptyClosedSlave.close();
		expect(Date.now() - t2).toBeLessThan(1500);

		// PTY terminal kills interactive bash foreground job even when HUP is trapped
		const ptyFg = await openLocalTerminal({ cwd: dir, command: ["bash", "-i"] }, { killEscalationMs: 120 });
		await ptyFg.write('trap "" HUP; sleep 19\n');
		let fgPid: number | undefined;
		for (let i = 0; i < 30; i++) {
			await new Promise((r) => setTimeout(r, 40));
			const fg = await ptyFg.foreground();
			if (fg && fg.pid !== ptyFg.pid) {
				fgPid = fg.pid;
				break;
			}
		}
		await ptyFg.close();
		if (fgPid !== undefined) {
			await new Promise((r) => setTimeout(r, 60));
			let alive = true;
			try {
				process.kill(fgPid, 0);
			} catch {
				alive = false;
			}
			expect(alive).toBe(false);
		}
	});

	it("handles malformed PTY bridge messages and deserializes remote interactive errors", async () => {
		const dir = await makeTempDir("evu-env-int-rpc-");
		const procWin = await openLocalProcess([process.execPath, "-e", ""], { cwd: dir }, { platform: "win32" });
		expect(await procWin.exited).toEqual({ exitCode: 0, signal: null });

		// Mock PTY bridge: non-JSON stdout lines are ignored, unknown message types are ignored, and wedged close escalates to SIGKILL
		const mockBad = createMockChild();
		const openBad = openLocalTerminal(
			{ cwd: dir, command: ["sh"] },
			{ platform: "linux", spawn: (() => mockBad.child) as unknown as typeof nodeSpawn, killEscalationMs: 20 },
		);
		mockBad.stdout.write("not-valid-json-banner\n");
		mockBad.stdout.write('{"t":"unknown"}\n');
		mockBad.stdout.write('{"t":"s","pid":889}\n');
		const termBad = await openBad;
		const closeP = termBad.close();
		await new Promise((r) => setTimeout(r, 45));
		expect(mockBad.killedSignals).toContain("SIGKILL");
		mockBad.child.emit("close", null, "SIGKILL");
		await closeP;

		// RemoteExecutionEnv interactive handles reject with real Error instances (RangeError & ExecutionError)
		const local = createLocalEnv({ cwd: dir });
		const pair = createMemoryTransportPair();
		const srv = serveEnv(local, pair.server);
		const remote = createRemoteEnv(pair.client, { cwd: dir });
		try {
			const rTerm = getOrThrow(
				await remote.openTerminal({ cwd: dir, command: [process.execPath, "-e", "setInterval(() => {}, 1000);"] }),
			);
			await expect(rTerm.resize(0, 0)).rejects.toBeInstanceOf(ExecutionError);
			await rTerm.close();

			const pairFail = createMemoryTransportPair();
			const srvFail = serveEnv(local, pairFail.server, {
				openProcess: async () => ({
					pid: 1,
					write: async () => {
						throw new ExecutionError("spawn_error", "write_failed");
					},
					closeStdin: async () => {},
					close: async () => {},
					exited: new Promise(() => {}),
				}),
			});
			const remoteFail = createRemoteEnv(pairFail.client, { cwd: dir });
			const rProc = getOrThrow(await remoteFail.openProcess(["fake"]));
			await expect(rProc.write("hi")).rejects.toBeInstanceOf(ExecutionError);
			await remoteFail.close();
			await srvFail.close();

			// Concurrent close() calls clear prior killTimer cleanly without orphaned escalation timer
			const concProc = await openLocalProcess([process.execPath, "-e", "setInterval(() => {}, 1000)"], { cwd: dir });
			await Promise.all([concProc.close("SIGTERM"), concProc.close("SIGKILL")]);
			const concTerm = await openLocalTerminal({
				cwd: dir,
				command: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
			});
			await Promise.all([concTerm.close(), concTerm.close()]);
			const concPiped = await openLocalTerminal(
				{ cwd: dir, command: [process.execPath, "-e", "setInterval(() => {}, 1000)"] },
				{ pythonBinary: "/nonexistent-python3-bin" },
			);
			await Promise.all([concPiped.close(), concPiped.close()]);
		} finally {
			await remote.close();
			await srv.close();
			await local.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("flushes buffered windowed output on remote exec timeout and chunks term.write without splitting surrogates", async () => {
		const dir = await makeTempDir("evu-env-a2z-");
		const local = createLocalEnv({ cwd: dir });
		const receivedChunks: string[] = [];
		const pair = createMemoryTransportPair();
		const srv = serveEnv(local, pair.server, {
			openTerminal: async () => ({
				cols: 80,
				rows: 24,
				write: async (data) => {
					receivedChunks.push(data);
				},
				resize: async () => {},
				foreground: async () => undefined,
				close: async () => {},
				exited: new Promise(() => {}),
			}),
		});
		const remote = createRemoteEnv(pair.client, { cwd: dir, chunkBytes: 4 });
		const pairOne = createMemoryTransportPair();
		const srvOne = serveEnv(local, pairOne.server, {
			openTerminal: async () => ({
				cols: 80,
				rows: 24,
				write: async (data) => {
					receivedChunks.push(data);
				},
				resize: async () => {},
				foreground: async () => undefined,
				close: async () => {},
				exited: new Promise(() => {}),
			}),
		});
		const remoteOne = createRemoteEnv(pairOne.client, { cwd: dir, chunkBytes: 1 });
		const buffered = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(local, "exec").mockImplementationOnce(async (_command, options, context) => {
			options?.onOutput?.("FIRST\n", context, { stream: "stdout" });
			options?.onOutput?.("BUFFERED_BEFORE_TIMEOUT\n", context, { stream: "stdout" });
			buffered.resolve();
			await finish.promise;
			return err(new ExecutionError("timeout", "deadline exceeded"));
		});
		try {
			const seen: string[] = [];
			const execution = remote.exec(
				["fixture"],
				{
					timeout: 0.25,
					window: { maxBytes: 4096, maxLines: 50, minIntervalMs: 10_000, bytesPerSecond: 65_536 },
					onOutput: (text) => {
						seen.push(text);
					},
				},
				BACKGROUND_CONTEXT,
			);
			await buffered.promise;
			expect(seen).toEqual(["FIRST\n"]);
			finish.resolve();
			expect(await execution).toMatchObject({ ok: false, error: { code: "timeout" } });
			expect(seen).toEqual(["FIRST\n", "BUFFERED_BEFORE_TIMEOUT\n"]);
			const term4 = getOrThrow(await remote.openTerminal({ cwd: dir }));
			await term4.write("");
			await term4.write("abc😀def");
			expect(receivedChunks).toEqual(["abc", "😀de", "f"]);

			receivedChunks.length = 0;
			const term1 = getOrThrow(await remoteOne.openTerminal({ cwd: dir }));
			await term1.write("😀x");
			expect(receivedChunks).toEqual(["😀", "x"]);
		} finally {
			finish.resolve();
			await remote.close();
			await srv.close();
			await remoteOne.close();
			await srvOne.close();
			await local.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("captures output and close events emitted synchronously during spawn in openLocalProcess and piped openLocalTerminal", async () => {
		const procOut: string[] = [];
		const fastProc = await openLocalProcess(
			["fast"],
			{
				onStdout: (chunk) => procOut.push(Buffer.from(chunk).toString("utf8")),
			},
			{
				spawn: (() => {
					const mock = createMockChild();
					queueMicrotask(() => {
						mock.child.emit("spawn");
						mock.stdout.write("fast-proc");
						mock.child.emit("close", 0, null);
					});
					return mock.child;
				}) as unknown as typeof nodeSpawn,
			},
		);
		expect(await fastProc.exited).toEqual({ exitCode: 0, signal: null });
		expect(procOut.join("")).toBe("fast-proc");

		const termOut: string[] = [];
		const fastTerm = await openLocalTerminal(
			{
				command: ["fast"],
				onData: (text) => termOut.push(text),
			},
			{
				platform: "win32",
				spawn: (() => {
					const mock = createMockChild();
					queueMicrotask(() => {
						mock.child.emit("spawn");
						mock.stdout.write("fast-term");
						mock.child.emit("close", 0, null);
					});
					return mock.child;
				}) as unknown as typeof nodeSpawn,
			},
		);
		expect(await fastTerm.exited).toEqual({ exitCode: 0, signal: null });
		expect(termOut.join("")).toBe("fast-term");
	});
});
