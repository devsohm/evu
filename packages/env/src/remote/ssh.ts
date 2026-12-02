import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { createRemoteEnv, type RemoteExecutionEnv } from "./client.ts";
import type { EnvTransport } from "./protocol.ts";
import { createSshTransport, type SshTransportOptions } from "./transports.ts";

export interface SshCommandResult {
	readonly exitCode: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

export type SshCommandRunner = (
	command: string,
	args: readonly string[],
	options?: { readonly stdin?: string | Uint8Array; readonly timeoutMs?: number },
) => Promise<SshCommandResult>;

export interface SshHostTarget {
	readonly host: string;
	readonly user?: string;
	readonly port?: number;
	readonly identityFile?: string;
	readonly knownHostsFile: string;
	readonly hostKeyAlias?: string;
	readonly sshBinary?: string;
	readonly keyscanBinary?: string;
	readonly extraArgs?: readonly string[];
	readonly runner?: SshCommandRunner;
	readonly timeoutMs?: number;
}

export interface ScannedHostKey {
	readonly lines: string[];
	readonly fingerprints: string[];
}

export interface RemotePlatformInfo {
	readonly platform: "linux" | "darwin" | "windows" | "android";
	readonly arch: "x64" | "arm64";
	readonly home: string;
	readonly nodeVersion?: string;
	readonly warnings: string[];
}

export interface BootstrapRemoteEnvOptions extends SshHostTarget {
	readonly id?: string;
	readonly remoteCwd?: string;
	readonly remoteCommand?: string;
	readonly checkCommand?: string;
	readonly installCommand?: string;
	readonly transportFactory?: (options: SshTransportOptions) => EnvTransport;
}

export interface BootstrappedRemoteEnv {
	readonly platform: RemotePlatformInfo;
	readonly transport: EnvTransport;
	readonly env: RemoteExecutionEnv;
}

export class HostKeyUnknownError extends Error {
	readonly host: string;
	constructor(host: string, message = `The host key of ${host} is not trusted yet`) {
		super(message);
		this.name = "HostKeyUnknownError";
		this.host = host;
	}
}

export class HostKeyChangedError extends Error {
	readonly host: string;
	constructor(host: string, message = `The host key of ${host} changed; forget the old key before continuing`) {
		super(message);
		this.name = "HostKeyChangedError";
		this.host = host;
	}
}

export class SshCommandError extends Error {
	readonly exitCode: number | null;
	readonly stderr: string;
	constructor(message: string, exitCode: number | null, stderr: string) {
		super(message);
		this.name = "SshCommandError";
		this.exitCode = exitCode;
		this.stderr = stderr;
	}
}

const VALID_KEY_TYPE = /^(ssh-[a-z0-9-]+|ecdsa-sha2-[a-z0-9-]+|sk-[a-z0-9@.-]+)$/;
const VALID_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

function validateHostField(name: string, value: string): void {
	if (!value || value.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(value)) {
		throw new RangeError(`Invalid SSH ${name}: ${JSON.stringify(value)}`);
	}
}

function validateAlias(value: string): void {
	if (!value || value.startsWith("-") || !/^[A-Za-z0-9._:[\]-]+$/.test(value)) {
		throw new RangeError(`Invalid SSH host key alias: ${JSON.stringify(value)}`);
	}
}

function formatOptionPath(name: string, value: string): string {
	if (!value || /["\x00-\x1f\x7f]/.test(value)) {
		throw new RangeError(`Invalid SSH ${name}: ${JSON.stringify(value)}`);
	}
	return `"${value.replaceAll("%", "%%")}"`;
}

function resolveHostKeyAlias(target: Pick<SshHostTarget, "host" | "port" | "hostKeyAlias">): string {
	if (target.hostKeyAlias !== undefined) return target.hostKeyAlias;
	return target.port !== undefined && target.port !== 22 ? `[${target.host}]:${target.port}` : target.host;
}

function validatePort(port: number | undefined): void {
	if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65_535)) {
		throw new RangeError(`Invalid SSH port: ${port}`);
	}
}

