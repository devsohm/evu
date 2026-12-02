import { createLocalEnv } from "../local/node.ts";
import { serveEnv } from "./server.ts";
import { createStreamTransport, listenEnvWebSocket } from "./transports.ts";

export interface ParsedCliArgs {
	readonly mode: "stdio" | "listen";
	readonly cwd: string;
	readonly host: string;
	readonly port: number;
	readonly token?: string;
}

function isLoopbackHost(host: string): boolean {
	return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export function parseEnvCliArgs(
	argv: readonly string[],
	defaultCwd: string = process.cwd(),
	env: Readonly<Record<string, string | undefined>> = process.env,
): ParsedCliArgs {
	let mode: "stdio" | "listen" = "stdio";
	let cwd = defaultCwd;
	let host = "127.0.0.1";
	let port = 8787;
	const envToken = env.EVU_ENV_TOKEN;
	let token: string | undefined = envToken !== undefined && envToken.trim().length > 0 ? envToken : undefined;

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]!;
		if (arg === "--stdio") {
			mode = "stdio";
		} else if (arg === "--listen") {
			mode = "listen";
		} else if (arg === "--cwd") {
			if (i + 1 >= argv.length) throw new RangeError("Missing value for --cwd");
			cwd = argv[++i]!;
		} else if (arg === "--host") {
			if (i + 1 >= argv.length) throw new RangeError("Missing value for --host");
			host = argv[++i]!;
		} else if (arg === "--port") {
			if (i + 1 >= argv.length) throw new RangeError("Missing value for --port");
			const rawPort = argv[++i]!;
			port = /^\d+$/.test(rawPort) ? Number(rawPort) : Number.NaN;
			if (!Number.isInteger(port) || port < 0 || port > 65_535) {
				throw new RangeError(`Invalid --port value: ${rawPort}`);
			}
		} else if (arg === "--token") {
			if (i + 1 >= argv.length) throw new RangeError("Missing value for --token");
			const rawToken = argv[++i]!;
			if (rawToken.trim().length === 0) {
				throw new RangeError("Invalid --token value");
			}
			token = rawToken;
		} else {
			throw new RangeError(`Unknown evu-env argument: ${arg}`);
		}
	}

	if (mode === "listen" && !isLoopbackHost(host) && !token) {
		throw new RangeError(`Refusing to bind non-loopback host "${host}" without --token or EVU_ENV_TOKEN`);
	}

	return { mode, cwd, host, port, ...(token === undefined ? {} : { token }) };
}

export async function runEnvCli(
	argv: readonly string[],
	io: {
		readonly stdin?: NodeJS.ReadableStream;
		readonly stdout?: NodeJS.WritableStream;
		readonly defaultCwd?: string;
	} = {},
): Promise<{ readonly url?: string; close(): Promise<void> }> {
	const parsed = parseEnvCliArgs(argv, io.defaultCwd ?? process.cwd());
	if (parsed.mode === "stdio") {
		const transport = createStreamTransport(io.stdin ?? process.stdin, io.stdout ?? process.stdout);
		const served = serveEnv(
			createLocalEnv({ cwd: parsed.cwd }),
			transport,
			parsed.token === undefined ? {} : { authToken: parsed.token },
		);
		return {
			close: () => served.close(),
		};
	}
	const server = await listenEnvWebSocket(() => createLocalEnv({ cwd: parsed.cwd }), {
		host: parsed.host,
		port: parsed.port,
		...(parsed.token === undefined ? {} : { authToken: parsed.token }),
	});
	return {
		url: server.url,
		close: () => server.close(),
	};
}
