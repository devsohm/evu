import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Duplex } from "node:stream";
import type { ExecutionEnv } from "../index.ts";
import {
	constantTimeTokenEqual,
	type EnvRpcMessage,
	type EnvTransport,
	encodeRpcLine,
	parseRpcLine,
} from "./protocol.ts";
import { type ServedEnvHandle, serveEnv } from "./server.ts";

const DEFAULT_MAX_LINE_BYTES = 32 * 1024 * 1024;

function assertPositiveFinite(value: number, name: string): void {
	if (!Number.isFinite(value) || value <= 0) {
		throw new RangeError(`${name} must be a positive finite number`);
	}
}

export function createStreamTransport(
	input: NodeJS.ReadableStream,
	output: NodeJS.WritableStream,
	onDispose?: () => Promise<void> | void,
	options: { readonly maxLineBytes?: number } = {},
): EnvTransport {
	const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES;
	assertPositiveFinite(maxLineBytes, "maxLineBytes");
	const msgListeners = new Set<(m: EnvRpcMessage) => void>();
	const closeListeners = new Set<(err?: Error) => void>();
	let buffer = "";
	let closed = false;
	let disposePromise: Promise<void> | undefined;

	const runDispose = (): Promise<void> => {
		if (!disposePromise) {
			disposePromise = Promise.resolve().then(() => onDispose?.());
		}
		return disposePromise;
	};

	const onData = (chunk: string) => {
		buffer += chunk;
		let start = 0;
		let nl = buffer.indexOf("\n", start);
		while (nl !== -1) {
			const rawLine = buffer.slice(start, nl);
			if (Buffer.byteLength(rawLine, "utf8") > maxLineBytes) {
				finish(new Error(`Stream message exceeds maxLineBytes (${maxLineBytes})`));
				return;
			}
			const line = rawLine.trim();
			start = nl + 1;
			if (line.length > 0) {
				let parsed: EnvRpcMessage;
				try {
					parsed = parseRpcLine(line);
				} catch {
					nl = buffer.indexOf("\n", start);
					continue;
				}
				for (const cb of [...msgListeners]) {
					try {
						cb(parsed);
					} catch {}
				}
				if (closed) return;
			}
			nl = buffer.indexOf("\n", start);
		}
		buffer = start > 0 ? buffer.slice(start) : buffer;
		if (Buffer.byteLength(buffer, "utf8") > maxLineBytes) {
			finish(new Error(`Stream message exceeds maxLineBytes (${maxLineBytes})`));
		}
	};
	const onEnd = () => finish();
	const onClose = () => finish();
	const onInputError = (error: Error) => finish(error);
	const onOutputError = (error: Error) => finish(error);

	const finish = (err?: Error): void => {
		if (closed) return;
		closed = true;
		buffer = "";
		input.off("data", onData);
		input.off("end", onEnd);
		input.off("close", onClose);
		for (const cb of [...closeListeners]) {
			try {
				cb(err);
			} catch {}
		}
		msgListeners.clear();
		closeListeners.clear();
		void runDispose().catch(() => {});
	};

	input.setEncoding("utf8");
	input.on("data", onData);
	input.on("end", onEnd);
	input.on("close", onClose);
	input.on("error", onInputError);
	output.on("error", onOutputError);

	return {
		send(message) {
			if (closed) throw new Error("Stream transport is closed");
			output.write(encodeRpcLine(message));
		},
		onMessage(listener) {
			msgListeners.add(listener);
			return () => {
				msgListeners.delete(listener);
			};
		},
		onClose(listener) {
			closeListeners.add(listener);
			return () => {
				closeListeners.delete(listener);
			};
		},
		async close() {
			finish();
			await runDispose();
		},
	};
}

