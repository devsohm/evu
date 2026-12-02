import { PassThrough } from "node:stream";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { describe, expect, it } from "vitest";
import { getOrThrow } from "../src/index.ts";
import { createRemoteEnv, createWebSocketTransport } from "../src/remote/client.ts";
import { createStreamTransport, parseEnvCliArgs, runEnvCli } from "../src/remote/server-entry.ts";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/env CLI argument parsing and server startup", () => {
	it("parses stdio and listen flags, validates bounds/missing values, and enforces fail-closed non-loopback tokens", async () => {
		const dir = await makeTempDir("evu-env-cli-");

		expect(parseEnvCliArgs(["--stdio", "--cwd", dir])).toEqual({
			mode: "stdio",
			cwd: dir,
			host: "127.0.0.1",
			port: 8787,
		});
		expect(parseEnvCliArgs(["--listen", "--host", "127.0.0.1", "--port", "0", "--token", "tok", "--cwd", dir])).toEqual(
			{
				mode: "listen",
				cwd: dir,
				host: "127.0.0.1",
				port: 0,
				token: "tok",
			},
		);
		expect(() => parseEnvCliArgs(["--port", "99999"])).toThrow(RangeError);
		expect(() => parseEnvCliArgs(["--bogus"])).toThrow(RangeError);
		expect(() => parseEnvCliArgs(["--cwd"])).toThrow("Missing value for --cwd");
		expect(() => parseEnvCliArgs(["--host"])).toThrow("Missing value for --host");
		expect(() => parseEnvCliArgs(["--port"])).toThrow("Missing value for --port");
		expect(() => parseEnvCliArgs(["--token"])).toThrow("Missing value for --token");
		expect(() => parseEnvCliArgs(["--token", "   "])).toThrow("Invalid --token");

		expect(parseEnvCliArgs(["--listen", "--host", "localhost", "--port", "0"], dir, {})).toMatchObject({
			host: "localhost",
			port: 0,
		});
		expect(parseEnvCliArgs(["--listen", "--host", "::1"], dir, { EVU_ENV_TOKEN: "env-tok" })).toMatchObject({
			host: "::1",
			token: "env-tok",
		});
		expect(() => parseEnvCliArgs(["--listen", "--host", "0.0.0.0"], dir, {})).toThrow(RangeError);
		expect(() => parseEnvCliArgs(["--listen", "--port", ""], dir, {})).toThrow(RangeError);
		expect(parseEnvCliArgs(["--listen", "--host", "0.0.0.0"], dir, { EVU_ENV_TOKEN: "tok" }).token).toBe("tok");

		const cliListen = await runEnvCli(["--listen", "--port", "0", "--token", "t", "--cwd", dir]);
		expect(cliListen.url).toMatch(/^ws:\/\/127\.0\.0\.1:\d+$/);
		await cliListen.close();

		const inStream = new PassThrough();
		const outStream = new PassThrough();
		const cliStdio = await runEnvCli(["--stdio", "--cwd", dir], { stdin: inStream, stdout: outStream });
		inStream.write("not-json\n");
		inStream.end();
		await cliStdio.close();

		const stdioCli = await runEnvCli(["--stdio", "--cwd", dir]);
		await stdioCli.close();

		const wsCli = await runEnvCli(["--listen", "--port", "0", "--cwd", dir]);
		expect(wsCli.url).toMatch(/^ws:\/\//);
		const cliClientTransport = await createWebSocketTransport(wsCli.url!);
		const cliEnv = createRemoteEnv(cliClientTransport, { cwd: dir });
		expect(getOrThrow(await cliEnv.exists(".", BACKGROUND_CONTEXT))).toBe(true);
		await cliEnv.close();
		await wsCli.close();

		const c2sUnauth = new PassThrough();
		const s2cUnauth = new PassThrough();
		const stdioAuthed1 = await runEnvCli(["--stdio", "--token", "stdio-secret", "--cwd", dir], {
			stdin: c2sUnauth,
			stdout: s2cUnauth,
		});
		const unauthEnv = createRemoteEnv(createStreamTransport(s2cUnauth, c2sUnauth), { cwd: dir });
		try {
			const denied = await unauthEnv.exists(".", BACKGROUND_CONTEXT);
			expect(denied.ok).toBe(false);
			if (!denied.ok) {
				expect(denied.error.code).toBe("permission_denied");
			}
		} finally {
			await unauthEnv.close();
			await stdioAuthed1.close();
		}

		const c2sAuth = new PassThrough();
		const s2cAuth = new PassThrough();
		const stdioAuthed2 = await runEnvCli(["--stdio", "--token", "stdio-secret", "--cwd", dir], {
			stdin: c2sAuth,
			stdout: s2cAuth,
		});
		const authEnv = createRemoteEnv(createStreamTransport(s2cAuth, c2sAuth), {
			cwd: dir,
			authToken: "stdio-secret",
		});
		try {
			expect(getOrThrow(await authEnv.exists(".", BACKGROUND_CONTEXT))).toBe(true);
		} finally {
			await authEnv.close();
			await stdioAuthed2.close();
		}
	});
});
