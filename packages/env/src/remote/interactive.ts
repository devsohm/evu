import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { StreamDecoder } from "../decode.ts";
import {
	ExecutionError,
	type InteractiveExit,
	type InteractiveProcess,
	type InteractiveProcessOptions,
	type InteractiveTerminal,
	type InteractiveTerminalForeground,
	type InteractiveTerminalOptions,
} from "../index.ts";

export interface InteractiveRuntime {
	readonly spawn?: typeof spawn;
	readonly pythonBinary?: string;
	readonly platform?: NodeJS.Platform;
	readonly killEscalationMs?: number;
}

const DEFAULT_KILL_ESCALATION_MS = 100;

const PYTHON_PTY_BRIDGE = [
	"import base64,fcntl,json,os,pty,select,signal,struct,subprocess,sys,termios,time",
	"cols,rows=int(sys.argv[1]),int(sys.argv[2])",
	"argv=json.loads(sys.argv[3])",
	"pid,fd=pty.fork()",
	"if pid==0:",
	" try: fcntl.ioctl(0,termios.TIOCSWINSZ,struct.pack('HHHH',rows,cols,0,0))",
	" except OSError: pass",
	" try: os.execvp(argv[0],argv)",
	" except OSError: os._exit(127)",
	"def set_size(r,c):",
	" try: fcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack('HHHH',r,c,0,0))",
	" except OSError: pass",
	"def send(obj):",
	" sys.stdout.write(json.dumps(obj)+'\\n')",
	" sys.stdout.flush()",
	"def collect_pgids():",
	" pgids={pid}",
	" try:",
	"  fg=os.tcgetpgrp(fd)",
	"  if fg>0: pgids.add(fg)",
	" except OSError: pass",
	" return pgids",
	"def terminate():",
	" pgids=collect_pgids()",
	" for sig in (signal.SIGHUP,signal.SIGTERM):",
	"  for g in pgids:",
	"   try: os.killpg(g,sig)",
	"   except OSError: pass",
	"  try: os.kill(pid,sig)",
	"  except OSError: pass",
	" time.sleep(0.02)",
	" pgids|=collect_pgids()",
	" for g in pgids:",
	"  try: os.killpg(g,signal.SIGKILL)",
	"  except OSError: pass",
	" try: os.kill(pid,signal.SIGKILL)",
	" except OSError: pass",
	"set_size(rows,cols)",
	"send({'t':'s','pid':pid})",
	"stdin_fd=sys.stdin.fileno()",
	"buf=b''",
	"stdin_open=True",
	"pty_open=True",
	"status=None",
	"while True:",
	" rlist=([fd] if pty_open else [])+([stdin_fd] if stdin_open else [])",
	" if rlist:",
	"  readable,_,_=select.select(rlist,[],[],0.05)",
	" else:",
	"  readable=[]",
	"  time.sleep(0.02)",
	" if pty_open and fd in readable:",
	"  try: data=os.read(fd,4096)",
	"  except OSError: data=b''",
	"  if not data: pty_open=False",
	"  else: send({'t':'o','d':base64.b64encode(data).decode('ascii')})",
	" if stdin_open and stdin_fd in readable:",
	"  chunk=os.read(stdin_fd,4096)",
	"  if not chunk:",
	"   stdin_open=False",
	"   terminate()",
	"   continue",
	"  buf+=chunk",
	"  while b'\\n' in buf:",
	"   line,buf=buf.split(b'\\n',1)",
	"   if not line: continue",
	"   msg=json.loads(line.decode('utf-8'))",
	"   t=msg.get('t')",
	"   if t=='i':",
	"    try: os.write(fd,base64.b64decode(msg['d']))",
	"    except OSError: pass",
	"   elif t=='r':",
	"    set_size(int(msg['r']),int(msg['c']))",
	"    try: os.killpg(os.tcgetpgrp(fd),signal.SIGWINCH)",
	"    except OSError: pass",
	"   elif t=='f':",
	"    fg_pid=None; fg_cmd=None",
	"    try:",
	"     fg_pid=os.tcgetpgrp(fd)",
	"     p=f'/proc/{fg_pid}/comm'",
	"     if os.path.exists(p):",
	"      with open(p) as fh: fg_cmd=fh.read().strip()",
	"     else: fg_cmd=subprocess.check_output(['ps','-o','comm=','-p',str(fg_pid)],text=True).strip()",
	"    except Exception: pass",
	"    send({'t':'f','id':msg['id'],'pid':fg_pid,'cmd':fg_cmd})",
	"   elif t=='k':",
	"    terminate()",
	" wp,st=os.waitpid(pid,os.WNOHANG)",
	" if wp==pid:",
	"  status=st",
	"  while pty_open:",
	"   r,_,_=select.select([fd],[],[],0)",
	"   if not r: break",
	"   try: data=os.read(fd,4096)",
	"   except OSError: break",
	"   if not data: break",
	"   send({'t':'o','d':base64.b64encode(data).decode('ascii')})",
	"  break",
	"code=os.waitstatus_to_exitcode(status)",
	"if code>=0: send({'t':'x','code':code,'sig':None})",
	"else: send({'t':'x','code':None,'sig':signal.Signals(-code).name})",
	"os.close(fd)",
].join("\n");