export function createProcessTransport(
	command: string,
	args: readonly string[],
	options: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv } = {},
): EnvTransport & { readonly process: ChildProcess } {
	const child = spawn(command, [...args], {
		stdio: ["pipe", "pipe", "pipe"],
		...(options.cwd ? { cwd: options.cwd } : {}),
		...(options.env ? { env: options.env } : {}),
	});
	child.stderr.resume();
	const exited = new Promise<void>((resolve) => child.once("close", () => resolve()));
	const transport = createStreamTransport(child.stdout, child.stdin, async () => {
		child.stdin.end();
		let killTimer: ReturnType<typeof setTimeout> | undefined;
		const onExit = () => clearTimeout(killTimer);
		child.once("exit", onExit);
		try {
			if (child.exitCode === null && child.signalCode === null) {
				killTimer = setTimeout(() => child.kill("SIGKILL"), 100);
				killTimer.unref();
				child.kill("SIGTERM");
			}
			child.stdout.destroy();
			child.stderr.destroy();
			await exited;
		} finally {
			child.off("exit", onExit);
			clearTimeout(killTimer);
		}
	});
	child.on("error", (err) => {
		child.stdout.destroy(err);
	});
	child.on("close", () => {
		void Promise.allSettled([transport.close()]);
	});
	return Object.assign(transport, { process: child });
}

export interface SshTransportOptions {
	readonly host: string;
	readonly user?: string;
	readonly port?: number;
	readonly identityFile?: string;
	readonly remoteCommand?: string;
	readonly sshBinary?: string;
	readonly extraArgs?: readonly string[];
}

function assertSafeArgToken(name: string, value: string): void {
	if (!value || value.startsWith("-") || /[\s\x00-\x1f\x7f]/.test(value)) {
		throw new RangeError(`Invalid ${name}: ${JSON.stringify(value)}`);
	}
}

export function buildSshCommand(options: SshTransportOptions): { readonly command: string; readonly args: string[] } {
	assertSafeArgToken("SSH host", options.host);
	if (options.user !== undefined) assertSafeArgToken("SSH user", options.user);
	const target = options.user ? `${options.user}@${options.host}` : options.host;
	const args: string[] = ["-T", "-o", "BatchMode=yes"];
	if (options.port !== undefined) {
		if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
			throw new RangeError("SSH port must be an integer between 1 and 65535");
		}
		args.push("-p", String(options.port));
	}
	if (options.identityFile) args.push("-i", options.identityFile);
	if (options.extraArgs) args.push(...options.extraArgs);
	args.push("--", target, options.remoteCommand ?? "evu-env --stdio");
	return { command: options.sshBinary ?? "ssh", args };
}

export function createSshTransport(options: SshTransportOptions): EnvTransport & { readonly process: ChildProcess } {
	const { command, args } = buildSshCommand(options);
	return createProcessTransport(command, args);
}

export interface DockerTransportOptions {
	readonly container: string;
	readonly user?: string;
	readonly workdir?: string;
	readonly remoteCommand?: readonly string[];
	readonly dockerBinary?: string;
}

export function buildDockerCommand(options: DockerTransportOptions): {
	readonly command: string;
	readonly args: string[];
} {
	assertSafeArgToken("Docker container", options.container);
	if (options.user !== undefined) assertSafeArgToken("Docker user", options.user);
	const args: string[] = ["exec", "-i"];
	if (options.user) args.push("-u", options.user);
	if (options.workdir) args.push("-w", options.workdir);
	args.push(options.container, ...(options.remoteCommand ?? ["evu-env", "--stdio"]));
	return { command: options.dockerBinary ?? "docker", args };
}

export function createDockerTransport(
	options: DockerTransportOptions,
): EnvTransport & { readonly process: ChildProcess } {
	const { command, args } = buildDockerCommand(options);
	return createProcessTransport(command, args);
}

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function encodeWsTextFrame(text: string): Buffer {
	const payload = Buffer.from(text, "utf8");
	const len = payload.byteLength;
	if (len < 126) {
		const frame = Buffer.allocUnsafe(2 + len);
		frame[0] = 0x81;
		frame[1] = len;
		payload.copy(frame, 2);
		return frame;
	}
	if (len < 65_536) {
		const frame = Buffer.allocUnsafe(4 + len);
		frame[0] = 0x81;
		frame[1] = 126;
		frame.writeUInt16BE(len, 2);
		payload.copy(frame, 4);
		return frame;
	}
	const frame = Buffer.allocUnsafe(10 + len);
	frame[0] = 0x81;
	frame[1] = 127;
	frame.writeBigUInt64BE(BigInt(len), 2);
	payload.copy(frame, 10);
	return frame;
}

