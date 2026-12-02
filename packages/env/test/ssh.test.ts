import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { describe, expect, it } from "vitest";
import { getOrThrow } from "../src/index.ts";
import { createLocalEnv } from "../src/local/node.ts";
import { createMemoryTransportPair } from "../src/remote/client.ts";
import {
	acceptHostKey,
	bootstrapRemoteEnv,
	buildStrictSshArgs,
	defaultSshRunner,
	detectPlatform,
	forgetHostKey,
	HostKeyChangedError,
	HostKeyUnknownError,
	scanHostKey,
	serveEnv,
	SshCommandError,
	type SshCommandRunner,
} from "../src/remote/server-entry.ts";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();
const SAMPLE_KEY_1 = "AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl";
const SAMPLE_KEY_2 = "AAAAC3NzaC1lZDI1NTE5AAAAIBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";

describe("@evu/env SSH host-key helpers and remote bootstrap", () => {
	it("defaultSshRunner captures stdout/stderr, pipes stdin, handles timeouts and spawn errors", async () => {
		const okRes = await defaultSshRunner(
			process.execPath,
			["-e", "process.stdin.on('data', d => process.stdout.write('got:' + d)); process.stderr.write('warn');"],
			{ stdin: "hello" },
		);
		expect(okRes).toEqual({ exitCode: 0, stdout: "got:hello", stderr: "warn" });

		const noStdin = await defaultSshRunner(process.execPath, ["-e", "process.stdout.write('ok')"]);
		expect(noStdin.stdout).toBe("ok");

		// Large stdin to an immediately-exiting child exercises stdin error suppression
		const quickExit = await defaultSshRunner(process.execPath, ["-e", "process.exit(0)"], {
			stdin: "x".repeat(256 * 1024),
		});
		expect(quickExit.exitCode).toBe(0);

		await expect(
			defaultSshRunner(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { timeoutMs: 30 }),
		).rejects.toBeInstanceOf(SshCommandError);

		await expect(defaultSshRunner("evu-nonexistent-ssh-bin-xyz", [])).rejects.toBeInstanceOf(SshCommandError);
	});

	it("buildStrictSshArgs validates inputs and constructs pinned OpenSSH arguments", () => {
		expect(() => buildStrictSshArgs({ host: "", knownHostsFile: "/k" })).toThrow(RangeError);
		expect(() => buildStrictSshArgs({ host: "-bad", knownHostsFile: "/k" })).toThrow(RangeError);
		expect(() => buildStrictSshArgs({ host: "ok", user: "-bad", knownHostsFile: "/k" })).toThrow(RangeError);
		expect(() => buildStrictSshArgs({ host: "ok", port: 0, knownHostsFile: "/k" })).toThrow(RangeError);
		expect(() => buildStrictSshArgs({ host: "ok", hostKeyAlias: "bad alias!", knownHostsFile: "/k" })).toThrow(
			RangeError,
		);
		expect(() => buildStrictSshArgs({ host: "ok", knownHostsFile: 'bad"path' })).toThrow(RangeError);
		expect(() => buildStrictSshArgs({ host: "ok", knownHostsFile: "/k", identityFile: 'bad"id' })).toThrow(RangeError);

		const args = buildStrictSshArgs({
			host: "dev.example.com",
			user: "alice",
			port: 2222,
			identityFile: "/keys/100%id",
			knownHostsFile: "/home/alice/.ssh/known_hosts",
			extraArgs: ["-v"],
		});
		expect(args).toContain("StrictHostKeyChecking=yes");
		expect(args).toContain("RemoteCommand=none");
		expect(args).toContain("PermitLocalCommand=no");
		expect(args).toContain("SendEnv=-*");
		expect(args).toContain("ConnectTimeout=15");
		expect(args).toContain("ServerAliveInterval=15");
		expect(args).toContain("HostKeyAlias=[dev.example.com]:2222");
		expect(args).toContain('IdentityFile="/keys/100%%id"');
		expect(args).toContain("-l");
		expect(args).toContain("alice");
		expect(args).toContain("-p");
		expect(args).toContain("2222");
		expect(args).toContain("-v");
		expect(args.slice(-2)).toEqual(["--", "dev.example.com"]);

		const customAliasArgs = buildStrictSshArgs({
			host: "box",
			port: 22,
			hostKeyAlias: "custom-alias",
			knownHostsFile: "/k",
		});
		expect(customAliasArgs).toContain("HostKeyAlias=custom-alias");
	});

	it("scanHostKey, acceptHostKey, and forgetHostKey manage known_hosts safely and atomically", async () => {
		const dir = await makeTempDir("evu-env-known-hosts-");
		const knownHostsFile = join(dir, "sub", "known_hosts");

		const scanCalls: { cmd: string; args: readonly string[] }[] = [];
		const runner: SshCommandRunner = async (cmd, args) => {
			scanCalls.push({ cmd, args });
			return {
				exitCode: 0,
				stdout: [
					"# dev.example.com:2222 SSH-2.0-OpenSSH_9.0",
					"",
					"malformed-line",
					`dev.example.com invalid-type ${SAMPLE_KEY_1}`,
					`dev.example.com ssh-ed25519 ${SAMPLE_KEY_1}`,
				].join("\n"),
				stderr: "",
			};
		};

		const scanned = await scanHostKey({
			host: "dev.example.com",
			port: 2222,
			knownHostsFile,
			keyscanBinary: "/usr/bin/ssh-keyscan",
			runner,
		});
		expect(scanCalls[0]).toEqual({
			cmd: "/usr/bin/ssh-keyscan",
			args: ["-T", "5", "-p", "2222", "--", "dev.example.com"],
		});
		expect(scanned.lines).toEqual([`[dev.example.com]:2222 ssh-ed25519 ${SAMPLE_KEY_1}`]);
		expect(scanned.fingerprints[0]).toMatch(/^SHA256:[A-Za-z0-9+/]+ \[dev\.example\.com\]:2222 \(ssh-ed25519\)$/);

		await expect(
			scanHostKey({
				host: "empty.example.com",
				knownHostsFile,
				runner: async () => ({ exitCode: 1, stdout: "# only comments\n", stderr: "refused" }),
			}),
		).rejects.toBeInstanceOf(SshCommandError);

		// Exercises defaultSshRunner in scanHostKey with a local binary that emits no host keys
		await expect(
			scanHostKey({
				host: "local.example.com",
				knownHostsFile,
				keyscanBinary: process.execPath,
			}),
		).rejects.toBeInstanceOf(SshCommandError);

		// acceptHostKey validates lines
		const target = { host: "dev.example.com", port: 2222, knownHostsFile };
		await expect(acceptHostKey(target, [])).rejects.toThrow(RangeError);
		await expect(acceptHostKey(target, [`wrong-host ssh-ed25519 ${SAMPLE_KEY_1}`])).rejects.toThrow(RangeError);
		await expect(acceptHostKey(target, [`[dev.example.com]:2222 ssh-ed25519 bad\nline`])).rejects.toThrow(RangeError);

		// Concurrent acceptHostKey calls serialize cleanly and are idempotent for matching keys
		await Promise.all([
			acceptHostKey(target, scanned.lines),
			acceptHostKey(target, scanned.lines),
			acceptHostKey({ host: "other.example.com", knownHostsFile }, [`other.example.com ssh-ed25519 ${SAMPLE_KEY_2}`]),
		]);
		const fileContent = await readFile(knownHostsFile, "utf8");
		expect(fileContent.trim().split("\n")).toHaveLength(2);
		if (process.platform !== "win32") {
			expect((await stat(knownHostsFile)).mode & 0o777).toBe(0o600);
		}

		// Changed key for same host + type throws HostKeyChangedError
		await expect(acceptHostKey(target, [`[dev.example.com]:2222 ssh-ed25519 ${SAMPLE_KEY_2}`])).rejects.toBeInstanceOf(
			HostKeyChangedError,
		);

		// forgetHostKey removes only matching alias; accepting new key then succeeds
		await forgetHostKey(target);
		const afterForget = await readFile(knownHostsFile, "utf8");
		expect(afterForget).not.toContain("[dev.example.com]:2222");
		expect(afterForget).toContain("other.example.com");

		await acceptHostKey(target, [`[dev.example.com]:2222 ssh-ed25519 ${SAMPLE_KEY_2}`]);
		expect(await readFile(knownHostsFile, "utf8")).toContain(SAMPLE_KEY_2);

		// Forgetting last host writes empty file cleanly
		await forgetHostKey(target);
		await forgetHostKey({ host: "other.example.com", knownHostsFile });
		expect(await readFile(knownHostsFile, "utf8")).toBe("");

		// Non-ENOENT error (directory at knownHostsFile) + queued follow-up recovers via previous.catch()
		const dirAsFile = join(dir, "is-a-dir");
		await mkdir(dirAsFile);
		const failFirst = forgetHostKey({ host: "x", knownHostsFile: dirAsFile });
		const failSecond = acceptHostKey({ host: "x", knownHostsFile: dirAsFile }, [`x ssh-ed25519 ${SAMPLE_KEY_1}`]);
		await expect(failFirst).rejects.toThrow();
		await expect(failSecond).rejects.toThrow();
	});

	it("retains concurrent updates made through equivalent known-hosts paths", async () => {
		const directory = await makeTempDir("evu-env-known-hosts-paths-");
		const file = join(directory, "known_hosts");
		const relativeDirectory = relative(process.cwd(), directory);
		const first = `one.invalid ssh-ed25519 ${SAMPLE_KEY_1}`;
		const second = `two.invalid ssh-ed25519 ${SAMPLE_KEY_2}`;
		await writeFile(file, "# Existing entry\n");
		await Promise.all([
			acceptHostKey({ host: "one.invalid", knownHostsFile: join(relativeDirectory, "known_hosts") }, [first]),
			acceptHostKey({ host: "two.invalid", knownHostsFile: `${relativeDirectory}${sep}.${sep}known_hosts` }, [second]),
		]);
		expect(await readFile(file, "utf8")).toBe(`# Existing entry\n${first}\n${second}\n`);
	});

	it("detectPlatform classifies Linux, Darwin, Android, Windows, MINGW, host-key errors, and unsupported hosts", async () => {
		const base = { host: "box.example.com", knownHostsFile: "/tmp/kh" };

		const linux = await detectPlatform({
			...base,
			runner: async () => ({
				exitCode: 0,
				stdout: "banner\nEVU-ENV-PROBE\nLinux\nx86_64\nGNU/Linux\n/home/dev\nv22.19.0\n/tmp\n-\n",
				stderr: "",
			}),
		});
		expect(linux).toEqual({
			platform: "linux",
			arch: "x64",
			home: "/home/dev",
			nodeVersion: "v22.19.0",
			warnings: [],
		});

		const darwin = await detectPlatform({
			...base,
			runner: async () => ({
				exitCode: 0,
				stdout: "EVU-ENV-PROBE\nDarwin\narm64\n-\n/Users/dev\n-\n-\n-\n",
				stderr: "",
			}),
		});
		expect(darwin).toEqual({
			platform: "darwin",
			arch: "arm64",
			home: "/Users/dev",
			warnings: [],
		});

		const androidWarn = await detectPlatform({
			...base,
			runner: async () => ({
				exitCode: 0,
				stdout: "EVU-ENV-PROBE\nLinux\naarch64\nAndroid\n/data/home\nv22.0.0\n-\n-\n",
				stderr: "",
			}),
		});
		expect(androidWarn.platform).toBe("android");
		expect(androidWarn.warnings).toHaveLength(2);

		const androidClean = await detectPlatform({
			...base,
			runner: async () => ({
				exitCode: 0,
				stdout: "EVU-ENV-PROBE\nLinux\narm64\nAndroid\n/data/home\nv22.0.0\n/data/tmp\nlibtermux-exec.so\n",
				stderr: "",
			}),
		});
		expect(androidClean.warnings).toEqual([]);

		// Fallback to Windows PowerShell when unix probe fails
		let winAttempt = 0;
		const windows = await detectPlatform({
			...base,
			runner: async () => {
				winAttempt++;
				if (winAttempt === 1) return { exitCode: 1, stdout: "", stderr: "'sh' is not recognized" };
				return {
					exitCode: 0,
					stdout: "EVU-ENV-PROBE\r\nWindows\r\nX64\r\n-\r\nC:\\Users\\dev\r\nv22.19.0\r\n-\r\n-\r\n",
					stderr: "",
				};
			},
		});
		expect(windows).toEqual({
			platform: "windows",
			arch: "x64",
			home: "C:\\Users\\dev",
			nodeVersion: "v22.19.0",
			warnings: [],
		});

		// MINGW triggers Windows probe re-check
		let mingwAttempt = 0;
		const mingw = await detectPlatform({
			...base,
			runner: async () => {
				mingwAttempt++;
				if (mingwAttempt === 1) {
					return {
						exitCode: 0,
						stdout: "EVU-ENV-PROBE\nMINGW64_NT\nx86_64\nMsys\n/c/Users/dev\n-\n-\n-\n",
						stderr: "",
					};
				}
				return { exitCode: 0, stdout: "EVU-ENV-PROBE\nWindows\namd64\n-\nC:\\Users\\dev\n-\n-\n-\n", stderr: "" };
			},
		});
		expect(mingw.platform).toBe("windows");

		// HostKeyUnknownError & HostKeyChangedError propagate without fallback
		await expect(
			detectPlatform({
				...base,
				runner: async () => ({ exitCode: 255, stdout: "", stderr: "Host key verification failed." }),
			}),
		).rejects.toBeInstanceOf(HostKeyUnknownError);
		await expect(
			detectPlatform({
				...base,
				runner: async () => ({
					exitCode: 255,
					stdout: "",
					stderr: "@@@ WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED! @@@",
				}),
			}),
		).rejects.toBeInstanceOf(HostKeyChangedError);

		// Malformed output, truncated probe defaults, defaultSshRunner fallback, unsupported arch, unsupported OS
		await expect(
			detectPlatform({
				...base,
				runner: async () => ({ exitCode: 0, stdout: "garbage", stderr: "" }),
			}),
		).rejects.toThrow("Unexpected platform probe output");
		await expect(
			detectPlatform({
				...base,
				runner: async () => ({ exitCode: 0, stdout: "EVU-ENV-PROBE", stderr: "" }),
			}),
		).rejects.toThrow("Unsupported remote architecture");
		await expect(
			detectPlatform({
				...base,
				sshBinary: "evu-missing-ssh-binary-xyz",
			}),
		).rejects.toBeInstanceOf(SshCommandError);
		await expect(
			detectPlatform({
				...base,
				runner: async () => ({ exitCode: 0, stdout: "EVU-ENV-PROBE\nLinux\nriscv64\n-\n/h\n", stderr: "" }),
			}),
		).rejects.toThrow("Unsupported remote architecture");
		await expect(
			detectPlatform({
				...base,
				runner: async () => ({ exitCode: 0, stdout: "EVU-ENV-PROBE\nFreeBSD\nx86_64\n-\n/h\n", stderr: "" }),
			}),
		).rejects.toThrow("Unsupported remote operating system");
	});

	it("bootstrapRemoteEnv probes host, optionally checks/installs runtime, and returns working RemoteExecutionEnv", async () => {
		const dir = await makeTempDir("evu-env-bootstrap-");
		const local = createLocalEnv({ cwd: dir });
		const pair = createMemoryTransportPair();
		const served = serveEnv(local, pair.server);

		const commands: string[] = [];
		const okLinuxRunner: SshCommandRunner = async (_cmd, args) => {
			const remoteCmd = args.at(-1)!;
			commands.push(remoteCmd);
			if (remoteCmd.includes("EVU-ENV-PROBE")) {
				return {
					exitCode: 0,
					stdout: `EVU-ENV-PROBE\nLinux\nx86_64\nGNU/Linux\n${dir}\nv22.19.0\n/tmp\n-\n`,
					stderr: "",
				};
			}
			if (remoteCmd === "check-fail") return { exitCode: 1, stdout: "", stderr: "missing" };
			if (remoteCmd === "check-host-unknown")
				return { exitCode: 255, stdout: "", stderr: "Host key verification failed" };
			return { exitCode: 0, stdout: "installed\n", stderr: "" };
		};

		let capturedTransportOpts: unknown;
		const bootstrapped = await bootstrapRemoteEnv({
			host: "prod.example.com",
			user: "deploy",
			port: 2222,
			identityFile: "/id_ed25519",
			knownHostsFile: join(dir, "known_hosts"),
			sshBinary: "/usr/bin/ssh",
			remoteCommand: "evu-env --stdio",
			remoteCwd: dir,
			id: "ssh:custom",
			extraArgs: ["-o", "Compression=no"],
			checkCommand: "check-fail",
			installCommand: "install-runtime",
			runner: okLinuxRunner,
			transportFactory: (opts) => {
				capturedTransportOpts = opts;
				return pair.client;
			},
		});

		expect(bootstrapped.platform.platform).toBe("linux");
		expect(bootstrapped.env.id).toBe("ssh:custom");
		expect(commands).toContain("check-fail");
		expect(commands).toContain("install-runtime");
		expect(capturedTransportOpts).toMatchObject({
			host: "prod.example.com",
			user: "deploy",
			port: 2222,
			identityFile: "/id_ed25519",
			sshBinary: "/usr/bin/ssh",
			remoteCommand: "evu-env --stdio",
		});
		expect(getOrThrow(await bootstrapped.env.exists(".", BACKGROUND_CONTEXT))).toBe(true);
		await bootstrapped.env.close();
		await served.close();

		// checkCommand passes without installCommand
		const pair2 = createMemoryTransportPair();
		const served2 = serveEnv(local, pair2.server);
		const b2 = await bootstrapRemoteEnv({
			host: "prod.example.com",
			knownHostsFile: join(dir, "known_hosts"),
			checkCommand: "check-ok",
			runner: okLinuxRunner,
			transportFactory: () => pair2.client,
		});
		expect(b2.env.id).toBe("ssh:prod.example.com");
		expect(b2.env.cwd).toBe(dir);
		await b2.env.close();
		await served2.close();

		// checkCommand fails without installCommand -> rethrows
		await expect(
			bootstrapRemoteEnv({
				host: "prod.example.com",
				knownHostsFile: join(dir, "known_hosts"),
				checkCommand: "check-fail",
				runner: okLinuxRunner,
				transportFactory: () => createMemoryTransportPair().client,
			}),
		).rejects.toBeInstanceOf(SshCommandError);

		// checkCommand fails with HostKeyUnknownError -> rethrows even when installCommand is provided
		await expect(
			bootstrapRemoteEnv({
				host: "prod.example.com",
				knownHostsFile: join(dir, "known_hosts"),
				checkCommand: "check-host-unknown",
				installCommand: "should-not-run",
				runner: okLinuxRunner,
				transportFactory: () => createMemoryTransportPair().client,
			}),
		).rejects.toBeInstanceOf(HostKeyUnknownError);

		// Missing nodeVersion with and without installCommand
		const noNodeRunner: SshCommandRunner = async (_cmd, args) => {
			if (args.at(-1)!.includes("EVU-ENV-PROBE")) {
				return { exitCode: 0, stdout: `EVU-ENV-PROBE\nLinux\nx86_64\nGNU/Linux\n${dir}\n-\n/tmp\n-\n`, stderr: "" };
			}
			return { exitCode: 0, stdout: "ok", stderr: "" };
		};
		await expect(
			bootstrapRemoteEnv({
				host: "bare.example.com",
				knownHostsFile: join(dir, "known_hosts"),
				runner: noNodeRunner,
				transportFactory: () => createMemoryTransportPair().client,
			}),
		).rejects.toBeInstanceOf(SshCommandError);

		const pair3 = createMemoryTransportPair();
		const b3 = await bootstrapRemoteEnv({
			host: "bare.example.com",
			knownHostsFile: join(dir, "known_hosts"),
			installCommand: "install-node",
			runner: noNodeRunner,
			transportFactory: () => pair3.client,
		});
		await b3.env.close();

		// Default createSshTransport factory path (using process.execPath as stub sshBinary)
		const bDefaultTransport = await bootstrapRemoteEnv({
			host: "stub.example.com",
			knownHostsFile: join(dir, "known_hosts"),
			sshBinary: process.execPath,
			extraArgs: ["-e", ""],
			runner: okLinuxRunner,
		});
		await bDefaultTransport.env.close();

		// Hardened transport flags enforced by bootstrapRemoteEnv (ControlMaster=no, ClearAllForwardings=yes, etc.)
		let capturedExtraArgs: readonly string[] | undefined;
		const bHardened = await bootstrapRemoteEnv({
			host: "hardened.example.com",
			knownHostsFile: join(dir, "known_hosts"),
			identityFile: join(dir, "id_ed25519"),
			runner: okLinuxRunner,
			transportFactory: (opts) => {
				capturedExtraArgs = opts.extraArgs;
				return createMemoryTransportPair().client;
			},
		});
		await bHardened.env.close();
		expect(capturedExtraArgs).toContain("-a");
		expect(capturedExtraArgs).toContain("-x");
		expect(capturedExtraArgs).toContain("ClearAllForwardings=yes");
		expect(capturedExtraArgs).toContain("ForwardAgent=no");
		expect(capturedExtraArgs).toContain("ForwardX11=no");
		expect(capturedExtraArgs).toContain("ControlMaster=no");
		expect(capturedExtraArgs).toContain("ControlPath=none");
		expect(capturedExtraArgs).toContain("RemoteCommand=none");
		expect(capturedExtraArgs).toContain("PermitLocalCommand=no");
		expect(capturedExtraArgs).toContain("SendEnv=-*");
		expect(capturedExtraArgs).toContain("ConnectTimeout=15");
		expect(capturedExtraArgs).toContain("ServerAliveInterval=15");
		expect(capturedExtraArgs).toContain("IdentitiesOnly=yes");

		const failDir = await makeTempDir("evu-env-kh-fail-");
		const badTarget = join(failDir, "x".repeat(250));
		await expect(
			acceptHostKey({ host: "err.example.com", knownHostsFile: badTarget }, [
				`err.example.com ssh-ed25519 ${SAMPLE_KEY_1}`,
			]),
		).rejects.toThrow();
		expect((await readdir(failDir)).filter((f) => f.endsWith(".tmp"))).toEqual([]);

		await local.cleanup(BACKGROUND_CONTEXT);
	});
});