function buildChildEnv(env?: Record<string, string>, inheritEnv?: boolean): NodeJS.ProcessEnv {
	return inheritEnv === false ? { ...env } : { ...process.env, ...env };
}

interface ResolvedCommand {
	readonly program: string;
	readonly args: readonly string[];
	readonly shell?: string;
}

function defaultShell(platform: NodeJS.Platform): string {
	return platform === "win32" ? process.env.ComSpec || "cmd.exe" : "/bin/sh";
}

function resolveCommand(command: string | readonly string[], platform: NodeJS.Platform): ResolvedCommand {
	if (typeof command === "string") {
		if (command.trim().length === 0) {
			throw new ExecutionError("spawn_error", "Command must not be empty");
		}
		const shell = defaultShell(platform);
		if (platform === "win32") return { program: command, args: [], shell };
		return { program: shell, args: ["-c", command] };
	}
	if (command.length === 0) {
		throw new ExecutionError("spawn_error", "Empty command argv");
	}
	return { program: command[0]!, args: command.slice(1) };
}

function validateDimensions(cols: number, rows: number): void {
	if (
		!Number.isSafeInteger(cols) ||
		cols <= 0 ||
		cols > 65_535 ||
		!Number.isSafeInteger(rows) ||
		rows <= 0 ||
		rows > 65_535
	) {
		throw new RangeError("Terminal cols and rows must be integers between 1 and 65535");
	}
}

function waitForSpawn(child: ChildProcessWithoutNullStreams): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const onSpawn = () => {
			child.off("error", onError);
			resolve();
		};
		const onError = (error: Error) => {
			child.off("spawn", onSpawn);
			reject(new ExecutionError("spawn_error", error.message, error));
		};
		child.once("spawn", onSpawn);
		child.once("error", onError);
	});
}

function ignoreStreamError(): void {}

function writeStream(child: ChildProcessWithoutNullStreams, data: string | Uint8Array): Promise<void> {
	return new Promise<void>((resolve) => {
		child.stdin.write(data, () => resolve());
	});
}

function signalChild(child: ChildProcessWithoutNullStreams, signal: NodeJS.Signals, detached: boolean): void {
	if (detached && child.pid !== undefined) {
		try {
			process.kill(-child.pid, signal);
			return;
		} catch {}
	}
	child.kill(signal);
}

function scheduleEscalatedKill(
	child: ChildProcessWithoutNullStreams,
	signal: NodeJS.Signals,
	detached: boolean,
	escalationMs: number,
): ReturnType<typeof setTimeout> | undefined {
	signalChild(child, signal, detached);
	if (signal === "SIGKILL") return undefined;
	const timer = setTimeout(() => {
		signalChild(child, "SIGKILL", detached);
	}, escalationMs);
	timer.unref();
	return timer;
}

export async function openLocalProcess(
	command: string | readonly string[],
	options: InteractiveProcessOptions = {},
	runtime: InteractiveRuntime = {},
): Promise<InteractiveProcess> {
	const platform = runtime.platform ?? process.platform;
	const { program, args, shell } = resolveCommand(command, platform);
	const spawner = runtime.spawn ?? spawn;
	const detached = platform !== "win32" && runtime.spawn === undefined;
	const escalationMs = runtime.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;
	const child = spawner(program, [...args], {
		stdio: ["pipe", "pipe", "pipe"],
		...(detached ? { detached: true } : {}),
		...(shell !== undefined ? { shell } : {}),
		...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
		env: buildChildEnv(options.env, options.inheritEnv),
	});
	child.stdin.on("error", ignoreStreamError);

	let exitSettled = false;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	const exited = new Promise<InteractiveExit>((resolve) => {
		child.once("close", (exitCode, signal) => {
			exitSettled = true;
			clearTimeout(killTimer);
			resolve({ exitCode, signal });
		});
	});

	child.stdout.on("data", (chunk: Buffer) => {
		options.onStdout?.(new Uint8Array(chunk));
	});
	child.stderr.on("data", (chunk: Buffer) => {
		options.onStderr?.(new Uint8Array(chunk));
	});

	await waitForSpawn(child);

	return {
		pid: child.pid,
		async write(data) {
			if (exitSettled || child.stdin.writableEnded) return;
			await writeStream(child, data);
		},
		async closeStdin() {
			if (exitSettled || child.stdin.writableEnded) return;
			await new Promise<void>((resolve) => {
				child.stdin.end(() => resolve());
			});
		},
		async close(signal = "SIGTERM") {
			if (!exitSettled) {
				const nextKillTimer = scheduleEscalatedKill(child, signal as NodeJS.Signals, detached, escalationMs);
				clearTimeout(killTimer);
				killTimer = nextKillTimer;
			}
			await exited;
		},
		exited,
	};
}