const DEFAULT_MAX_FRAME_BYTES = 32 * 1024 * 1024;
const WS_CLOSE_PROTOCOL_ERROR = Buffer.from([0x88, 0x02, 0x03, 0xea]);
const WS_CLOSE_MESSAGE_TOO_BIG = Buffer.from([0x88, 0x02, 0x03, 0xf1]);

export function createServerWebSocketTransport(
	socket: Duplex,
	options: { readonly maxFrameBytes?: number } = {},
): EnvTransport {
	const maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
	assertPositiveFinite(maxFrameBytes, "maxFrameBytes");
	const msgListeners = new Set<(m: EnvRpcMessage) => void>();
	const closeListeners = new Set<(err?: Error) => void>();
	let chunks: Buffer[] = [];
	let bufferedBytes = 0;
	let fragChunks: Buffer[] | undefined;
	let fragBytes = 0;
	let closed = false;

	const finish = (err?: Error): void => {
		if (closed) return;
		closed = true;
		chunks = [];
		bufferedBytes = 0;
		fragChunks = undefined;
		fragBytes = 0;
		for (const cb of [...closeListeners]) {
			try {
				cb(err);
			} catch {}
		}
		msgListeners.clear();
		closeListeners.clear();
	};

	const failFrame = (closeFrame: Buffer, message: string): void => {
		socket.end(closeFrame);
		finish(new Error(message));
	};

	socket.on("data", (chunk: Buffer) => {
		if (closed) return;
		chunks.push(chunk);
		bufferedBytes += chunk.byteLength;
		if (bufferedBytes < 2) return;
		const buf = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
		let offset = 0;
		while (!closed && buf.byteLength - offset >= 2) {
			const b0 = buf[offset]!;
			const b1 = buf[offset + 1]!;
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0f;
			const masked = (b1 & 0x80) !== 0;
			const isControl = (opcode & 0x08) !== 0;
			if (isControl && !fin) {
				failFrame(WS_CLOSE_PROTOCOL_ERROR, "Fragmented control WebSocket frames are invalid");
				return;
			}
			let payloadLen = b1 & 0x7f;
			let headerLen = 2;
			if (payloadLen === 126) {
				if (buf.byteLength - offset < 4) break;
				payloadLen = buf.readUInt16BE(offset + 2);
				headerLen = 4;
			} else if (payloadLen === 127) {
				if (buf.byteLength - offset < 10) break;
				payloadLen = Number(buf.readBigUInt64BE(offset + 2));
				headerLen = 10;
			}
			if (isControl && payloadLen > 125) {
				failFrame(WS_CLOSE_PROTOCOL_ERROR, "Control WebSocket frame payload exceeds 125 bytes");
				return;
			}
			if (payloadLen > maxFrameBytes) {
				failFrame(WS_CLOSE_MESSAGE_TOO_BIG, `WebSocket frame exceeds maxFrameBytes (${maxFrameBytes})`);
				return;
			}
			const maskBytes = masked ? 4 : 0;
			const frameLen = headerLen + maskBytes + payloadLen;
			if (buf.byteLength - offset < frameLen) break;
			const mask = masked ? buf.subarray(offset + headerLen, offset + headerLen + 4) : undefined;
			const payloadStart = offset + headerLen + maskBytes;
			const payload = Buffer.from(buf.subarray(payloadStart, payloadStart + payloadLen));
			offset += frameLen;
			if (mask) {
				for (let i = 0; i < payload.byteLength; i++) {
					payload[i] = payload[i]! ^ mask[i & 3]!;
				}
			}
			if (opcode === 0x8) {
				socket.end(Buffer.from([0x88, 0x00]));
				finish();
				return;
			}
			if (opcode === 0x9) {
				const pong = Buffer.allocUnsafe(2 + payload.byteLength);
				pong[0] = 0x8a;
				pong[1] = payload.byteLength;
				payload.copy(pong, 2);
				socket.write(pong);
				continue;
			}
			if (opcode === 0x1 || opcode === 0x0) {
				if (opcode === 0x0 && !fragChunks) {
					failFrame(WS_CLOSE_PROTOCOL_ERROR, "Unexpected WebSocket continuation frame");
					return;
				}
				if (opcode === 0x1 && fragChunks) {
					failFrame(WS_CLOSE_PROTOCOL_ERROR, "Interleaved WebSocket text frame during fragmented message");
					return;
				}
				let fullPayload: Buffer;
				if (!fin) {
					if (!fragChunks) {
						fragChunks = [payload];
						fragBytes = payload.byteLength;
					} else {
						fragBytes += payload.byteLength;
						if (fragBytes > maxFrameBytes) {
							failFrame(WS_CLOSE_MESSAGE_TOO_BIG, `WebSocket message exceeds maxFrameBytes (${maxFrameBytes})`);
							return;
						}
						fragChunks.push(payload);
					}
					continue;
				}
				if (fragChunks) {
					fragBytes += payload.byteLength;
					if (fragBytes > maxFrameBytes) {
						failFrame(WS_CLOSE_MESSAGE_TOO_BIG, `WebSocket message exceeds maxFrameBytes (${maxFrameBytes})`);
						return;
					}
					fragChunks.push(payload);
					fullPayload = Buffer.concat(fragChunks, fragBytes);
					fragChunks = undefined;
					fragBytes = 0;
				} else {
					fullPayload = payload;
				}
				const text = fullPayload.toString("utf8");
				for (const line of text.split("\n")) {
					if (!line) continue;
					let parsed: EnvRpcMessage;
					try {
						parsed = parseRpcLine(line);
					} catch (error) {
						failFrame(WS_CLOSE_PROTOCOL_ERROR, String(error));
						return;
					}
					for (const cb of [...msgListeners]) {
						try {
							cb(parsed);
						} catch {}
					}
					if (closed) return;
				}
			}
		}
		if (offset === buf.byteLength) {
			chunks = [];
			bufferedBytes = 0;
		} else {
			const remaining = buf.subarray(offset);
			chunks = [remaining];
			bufferedBytes = remaining.byteLength;
		}
	});
	socket.on("close", () => finish());
	socket.on("error", (error: Error) => finish(error));

	return {
		send(message) {
			if (closed) throw new Error("WebSocket server transport is closed");
			socket.write(encodeWsTextFrame(JSON.stringify(message)));
		},
		onMessage(listener) {
			msgListeners.add(listener);
			return () => {
				msgListeners.delete(listener);
			};
		},
		onClose(listener) {
			closeListeners.add(listener);
			return () => {
				closeListeners.delete(listener);
			};
		},
		async close() {
			if (closed) return;
			finish();
			socket.end(Buffer.from([0x88, 0x00]));
		},
	};
}

