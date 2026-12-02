import { readdir, readFile, writeFile } from "node:fs/promises";
import { Server } from "node:http";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@evu/core/context";
import { type ExecutionEnv, ExecutionError, FileError, getOrThrow, ok } from "@evu/env";
import { NodeExecutionEnv } from "@evu/env/node";
import { createMemoryTransportPair, createRemoteEnv, createWebSocketTransport } from "@evu/env/remote";
import { listenEnvWebSocket, type ServeEnvOptions, serveEnv } from "@evu/env/server";
import { expect, test, vi } from "vitest";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();
const bytes = Uint8Array.of(1, 2, 3, 4, 5);

function connect(env: ExecutionEnv, cwd: string, options?: ServeEnvOptions) {
	const pair = createMemoryTransportPair();
	const server = serveEnv(env, pair.server, options);
	const remote = createRemoteEnv(pair.client, { cwd, chunkBytes: 4 });
	return { remote, server };
}

test("sessions sharing an environment restore cwd and each read from their own directory", async () => {
	const base = await makeTempDir("evu-rpc-base-");
	const alpha = await makeTempDir("evu-rpc-alpha-");
	const beta = await makeTempDir("evu-rpc-beta-");
	await Promise.all([
		writeFile(join(base, "beta.txt"), "base content"),
		writeFile(join(alpha, "alpha.txt"), "alpha content"),
		writeFile(join(beta, "alpha.txt"), "beta copy of alpha"),
		writeFile(join(beta, "beta.txt"), "beta content"),
	]);
	const alphaEntered = Promise.withResolvers<void>();
	const releaseAlpha = Promise.withResolvers<void>();
	const releaseBeta = Promise.withResolvers<void>();
	class HeldReadEnv extends NodeExecutionEnv {
		override async readTextFile(...args: Parameters<NodeExecutionEnv["readTextFile"]>) {
			if (args[0] === "alpha.txt") {
				alphaEntered.resolve();
				await releaseAlpha.promise;
			} else {
				await releaseBeta.promise;
			}
			return super.readTextFile(...args);
		}
	}
	const env = new HeldReadEnv({ cwd: base });
	const first = connect(env, alpha);
	const second = connect(env, beta);
	try {
		const alphaRead = first.remote.readTextFile("alpha.txt", BACKGROUND_CONTEXT);
		await alphaEntered.promise;
		const betaRead = second.remote.readTextFile("beta.txt", BACKGROUND_CONTEXT);
		await new Promise<void>((resolve) => setImmediate(resolve));
		releaseAlpha.resolve();
		const alphaText = getOrThrow(await alphaRead);
		releaseBeta.resolve();
		const betaText = getOrThrow(await betaRead);
		expect({ alphaText, betaText, cwd: env.cwd }).toEqual({
			alphaText: "alpha content",
			betaText: "beta content",
			cwd: base,
		});
	} finally {
		releaseAlpha.resolve();
		releaseBeta.resolve();
		await Promise.all([first.server.close(), second.server.close()]);
	}
});

test("chunked upload can replace a file with a valid long basename", async () => {
	const cwd = await makeTempDir("evu-rpc-long-file-");
	const { remote, server } = connect(new NodeExecutionEnv({ cwd }), cwd);
	const name = "a".repeat(240);
	try {
		getOrThrow(await remote.writeFile(name, "original", BACKGROUND_CONTEXT));
		getOrThrow(await remote.writeFile(name, bytes, BACKGROUND_CONTEXT));
		expect(new Uint8Array(await readFile(join(cwd, name)))).toEqual(bytes);
		expect(await readdir(cwd)).toEqual([name]);
	} finally {
		await server.close();
	}
});