async function openPythonPtyTerminal(
	argv: readonly string[],
	initialCols: number,
	initialRows: number,
	options: InteractiveTerminalOptions,
	runtime: InteractiveRuntime,
): Promise<InteractiveTerminal> {
	const spawner = runtime.spawn ?? spawn;
	const pythonBinary = runtime.pythonBinary ?? "python3";
	const child = spawner(
		pythonBinary,
		["-u", "-c", PYTHON_PTY_BRIDGE, String(initialCols), String(initialRows), JSON.stringify(argv)],
		{
			stdio: ["pipe", "pipe", "pipe"],
			...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
			env: { TERM: "xterm-256color", ...buildChildEnv(options.env, options.inheritEnv) },
		},
	);
	child.stdin.on("error", ignoreStreamError);
	child.stderr.resume();

	let cols = initialCols;
	let rows = initialRows;
	let buffer = "";
	let started = false;
	let exitSettled = false;
	let fgSeq = 0;
	const fgPending = new Map<number, (value: InteractiveTerminalForeground | undefined) => void>();
	const outputDecoder = new StreamDecoder();

	let resolveReady!: (pid: number) => void;
	let rejectReady!: (error: Error) => void;
	const ready = new Promise<number>((resolve, reject) => {
		resolveReady = resolve;
		rejectReady = reject;
	});

	let resolveExited!: (exit: InteractiveExit) => void;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	const exited = new Promise<InteractiveExit>((resolve) => {
		resolveExited = resolve;
	});

	function settleExit(exit: InteractiveExit): void {
		if (exitSettled) return;
		exitSettled = true;
		clearTimeout(killTimer);
		const trailing = outputDecoder.decode();
		if (trailing.length > 0) options.onData?.(trailing);
		for (const resolveFg of fgPending.values()) resolveFg(undefined);
		fgPending.clear();
		resolveExited(exit);
	}

	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		buffer += chunk;
		let nl = buffer.indexOf("\n");
		while (nl !== -1) {
			const line = buffer.slice(0, nl).trim();
			buffer = buffer.slice(nl + 1);
			if (line.length > 0) {
				let msg:
					| { readonly t: "s"; readonly pid: number }
					| { readonly t: "o"; readonly d: string }
					| { readonly t: "f"; readonly id: number; readonly pid: number | null; readonly cmd: string | null }
					| { readonly t: "x"; readonly code: number | null; readonly sig: string | null }
					| undefined;
				try {
					msg = JSON.parse(line) as typeof msg;
				} catch {
					msg = undefined;
				}
				if (msg?.t === "s") {
					started = true;
					resolveReady(msg.pid);
				} else if (msg?.t === "o") {
					const text = outputDecoder.decode(Buffer.from(msg.d, "base64"));
					if (text.length > 0) options.onData?.(text);
				} else if (msg?.t === "f") {
					const pending = fgPending.get(msg.id);
					if (pending) {
						fgPending.delete(msg.id);
						pending(msg.pid === null ? undefined : { pid: msg.pid, ...(msg.cmd ? { command: msg.cmd } : {}) });
					}
				} else if (msg?.t === "x") {
					settleExit({ exitCode: msg.code, signal: msg.sig });
				}
			}
			nl = buffer.indexOf("\n");
		}
	});

	child.once("error", (error) => {
		if (!started) rejectReady(error);
		settleExit({ exitCode: null, signal: null });
	});
	child.once("close", (exitCode, signal) => {
		if (!started) rejectReady(new Error(`PTY bridge exited before ready (code=${String(exitCode)})`));
		settleExit({ exitCode, signal });
	});

	const pid = await ready;

	async function sendControl(payload: Record<string, unknown>): Promise<void> {
		if (exitSettled || child.stdin.writableEnded) return;
		await writeStream(child, `${JSON.stringify(payload)}\n`);
	}

	return {
		pid,
		mode: "pty",
		get cols() {
			return cols;
		},
		get rows() {
			return rows;
		},
		async write(data) {
			await sendControl({ t: "i", d: Buffer.from(data, "utf8").toString("base64") });
		},
		async resize(nextCols, nextRows) {
			validateDimensions(nextCols, nextRows);
			cols = nextCols;
			rows = nextRows;
			await sendControl({ t: "r", c: nextCols, r: nextRows });
		},
		async foreground() {
			if (exitSettled) return undefined;
			const id = ++fgSeq;
			const promise = new Promise<InteractiveTerminalForeground | undefined>((resolve) => {
				fgPending.set(id, resolve);
			});
			await sendControl({ t: "f", id });
			return promise;
		},
		async close() {
			if (!exitSettled) {
				const escalationMs = runtime.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;
				clearTimeout(killTimer);
				killTimer = setTimeout(() => {
					child.kill("SIGKILL");
				}, escalationMs);
				killTimer.unref();
				await sendControl({ t: "k" });
				child.stdin.end();
			}
			await exited;
		},
		exited,
	};
}