export interface ListenEnvWebSocketOptions {
	readonly host?: string;
	readonly port?: number;
	readonly authToken?: string;
	readonly authTimeoutMs?: number;
	readonly allowedOrigins?: readonly string[];
	readonly maxFrameBytes?: number;
}

export interface EnvWebSocketServer {
	readonly url: string;
	readonly port: number;
	close(): Promise<void>;
}

const DEFAULT_WS_AUTH_TIMEOUT_MS = 10_000;

export async function listenEnvWebSocket(
	createEnv: () => ExecutionEnv,
	options: ListenEnvWebSocketOptions = {},
): Promise<EnvWebSocketServer> {
	if (options.authToken !== undefined && options.authToken.trim().length === 0) {
		throw new RangeError("authToken must not be empty");
	}
	if (options.authTimeoutMs !== undefined) {
		assertPositiveFinite(options.authTimeoutMs, "authTimeoutMs");
	}
	if (options.maxFrameBytes !== undefined) {
		assertPositiveFinite(options.maxFrameBytes, "maxFrameBytes");
	}
	const host = options.host ?? "127.0.0.1";
	const port = options.port ?? 0;
	const active = new Set<ServedEnvHandle>();
	const sockets = new Set<Duplex>();
	let stopping: Promise<void> | undefined;
	const server: Server = createServer((_req, res) => {
		res.writeHead(426, { "content-type": "text/plain" });
		res.end("Upgrade Required");
	});

	server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
		if (stopping !== undefined) {
			socket.destroy();
			return;
		}
		sockets.add(socket);
		socket.on("close", () => sockets.delete(socket));
		socket.on("error", () => socket.destroy());
		const rejectUpgrade = (statusLine: string): void => {
			socket.end(`HTTP/1.1 ${statusLine}\r\n\r\n`);
		};
		const origin = req.headers.origin;
		if (origin !== undefined && !options.allowedOrigins?.includes(origin)) {
			rejectUpgrade("403 Forbidden");
			return;
		}
		const key = req.headers["sec-websocket-key"];
		if (typeof key !== "string") {
			rejectUpgrade("400 Bad Request");
			return;
		}
		const headerAuth = req.headers.authorization;
		const headerMatched =
			options.authToken !== undefined &&
			typeof headerAuth === "string" &&
			headerAuth.startsWith("Bearer ") &&
			constantTimeTokenEqual(headerAuth.slice(7), options.authToken);
		if (options.authToken !== undefined && headerAuth !== undefined && !headerMatched) {
			rejectUpgrade("401 Unauthorized");
			return;
		}
		let env: ExecutionEnv;
		try {
			env = createEnv();
		} catch {
			rejectUpgrade("500 Internal Server Error");
			return;
		}
		const accept = createHash("sha1")
			.update(key + WS_GUID)
			.digest("base64");
		socket.write(
			`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
		);
		const transport = createServerWebSocketTransport(
			socket,
			options.maxFrameBytes === undefined ? {} : { maxFrameBytes: options.maxFrameBytes },
		);
		const served = serveEnv(
			env,
			transport,
			headerMatched || options.authToken === undefined
				? {}
				: {
						authToken: options.authToken,
						authTimeoutMs: options.authTimeoutMs ?? DEFAULT_WS_AUTH_TIMEOUT_MS,
					},
		);
		active.add(served);
		const remove = () => active.delete(served);
		transport.onClose(() => {
			void served.close().then(remove, remove);
		});
		if (head.byteLength > 0) {
			socket.unshift(head);
		}
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, host, () => {
			server.off("error", reject);
			resolve();
		});
	});

	const addr = server.address() as { readonly port: number };
	const formattedHost = host.includes(":") ? `[${host}]` : host;
	return {
		port: addr.port,
		url: `ws://${formattedHost}:${addr.port}`,
		close() {
			stopping ??= Promise.resolve().then(async () => {
				const serverClosed = new Promise<void>((resolve) => server.close(() => resolve()));
				await Promise.allSettled([...active].map((h) => h.close()));
				active.clear();
				for (const sock of [...sockets]) sock.destroy();
				sockets.clear();
				server.closeAllConnections();
				await serverClosed;
			});
			return stopping;
		},
	};
}

export {
	acceptHostKey,
	type BootstrappedRemoteEnv,
	type BootstrapRemoteEnvOptions,
	bootstrapRemoteEnv,
	buildStrictSshArgs,
	defaultSshRunner,
	detectPlatform,
	forgetHostKey,
	HostKeyChangedError,
	HostKeyUnknownError,
	type RemotePlatformInfo,
	type ScannedHostKey,
	SshCommandError,
	type SshCommandResult,
	type SshCommandRunner,
	type SshHostTarget,
	scanHostKey,
} from "./ssh.ts";