test("server close waits until a committing upload has cleaned its staging file", async () => {
	const cwd = await makeTempDir("evu-rpc-close-commit-");
	const relativePath = join("nested", "target");
	const enteredFlush = Promise.withResolvers<void>();
	const releaseFlush = Promise.withResolvers<void>();
	const enteredCleanup = Promise.withResolvers<void>();
	const releaseCleanup = Promise.withResolvers<void>();
	const finishedCleanup = Promise.withResolvers<void>();
	class HeldUploadEnv extends NodeExecutionEnv {
		override async flushFile(...args: Parameters<NodeExecutionEnv["flushFile"]>) {
			if (args[0].endsWith(".tmp")) {
				enteredFlush.resolve();
				await releaseFlush.promise;
			}
			return super.flushFile(...args);
		}
		override async remove(...args: Parameters<NodeExecutionEnv["remove"]>) {
			enteredCleanup.resolve();
			await releaseCleanup.promise;
			try {
				return await super.remove(...args);
			} finally {
				finishedCleanup.resolve();
			}
		}
	}
	const { remote, server } = connect(new HeldUploadEnv({ cwd }), cwd);
	try {
		getOrThrow(await remote.writeFile(relativePath, "original", BACKGROUND_CONTEXT));
		const pending = remote.writeFile(relativePath, bytes, BACKGROUND_CONTEXT);
		await enteredFlush.promise;
		const parent = join(cwd, "nested");
		expect(await readdir(parent)).toEqual(expect.arrayContaining(["target", expect.stringMatching(/\.tmp$/)]));
		let closed = false;
		const closing = server.close().then(() => {
			closed = true;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		const closedDuringFlush = closed;
		releaseFlush.resolve();
		await enteredCleanup.promise;
		await new Promise<void>((resolve) => setImmediate(resolve));
		const closedDuringCleanup = closed;
		releaseCleanup.resolve();
		await closing;
		const filesAfterClose = await readdir(parent);
		await finishedCleanup.promise;

		expect({ closedDuringFlush, closedDuringCleanup, filesAfterClose }).toEqual({
			closedDuringFlush: false,
			closedDuringCleanup: false,
			filesAfterClose: ["target"],
		});
		expect(await pending).toMatchObject({ ok: false });
		expect(await readFile(join(cwd, relativePath), "utf8")).toBe("original");
	} finally {
		releaseFlush.resolve();
		releaseCleanup.resolve();
		await server.close();
	}
});

test.each(["server close", "caller abort before close"] as const)(
	"an active chunk leaves no staging file after %s",
	async (action) => {
		const cwd = await makeTempDir("evu-rpc-close-chunk-");
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<void>();
		const events: string[] = [];
		class HeldChunkEnv extends NodeExecutionEnv {
			override async appendFile(path: string, content: Uint8Array | string) {
				entered.resolve();
				await release.promise;
				try {
					// A filesystem append that has already started can finish after cancellation.
					return await super.appendFile(path, content, BACKGROUND_CONTEXT);
				} finally {
					events.push("append");
					finished.resolve();
				}
			}
			override remove(...args: Parameters<NodeExecutionEnv["remove"]>) {
				events.push("remove");
				return super.remove(...args);
			}
		}
		const { remote, server } = connect(new HeldChunkEnv({ cwd }), cwd);
		const abort = new AbortController();
		try {
			await writeFile(join(cwd, "target"), "original");
			const pending = remote.writeFile("target", bytes, withAbortSignal(abort.signal, BACKGROUND_CONTEXT));
			await entered.promise;
			if (action === "caller abort before close") {
				abort.abort();
				expect(await pending).toMatchObject({ ok: false, error: { code: "aborted" } });
			}
			const closing = server.close().then(() => events.push("close"));
			await new Promise<void>((resolve) => setImmediate(resolve));
			release.resolve();
			await finished.promise;
			await closing;

			expect({ events, files: await readdir(cwd) }).toEqual({
				events: ["append", "remove", "close"],
				files: ["target"],
			});
			expect(await pending).toMatchObject({ ok: false });
			expect(await readFile(join(cwd, "target"), "utf8")).toBe("original");
		} finally {
			release.resolve();
			await server.close();
		}
	},
);

test.each([
	{ name: "string", failure: "adapter unavailable", message: "adapter unavailable" },
	{
		name: "null-prototype record",
		failure: Object.setPrototypeOf({ message: "adapter unavailable" }, null),
		message: "Unprintable thrown value",
	},
])("a thrown adapter $name gets a typed RPC reply", async ({ failure, message }) => {
	const cwd = await makeTempDir("evu-rpc-thrown-");
	const env = new NodeExecutionEnv({ cwd });
	env.exists = async () => {
		throw failure;
	};
	const { remote, server } = connect(env, cwd);
	try {
		const context = withAbortSignal(AbortSignal.timeout(500), BACKGROUND_CONTEXT);
		expect(await remote.exists("fixture", context)).toMatchObject({
			ok: false,
			error: { name: "FileError", code: "unknown", message },
		});
	} finally {
		await server.close();
	}
});

test("a failed terminal close leaves it usable and allows a close retry", async () => {
	const cwd = await makeTempDir("evu-rpc-terminal-close-");
	const exit = Promise.withResolvers<{ exitCode: number; signal: null }>();
	const writes: string[] = [];
	let closeCalls = 0;
	const { remote, server } = connect(new NodeExecutionEnv({ cwd }), cwd, {
		async openTerminal() {
			return {
				cols: 80,
				rows: 24,
				async write(data) {
					writes.push(data);
				},
				async resize() {},
				async foreground() {
					return undefined;
				},
				async close() {
					if (++closeCalls === 1) throw new ExecutionError("timeout", "temporary close failure");
					exit.resolve({ exitCode: 0, signal: null });
				},
				exited: exit.promise,
			};
		},
	});
	try {
		const terminal = getOrThrow(await remote.openTerminal());
		await expect(terminal.close()).rejects.toMatchObject({
			name: "ExecutionError",
			code: "timeout",
			message: "temporary close failure",
		});
		await terminal.write("hi");
		expect(writes).toEqual(["hi"]);
		await terminal.close();
		expect(await terminal.exited).toEqual({ exitCode: 0, signal: null });
		await terminal.close();
		expect(closeCalls).toBe(2);
	} finally {
		await server.close();
	}
});

test.each(["a concurrent close", "session shutdown"] as const)(
	"a pending terminal close shares its adapter call with %s",
	async (action) => {
		const cwd = await makeTempDir("evu-rpc-terminal-close-race-");
		const env = new NodeExecutionEnv({ cwd });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const exit = Promise.withResolvers<{ exitCode: number; signal: null }>();
		const cleanup = vi.spyOn(env, "cleanup");
		const close = vi.fn(async () => {
			entered.resolve();
			await release.promise;
			exit.resolve({ exitCode: 0, signal: null });
		});
		const { remote, server } = connect(env, cwd, {
			async openTerminal() {
				return {
					cols: 80,
					rows: 24,
					async write() {},
					async resize() {},
					async foreground() {
						return undefined;
					},
					close,
					exited: exit.promise,
				};
			},
		});
		try {
			const terminal = getOrThrow(await remote.openTerminal());
			const first = terminal.close();
			const firstOutcome = Promise.allSettled([first]);
			await entered.promise;
			const disconnect = action === "session shutdown";
			const second = disconnect ? server.close() : terminal.close();
			const outcomes = Promise.all([firstOutcome, second]);
			if (disconnect) {
				await new Promise<void>((resolve) => setImmediate(resolve));
				expect(cleanup).not.toHaveBeenCalled();
			} else {
				expect(getOrThrow(await remote.exists(".", BACKGROUND_CONTEXT))).toBe(true);
			}
			release.resolve();
			const [[result]] = await outcomes;
			expect(result?.status).toBe(disconnect ? "rejected" : "fulfilled");
			if (disconnect) expect(cleanup).toHaveBeenCalledOnce();
			expect(close).toHaveBeenCalledOnce();
		} finally {
			release.resolve();
			await server.close();
			await remote.close();
		}
	},
);

const clientFailures = [
	{ name: "Error", failure: new Error("callback failed"), message: "callback failed" },
	{
		name: "null-prototype record",
		failure: Object.setPrototypeOf({ message: "callback failed" }, null),
		message: "Unprintable thrown value",
	},
];

test.each(clientFailures)("a thrown output callback $name fails the remote command", async ({ failure, message }) => {
	const cwd = await makeTempDir("evu-rpc-output-error-");
	const env = new NodeExecutionEnv({ cwd });
	env.exec = async (_command, options, context) => {
		options?.onOutput?.("fixture output", context, { stream: "stdout" });
		return ok({ exitCode: 0 });
	};
	const { remote, server } = connect(env, cwd);
	try {
		const result = await remote.exec(
			["fixture"],
			{
				onOutput() {
					throw failure;
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(result).toMatchObject({ ok: false, error: { code: "callback_error", message } });
		if (failure instanceof Error && !result.ok) expect(result.error.cause).toBe(failure);
	} finally {
		await server.close();
	}
});

test.each(clientFailures)("reconnect retries after its adapter rejects with a $name", async ({ failure }) => {
	const cwd = await makeTempDir("evu-rpc-reconnect-error-");
	const env = new NodeExecutionEnv({ cwd });
	const first = createMemoryTransportPair();
	const next = createMemoryTransportPair();
	const firstServer = serveEnv(env, first.server);
	const nextServer = serveEnv(env, next.server);
	let attempts = 0;
	const remote = createRemoteEnv(first.client, {
		cwd,
		reconnectDelayMs: 0,
		maxReconnectAttempts: 2,
		async reconnect() {
			if (++attempts === 1) throw failure;
			return next.client;
		},
	});
	try {
		const dropped = first.server.close();
		const found = await remote.exists(".", BACKGROUND_CONTEXT);
		await dropped;
		expect(found).toEqual({ ok: true, value: true });
		expect(attempts).toBe(2);
	} finally {
		await remote.close();
		await firstServer.close();
		await nextServer.close();
	}
});

test("WebSocket listener close waits for cleanup of a disconnected session", async () => {
	const cwd = await makeTempDir("evu-websocket-close-");
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const env = new NodeExecutionEnv({ cwd });
	let cleanupCalls = 0;
	let cleaned = false;
	env.cleanup = async () => {
		cleanupCalls++;
		entered.resolve();
		await release.promise;
		cleaned = true;
	};
	const server = await listenEnvWebSocket(() => env);
	const remote = createRemoteEnv(await createWebSocketTransport(server.url), { cwd });
	try {
		expect(getOrThrow(await remote.exists(".", BACKGROUND_CONTEXT))).toBe(true);
		await remote.close();
		await entered.promise;

		let returnedBeforeCleanup = false;
		const closing = [server.close(), server.close()].map((pending) =>
			pending.then(() => {
				if (!cleaned) returnedBeforeCleanup = true;
			}),
		);
		await new Promise<void>((resolve) => setTimeout(resolve, 50));
		release.resolve();
		await Promise.all(closing);
		expect({ cleanupCalls, cleaned, returnedBeforeCleanup }).toEqual({
			cleanupCalls: 1,
			cleaned: true,
			returnedBeforeCleanup: false,
		});
	} finally {
		release.resolve();
		await remote.close();
		await server.close();
	}
});

test("WebSocket listener drops an upgrade delivered as shutdown starts", async () => {
	const cwd = await makeTempDir("evu-websocket-late-upgrade-");
	const createEnv = vi.fn(() => new NodeExecutionEnv({ cwd }));
	const listener = await listenEnvWebSocket(createEnv);
	const socket = new PassThrough();
	const output: Buffer[] = [];
	socket.on("data", (chunk: Buffer) => output.push(chunk));

	const close = Server.prototype.close;
	const closeServer = vi.spyOn(Server.prototype, "close").mockImplementationOnce(function (this: Server, callback) {
		this.emit("upgrade", { headers: { "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==" } }, socket, Buffer.alloc(0));
		return close.call(this, callback);
	});
	try {
		await listener.close();
		expect(socket.destroyed).toBe(true);
		expect(output).toEqual([]);
		expect(createEnv).not.toHaveBeenCalled();
	} finally {
		closeServer.mockRestore();
		socket.destroy();
		await listener.close();
	}
});

test("RPC returns unknown for non-string codes from an environment adapter", async () => {
	const cwd = await makeTempDir("evu-rpc-error-code-");
	const env = new NodeExecutionEnv({ cwd });
	env.exists = async () => {
		throw Object.assign(new FileError("not_found", "fixture file error", "example.txt"), { code: 2 });
	};
	env.exec = async () => {
		throw Object.assign(new ExecutionError("timeout", "fixture command error"), { code: 3, spillPath: "run.log" });
	};
	const { remote, server } = connect(env, cwd);
	try {
		expect(await remote.exists("example.txt", BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { name: "FileError", code: "unknown", message: "fixture file error", path: "example.txt" },
		});
		expect(await remote.exec(["fixture"], undefined, BACKGROUND_CONTEXT)).toMatchObject({
			ok: false,
			error: { name: "ExecutionError", code: "unknown", message: "fixture command error", spillPath: "run.log" },
		});
	} finally {
		await remote.close();
		await server.close();
	}
});
