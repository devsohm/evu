import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { connect, createConnection } from "node:net";
import { Duplex, PassThrough } from "node:stream";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@evu/core/context";
import { describe, expect, it } from "vitest";
import { type FileChange, getOrThrow } from "../src/index.ts";
import { createLocalEnv } from "../src/local/node.ts";
import { createRemoteEnv, createWebSocketTransport } from "../src/remote/client.ts";
import { createMemoryTransportPair } from "../src/remote/protocol.ts";
import {
	buildDockerCommand,
	buildSshCommand,
	createDockerTransport,
	createProcessTransport,
	createSshTransport,
	createStreamTransport,
	listenEnvWebSocket,
	serveEnv,
} from "../src/remote/server-entry.ts";
import { createServerWebSocketTransport } from "../src/remote/transports.ts";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/env remote transports, WebSocket framing, and SSH/Docker builders", () => {
	it("handles WebSocket auth, HTTP 426, large frames, remote watch, and SSH/Docker command builders", async () => {
		const dir = await makeTempDir("evu-env-ws-edge-");
		const server = await listenEnvWebSocket(() => createLocalEnv({ cwd: dir, watch: { pollIntervalMs: 10 } }), {
			authToken: "top-secret",
		});

		const httpRes = await fetch(server.url.replace("ws://", "http://"));
		expect(httpRes.status).toBe(426);

		const unauthTransport = await createWebSocketTransport(server.url);
		const unauthEnv = createRemoteEnv(unauthTransport, { cwd: dir });
		const denied = await unauthEnv.exists("x", BACKGROUND_CONTEXT);
		expect(denied.ok).toBe(false);
		if (!denied.ok) expect(denied.error.code).toBe("permission_denied");
		await unauthEnv.close();

		const authTransport = await createWebSocketTransport(server.url, { token: "top-secret" });
		const remote = createRemoteEnv(authTransport, { cwd: dir });
		remote.cwd = dir;
		expect(remote.cwd).toBe(dir);

		const medium = "m".repeat(500);
		getOrThrow(await remote.writeFile("medium.txt", medium, BACKGROUND_CONTEXT));
		expect(getOrThrow(await remote.readTextFile("medium.txt", BACKGROUND_CONTEXT))).toBe(medium);

		const large = "L".repeat(70_000);
		getOrThrow(await remote.writeFile("large.txt", large, BACKGROUND_CONTEXT));
		expect(getOrThrow(await remote.readTextFile("large.txt", BACKGROUND_CONTEXT))).toBe(large);

		const changes: FileChange[] = [];
		const watcher = getOrThrow(
			await remote.watch([{ path: dir, recursive: true }], (change) => changes.push(change), BACKGROUND_CONTEXT),
		);
		try {
			getOrThrow(await remote.writeFile("watched.txt", "ping", BACKGROUND_CONTEXT));
			await expect
				.poll(() => changes.flatMap((change) => (change.kind === "paths" ? change.paths : [])))
				.toContain(getOrThrow(await remote.absolutePath("watched.txt", BACKGROUND_CONTEXT)));
		} finally {
			await watcher.stop(BACKGROUND_CONTEXT);
		}

		const cbRes = await remote.exec(
			[process.execPath, "-e", "process.stdout.write('boom')"],
			{
				onOutput: () => {
					throw new Error("bad callback");
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(cbRes.ok).toBe(false);
		if (!cbRes.ok) expect(cbRes.error.code).toBe("callback_error");

		const ac = new AbortController();
		ac.abort();
		const aborted = await remote.readTextFile("medium.txt", withAbortSignal(ac.signal, BACKGROUND_CONTEXT));
		expect(aborted.ok).toBe(false);
		if (!aborted.ok) expect(aborted.error.code).toBe("aborted");

		await remote.close();
		expect(() => authTransport.send({ kind: "cancel", id: 1 })).toThrow();
		await server.close();

		await expect(createWebSocketTransport("ws://127.0.0.1:1")).rejects.toThrow("WebSocket connection failed");

		expect(
			buildSshCommand({
				host: "box.ts.net",
				user: "dev",
				port: 2222,
				identityFile: "/k",
				extraArgs: ["-v"],
				remoteCommand: "custom-cmd",
				sshBinary: "/usr/bin/ssh",
			}),
		).toEqual({
			command: "/usr/bin/ssh",
			args: ["-T", "-o", "BatchMode=yes", "-p", "2222", "-i", "/k", "-v", "--", "dev@box.ts.net", "custom-cmd"],
		});
		expect(buildSshCommand({ host: "box" })).toEqual({
			command: "ssh",
			args: ["-T", "-o", "BatchMode=yes", "--", "box", "evu-env --stdio"],
		});
		expect(
			buildDockerCommand({
				container: "ctr1",
				user: "node",
				workdir: "/app",
				remoteCommand: ["node", "srv.js"],
				dockerBinary: "podman",
			}),
		).toEqual({
			command: "podman",
			args: ["exec", "-i", "-u", "node", "-w", "/app", "ctr1", "node", "srv.js"],
		});
		expect(buildDockerCommand({ container: "ctr1" })).toEqual({
			command: "docker",
			args: ["exec", "-i", "ctr1", "evu-env", "--stdio"],
		});
		expect(() => buildSshCommand({ host: "-oProxyCommand=evil" })).toThrow(RangeError);
		expect(() => buildSshCommand({ host: "box evil" })).toThrow(RangeError);
		expect(() => buildSshCommand({ host: "box", user: "-evil" })).toThrow(RangeError);
		expect(() => buildSshCommand({ host: "box", user: "a\nb" })).toThrow(RangeError);
		expect(() => buildSshCommand({ host: "example.com", port: 0 })).toThrow(RangeError);
		expect(() => buildSshCommand({ host: "example.com", port: 70_000 })).toThrow(RangeError);
		expect(() => buildDockerCommand({ container: "--privileged" })).toThrow(RangeError);
		expect(() => buildDockerCommand({ container: "ctr 1" })).toThrow(RangeError);
		expect(() => buildDockerCommand({ container: "ctr1", user: "--root" })).toThrow(RangeError);

		const sshProc = createSshTransport({ host: "x", sshBinary: process.execPath, extraArgs: ["-e", ""] });
		await sshProc.close();
		const dockerProc = createDockerTransport({ container: "x", dockerBinary: process.execPath });
		await dockerProc.close();
	});

	it("handles stream and process transport lifecycle, errors, and maxLineBytes limits", async () => {
		const dir = await makeTempDir("evu-env-stream-");
		const pIn = new PassThrough();
		const pOut = new PassThrough();
		const st = createStreamTransport(pIn, pOut);
		let closedReason: Error | undefined;
		const unsubC = st.onClose((err) => {
			closedReason = err;
		});
		pIn.emit("error", new Error("broken pipe"));
		expect(closedReason?.message).toBe("broken pipe");
		unsubC();
		expect(() => st.send({ kind: "cancel", id: 1 })).toThrow();
		await st.close();

		const blankIn = new PassThrough();
		const blankOut = new PassThrough();
		const blankSt = createStreamTransport(blankIn, blankOut);
		blankIn.write("\n\n");
		await blankSt.close();

		const fastProc = createProcessTransport(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
			cwd: dir,
			env: { ...process.env },
		});
		fastProc.process.kill("SIGTERM");
		await fastProc.close();

		const badProc = createProcessTransport("definitely-nonexistent-binary-evu-xyz", []);
		const procErr = await new Promise<Error | undefined>((resolve) => {
			badProc.onClose((err) => resolve(err));
		});
		expect(procErr).toBeInstanceOf(Error);
		await badProc.close();

		const fakeIn = new PassThrough();
		const fakeOut = new PassThrough();
		const outSt = createStreamTransport(fakeIn, fakeOut);
		let outErr: Error | undefined;
		outSt.onClose((e) => {
			outErr = e;
		});
		fakeOut.emit("error", new Error("epipe"));
		expect(outErr?.message).toBe("epipe");

		const endIn = new PassThrough();
		const endOut = new PassThrough();
		const endTr = createStreamTransport(endIn, endOut);
		let endClosed = false;
		endTr.onClose(() => {
			endClosed = true;
		});
		endIn.emit("end");
		expect(endClosed).toBe(true);

		const closeIn = new PassThrough();
		const closeOut = new PassThrough();
		const closeTr = createStreamTransport(closeIn, closeOut);
		let closeClosed = false;
		closeTr.onClose(() => {
			closeClosed = true;
		});
		closeIn.emit("close");
		expect(closeClosed).toBe(true);

		const postErrIn = new PassThrough();
		const postErrOut = new PassThrough();
		const postErrTr = createStreamTransport(postErrIn, postErrOut);
		let postCloseCount = 0;
		postErrTr.onClose(() => {
			postCloseCount++;
		});
		await postErrTr.close();
		postErrOut.emit("error", new Error("late_epipe"));
		postErrIn.emit("error", new Error("late_in_err"));
		expect(postCloseCount).toBe(1);

		const st1In = new PassThrough();
		const st1Out = new PassThrough();
		let st1Err: Error | undefined;
		const st1 = createStreamTransport(st1In, st1Out, () => Promise.reject(new Error("dispose_boom")), {
			maxLineBytes: 12,
		});
		st1.onClose((e) => {
			st1Err = e;
		});
		st1In.write("1234567890123\n");
		await new Promise((r) => setTimeout(r, 10));
		expect(st1Err?.message).toContain("maxLineBytes");

		const st2In = new PassThrough();
		const st2Out = new PassThrough();
		let st2Err: Error | undefined;
		const st2 = createStreamTransport(st2In, st2Out, undefined, { maxLineBytes: 10 });
		st2.onClose((e) => {
			st2Err = e;
		});
		st2In.write("12345678901");
		await new Promise((r) => setTimeout(r, 10));
		expect(st2Err?.message).toContain("maxLineBytes");

		const st3In = new PassThrough();
		const st3Out = new PassThrough();
		const st3 = createStreamTransport(st3In, st3Out);
		let st3Count = 0;
		st3.onMessage(() => {
			st3Count++;
			void st3.close();
		});
		st3In.write(`${JSON.stringify({ kind: "auth", token: "a" })}\n${JSON.stringify({ kind: "auth", token: "b" })}\n`);
		await new Promise((r) => setTimeout(r, 10));
		expect(st3Count).toBe(1);
	});

	it("enforces RFC 6455 WebSocket framing, origin checks, bearer headers, IPv6, and malformed payload handling", async () => {
		const dir = await makeTempDir("evu-env-ws-frame-");
		const wsDefault = await listenEnvWebSocket(() => createLocalEnv({ cwd: dir }));
		const http426 = await fetch(wsDefault.url.replace("ws://", "http://"));
		expect(http426.status).toBe(426);
		const bad400 = await new Promise<string>((resolve) => {
			const sock = createConnection({ host: "127.0.0.1", port: wsDefault.port }, () => {
				sock.write("GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
			});
			let out = "";
			sock.on("data", (d) => {
				out += d.toString();
			});
			sock.on("end", () => resolve(out));
		});
		expect(bad400).toContain("400 Bad Request");

		const largeTransport = await createWebSocketTransport(wsDefault.url);
		let clientSawServerClose = false;
		largeTransport.onClose(() => {
			clientSawServerClose = true;
		});
		const largeEnv = createRemoteEnv(largeTransport, { cwd: dir });
		const bigText = "A".repeat(70_000);
		getOrThrow(await largeEnv.writeFile("big.txt", bigText, BACKGROUND_CONTEXT));
		expect(getOrThrow(await largeEnv.readTextFile("big.txt", BACKGROUND_CONTEXT))).toBe(bigText);
		await wsDefault.close();
		await new Promise((r) => setTimeout(r, 40));
		expect(clientSawServerClose).toBe(true);
		await largeTransport.close();

		const wsAuth = await listenEnvWebSocket(() => createLocalEnv({ cwd: dir }), { authToken: "hdr-token" });
		const upgraded = await new Promise<string>((resolve) => {
			const sock = createConnection({ host: "127.0.0.1", port: wsAuth.port }, () => {
				sock.write(
					"GET / HTTP/1.1\r\nHost: localhost\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer hdr-token\r\n\r\n",
				);
			});
			sock.once("data", (d) => {
				sock.end();
				resolve(d.toString());
			});
		});
		expect(upgraded).toContain("101 Switching Protocols");
		await wsAuth.close();

		const written: Buffer[] = [];
		const fakeSock = new Duplex({
			read() {},
			write(chunk, _enc, cb) {
				written.push(Buffer.from(chunk));
				cb();
			},
		});
		const srvWs = createServerWebSocketTransport(fakeSock);
		const srvMsgs: unknown[] = [];
		srvWs.onMessage((m) => srvMsgs.push(m));
		const p126 = Buffer.from(`${JSON.stringify({ kind: "auth", token: "x".repeat(120) })}\n\n`);
		const f126 = Buffer.alloc(4 + p126.byteLength);
		f126[0] = 0x81;
		f126[1] = 126;
		f126.writeUInt16BE(p126.byteLength, 2);
		p126.copy(f126, 4);
		fakeSock.emit("data", f126.subarray(0, 3));
		fakeSock.emit("data", f126.subarray(3, 10));
		fakeSock.emit("data", f126.subarray(10));
		const p127 = Buffer.from(JSON.stringify({ kind: "cancel", id: 2 }));
		const f127 = Buffer.alloc(10 + p127.byteLength);
		f127[0] = 0x81;
		f127[1] = 127;
		f127.writeBigUInt64BE(BigInt(p127.byteLength), 2);
		p127.copy(f127, 10);
		fakeSock.emit("data", f127.subarray(0, 6));
		fakeSock.emit("data", f127.subarray(6));
		fakeSock.emit("data", Buffer.from([0x89, 0x00]));
		fakeSock.emit("data", Buffer.from([0x82, 0x00]));
		fakeSock.emit("data", Buffer.from([0x88, 0x00]));
		expect(srvMsgs).toHaveLength(2);
		expect(written.some((b) => b[0] === 0x8a)).toBe(true);
		expect(() => srvWs.send({ kind: "cancel", id: 3 })).toThrow("closed");
		await srvWs.close();

		const rawSockets = new Set<Duplex>();
		const rawWsSrv = createServer();
		rawWsSrv.on("upgrade", (req, sock) => {
			rawSockets.add(sock);
			const accept = createHash("sha1")
				.update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			sock.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			const payload = Buffer.from(`${JSON.stringify({ kind: "cancel", id: 7 })}\n\n`, "utf8");
			const frame = Buffer.alloc(2 + payload.byteLength);
			frame[0] = 0x82;
			frame[1] = payload.byteLength;
			payload.copy(frame, 2);
			sock.write(frame);
		});
		await new Promise<void>((r) => rawWsSrv.listen(0, "127.0.0.1", () => r()));
		const rawPort = (rawWsSrv.address() as { port: number }).port;
		const binWs = await createWebSocketTransport(`ws://127.0.0.1:${rawPort}`);
		const binMsgs: unknown[] = [];
		binWs.onMessage((m) => binMsgs.push(m));
		let closedCount = 0;
		binWs.onClose(() => closedCount++);
		await new Promise((r) => setTimeout(r, 30));
		await binWs.close();
		await binWs.close();
		expect(closedCount).toBe(1);
		for (const s of rawSockets) s.destroy();
		await new Promise<void>((r) => rawWsSrv.close(() => r()));

		const runRawFrame = (frames: Buffer[], maxFrameBytes?: number) => {
			const sock = new PassThrough() as unknown as Duplex;
			const out: Buffer[] = [];
			(sock as unknown as { write: (b: Buffer) => boolean }).write = (b) => {
				out.push(b);
				return true;
			};
			(sock as unknown as { end: (b?: Buffer) => void }).end = (b) => {
				if (b) out.push(b);
			};
			const tr = createServerWebSocketTransport(sock, maxFrameBytes ? { maxFrameBytes } : {});
			const msgs: unknown[] = [];
			tr.onMessage((m) => msgs.push(m));
			let closeErr: Error | undefined;
			tr.onClose((e) => {
				closeErr = e;
			});
			for (const f of frames) sock.emit("data", f);
			return { out, closeErr, msgs };
		};
		const p1 = Buffer.from('{"kind":"req",', "utf8");
		const p2 = Buffer.from('"id":1,', "utf8");
		const p3 = Buffer.from('"method":"x"}', "utf8");
		const fragOk = runRawFrame([
			Buffer.concat([Buffer.from([0x01, p1.byteLength]), p1]),
			Buffer.concat([Buffer.from([0x00, p2.byteLength]), p2]),
			Buffer.concat([Buffer.from([0x80, p3.byteLength]), p3]),
		]);
		expect(fragOk.closeErr).toBeUndefined();
		expect(fragOk.msgs).toEqual([{ kind: "req", id: 1, method: "x" }]);

		const fragCtrl = runRawFrame([Buffer.from([0x09, 0x00])]);
		expect(fragCtrl.closeErr?.message).toContain("Fragmented control");
		expect(fragCtrl.out[0]).toEqual(Buffer.from([0x88, 0x02, 0x03, 0xea]));

		const interRes = runRawFrame([Buffer.from([0x01, 0x00]), Buffer.from([0x81, 0x00])]);
		expect(interRes.closeErr?.message).toContain("Interleaved");
		expect(interRes.out[0]).toEqual(Buffer.from([0x88, 0x02, 0x03, 0xea]));

		const contRes = runRawFrame([Buffer.from([0x80, 0x00])]);
		expect(contRes.closeErr?.message).toContain("Unexpected");

		const bigMidFrag = runRawFrame([Buffer.from([0x01, 0x03, 1, 2, 3]), Buffer.from([0x00, 0x03, 4, 5, 6])], 4);
		expect(bigMidFrag.closeErr?.message).toContain("maxFrameBytes");
		const bigEndFrag = runRawFrame([Buffer.from([0x01, 0x03, 1, 2, 3]), Buffer.from([0x80, 0x03, 4, 5, 6])], 4);
		expect(bigEndFrag.closeErr?.message).toContain("maxFrameBytes");

		const bigRes = runRawFrame([Buffer.from([0x81, 0x0a, ...Buffer.alloc(10)])], 4);
		expect(bigRes.closeErr?.message).toContain("maxFrameBytes");
		expect(bigRes.out[0]).toEqual(Buffer.from([0x88, 0x02, 0x03, 0xf1]));

		const badJsonPayload = Buffer.from("{bad-json", "utf8");
		const badJsonRes = runRawFrame([Buffer.concat([Buffer.from([0x81, badJsonPayload.byteLength]), badJsonPayload])]);
		expect(badJsonRes.closeErr).toBeInstanceOf(Error);
		expect(badJsonRes.out[0]).toEqual(Buffer.from([0x88, 0x02, 0x03, 0xea]));

		const errSock = new PassThrough() as unknown as Duplex;
		const errTr = createServerWebSocketTransport(errSock);
		let wsSockErr: Error | undefined;
		errTr.onClose((e) => {
			wsSockErr = e;
		});
		errSock.emit("error", new Error("ws_sock_boom"));
		expect(wsSockErr?.message).toBe("ws_sock_boom");

		const multiSock = new PassThrough() as unknown as Duplex;
		const multiTr = createServerWebSocketTransport(multiSock);
		const seenMulti: unknown[] = [];
		multiTr.onMessage((m) => {
			seenMulti.push(m);
			void multiTr.close();
		});
		const twoLines = Buffer.from('{"kind":"cancel","id":1}\n{"kind":"cancel","id":2}', "utf8");
		multiSock.emit("data", Buffer.concat([Buffer.from([0x81, twoLines.byteLength]), twoLines]));
		expect(seenMulti).toHaveLength(1);

		const wsOriginSrv = await listenEnvWebSocket(() => createLocalEnv({ cwd: dir }), {
			allowedOrigins: ["https://trusted.example"],
			maxFrameBytes: 65_536,
		});
		const rawUpgrade = (headers: string) =>
			new Promise<string>((resolve) => {
				const sock = connect(wsOriginSrv.port, "127.0.0.1", () => {
					sock.write(headers);
				});
				let text = "";
				sock.on("data", (d) => {
					text += d.toString("utf8");
					sock.destroy();
					resolve(text);
				});
			});
		const forbidden = await rawUpgrade(
			`GET / HTTP/1.1\r\nHost: 127.0.0.1:${wsOriginSrv.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: https://evil.example\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
		);
		expect(forbidden).toContain("403 Forbidden");
		const allowed = await rawUpgrade(
			`GET / HTTP/1.1\r\nHost: 127.0.0.1:${wsOriginSrv.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nOrigin: https://trusted.example\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
		);
		expect(allowed).toContain("101 Switching Protocols");
		await wsOriginSrv.close();

		const malformedSockets = new Set<Duplex>();
		const badWsSrv = createServer();
		badWsSrv.on("upgrade", (req, sock) => {
			malformedSockets.add(sock);
			const accept = createHash("sha1")
				.update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
				.digest("base64");
			sock.write(
				`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
			);
			const bad = Buffer.from("{not-valid", "utf8");
			sock.write(Buffer.concat([Buffer.from([0x81, bad.byteLength]), bad]));
		});
		await new Promise<void>((r) => badWsSrv.listen(0, "127.0.0.1", () => r()));
		const badPort = (badWsSrv.address() as { port: number }).port;
		const badClientWs = await createWebSocketTransport(`ws://127.0.0.1:${badPort}`);
		const clientErr = await new Promise<Error | undefined>((resolve) => {
			badClientWs.onClose((err) => resolve(err));
		});
		expect(clientErr).toBeInstanceOf(Error);
		for (const s of malformedSockets) s.destroy();
		await new Promise<void>((r) => badWsSrv.close(() => r()));

		const boomWsSrv = await listenEnvWebSocket(
			() => {
				throw new Error("env_init_boom");
			},
			{ host: "::1", port: 0 },
		);
		expect(boomWsSrv.url).toContain("[::1]:");
		const resp500 = await new Promise<string>((resolve) => {
			const sock = connect(boomWsSrv.port, "::1", () => {
				sock.write(
					`GET / HTTP/1.1\r\nHost: [::1]:${boomWsSrv.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
				);
			});
			let text = "";
			sock.on("data", (d) => {
				text += d.toString("utf8");
				sock.destroy();
				resolve(text);
			});
		});
		expect(resp500).toContain("500 Internal Server Error");
		await boomWsSrv.close();

		const headSrv = await listenEnvWebSocket(() => createLocalEnv({ cwd: dir }), { host: "127.0.0.1", port: 0 });
		const reqPayload = Buffer.from(
			JSON.stringify({ kind: "req", id: 9, method: "fs.exists", params: { path: "." } }),
			"utf8",
		);
		const mask = Buffer.from([1, 2, 3, 4]);
		const masked = Buffer.alloc(reqPayload.byteLength);
		for (let i = 0; i < reqPayload.byteLength; i++) masked[i] = reqPayload[i]! ^ mask[i & 3]!;
		const wsFrame = Buffer.concat([Buffer.from([0x81, 0x80 | reqPayload.byteLength]), mask, masked]);
		const headRes = await new Promise<string>((resolve) => {
			const sock = connect(headSrv.port, "127.0.0.1", () => {
				const upgradeReq = Buffer.from(
					`GET / HTTP/1.1\r\nHost: 127.0.0.1:${headSrv.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
					"utf8",
				);
				sock.write(Buffer.concat([upgradeReq, wsFrame]));
			});
			let acc = "";
			sock.on("data", (d) => {
				acc += d.toString("utf8");
				if (acc.includes('"id":9')) {
					sock.resetAndDestroy();
					resolve(acc);
				}
			});
		});
		expect(headRes).toContain('"ok":true');
		await new Promise((r) => setTimeout(r, 15));
		await headSrv.close();

		const wsListeners = new Map<string, ((ev: { data?: unknown }) => void)[]>();
		const fakeWs = {
			readyState: 1,
			addEventListener(ev: string, fn: (e: { data?: unknown }) => void) {
				const arr = wsListeners.get(ev) ?? [];
				arr.push(fn);
				wsListeners.set(ev, arr);
				if (ev === "open") queueMicrotask(() => fn({}));
			},
			removeEventListener() {},
			send() {},
			close() {},
		};
		const origWs = globalThis.WebSocket;
		(globalThis as unknown as { WebSocket: unknown }).WebSocket = function () {
			return fakeWs;
		};
		try {
			const wsTr = await createWebSocketTransport("ws://127.0.0.1:9999");
			let seen = 0;
			wsTr.onMessage(() => {
				seen++;
				void wsTr.close();
			});
			const onMsg = wsListeners.get("message")![0]!;
			onMsg({
				data: `${JSON.stringify({ kind: "evt", channel: "c", data: 1 })}\n${JSON.stringify({ kind: "evt", channel: "c", data: 2 })}\n`,
			});
			onMsg({ data: JSON.stringify({ kind: "evt", channel: "c", data: 3 }) });
			expect(seen).toBe(1);
		} finally {
			(globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
		}

		const local = createLocalEnv({ cwd: dir });
		await expect(listenEnvWebSocket(() => local, { authToken: "   " })).rejects.toThrow(RangeError);
		await expect(listenEnvWebSocket(() => local, { authTimeoutMs: 0 })).rejects.toThrow(RangeError);
		const authSrv = await listenEnvWebSocket(() => local, { authToken: "good-secret", authTimeoutMs: 5000 });
		try {
			const badAuthResp = await new Promise<string>((resolve) => {
				const s = connect(authSrv.port, "127.0.0.1", () => {
					s.write(
						`GET / HTTP/1.1\r\nHost: 127.0.0.1:${authSrv.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer wrong\r\n\r\n`,
					);
				});
				let out = "";
				s.on("data", (d) => {
					out += d.toString("utf8");
				});
				s.on("end", () => resolve(out));
				s.on("close", () => resolve(out));
			});
			expect(badAuthResp).toContain("401 Unauthorized");

			const tinyChunkDone = await new Promise<boolean>((resolve) => {
				const s = connect(authSrv.port, "127.0.0.1", () => {
					s.write(
						`GET / HTTP/1.1\r\nHost: 127.0.0.1:${authSrv.port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nAuthorization: Bearer good-secret\r\n\r\n`,
					);
				});
				let upgradedOk = false;
				s.on("data", (d) => {
					if (!upgradedOk && d.toString("utf8").includes("101 Switching")) {
						upgradedOk = true;
						s.write(Buffer.from([0x88]));
						setTimeout(() => s.end(Buffer.from([0x00])), 10);
					}
				});
				s.on("close", () => resolve(upgradedOk));
			});
			expect(tinyChunkDone).toBe(true);
		} finally {
			await authSrv.close();
			await local.cleanup(BACKGROUND_CONTEXT);
		}

		let oversizedControlErr: Error | undefined;
		const ctrlSock = new Duplex({
			read() {},
			write(_chunk, _enc, cb) {
				cb();
			},
		});
		const ctrlWs = createServerWebSocketTransport(ctrlSock);
		ctrlWs.onClose((e) => {
			oversizedControlErr = e;
		});
		const bigPing = Buffer.alloc(4 + 126);
		bigPing[0] = 0x89;
		bigPing[1] = 126;
		bigPing.writeUInt16BE(126, 2);
		ctrlSock.emit("data", bigPing);
		expect(oversizedControlErr?.message).toContain("125 bytes");

		// DA2-4: boundary validation on transports, builders, and serveEnv authTimeoutMs
		expect(() => buildSshCommand({ host: "   " })).toThrow(RangeError);
		expect(() => buildDockerCommand({ container: "" })).toThrow(RangeError);
		expect(() => createStreamTransport(new PassThrough(), new PassThrough(), undefined, { maxLineBytes: 0 })).toThrow(
			RangeError,
		);
		expect(() =>
			createStreamTransport(new PassThrough(), new PassThrough(), undefined, { maxLineBytes: Number.NaN }),
		).toThrow(RangeError);
		expect(() => createServerWebSocketTransport(ctrlSock, { maxFrameBytes: 0 })).toThrow(RangeError);
		expect(() => createServerWebSocketTransport(ctrlSock, { maxFrameBytes: Number.POSITIVE_INFINITY })).toThrow(
			RangeError,
		);
		const localForCheck = createLocalEnv({ cwd: dir });
		try {
			await expect(listenEnvWebSocket(() => localForCheck, { maxFrameBytes: -1 })).rejects.toThrow(RangeError);
			const pair = createMemoryTransportPair();
			expect(() => serveEnv(localForCheck, pair.server, { authToken: "tok", authTimeoutMs: 0 })).toThrow(RangeError);
			expect(() => serveEnv(localForCheck, pair.server, { authToken: "tok", authTimeoutMs: Number.NaN })).toThrow(
				RangeError,
			);
			await pair.client.close();
		} finally {
			await localForCheck.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("enforces createStreamTransport maxLineBytes using UTF-8 byte length", async () => {
		const lineIn = new PassThrough();
		const lineOut = new PassThrough();
		const lineTransport = createStreamTransport(lineIn, lineOut, undefined, { maxLineBytes: 10 });
		let lineErr: Error | undefined;
		lineTransport.onClose((e) => {
			lineErr = e;
		});
		lineIn.write(`${"中".repeat(4)}\n`);
		expect(lineErr?.message).toContain("maxLineBytes (10)");
		await lineTransport.close();

		const bufIn = new PassThrough();
		const bufOut = new PassThrough();
		const bufTransport = createStreamTransport(bufIn, bufOut, undefined, { maxLineBytes: 10 });
		let bufErr: Error | undefined;
		bufTransport.onClose((e) => {
			bufErr = e;
		});
		bufIn.write("中".repeat(4));
		expect(bufErr?.message).toContain("maxLineBytes (10)");
		await bufTransport.close();
	});
});