export function buildStrictSshArgs(target: SshHostTarget): string[] {
	validateHostField("host", target.host);
	if (target.user !== undefined) validateHostField("user", target.user);
	validatePort(target.port);
	const alias = resolveHostKeyAlias(target);
	validateAlias(alias);

	const args: string[] = [
		"-T",
		"-a",
		"-x",
		"-o",
		"BatchMode=yes",
		"-o",
		"ClearAllForwardings=yes",
		"-o",
		"ForwardAgent=no",
		"-o",
		"ForwardX11=no",
		"-o",
		"ControlMaster=no",
		"-o",
		"ControlPath=none",
		"-o",
		"RemoteCommand=none",
		"-o",
		"PermitLocalCommand=no",
		"-o",
		"SendEnv=-*",
		"-o",
		"ConnectTimeout=15",
		"-o",
		"ServerAliveInterval=15",
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		`UserKnownHostsFile=${formatOptionPath("knownHostsFile", target.knownHostsFile)}`,
		"-o",
		"GlobalKnownHostsFile=none",
		"-o",
		"HashKnownHosts=no",
		"-o",
		`HostKeyAlias=${alias}`,
	];
	if (target.user !== undefined) args.push("-l", target.user);
	if (target.port !== undefined) args.push("-p", String(target.port));
	if (target.identityFile !== undefined) {
		args.push(
			"-o",
			`IdentityFile=${formatOptionPath("identityFile", target.identityFile)}`,
			"-o",
			"IdentitiesOnly=yes",
		);
	}
	if (target.extraArgs !== undefined) args.push(...target.extraArgs);
	args.push("--", target.host);
	return args;
}

function ignoreStreamError(): void {}

export const defaultSshRunner: SshCommandRunner = (command, args, options = {}) => {
	return new Promise<SshCommandResult>((resolve, reject) => {
		const child = spawn(command, [...args], { stdio: ["pipe", "pipe", "pipe"] });
		const out: Buffer[] = [];
		const errBuf: Buffer[] = [];
		let settled = false;
		const timeoutMs = options.timeoutMs ?? 30_000;
		const settle = (fn: () => void): void => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			fn();
		};
		const timer = setTimeout(() => {
			settle(() => {
				child.kill("SIGKILL");
				const stderr = Buffer.concat(errBuf).toString("utf8");
				reject(new SshCommandError(`${command} timed out after ${timeoutMs}ms`, null, stderr));
			});
		}, timeoutMs);

		child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
		child.stderr.on("data", (chunk: Buffer) => errBuf.push(chunk));
		child.stdin.on("error", ignoreStreamError);
		child.once("error", (error) => {
			settle(() => reject(new SshCommandError(error.message, null, "")));
		});
		child.once("close", (exitCode) => {
			settle(() =>
				resolve({
					exitCode,
					stdout: Buffer.concat(out).toString("utf8"),
					stderr: Buffer.concat(errBuf).toString("utf8"),
				}),
			);
		});
		if (options.stdin !== undefined) {
			child.stdin.end(options.stdin);
		} else {
			child.stdin.end();
		}
	});
};

function computeFingerprint(base64Key: string, alias: string, keyType: string): string {
	const digest = createHash("sha256").update(Buffer.from(base64Key, "base64")).digest("base64").replace(/=+$/, "");
	return `SHA256:${digest} ${alias} (${keyType})`;
}

export async function scanHostKey(target: SshHostTarget): Promise<ScannedHostKey> {
	validateHostField("host", target.host);
	validatePort(target.port);
	const alias = resolveHostKeyAlias(target);
	validateAlias(alias);

	const runner = target.runner ?? defaultSshRunner;
	const args = ["-T", "5", ...(target.port !== undefined ? ["-p", String(target.port)] : []), "--", target.host];
	const res = await runner(target.keyscanBinary ?? "ssh-keyscan", args, {
		timeoutMs: target.timeoutMs ?? 15_000,
	});

	const lines: string[] = [];
	const fingerprints: string[] = [];
	for (const raw of res.stdout.split(/\r?\n/)) {
		const trimmed = raw.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const parts = trimmed.split(/\s+/);
		const keyType = parts[1];
		const keyData = parts[2];
		if (!keyType || !keyData || !VALID_KEY_TYPE.test(keyType) || !VALID_BASE64.test(keyData)) continue;
		lines.push(`${alias} ${keyType} ${keyData}`);
		fingerprints.push(computeFingerprint(keyData, alias, keyType));
	}
	if (lines.length === 0) {
		throw new SshCommandError(`No host key received from ${target.host}`, res.exitCode, res.stderr);
	}
	return { lines, fingerprints };
}

const knownHostsLocks = new Map<string, Promise<void>>();

