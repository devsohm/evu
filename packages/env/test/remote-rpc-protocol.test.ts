import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal, withCancel } from "@evu/core/context";
import { describe, expect, it } from "vitest";
import {
	err,
	ExecutionError,
	FileError,
	getOrThrow,
	ok,
	type ExecutionEnv,
	type FileChange,
	type Result,
} from "../src/index.ts";
import { createLocalEnv } from "../src/local/node.ts";
import { createMemoryTransportPair, createRemoteEnv } from "../src/remote/client.ts";
import {
	constantTimeTokenEqual,
	decodeBytes,
	deserializeExecutionError,
	deserializeFileError,
	encodeBytes,
	type EnvRpcErrorResponse,
	type EnvRpcResponse,
	parseRpcLine,
	serializeEnvError,
} from "../src/remote/protocol.ts";
import { serveEnv } from "../src/remote/server-entry.ts";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/env remote RPC protocol, client, and server", () => {
	it("resolves each remote command cwd against the request cwd once", async () => {
		const dir = await realpath(await mkdtemp(join(process.cwd(), "evu-env-relative-")));
		const child = join(dir, "child");
		await mkdir(child);
		const pair = createMemoryTransportPair();
		const served = serveEnv(createLocalEnv({ cwd: dir }), pair.server);
		const remote = createRemoteEnv(pair.client, { cwd: relative(process.cwd(), dir) });
		const command = [process.execPath, "-p", "process.cwd()"];
		try {
			let output = "";
			const result = getOrThrow(
				await remote.exec(command, { onOutput: (text) => (output += text) }, BACKGROUND_CONTEXT),
			);
			expect(result.exitCode).toBe(0);
			expect(output.trim()).toBe(dir);

			output = "";
			const proc = getOrThrow(
				await remote.openProcess(command, { cwd: "child", onStdout: (bytes) => (output += Buffer.from(bytes)) }),
			);
			expect(await proc.exited).toMatchObject({ exitCode: 0 });
			expect(output.trim()).toBe(child);

			output = "";
			const terminal = getOrThrow(await remote.openTerminal({ command, onData: (text) => (output += text) }));
			expect(await terminal.exited).toMatchObject({ exitCode: 0 });
			expect(output.trim()).toBe(dir);
		} finally {
			await remote.close();
			await served.close();
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("serializes errors and bytes, rejects unknown methods/handles, and propagates disconnects", async () => {
		const fErr = new FileError("not_found", "missing", "/a");
		expect(deserializeFileError(serializeEnvError(fErr))).toMatchObject({ code: "not_found", path: "/a" });
		const eErr = new ExecutionError("timeout", "slow");
		eErr.spillPath = "/tmp/spill";
		expect(deserializeExecutionError(serializeEnvError(eErr))).toMatchObject({
			code: "timeout",
			spillPath: "/tmp/spill",
		});
		expect(deserializeFileError(serializeEnvError("raw"))).toMatchObject({ code: "unknown", message: "raw" });
		expect(deserializeExecutionError(serializeEnvError(new Error("plain")))).toMatchObject({
			code: "unknown",
			message: "plain",
		});
		expect(Array.from(decodeBytes(encodeBytes(new Uint8Array([1, 2, 3]))))).toEqual([1, 2, 3]);
		expect(() => parseRpcLine("{}")).toThrow("Invalid EnvRpcMessage");
		expect(constantTimeTokenEqual(123 as unknown as string, "abc")).toBe(false);

		const earlyPair = createMemoryTransportPair();
		earlyPair.client.send({ kind: "cancel", id: 1 });
		await earlyPair.client.close();

		const dir = await makeTempDir("evu-env-proto-");
		const local = createLocalEnv({ cwd: dir });
		const noListEnv = Object.assign(Object.create(Object.getPrototypeOf(local)), local, { listFiles: undefined });
		const pair = createMemoryTransportPair();
		const served = serveEnv(noListEnv, pair.server);

		const responses: unknown[] = [];
		const unsub = pair.client.onMessage((m) => responses.push(m));
		pair.client.send({ kind: "req", id: 1, method: "unknown.method" });
		pair.client.send({ kind: "req", id: 2, method: "reader.textLine", params: { handleId: 999 } });
		pair.client.send({ kind: "req", id: 3, method: "reader.binaryInfo", params: { handleId: 999 } });
		pair.client.send({
			kind: "req",
			id: 4,
			method: "reader.binaryRead",
			params: { handleId: 999, offset: 0, length: 1 },
		});
		pair.client.send({
			kind: "req",
			id: 5,
			method: "reader.binaryScanLines",
			params: { handleId: 999, options: { startLine: 1 } },
		});
		pair.client.send({ kind: "req", id: 6, method: "reader.dirNext", params: { handleId: 999, maxEntries: 1 } });
		pair.client.send({ kind: "req", id: 7, method: "fs.listFiles", params: { path: "." } });
		pair.client.send({ kind: "req", id: 8, method: "reader.close", params: { handleId: 999 } });
		await new Promise((r) => setTimeout(r, 30));
		expect(responses).toHaveLength(8);
		unsub();

		const remote = createRemoteEnv(pair.client, { cwd: dir });
		const watchEvents: FileChange[] = [];
		getOrThrow(await remote.watch([{ path: dir }], (c) => watchEvents.push(c), BACKGROUND_CONTEXT));
		await pair.server.close();
		expect(watchEvents.some((e) => e.kind === "failed")).toBe(true);
		const afterClose = await remote.exists("x", BACKGROUND_CONTEXT);
		expect(afterClose.ok).toBe(false);
		await remote.cleanup(BACKGROUND_CONTEXT);
		expect(() => pair.client.send({ kind: "cancel", id: 1 })).toThrow();
		await served.close();
	});

	it("handles server auth, post-close callbacks, client drops, and failed open/read/watch/exec callbacks", async () => {
		const dir = await makeTempDir("evu-env-rpc-edges-");
		let emitWatch: ((c: FileChange) => void) | undefined;
		let emitExecOut:
			| ((text: string, ctx: typeof BACKGROUND_CONTEXT, info: { stream: "stdout" | "stderr" }) => void)
			| undefined;
		let resolveSlowOk!: (v: Result<boolean, FileError>) => void;
		let rejectSlowErr!: (e: Error) => void;
		const local = createLocalEnv({ cwd: dir });
		const mockEnv: ExecutionEnv = Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
			watch: async (_targets: unknown, cb: (c: FileChange) => void) => {
				emitWatch = cb;
				return ok({ mode: "polling" as const, stop: async () => {} });
			},
			exec: async (cmd: unknown, opts: { onOutput?: typeof emitExecOut } | undefined) => {
				emitExecOut = opts?.onOutput;
				if (Array.isArray(cmd) && cmd[0] === "slow-exec") {
					return new Promise((r) =>
						setTimeout(() => r(ok({ exitCode: 0, timedOut: false, aborted: false, output: "", truncated: false })), 40),
					);
				}
				return ok({ exitCode: 0, timedOut: false, aborted: false, output: "ok", truncated: false });
			},
			exists: (p: string) => {
				if (p === "slow-ok")
					return new Promise((r) => {
						resolveSlowOk = r;
					});
				if (p === "slow-err")
					return new Promise((_r, j) => {
						rejectSlowErr = j;
					});
				return local.exists(p, BACKGROUND_CONTEXT);
			},
		});
		const badAuthPair = createMemoryTransportPair();
		let badAuthClosed = false;
		badAuthPair.client.onClose(() => {
			badAuthClosed = true;
		});
		const badServed = serveEnv(mockEnv, badAuthPair.server, { authToken: "good-secret" });
		badAuthPair.client.send({ kind: "auth", token: "wrong-secret" });
		await new Promise((r) => setTimeout(r, 15));
		expect(badAuthClosed).toBe(true);
		await badServed.close();

		const srvPair = createMemoryTransportPair();
		const served = serveEnv(mockEnv, srvPair.server, { authToken: "good-secret" });
		const received: unknown[] = [];
		srvPair.client.onMessage((m) => received.push(m));
		srvPair.client.send({ kind: "evt", channel: "ignored", data: 1 });
		srvPair.client.send({ kind: "auth", token: "good-secret" });
		srvPair.client.send({ kind: "req", id: 10, method: "shell.exec", params: { command: ["echo"] } });
		srvPair.client.send({
			kind: "req",
			id: 11,
			method: "fs.watch",
			params: { targets: [{ path: dir }], channel: "w1" },
		});
		srvPair.client.send({
			kind: "req",
			id: 12,
			method: "shell.exec",
			params: { command: ["slow-exec"], outputChannel: "e1" },
		});
		await new Promise((r) => setTimeout(r, 25));
		emitWatch?.({ kind: "failed", error: new FileError("invalid", "watch failed") });
		srvPair.client.send({ kind: "req", id: 13, method: "fs.exists", params: { path: "slow-ok" } });
		srvPair.client.send({ kind: "req", id: 14, method: "fs.exists", params: { path: "slow-err" } });
		await new Promise((r) => setTimeout(r, 15));
		await served.close();
		emitWatch?.({ kind: "overflow" });
		emitExecOut?.("late", BACKGROUND_CONTEXT, { stream: "stdout" });
		resolveSlowOk(ok(true));
		rejectSlowErr(new Error("late fail"));
		await new Promise((r) => setTimeout(r, 20));
		expect(received.length).toBeGreaterThan(0);

		let sendToClient!: (m: unknown) => void;
		let triggerClose!: (err?: Error) => void;
		const customTransport = {
			send(_msg: { kind: string; id?: number; method?: string }) {},
			onMessage(cb: (m: never) => void) {
				sendToClient = cb as (m: unknown) => void;
				return () => {};
			},
			onClose(cb: (err?: Error) => void) {
				triggerClose = cb;
				return () => {};
			},
			async close() {},
		};
		const customRemote = createRemoteEnv(customTransport, { cwd: dir });
		sendToClient({ kind: "res", id: 9999, ok: true, result: null });
		sendToClient({ kind: "auth", token: "ignored" });
		const pendingScope = withCancel(BACKGROUND_CONTEXT);
		const pendingCall = customRemote.exists("wait", pendingScope.context);
		const pendingExec = customRemote.exec(
			"echo hi",
			{
				env: { FOO: "1" },
				inheritEnv: true,
				timeout: 5,
				spill: { afterBytes: 1000, afterLines: 10 },
				window: { maxBytes: 1000, maxLines: 10, minIntervalMs: 10, bytesPerSecond: 10000 },
				onOutput: () => {},
			},
			BACKGROUND_CONTEXT,
		);
		triggerClose(new Error("custom drop"));
		const dropRes = await pendingCall;
		expect(dropRes.ok).toBe(false);
		if (!dropRes.ok) expect(dropRes.error.message).toContain("custom drop");
		expect((await pendingExec).ok).toBe(false);
		pendingScope.cancel();

		const errPair = createMemoryTransportPair();
		const errServed = serveEnv(
			Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
				watch: async () => err(new FileError("permission_denied", "no watch")),
			}),
			errPair.server,
		);
		const errRemote = createRemoteEnv(errPair.client, { cwd: dir });
		expect((await errRemote.readBinaryFile("missing.bin", BACKGROUND_CONTEXT)).ok).toBe(false);
		expect((await errRemote.openTextLineReader("missing.txt", BACKGROUND_CONTEXT)).ok).toBe(false);
		expect((await errRemote.openBinaryReader("missing.bin", undefined, BACKGROUND_CONTEXT)).ok).toBe(false);
		expect((await errRemote.openDirReader("missing-dir", BACKGROUND_CONTEXT)).ok).toBe(false);
		expect((await errRemote.watch([{ path: dir }], () => {}, BACKGROUND_CONTEXT)).ok).toBe(false);
		getOrThrow(await errRemote.writeFile("ok.bin", new Uint8Array([1, 2]), BACKGROUND_CONTEXT));
		const okBin = getOrThrow(await errRemote.openBinaryReader("ok.bin", undefined, BACKGROUND_CONTEXT));
		expect((await okBin.read(-1, 5, BACKGROUND_CONTEXT)).ok).toBe(false);
		await okBin.close(BACKGROUND_CONTEXT);
		const badCb = await errRemote.exec(
			[process.execPath, "-e", "process.stdout.write('hi')"],
			{
				env: { A: "1" },
				inheritEnv: true,
				timeout: 5,
				spill: { afterBytes: 10000, afterLines: 100 },
				window: { maxBytes: 10000, maxLines: 100, minIntervalMs: 10, bytesPerSecond: 10000 },
				onOutput: () => {
					throw "string-boom";
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(badCb.ok).toBe(false);
		await errRemote.close();
		await errServed.close();
		await local.cleanup(BACKGROUND_CONTEXT);
	});

	it("settles pending calls on close, cancels exec on callback error, guards server handle races, and cleans up aborted opens", async ({
		signal,
	}) => {
		const dir = await makeTempDir("evu-env-rpc-races-");
		let sendThrows = false;
		const sentMsgs: unknown[] = [];
		let emitToClient!: (m: unknown) => void;
		const hangTransport = {
			send(m: unknown) {
				if (sendThrows) throw new Error("send_exploded");
				sentMsgs.push(m);
			},
			onMessage(cb: (m: unknown) => void) {
				emitToClient = cb;
				return () => {};
			},
			onClose() {
				return () => {};
			},
			async close() {},
		};
		const rem = createRemoteEnv(hangTransport as never, { cwd: dir });
		const pendingCall = rem.exists("x", BACKGROUND_CONTEXT);
		const execCall = rem.exec(
			["echo", "hi"],
			{
				onOutput: () => {
					throw new Error("cb_fail");
				},
			},
			BACKGROUND_CONTEXT,
		);
		const execReq = sentMsgs.find((m) => (m as { method?: string }).method === "shell.exec") as {
			id: number;
			params: { outputChannel: string };
		};
		emitToClient({
			kind: "evt",
			channel: execReq.params.outputChannel,
			data: { text: "1", info: { stream: "stdout" } },
		});
		emitToClient({
			kind: "evt",
			channel: execReq.params.outputChannel,
			data: { text: "2", info: { stream: "stdout" } },
		});
		expect(
			sentMsgs.some(
				(m) => (m as { kind?: string; id?: number }).kind === "cancel" && (m as { id?: number }).id === execReq.id,
			),
		).toBe(true);
		emitToClient({
			kind: "res",
			id: execReq.id,
			ok: false,
			error: { type: "ExecutionError", code: "aborted", message: "aborted" },
		});
		const execRes = await execCall;
		expect(execRes.ok).toBe(false);
		if (!execRes.ok) expect(execRes.error.code).toBe("callback_error");

		const fastExecCall = rem.exec(
			["echo", "fast"],
			{
				onOutput: () => {
					throw new Error("fast_cb_fail");
				},
			},
			BACKGROUND_CONTEXT,
		);
		const fastReq = sentMsgs.filter((m) => (m as { method?: string }).method === "shell.exec").at(-1) as {
			id: number;
			params: { outputChannel: string };
		};
		emitToClient({
			kind: "evt",
			channel: fastReq.params.outputChannel,
			data: { text: "1", info: { stream: "stdout" } },
		});
		emitToClient({
			kind: "res",
			id: fastReq.id,
			ok: true,
			result: { exitCode: 0, timedOut: false, aborted: false, output: "1", truncated: false },
		});
		const fastExecRes = await fastExecCall;
		expect(fastExecRes.ok).toBe(false);
		if (!fastExecRes.ok) expect(fastExecRes.error.code).toBe("callback_error");

		sendThrows = true;
		const sendErrRes = await rem.exists("y", BACKGROUND_CONTEXT);
		expect(sendErrRes.ok).toBe(false);
		sendThrows = false;

		await rem.close();
		const closedRes = await pendingCall;
		expect(closedRes.ok).toBe(false);

		let releaseOpenReader!: () => void;
		let readerClosedOnRace = false;
		let watcherStoppedOnRace = false;
		const local = createLocalEnv({ cwd: dir });
		const raceEnv = Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
			openTextLineReader: async () => {
				await new Promise<void>((r) => {
					releaseOpenReader = r;
				});
				return ok({
					readLine: async () => ok(undefined),
					close: async () => {
						readerClosedOnRace = true;
					},
				});
			},
			watch: async () => {
				await new Promise((r) => setTimeout(r, 20));
				return ok({
					mode: "polling" as const,
					stop: async () => {
						watcherStoppedOnRace = true;
					},
				});
			},
		});
		let serverOnMsg!: (m: unknown) => void;
		const throwSendTransport = {
			send() {
				throw new Error("socket_gone");
			},
			onMessage(cb: (m: unknown) => void) {
				serverOnMsg = cb;
				return () => {};
			},
			onClose() {
				return () => {};
			},
			async close() {},
		};
		const raceServed = serveEnv(raceEnv, throwSendTransport as never);
		serverOnMsg({ kind: "req", id: 1, method: "fs.openTextLineReader", params: { path: "x" } });
		serverOnMsg({ kind: "req", id: 2, method: "fs.watch", params: { targets: [{ path: dir }], channel: "wc" } });
		await new Promise((r) => setTimeout(r, 5));
		await raceServed.close();
		releaseOpenReader();
		await new Promise((r) => setTimeout(r, 35));
		expect(readerClosedOnRace).toBe(true);
		expect(watcherStoppedOnRace).toBe(true);
		serverOnMsg({ kind: "auth", token: "unused" });

		const shortAuthPair = createMemoryTransportPair();
		const shortServed = serveEnv(local, shortAuthPair.server, { authToken: "long-secret-token" });
		shortAuthPair.client.send({ kind: "auth", token: "s" });
		await new Promise((r) => setTimeout(r, 15));
		await shortServed.close();

		let serverOnMsg2!: (m: unknown) => void;
		const raceServed2 = serveEnv(
			local,
			{
				send() {
					throw new Error("broken_pipe");
				},
				onMessage(cb: (m: unknown) => void) {
					serverOnMsg2 = cb;
					return () => {};
				},
				onClose() {
					return () => {};
				},
				async close() {},
			} as never,
			{ authToken: "tok" },
		);
		serverOnMsg2({ kind: "req", id: 1, method: "fs.exists", params: { path: "." } });
		await raceServed2.close();

		const sentByDup: unknown[] = [];
		let dupOnMsg!: (m: unknown) => void;
		let releaseSlow!: () => void;
		const slowEnv = createLocalEnv({ cwd: dir });
		slowEnv.exists = () =>
			new Promise<{ ok: true; value: boolean }>((r) => {
				releaseSlow = () => r({ ok: true, value: true });
			});
		const dupServed = serveEnv(slowEnv, {
			send(m: unknown) {
				sentByDup.push(m);
			},
			onMessage(cb: (m: unknown) => void) {
				dupOnMsg = cb;
				return () => {};
			},
			onClose() {
				return () => {};
			},
			async close() {},
		} as never);
		dupOnMsg({ kind: "req", id: 77, method: "fs.exists", params: { path: "." } });
		dupOnMsg({ kind: "req", id: 77, method: "fs.exists", params: { path: "." } });
		expect(
			sentByDup.some((m) => (m as { ok?: boolean; id?: number }).id === 77 && (m as { ok?: boolean }).ok === false),
		).toBe(true);
		releaseSlow();
		await dupServed.close();

		let rejectCloseOnMsg!: (m: unknown) => void;
		const rejCloseServed = serveEnv(
			createLocalEnv({ cwd: dir }),
			{
				send() {
					throw new Error("send_boom");
				},
				onMessage(cb: (m: unknown) => void) {
					rejectCloseOnMsg = cb;
					return () => {};
				},
				onClose() {
					return () => {};
				},
				async close() {
					throw new Error("close_boom");
				},
			} as never,
			{ authToken: "tok" },
		);
		rejectCloseOnMsg({ kind: "req", id: 1, method: "fs.exists", params: { path: "." } });
		await new Promise((r) => setTimeout(r, 10));
		await rejCloseServed.close().catch(() => {});

		let abortedReaderClosed = false;
		let releaseAbortOpen!: () => void;
		const cleanupBoomEnv = Object.assign(Object.create(Object.getPrototypeOf(slowEnv)), slowEnv, {
			openTextLineReader: async () => {
				await new Promise<void>((r) => {
					releaseAbortOpen = r;
				});
				return ok({
					readLine: async () => ok(undefined),
					close: async () => {
						abortedReaderClosed = true;
					},
				});
			},
			cleanup: async () => {
				throw new Error("cleanup_rejected");
			},
		});
		const abortPair = createMemoryTransportPair();
		const abortServed = serveEnv(cleanupBoomEnv, abortPair.server);
		abortPair.client.send({ kind: "req", id: 101, method: "fs.openTextLineReader", params: { path: "x" } });
		await new Promise((r) => setTimeout(r, 5));
		abortPair.client.send({ kind: "cancel", id: 101 });
		releaseAbortOpen();
		await new Promise((r) => setTimeout(r, 15));
		expect(abortedReaderClosed).toBe(true);
		await abortPair.client.close();
		await new Promise((r) => setTimeout(r, 15));
		await abortServed.close();

		const sub = join(dir, "sub");
		await mkdir(sub, { recursive: true });
		await writeFile(join(sub, "hello.txt"), "hi");

		const blankPair = createMemoryTransportPair();
		expect(() => serveEnv(local, blankPair.server, { authToken: "   " })).toThrow(RangeError);
		await blankPair.client.close();

		const timeoutPair = createMemoryTransportPair();
		let timeoutClosed = false;
		const rejectingServerTransport = {
			...timeoutPair.server,
			async close() {
				timeoutClosed = true;
				await timeoutPair.server.close();
				throw new Error("close_rejected");
			},
		};
		const timedSrv = serveEnv(local, rejectingServerTransport, { authToken: "tok", authTimeoutMs: 15 });
		await new Promise((r) => setTimeout(r, 40));
		expect(timeoutClosed).toBe(true);
		await expect(timedSrv.close()).rejects.toThrow("close_rejected");

		const miscPair = createMemoryTransportPair();
		const miscSrv = serveEnv(local, miscPair.server);
		const pending = new Map<number, (response: EnvRpcResponse | EnvRpcErrorResponse) => void>();
		let shellOutput = "";
		const unsubscribe = miscPair.client.onMessage((m) => {
			if (m.kind === "res") pending.get(m.id)?.(m);
			if (m.kind === "evt" && m.channel === "cwd") shellOutput += (m.data as { text: string }).text;
		});
		const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
		async function miscRequest(id: number, method: string, params: Record<string, unknown>) {
			const reply = Promise.withResolvers<EnvRpcResponse | EnvRpcErrorResponse>();
			pending.set(id, reply.resolve);
			try {
				miscPair.client.send({ kind: "req", id, method, params });
				return await awaitWithContext(reply.promise, context);
			} finally {
				pending.delete(id);
			}
		}
		try {
			const [read, exec, reader, watch] = await Promise.all([
				miscRequest(1, "fs.readTextFile", { path: "hello.txt", cwd: sub }),
				miscRequest(2, "shell.exec", {
					command: [process.execPath, "-p", "process.cwd()"],
					cwd: sub,
					options: {},
					outputChannel: "cwd",
				}),
				miscRequest(3, "fs.openBinaryReader", { path: "sub/hello.txt" }),
				miscRequest(4, "fs.watch", { targets: [{ path: sub }], channel: "w1" }),
			]);
			expect(read).toMatchObject({ ok: true, result: "hi" });
			expect(exec).toMatchObject({ ok: true, result: { exitCode: 0 } });
			expect(await realpath(shellOutput.trim())).toBe(await realpath(sub));
			if (!reader.ok) throw deserializeFileError(reader.error);
			if (!watch.ok) throw deserializeFileError(watch.error);
			const readerHandleId = (reader.result as { handleId: number }).handleId;
			const watchHandleId = (watch.result as { handleId: number }).handleId;
			const [invalidReader, invalidWatch] = await Promise.all([
				miscRequest(5, "reader.close", { handleId: watchHandleId }),
				miscRequest(6, "watch.stop", { handleId: readerHandleId }),
			]);
			expect(invalidReader).toMatchObject({ ok: false, error: { code: "invalid" } });
			expect(invalidWatch).toMatchObject({ ok: false, error: { code: "invalid" } });
		} finally {
			unsubscribe();
			await miscPair.client.close();
			await miscSrv.close();
		}

		const sentReqs: { id: number; method: string }[] = [];
		let pushToClient!: (m: unknown) => void;
		const lateTransport = {
			send(msg: { kind: string; id?: number; method?: string }) {
				if (msg.kind === "req" && msg.id !== undefined && msg.method) {
					sentReqs.push({ id: msg.id, method: msg.method });
					if (msg.method === "reader.close") throw new Error("send_boom");
				}
			},
			onMessage(cb: (m: never) => void) {
				pushToClient = cb as (m: unknown) => void;
				return () => {};
			},
			onClose() {
				return () => {};
			},
			async close() {},
		};
		const lateRemote = createRemoteEnv(lateTransport, { cwd: dir });
		const acR = new AbortController();
		const pReader = lateRemote.openBinaryReader("a.txt", undefined, withAbortSignal(acR.signal, BACKGROUND_CONTEXT));
		acR.abort();
		await pReader;
		const acW = new AbortController();
		const pWatch = lateRemote.watch([{ path: dir }], () => {}, withAbortSignal(acW.signal, BACKGROUND_CONTEXT));
		acW.abort();
		await pWatch;
		const acR2 = new AbortController();
		const pReader2 = lateRemote.openBinaryReader("b.txt", undefined, withAbortSignal(acR2.signal, BACKGROUND_CONTEXT));
		acR2.abort();
		await pReader2;
		pushToClient({ kind: "res", id: sentReqs[0]!.id, ok: true, result: { handleId: 10 } });
		pushToClient({ kind: "res", id: sentReqs[1]!.id, ok: true, result: { handleId: 11 } });
		pushToClient({
			kind: "res",
			id: sentReqs[2]!.id,
			ok: false,
			error: { type: "Error", code: "unknown", message: "x" },
		});
		await new Promise((r) => setTimeout(r, 15));
		expect(sentReqs.some((r) => r.method === "watch.stop")).toBe(true);
		await lateRemote.close();
		await local.cleanup(BACKGROUND_CONTEXT);
	});

	it("isolates concurrent cwd swaps from overlapping default-cwd and same-cwd requests", async () => {
		const dirA = await makeTempDir("evu-env-cwd-a-");
		const dirB = await makeTempDir("evu-env-cwd-b-");
		const local = createLocalEnv({ cwd: dirA });
		const releaseReader = Promise.withResolvers<void>();
		const readerEntered = Promise.withResolvers<void>();
		const swapEntered = Promise.withResolvers<void>();
		const releaseSwap = Promise.withResolvers<void>();
		const observedCwds: Record<string, string> = {};
		const instrumented = Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
			async readTextFile(p: string) {
				if (p === "reader-default") {
					readerEntered.resolve();
					await releaseReader.promise;
					observedCwds[p] = instrumented.cwd;
					return ok(instrumented.cwd);
				}
				if (p === "swap-b") {
					swapEntered.resolve();
					await releaseSwap.promise;
					observedCwds[p] = instrumented.cwd;
					return ok(instrumented.cwd);
				}
				observedCwds[p] = instrumented.cwd;
				return ok(instrumented.cwd);
			},
		});
		const pair = createMemoryTransportPair();
		const served = serveEnv(instrumented, pair.server);
		const responses = new Map<number, { ok: boolean; result?: unknown }>();
		pair.client.onMessage((m) => {
			if (m.kind === "res") responses.set(m.id, m);
		});
		try {
			pair.client.send({ kind: "req", id: 1, method: "fs.readTextFile", params: { path: "reader-default" } });
			await readerEntered.promise;
			pair.client.send({ kind: "req", id: 2, method: "fs.readTextFile", params: { path: "swap-b", cwd: dirB } });
			await new Promise((r) => setTimeout(r, 10));
			releaseReader.resolve();
			await swapEntered.promise;
			pair.client.send({ kind: "req", id: 3, method: "fs.readTextFile", params: { path: "default-during-swap" } });
			pair.client.send({
				kind: "req",
				id: 4,
				method: "fs.readTextFile",
				params: { path: "same-b-during-swap", cwd: dirB },
			});
			await new Promise((r) => setTimeout(r, 10));
			releaseSwap.resolve();
			await new Promise((r) => setTimeout(r, 30));
			expect(observedCwds["reader-default"]).toBe(dirA);
			expect(observedCwds["swap-b"]).toBe(dirB);
			expect(observedCwds["default-during-swap"]).toBe(dirA);
			expect(observedCwds["same-b-during-swap"]).toBe(dirB);
			expect(responses.get(3)?.result).toBe(dirA);
			expect(responses.get(4)?.result).toBe(dirB);
		} finally {
			releaseReader.resolve();
			releaseSwap.resolve();
			await pair.client.close();
			await served.close();
			await local.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("does not hold withCwd across long-running shell.exec with non-default cwd", async () => {
		const dirA = await makeTempDir("env-exec-a-");
		const dirB = await makeTempDir("env-exec-b-");
		const local = createLocalEnv({ cwd: dirA });
		const execEntered = Promise.withResolvers<void>();
		const releaseExec = Promise.withResolvers<void>();
		let execReceivedCwd: string | undefined;
		const instrumented = Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
			async exec(_cmd: string | readonly string[], opts?: { cwd?: string }) {
				execReceivedCwd = opts?.cwd;
				execEntered.resolve();
				await releaseExec.promise;
				return ok({ output: "ok", exitCode: 0, timedOut: false, aborted: false, truncated: false });
			},
		});
		const pair = createMemoryTransportPair();
		const served = serveEnv(instrumented, pair.server);
		const remote = createRemoteEnv(pair.client, { cwd: dirB });
		try {
			const execP = remote.exec("slow", { cwd: "." }, BACKGROUND_CONTEXT);
			await execEntered.promise;
			const existsRes = await remote.exists(".", BACKGROUND_CONTEXT);
			expect(existsRes.ok).toBe(true);
			expect(execReceivedCwd).toBe(dirB);
			releaseExec.resolve();
			const execRes = await execP;
			expect(execRes.ok).toBe(true);
		} finally {
			releaseExec.resolve();
			await remote.close();
			await served.close();
			await local.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("pins default env.cwd for shell.exec RPCs without explicit cwd during concurrent swapped-cwd operations", async () => {
		const dirA = await makeTempDir("env-exec-def-a-");
		const dirB = await makeTempDir("env-exec-def-b-");
		const local = createLocalEnv({ cwd: dirA });
		const swapEntered = Promise.withResolvers<void>();
		const releaseSwap = Promise.withResolvers<void>();
		const execEntered = Promise.withResolvers<void>();
		let execReceivedCwd: string | undefined;
		const instrumented = Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
			async exists(pathArg: string) {
				if (pathArg === "hold-swap") {
					swapEntered.resolve();
					await releaseSwap.promise;
				}
				return ok(true);
			},
			async exec(_cmd: string | readonly string[], opts?: { cwd?: string }) {
				execReceivedCwd = opts?.cwd;
				execEntered.resolve();
				return ok({ output: "ok", exitCode: 0, timedOut: false, aborted: false, truncated: false });
			},
		});
		const pair = createMemoryTransportPair();
		const served = serveEnv(instrumented, pair.server);
		try {
			pair.client.send({ kind: "req", id: 1, method: "fs.exists", params: { path: "hold-swap", cwd: dirB } });
			await swapEntered.promise;
			// Send raw shell.exec with NO cwd and NO options.cwd while env.cwd is swapped to dirB
			pair.client.send({ kind: "req", id: 2, method: "shell.exec", params: { command: "pwd" } });
			await new Promise((r) => setTimeout(r, 15));
			expect(execReceivedCwd).toBeUndefined();
			releaseSwap.resolve();
			await execEntered.promise;
			expect(execReceivedCwd).toBe(dirA);
		} finally {
			releaseSwap.resolve();
			await pair.client.close();
			await served.close();
			await local.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("handles superseded reconnects during watch reopen and auth send failures without clobbering or unhandled rejections", async () => {
		const dir = await makeTempDir("env-recon-race-");
		const local = createLocalEnv({ cwd: dir });
		const servers: ReturnType<typeof serveEnv>[] = [];
		const pair1 = createMemoryTransportPair();
		servers.push(serveEnv(local, pair1.server));

		let reconnectCall = 0;
		const remote = createRemoteEnv(pair1.client, {
			cwd: dir,
			reconnectDelayMs: 5,
			maxReconnectAttempts: 4,
			async reconnect() {
				reconnectCall++;
				if (reconnectCall === 1) {
					// Transport 2 closes immediately when fs.watch is sent, triggering reconnect #2
					const closeListeners = new Set<(err?: Error) => void>();
					let closed2 = false;
					const tr2 = {
						send(msg: { kind: string; method?: string }) {
							if (msg.kind === "req" && msg.method === "fs.watch" && !closed2) {
								closed2 = true;
								queueMicrotask(() => {
									for (const fn of closeListeners) fn(new Error("drop_during_watch"));
								});
							}
						},
						onMessage: () => () => {},
						onClose(cb: (err?: Error) => void) {
							closeListeners.add(cb);
							return () => closeListeners.delete(cb);
						},
						async close() {
							closed2 = true;
						},
					};
					return tr2;
				}
				await new Promise((r) => setTimeout(r, 50));
				const pair3 = createMemoryTransportPair();
				servers.push(serveEnv(local, pair3.server));
				return pair3.client;
			},
		});

		try {
			const events: string[] = [];
			const watcher = getOrThrow(await remote.watch([{ path: dir }], (ch) => events.push(ch.kind), BACKGROUND_CONTEXT));
			await pair1.server.close();
			// Call IMMEDIATELY while gen 1 is active so call() awaits gen 1 AND loops onto gen 2!
			expect(getOrThrow(await remote.exists(".", BACKGROUND_CONTEXT))).toBe(true);
			expect(events).not.toContain("failed");
			expect(events).toContain("overflow");
			await watcher.stop(BACKGROUND_CONTEXT);
		} finally {
			await remote.close();
			for (const s of servers) await s.close();
		}

		// Reconnect gen 1 superseded synchronously during watch overflow callback & during throwing auth send & close during failing reconnect
		{
			const pInit = createMemoryTransportPair();
			const srvs: Array<ReturnType<typeof serveEnv>> = [serveEnv(local, pInit.server)];
			let recN = 0;
			let trOverflowDrop: ReturnType<typeof createMemoryTransportPair> | undefined;
			const rSup = createRemoteEnv(pInit.client, {
				cwd: dir,
				reconnectDelayMs: 5,
				maxReconnectAttempts: 3,
				async reconnect() {
					recN++;
					const pair = createMemoryTransportPair();
					srvs.push(serveEnv(local, pair.server));
					if (recN === 1) trOverflowDrop = pair;
					return pair.client;
				},
			});
			try {
				let ovCount = 0;
				const w = getOrThrow(
					await rSup.watch(
						[{ path: dir }],
						(ch) => {
							if (ch.kind === "overflow" && ++ovCount === 1) {
								// Synchronously close transport 2 inside overflow callback -> bumps reconnectGen to 2 before gen 1 clears reconnecting!
								void trOverflowDrop?.server.close();
							}
						},
						BACKGROUND_CONTEXT,
					),
				);
				await pInit.server.close();
				expect(getOrThrow(await rSup.exists(".", BACKGROUND_CONTEXT))).toBe(true);
				expect(ovCount).toBe(2);
				await w.stop(BACKGROUND_CONTEXT);
			} finally {
				await rSup.close();
				for (const s of srvs) await s.close();
			}

			// Auth send fires onClose synchronously and throws -> superseded gen must NOT unsubscribe gen 2
			const pAuth = createMemoryTransportPair();
			const sAuth1 = serveEnv(local, pAuth.server, { authToken: "sec" });
			let sAuth2: ReturnType<typeof serveEnv> | undefined;
			let aCalls = 0;
			const rAuthSync = createRemoteEnv(pAuth.client, {
				cwd: dir,
				authToken: "sec",
				reconnectDelayMs: 5,
				maxReconnectAttempts: 2,
				async reconnect() {
					aCalls++;
					if (aCalls === 1) {
						let closeCb: ((err?: Error) => void) | undefined;
						return {
							send() {
								closeCb?.(new Error("sync-drop"));
								throw new Error("auth-send-fail");
							},
							onMessage: () => () => {},
							onClose(cb) {
								closeCb = cb;
								return () => {
									closeCb = undefined;
								};
							},
							close: async () => {},
						};
					}
					const next = createMemoryTransportPair();
					sAuth2 = serveEnv(local, next.server, { authToken: "sec" });
					return next.client;
				},
			});
			try {
				await pAuth.server.close();
				expect(getOrThrow(await rAuthSync.exists(".", BACKGROUND_CONTEXT))).toBe(true);
			} finally {
				await rAuthSync.close();
				await sAuth1.close();
				await sAuth2?.close();
			}

			// Explicit close while final reconnect attempt rejects hits explicitlyClosed guard
			const pClose = createMemoryTransportPair();
			const sClose = serveEnv(local, pClose.server);
			let rejectRec!: (e: Error) => void;
			const rClose = createRemoteEnv(pClose.client, {
				cwd: dir,
				reconnectDelayMs: 0,
				maxReconnectAttempts: 1,
				reconnect: () =>
					new Promise((_, rej) => {
						rejectRec = rej;
					}),
			});
			await pClose.server.close();
			await new Promise((r) => setTimeout(r, 10));
			const closeP = rClose.close();
			rejectRec(new Error("aborted-rec"));
			await closeP;
			await sClose.close();
		}

		// Auth send throwing during reconnect retries cleanly without unhandled rejection or wedging
		const pA = createMemoryTransportPair();
		const sA = serveEnv(local, pA.server, { authToken: "sec" });
		let authCalls = 0;
		let sB: ReturnType<typeof serveEnv> | undefined;
		const rAuth = createRemoteEnv(pA.client, {
			cwd: dir,
			authToken: "sec",
			reconnectDelayMs: 5,
			maxReconnectAttempts: 3,
			async reconnect() {
				authCalls++;
				if (authCalls === 1) {
					const closedPair = createMemoryTransportPair();
					await closedPair.client.close();
					return closedPair.client;
				}
				const next = createMemoryTransportPair();
				sB = serveEnv(local, next.server, { authToken: "sec" });
				return next.client;
			},
		});
		try {
			expect(getOrThrow(await rAuth.exists(".", BACKGROUND_CONTEXT))).toBe(true);
			await pA.server.close();
			expect(getOrThrow(await rAuth.exists(".", BACKGROUND_CONTEXT))).toBe(true);
			expect(authCalls).toBe(2);
		} finally {
			await rAuth.close();
			await sA.close();
			await sB?.close();
			await local.cleanup(BACKGROUND_CONTEXT);
		}
	});
});