async function openPipedTerminal(
	{ program, args, shell }: ResolvedCommand,
	initialCols: number,
	initialRows: number,
	options: InteractiveTerminalOptions,
	runtime: InteractiveRuntime,
): Promise<InteractiveTerminal> {
	const spawner = runtime.spawn ?? spawn;
	const platform = runtime.platform ?? process.platform;
	const detached = platform !== "win32" && runtime.spawn === undefined;
	const escalationMs = runtime.killEscalationMs ?? DEFAULT_KILL_ESCALATION_MS;
	const child = spawner(program, [...args], {
		stdio: ["pipe", "pipe", "pipe"],
		...(detached ? { detached: true } : {}),
		...(shell !== undefined ? { shell } : {}),
		...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
		env: buildChildEnv(options.env, options.inheritEnv),
	});
	child.stdin.on("error", ignoreStreamError);

	let cols = initialCols;
	let rows = initialRows;
	let exitSettled = false;
	const stdoutDecoder = new StreamDecoder();
	const stderrDecoder = new StreamDecoder();

	child.stdout.on("data", (chunk: Buffer) => {
		const text = stdoutDecoder.decode(chunk);
		if (text.length > 0) options.onData?.(text);
	});
	child.stderr.on("data", (chunk: Buffer) => {
		const text = stderrDecoder.decode(chunk);
		if (text.length > 0) options.onData?.(text);
	});

	let killTimer: ReturnType<typeof setTimeout> | undefined;
	const exited = new Promise<InteractiveExit>((resolve) => {
		child.once("close", (exitCode, signal) => {
			exitSettled = true;
			clearTimeout(killTimer);
			const outTail = stdoutDecoder.decode();
			if (outTail.length > 0) options.onData?.(outTail);
			const errTail = stderrDecoder.decode();
			if (errTail.length > 0) options.onData?.(errTail);
			resolve({ exitCode, signal });
		});
	});

	await waitForSpawn(child);

	return {
		pid: child.pid,
		mode: "piped",
		get cols() {
			return cols;
		},
		get rows() {
			return rows;
		},
		async write(data) {
			if (exitSettled || child.stdin.writableEnded) return;
			await writeStream(child, data);
		},
		async resize(nextCols, nextRows) {
			validateDimensions(nextCols, nextRows);
			cols = nextCols;
			rows = nextRows;
		},
		async foreground() {
			if (exitSettled) return undefined;
			return { pid: child.pid, command: shell ?? program };
		},
		async close() {
			if (!exitSettled) {
				clearTimeout(killTimer);
				killTimer = scheduleEscalatedKill(child, "SIGTERM", detached, escalationMs);
			}
			await exited;
		},
		exited,
	};
}

export async function openLocalTerminal(
	options: InteractiveTerminalOptions = {},
	runtime: InteractiveRuntime = {},
): Promise<InteractiveTerminal> {
	const cols = options.cols ?? 80;
	const rows = options.rows ?? 24;
	validateDimensions(cols, rows);
	const platform = runtime.platform ?? process.platform;
	const command =
		options.command === undefined
			? { program: defaultShell(platform), args: [] }
			: resolveCommand(options.command, platform);
	if (platform !== "win32") {
		try {
			return await openPythonPtyTerminal([command.program, ...command.args], cols, rows, options, runtime);
		} catch {}
	}
	return openPipedTerminal(command, cols, rows, options, runtime);
}