async function updateKnownHosts(file: string, update: (lines: string[]) => string[]): Promise<void> {
	const lockKey = resolve(file);
	const previous = knownHostsLocks.get(lockKey) ?? Promise.resolve();
	const next = previous
		.catch(() => {})
		.then(async () => {
			await mkdir(dirname(file), { recursive: true, mode: 0o700 });
			let existing: string[] = [];
			try {
				existing = (await readFile(file, "utf8")).split(/\r?\n/).filter((line) => line.trim().length > 0);
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			const updated = update(existing);
			const tempFile = `${file}.${randomBytes(6).toString("hex")}.tmp`;
			const content = updated.length > 0 ? `${updated.join("\n")}\n` : "";
			try {
				await writeFile(tempFile, content, { flag: "wx", mode: 0o600 });
				await rename(tempFile, file);
			} catch (error) {
				await unlink(tempFile).catch(ignoreStreamError);
				throw error;
			}
		});
	knownHostsLocks.set(lockKey, next);
	try {
		await next;
	} finally {
		if (knownHostsLocks.get(lockKey) === next) knownHostsLocks.delete(lockKey);
	}
}

export async function acceptHostKey(target: SshHostTarget, lines: readonly string[]): Promise<void> {
	validateHostField("host", target.host);
	validatePort(target.port);
	const alias = resolveHostKeyAlias(target);
	validateAlias(alias);
	if (lines.length === 0) {
		throw new RangeError("At least one host key line is required");
	}
	const parsed = lines.map((input) => {
		const trimmed = input.trim();
		const [host, keyType, keyData] = trimmed.split(/\s+/);
		if (
			/[\r\n]/.test(trimmed) ||
			host !== alias ||
			!keyType ||
			!keyData ||
			!VALID_KEY_TYPE.test(keyType) ||
			!VALID_BASE64.test(keyData)
		) {
			throw new RangeError(`Invalid host key line for ${alias}: ${JSON.stringify(input)}`);
		}
		return { line: `${alias} ${keyType} ${keyData}`, keyType, keyData };
	});

	await updateKnownHosts(target.knownHostsFile, (existing) => {
		const trusted = new Map<string, string>();
		for (const line of existing) {
			const [host, keyType, keyData] = line.trim().split(/\s+/);
			if (host === alias && keyType && keyData) trusted.set(keyType, keyData);
		}
		const additions: string[] = [];
		for (const entry of parsed) {
			const prior = trusted.get(entry.keyType);
			if (prior === entry.keyData) continue;
			if (prior !== undefined) {
				throw new HostKeyChangedError(target.host);
			}
			additions.push(entry.line);
			trusted.set(entry.keyType, entry.keyData);
		}
		return [...existing, ...additions];
	});
}

export async function forgetHostKey(target: SshHostTarget): Promise<void> {
	validateHostField("host", target.host);
	validatePort(target.port);
	const alias = resolveHostKeyAlias(target);
	validateAlias(alias);
	await updateKnownHosts(target.knownHostsFile, (existing) =>
		existing.filter((line) => line.trim().split(/\s+/)[0] !== alias),
	);
}

async function runSshCommand(target: SshHostTarget, remoteCommand: string): Promise<string> {
	const runner = target.runner ?? defaultSshRunner;
	const args = [...buildStrictSshArgs(target), remoteCommand];
	const res = await runner(target.sshBinary ?? "ssh", args, {
		timeoutMs: target.timeoutMs ?? 30_000,
	});
	if (res.exitCode === 0) return res.stdout;
	if (/REMOTE HOST IDENTIFICATION HAS CHANGED/.test(res.stderr)) {
		throw new HostKeyChangedError(target.host);
	}
	if (/Host key verification failed|No .* host key is known/.test(res.stderr)) {
		throw new HostKeyUnknownError(target.host);
	}
	throw new SshCommandError(
		`ssh ${target.host} failed with exit code ${String(res.exitCode)}: ${res.stderr.trim()}`,
		res.exitCode,
		res.stderr,
	);
}

const UNIX_PROBE = `sh -c 'echo EVU-ENV-PROBE; uname -s; uname -m; uname -o 2>/dev/null || echo -; printf "%s\\n" "$HOME" "$(node -v 2>/dev/null || echo -)" "\${TMPDIR:--}" "\${LD_PRELOAD:--}"'`;
const WINDOWS_PROBE = `powershell -NoProfile -NonInteractive -EncodedCommand ${Buffer.from(
	"'EVU-ENV-PROBE'; 'Windows'; [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString(); '-'; $HOME; (node -v 2>$null); '-'; '-'",
	"utf16le",
).toString("base64")}`;

interface ParsedProbe {
	readonly system: string;
	readonly machine: string;
	readonly os: string;
	readonly home: string;
	readonly nodeVersion?: string;
	readonly tmpdir: string;
	readonly preload: string;
}

function parseProbeOutput(host: string, output: string): ParsedProbe {
	const lines = output.split(/\r?\n/);
	const marker = lines.indexOf("EVU-ENV-PROBE");
	if (marker < 0) {
		throw new Error(`Unexpected platform probe output from ${host}: ${output.trim()}`);
	}
	const [system = "", machine = "", os = "", home = "", rawNode = "-", tmpdir = "-", preload = "-"] = lines.slice(
		marker + 1,
	);
	const trimmedNode = rawNode.trim();
	const nodeVersion = trimmedNode && trimmedNode !== "-" ? trimmedNode : undefined;
	return {
		system: system.trim(),
		machine: machine.trim(),
		os: os.trim(),
		home: home.trim(),
		...(nodeVersion !== undefined ? { nodeVersion } : {}),
		tmpdir: tmpdir.trim(),
		preload: preload.trim(),
	};
}

function parseArch(value: string): "x64" | "arm64" {
	const lower = value.toLowerCase();
	if (lower === "x86_64" || lower === "amd64" || lower === "x64") return "x64";
	if (lower === "aarch64" || lower === "arm64") return "arm64";
	throw new Error(`Unsupported remote architecture: ${value}`);
}

export async function detectPlatform(target: SshHostTarget): Promise<RemotePlatformInfo> {
	let probe: ParsedProbe;
	try {
		probe = parseProbeOutput(target.host, await runSshCommand(target, UNIX_PROBE));
	} catch (error) {
		if (error instanceof HostKeyUnknownError || error instanceof HostKeyChangedError) throw error;
		probe = parseProbeOutput(target.host, await runSshCommand(target, WINDOWS_PROBE));
	}
	if (/^(MINGW|MSYS|CYGWIN)/.test(probe.system)) {
		probe = parseProbeOutput(target.host, await runSshCommand(target, WINDOWS_PROBE));
	}
	const arch = parseArch(probe.machine);
	const base = {
		arch,
		home: probe.home,
		...(probe.nodeVersion !== undefined ? { nodeVersion: probe.nodeVersion } : {}),
	};
	if (probe.system === "Windows") {
		return { platform: "windows", ...base, warnings: [] };
	}
	if (probe.system === "Darwin") {
		return { platform: "darwin", ...base, warnings: [] };
	}
	if (probe.system !== "Linux") {
		throw new Error(`Unsupported remote operating system: ${probe.system}`);
	}
	const warnings: string[] = [];
	const isAndroid = probe.os === "Android";
	if (isAndroid) {
		if (probe.tmpdir === "-") {
			warnings.push("TMPDIR is unset; configure it to Termux's $PREFIX/tmp directory.");
		}
		if (!probe.preload.includes("termux-exec")) {
			warnings.push("LD_PRELOAD does not include termux-exec; /usr/bin/env script headers may fail.");
		}
	}
	return { platform: isAndroid ? "android" : "linux", ...base, warnings };
}

export async function bootstrapRemoteEnv(options: BootstrapRemoteEnvOptions): Promise<BootstrappedRemoteEnv> {
	const platform = await detectPlatform(options);
	if (options.checkCommand !== undefined) {
		try {
			await runSshCommand(options, options.checkCommand);
		} catch (error) {
			if (error instanceof HostKeyUnknownError || error instanceof HostKeyChangedError) throw error;
			if (options.installCommand === undefined) throw error;
			await runSshCommand(options, options.installCommand);
		}
	} else if (options.remoteCommand === undefined && platform.nodeVersion === undefined) {
		if (options.installCommand === undefined) {
			throw new SshCommandError(
				`Remote host ${options.host} has no Node.js runtime and no installCommand was provided`,
				null,
				"",
			);
		}
		await runSshCommand(options, options.installCommand);
	}

	const alias = resolveHostKeyAlias(options);
	const pinnedArgs = [
		"-a",
		"-x",
		"-o",
		"ClearAllForwardings=yes",
		"-o",
		"ForwardAgent=no",
		"-o",
		"ForwardX11=no",
		"-o",
		"ControlMaster=no",
		"-o",
		"ControlPath=none",
		"-o",
		"RemoteCommand=none",
		"-o",
		"PermitLocalCommand=no",
		"-o",
		"SendEnv=-*",
		"-o",
		"ConnectTimeout=15",
		"-o",
		"ServerAliveInterval=15",
		"-o",
		"StrictHostKeyChecking=yes",
		"-o",
		`UserKnownHostsFile=${formatOptionPath("knownHostsFile", options.knownHostsFile)}`,
		"-o",
		"GlobalKnownHostsFile=none",
		"-o",
		"HashKnownHosts=no",
		"-o",
		`HostKeyAlias=${alias}`,
		...(options.identityFile !== undefined ? ["-o", "IdentitiesOnly=yes"] : []),
		...(options.extraArgs ?? []),
	];
	const transportOpts: SshTransportOptions = {
		host: options.host,
		...(options.user !== undefined ? { user: options.user } : {}),
		...(options.port !== undefined ? { port: options.port } : {}),
		...(options.identityFile !== undefined ? { identityFile: options.identityFile } : {}),
		...(options.remoteCommand !== undefined ? { remoteCommand: options.remoteCommand } : {}),
		...(options.sshBinary !== undefined ? { sshBinary: options.sshBinary } : {}),
		extraArgs: pinnedArgs,
	};
	const transport = (options.transportFactory ?? createSshTransport)(transportOpts);
	const env = createRemoteEnv(transport, {
		id: options.id ?? `ssh:${options.host}`,
		cwd: options.remoteCwd ?? platform.home,
	});
	return { platform, transport, env };
}
