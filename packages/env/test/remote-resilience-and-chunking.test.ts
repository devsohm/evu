import { mkdir, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal } from "@evu/core/context";
import { describe, expect, it } from "vitest";
import { err, FileError, getOrThrow, type FileChange } from "../src/index.ts";
import { createLocalEnv, NodeExecutionEnv } from "../src/local/node.ts";
import { createMemoryTransportPair, createRemoteEnv } from "../src/remote/client.ts";
import type { EnvTransport } from "../src/remote/protocol.ts";
import { serveEnv } from "../src/remote/server-entry.ts";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/env remote reconnect, watcher recovery, and chunked binary transfers", () => {
	it("validates RemoteEnvOptions bounds", async () => {
		const pair = createMemoryTransportPair();
		expect(() => createRemoteEnv(pair.client, { cwd: "/", chunkBytes: 0 })).toThrow(RangeError);
		expect(() => createRemoteEnv(pair.client, { cwd: "/", maxReconnectAttempts: -1 })).toThrow(RangeError);
		expect(() => createRemoteEnv(pair.client, { cwd: "/", reconnectDelayMs: -5 })).toThrow(RangeError);
		await pair.client.close();
	});

	it.each(["abort", "close"] as const)(
		"settles a queued read on %s before reconnect returns a transport",
		async (action) => {
			const pair = createMemoryTransportPair();
			const started = Promise.withResolvers<void>();
			const reconnect = Promise.withResolvers<EnvTransport>();
			const remote = createRemoteEnv(pair.client, {
				cwd: "/",
				reconnectDelayMs: 0,
				reconnect() {
					started.resolve();
					return reconnect.promise;
				},
			});
			const replacement = createMemoryTransportPair();
			try {
				await pair.server.close();
				await started.promise;
				const controller = new AbortController();
				const queued = remote.readTextFile("queued.txt", withAbortSignal(controller.signal, BACKGROUND_CONTEXT));
				if (action === "abort") controller.abort();
				else await remote.close();

				const stillWaiting = new Promise<null>((resolve) => setImmediate(() => resolve(null)));
				expect(await Promise.race([queued, stillWaiting])).toMatchObject({
					ok: false,
					error: { code: action === "abort" ? "aborted" : "unknown" },
				});
			} finally {
				await remote.close();
				reconnect.resolve(replacement.client);
				await replacement.server.close();
			}
		},
	);

	it("keeps a chunked append in the directory that was current when it started", async () => {
		const dir = await makeTempDir("evu-env-append-cwd-");
		const original = join(dir, "original");
		const next = join(dir, "next");
		await mkdir(original);
		await mkdir(next);
		const local = createLocalEnv({ cwd: dir });
		const pair = createMemoryTransportPair();
		const served = serveEnv(local, pair.server);
		const remote = createRemoteEnv(pair.client, { cwd: original, chunkBytes: 2 });
		const unsubscribe = pair.client.onMessage((message) => {
			if (message.kind === "res") remote.cwd = next;
		});
		try {
			const bytes = new Uint8Array([1, 2, 3, 4]);
			getOrThrow(await remote.appendFile("append.bin", bytes, BACKGROUND_CONTEXT));
			expect(new Uint8Array(await readFile(join(original, "append.bin")))).toEqual(bytes);
			expect(getOrThrow(await local.exists("next/append.bin", BACKGROUND_CONTEXT))).toBe(false);
		} finally {
			unsubscribe();
			await remote.close();
			await served.close();
		}
	});

	it("reports reconnect initialization errors to queued requests", async () => {
		const pair = createMemoryTransportPair();
		const replacement = createMemoryTransportPair();
		const reconnect = Promise.withResolvers<EnvTransport>();
		const remote = createRemoteEnv(pair.client, { cwd: "/", reconnectDelayMs: 0, reconnect: () => reconnect.promise });
		try {
			await pair.server.close();
			const queued = remote.exists(".", BACKGROUND_CONTEXT);
			reconnect.resolve({
				...replacement.client,
				onMessage() {
					throw new Error("could not subscribe to replacement transport");
				},
			});
			expect(await queued).toMatchObject({
				ok: false,
				error: { code: "unknown", message: "could not subscribe to replacement transport" },
			});
		} finally {
			await remote.close();
			await replacement.server.close();
		}
	});

	it("reconnects with backoff, re-authenticates, re-subscribes watchers with overflow, and queues in-flight calls", async ({
		signal,
	}) => {
		const dir = await makeTempDir("evu-env-reconnect-");
		const local = createLocalEnv({ cwd: dir, watch: { mode: "polling" } });
		const pair1 = createMemoryTransportPair();
		const served1 = serveEnv(local, pair1.server, { authToken: "tok-123" });
		let served2: ReturnType<typeof serveEnv> | undefined;
		let reconnectCalls = 0;

		const remote = createRemoteEnv(pair1.client, {
			cwd: dir,
			authToken: "tok-123",
			reconnectDelayMs: 10,
			maxReconnectAttempts: 3,
			reconnect: async () => {
				reconnectCalls++;
				if (reconnectCalls === 1) throw "transient-string-failure";
				const nextPair = createMemoryTransportPair();
				served2 = serveEnv(local, nextPair.server, { authToken: "tok-123" });
				return nextPair.client;
			},
		});

		const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
		try {
			const changedPath = "after-reconnect.txt";
			const absolute = getOrThrow(await remote.absolutePath(changedPath, context));
			const liveChange = Promise.withResolvers<FileChange>();
			const changes: FileChange[] = [];
			const watcher = getOrThrow(
				await remote.watch(
					[{ path: dir, recursive: true }],
					(change) => {
						changes.push(change);
						if (change.kind === "failed" || (change.kind === "paths" && change.paths.includes(absolute))) {
							liveChange.resolve(change);
						}
					},
					context,
				),
			);
			try {
				await pair1.server.close();
				await served1.close();
				expect(getOrThrow(await remote.exists(".", context))).toBe(true);
				expect(reconnectCalls).toBe(2);
				expect(changes).toContainEqual({ kind: "overflow" });
				expect(watcher.mode).toBe("polling");

				getOrThrow(await remote.writeFile(changedPath, "hello", context));
				expect(await awaitWithContext(liveChange.promise, context)).toMatchObject({
					kind: "paths",
					paths: expect.arrayContaining([absolute]),
				});
			} finally {
				await watcher.stop(BACKGROUND_CONTEXT);
			}
		} finally {
			await remote.close();
			await served1.close();
			await served2?.close();
			await local.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("handles reconnect exhaustion, watch stop/fail during reconnect, and close during reconnect", async () => {
		const dir = await makeTempDir("evu-env-reconnect-edges-");
		const local = createLocalEnv({ cwd: dir });

		// 1) Exhausted reconnect attempts permanently fail pending watchers
		const p1 = createMemoryTransportPair();
		const s1 = serveEnv(local, p1.server);
		const rem1 = createRemoteEnv(p1.client, {
			cwd: dir,
			reconnectDelayMs: 5,
			maxReconnectAttempts: 2,
			reconnect: async () => {
				throw new Error("still down");
			},
		});
		const w1Events: FileChange[] = [];
		getOrThrow(await rem1.watch([{ path: dir }], (c) => w1Events.push(c), BACKGROUND_CONTEXT));
		await p1.server.close();
		await s1.close();
		const failedCall = await rem1.exists(".", BACKGROUND_CONTEXT);
		expect(failedCall.ok).toBe(false);
		expect(w1Events.some((e) => e.kind === "failed")).toBe(true);
		await rem1.close();

		// 2) Close during backoff delay (before reconnect() runs)
		const p2 = createMemoryTransportPair();
		const s2 = serveEnv(local, p2.server);
		const rem2 = createRemoteEnv(p2.client, {
			cwd: dir,
			reconnectDelayMs: 40,
			maxReconnectAttempts: 2,
			reconnect: async () => createMemoryTransportPair().client,
		});
		await p2.server.close();
		await s2.close();
		await new Promise((r) => setTimeout(r, 5));
		await rem2.close();

		// 3) Close while reconnect() promise is in-flight -> newly returned transport is immediately closed
		const p3 = createMemoryTransportPair();
		const s3 = serveEnv(local, p3.server);
		let resolveNext!: (t: EnvTransport) => void;
		let closedLateTransport = false;
		const rem3 = createRemoteEnv(p3.client, {
			cwd: dir,
			reconnectDelayMs: 0,
			maxReconnectAttempts: 2,
			reconnect: () =>
				new Promise<EnvTransport>((resolve) => {
					resolveNext = resolve;
				}),
		});
		await p3.server.close();
		await s3.close();
		await new Promise((r) => setTimeout(r, 10));
		await rem3.close();
		const latePair = createMemoryTransportPair();
		latePair.client.onClose(() => {
			closedLateTransport = true;
		});
		resolveNext(latePair.client);
		await new Promise((r) => setTimeout(r, 15));
		expect(closedLateTransport).toBe(true);

		// 4) Watcher failing re-subscribe emits failed; watcher stopped mid-reconnect is cleaned up on server
		let failWatchOnServer = false;
		let releaseSecondWatch!: () => void;
		let watchCallCount = 0;
		const customEnv = Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
			watch: async (targets: unknown, cb: (c: FileChange) => void, ctx: typeof BACKGROUND_CONTEXT) => {
				watchCallCount++;
				if (failWatchOnServer && watchCallCount === 3) {
					return err(new FileError("permission_denied", "cannot resubscribe"));
				}
				if (watchCallCount === 4) {
					await new Promise<void>((resolve) => {
						releaseSecondWatch = resolve;
					});
				}
				return local.watch(targets as never, cb, ctx);
			},
		});
		const p4 = createMemoryTransportPair();
		const s4 = serveEnv(customEnv, p4.server);
		let s4Next: ReturnType<typeof serveEnv> | undefined;
		const rem4 = createRemoteEnv(p4.client, {
			cwd: dir,
			reconnectDelayMs: 0,
			maxReconnectAttempts: 2,
			reconnect: async () => {
				const np = createMemoryTransportPair();
				s4Next = serveEnv(customEnv, np.server);
				return np.client;
			},
		});
		const wFailEvents: FileChange[] = [];
		const wStopEvents: FileChange[] = [];
		getOrThrow(await rem4.watch([{ path: dir }], (c) => wFailEvents.push(c), BACKGROUND_CONTEXT));
		const wStop = getOrThrow(await rem4.watch([{ path: dir }], (c) => wStopEvents.push(c), BACKGROUND_CONTEXT));

		failWatchOnServer = true;
		await p4.server.close();
		await s4.close();
		// Wait until second watch re-subscription is in flight, then stop it mid-reconnect
		for (let i = 0; i < 40 && !releaseSecondWatch; i++) {
			await new Promise((r) => setTimeout(r, 5));
		}
		const stopPromise = wStop.stop(BACKGROUND_CONTEXT);
		releaseSecondWatch();
		await stopPromise;
		await new Promise((r) => setTimeout(r, 20));
		expect(wFailEvents.some((e) => e.kind === "failed")).toBe(true);
		expect(wStopEvents.some((e) => e.kind === "overflow")).toBe(false);

		await rem4.close();
		await s4Next?.close();
		await local.cleanup(BACKGROUND_CONTEXT);
	});

	it("reads through short positive binary chunks until the reader returns zero bytes", async () => {
		const cwd = await makeTempDir("evu-env-short-reads-");
		const offsets: number[] = [];
		class ShortReadsEnv extends NodeExecutionEnv {
			override async openBinaryReader(...args: Parameters<NodeExecutionEnv["openBinaryReader"]>) {
				const opened = await super.openBinaryReader(...args);
				if (!opened.ok) return opened;
				const reader = opened.value;
				const read = reader.read.bind(reader);
				reader.read = (offset, length, context) => {
					offsets.push(offset);
					return read(offset, Math.min(length, 2), context);
				};
				return opened;
			}
		}
		const local = new ShortReadsEnv({ cwd });
		const payload = Uint8Array.of(1, 2, 3, 4, 5);
		const context = BACKGROUND_CONTEXT;
		getOrThrow(await local.writeFile("payload.bin", payload, context));
		const pair = createMemoryTransportPair();
		const served = serveEnv(local, pair.server);
		const remote = createRemoteEnv(pair.client, { cwd, chunkBytes: 8 });
		try {
			expect(getOrThrow(await remote.readBinaryFile("payload.bin", context))).toEqual(payload);
			expect(offsets).toEqual([0, 2, 4, 5]);
		} finally {
			await remote.close();
			await served.close();
		}
	});

	it("transfers large binary payloads via chunked read/write/append, cleans staging on error/abort/teardown", async () => {
		const dir = await makeTempDir("evu-env-chunked-");
		const local = createLocalEnv({ cwd: dir });
		const pair = createMemoryTransportPair();
		const served = serveEnv(local, pair.server);
		const remote = createRemoteEnv(pair.client, { cwd: dir, chunkBytes: 64 });

		// Multi-chunk write + multi-chunk read (non-multiple of chunkBytes)
		const payload = new Uint8Array(500);
		for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
		getOrThrow(await remote.writeFile("nested/big.bin", payload, BACKGROUND_CONTEXT));
		const readBack = getOrThrow(await remote.readBinaryFile("nested/big.bin", BACKGROUND_CONTEXT));
		expect(Array.from(readBack)).toEqual(Array.from(payload));

		// Exact multiple of chunkBytes (128 bytes) + empty binary file (0 bytes)
		const exact = new Uint8Array(128).fill(7);
		getOrThrow(await remote.writeFile("exact.bin", exact, BACKGROUND_CONTEXT));
		expect(Array.from(getOrThrow(await remote.readBinaryFile("exact.bin", BACKGROUND_CONTEXT)))).toEqual(
			Array.from(exact),
		);
		getOrThrow(await remote.writeFile("empty.bin", new Uint8Array(0), BACKGROUND_CONTEXT));
		expect(getOrThrow(await remote.readBinaryFile("empty.bin", BACKGROUND_CONTEXT)).byteLength).toBe(0);

		// Multi-chunk appendFile (and error path on chunked append)
		const extra = new Uint8Array(150).fill(9);
		getOrThrow(await remote.appendFile("exact.bin", extra, BACKGROUND_CONTEXT));
		const appended = getOrThrow(await remote.readBinaryFile("exact.bin", BACKGROUND_CONTEXT));
		expect(appended).toEqual(Uint8Array.from([...exact, ...extra]));

		// Multiple chunks with the default 256 KiB chunk size
		const remoteDefault = createRemoteEnv(pair.client, { cwd: dir });
		const largePayload = new Uint8Array(700 * 1024);
		for (let i = 0; i < largePayload.length; i += 1024) largePayload[i] = (i / 1024) & 0xff;
		getOrThrow(await remoteDefault.writeFile("large-700k.bin", largePayload, BACKGROUND_CONTEXT));
		const readLarge = getOrThrow(await remoteDefault.readBinaryFile("large-700k.bin", BACKGROUND_CONTEXT));
		expect(Buffer.from(readLarge).equals(largePayload)).toBe(true);

		// Direct raw RPC tests for backwards-compatible fs.readBinaryFile + invalid chunkBytes + invalid upload handles + teardown cleanup
		const rawResponses = new Map<number, { ok: boolean; result?: unknown }>();
		pair.client.onMessage((m) => {
			if (m.kind === "res") rawResponses.set(m.id, m);
		});
		pair.client.send({ kind: "req", id: 7001, method: "fs.readBinaryFile", params: { path: "exact.bin" } });
		pair.client.send({
			kind: "req",
			id: 7002,
			method: "fs.readBinaryChunked",
			params: { path: "exact.bin", channel: "b", chunkBytes: 0 },
		});
		pair.client.send({
			kind: "req",
			id: 7003,
			method: "fs.readBinaryChunked",
			params: { path: "exact.bin", channel: "b2" },
		});
		pair.client.send({ kind: "req", id: 7004, method: "fs.writeBinaryChunk", params: { transferId: 999, bytes: "" } });
		pair.client.send({ kind: "req", id: 7005, method: "fs.writeBinaryCommit", params: { transferId: 999 } });
		pair.client.send({ kind: "req", id: 7006, method: "fs.writeBinaryBegin", params: { path: "leaked.bin" } });
		pair.client.send({ kind: "req", id: 7007, method: "fs.openBinaryReader", params: { path: "exact.bin" } });
		await new Promise((r) => setTimeout(r, 30));
		expect(rawResponses.get(7001)?.ok).toBe(true);
		expect(rawResponses.get(7002)?.ok).toBe(false);
		expect(rawResponses.get(7003)?.ok).toBe(true);
		expect(rawResponses.get(7004)?.ok).toBe(false);
		expect(rawResponses.get(7005)?.ok).toBe(false);
		const readerId = (rawResponses.get(7007)?.result as { handleId: number }).handleId;
		pair.client.send({ kind: "req", id: 7008, method: "fs.writeBinaryAbort", params: { transferId: readerId } });
		await new Promise((r) => setTimeout(r, 20));
		expect(rawResponses.get(7008)?.ok).toBe(false);

		// Close server -> tears down uncommitted leaked.bin staging upload file
		await remote.close();
		await served.close();
		const leftover = await readdir(dir);
		expect(leftover.some((f) => f.includes(".evu-upload-"))).toBe(false);

		// Failure paths during chunked write (begin fail, chunk fail -> abort, commit fail -> cleanup, chunked append fail)
		let failMode: "none" | "begin" | "chunk" | "commit" | "append" = "begin";
		const flakyEnv = Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
			writeFile: async (p: string, c: string | Uint8Array, ctx: typeof BACKGROUND_CONTEXT) => {
				if (failMode === "begin") return err(new FileError("permission_denied", "begin_denied", p));
				return local.writeFile(p, c, ctx);
			},
			appendFile: async (p: string, c: string | Uint8Array, ctx: typeof BACKGROUND_CONTEXT) => {
				if (failMode === "chunk" || failMode === "append") return err(new FileError("invalid", "append_denied", p));
				return local.appendFile(p, c, ctx);
			},
			renameFile: async (s: string, d: string, ctx: typeof BACKGROUND_CONTEXT) => {
				if (failMode === "commit") return err(new FileError("permission_denied", "commit_denied", d));
				return local.renameFile(s, d, ctx);
			},
		});
		const pFlaky = createMemoryTransportPair();
		const sFlaky = serveEnv(flakyEnv, pFlaky.server);
		const rFlaky = createRemoteEnv(pFlaky.client, { cwd: dir, chunkBytes: 16 });
		const big64 = new Uint8Array(64).fill(1);

		expect((await rFlaky.writeFile("f1.bin", big64, BACKGROUND_CONTEXT)).ok).toBe(false);
		failMode = "chunk";
		expect((await rFlaky.writeFile("f2.bin", big64, BACKGROUND_CONTEXT)).ok).toBe(false);
		failMode = "commit";
		expect((await rFlaky.writeFile("f3.bin", big64, BACKGROUND_CONTEXT)).ok).toBe(false);
		failMode = "append";
		expect((await rFlaky.appendFile("f4.bin", big64, BACKGROUND_CONTEXT)).ok).toBe(false);

		// Abort during writeBinaryBegin cleans up late handle
		failMode = "none";
		const ac = new AbortController();
		const abP = rFlaky.writeFile("aborted.bin", big64, withAbortSignal(ac.signal, BACKGROUND_CONTEXT));
		ac.abort();
		expect((await abP).ok).toBe(false);
		await new Promise((r) => setTimeout(r, 20));

		await rFlaky.close();
		await sFlaky.close();
		const remaining = await readdir(dir);
		expect(remaining.some((f) => f.includes(".evu-upload-"))).toBe(false);
		await local.cleanup(BACKGROUND_CONTEXT);
	});

	it("wakes queued calls immediately when closed during reconnect backoff and updates watcher mode on reconnect", async () => {
		const dir = await makeTempDir("evu-env-reconnect-close-");
		const local = createLocalEnv({ cwd: dir });
		const pair1 = createMemoryTransportPair();
		const served1 = serveEnv(local, pair1.server);

		const remote = createRemoteEnv(pair1.client, {
			cwd: dir,
			reconnectDelayMs: 10_000,
			maxReconnectAttempts: 3,
			reconnect: async () => createMemoryTransportPair().client,
		});

		await pair1.server.close();
		await served1.close();

		const startedAt = Date.now();
		const queuedCall = remote.exists(".", BACKGROUND_CONTEXT);
		await remote.close();
		const res = await queuedCall;
		expect(res.ok).toBe(false);
		expect(Date.now() - startedAt).toBeLessThan(2000);

		let watchCalls = 0;
		const makeModeEnv = () =>
			Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
				watch: async () => {
					watchCalls++;
					return {
						ok: true as const,
						value: {
							mode: watchCalls === 1 ? ("native" as const) : ("polling" as const),
							stop: async () => {},
						},
					};
				},
			});

		const pA = createMemoryTransportPair();
		const sA = serveEnv(makeModeEnv(), pA.server);
		let sB: ReturnType<typeof serveEnv> | undefined;
		const rMode = createRemoteEnv(pA.client, {
			cwd: dir,
			reconnectDelayMs: 1,
			maxReconnectAttempts: 2,
			reconnect: async () => {
				const pB = createMemoryTransportPair();
				sB = serveEnv(makeModeEnv(), pB.server);
				return pB.client;
			},
		});
		const watcher = getOrThrow(await rMode.watch([{ path: dir, recursive: true }], () => {}, BACKGROUND_CONTEXT));
		expect(watcher.mode).toBe("native");

		await pA.server.close();
		await sA.close();
		expect(getOrThrow(await rMode.exists(".", BACKGROUND_CONTEXT))).toBe(true);
		expect(watcher.mode).toBe("polling");

		await watcher.stop(BACKGROUND_CONTEXT);
		await rMode.close();
		await sB?.close();
		await local.cleanup(BACKGROUND_CONTEXT);
	});

	it("isolates upload staging paths across concurrent serveEnv sessions and stops chunked interactive writes on exit", async () => {
		const dir = await makeTempDir("evu-env-upload-iso-");
		const local = createLocalEnv({ cwd: dir });
		const stagingPaths: string[] = [];
		const trackingEnv = Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
			writeFile: async (path: string, data: string | Uint8Array, ctx: typeof BACKGROUND_CONTEXT) => {
				if (path.includes(".evu-upload-")) stagingPaths.push(path);
				return local.writeFile(path, data, ctx);
			},
		});

		const p1 = createMemoryTransportPair();
		const p2 = createMemoryTransportPair();
		const s1 = serveEnv(trackingEnv, p1.server);
		const s2 = serveEnv(trackingEnv, p2.server);
		const r1 = createRemoteEnv(p1.client, { cwd: dir, chunkBytes: 8 });
		const r2 = createRemoteEnv(p2.client, { cwd: dir, chunkBytes: 8 });

		const payload = new Uint8Array(24).fill(7);
		getOrThrow(await r1.writeFile("shared.bin", payload, BACKGROUND_CONTEXT));
		getOrThrow(await r2.writeFile("shared.bin", payload, BACKGROUND_CONTEXT));
		expect(stagingPaths.length).toBe(2);
		expect(stagingPaths[0]).not.toBe(stagingPaths[1]);

		await r1.close();
		await r2.close();
		await s1.close();
		await s2.close();

		let procWrites = 0;
		let termWrites = 0;
		const p3 = createMemoryTransportPair();
		const s3 = serveEnv(local, p3.server, {
			openProcess: async (_cmd, _opts) => {
				let resolveExit!: (exit: { readonly exitCode: number | null; readonly signal: string | null }) => void;
				const exited = new Promise<{ readonly exitCode: number | null; readonly signal: string | null }>((r) => {
					resolveExit = r;
				});
				return {
					pid: 101,
					async write() {
						procWrites++;
						resolveExit({ exitCode: 0, signal: null });
					},
					async closeStdin() {},
					async close() {
						resolveExit({ exitCode: 0, signal: null });
					},
					exited,
				};
			},
			openTerminal: async () => {
				let resolveExit!: (exit: { readonly exitCode: number | null; readonly signal: string | null }) => void;
				const exited = new Promise<{ readonly exitCode: number | null; readonly signal: string | null }>((r) => {
					resolveExit = r;
				});
				return {
					pid: 102,
					mode: "piped",
					cols: 80,
					rows: 24,
					async write() {
						termWrites++;
						resolveExit({ exitCode: 0, signal: null });
					},
					async resize() {},
					async foreground() {
						return undefined;
					},
					async close() {
						resolveExit({ exitCode: 0, signal: null });
					},
					exited,
				};
			},
		});
		const r3 = createRemoteEnv(p3.client, { cwd: dir, chunkBytes: 4 });
		const proc = getOrThrow(await r3.openProcess("fake", {}, BACKGROUND_CONTEXT));
		await proc.write("1234567890");
		await proc.exited;
		expect(procWrites).toBe(1);

		const term = getOrThrow(await r3.openTerminal({}, BACKGROUND_CONTEXT));
		await term.write("abcdefghij");
		await term.exited;
		expect(termWrites).toBe(1);

		await r3.close();
		await s3.close();
		await local.cleanup(BACKGROUND_CONTEXT);
	});

	it("rejects stale reader handles across reconnect and isolates watch stops during reconnect", async () => {
		const dir = await makeTempDir("evu-env-stale-epoch-");
		const local = createLocalEnv({ cwd: dir });
		getOrThrow(await local.writeFile("data.txt", "line1\nline2\n", BACKGROUND_CONTEXT));

		const pair1 = createMemoryTransportPair();
		const s1 = serveEnv(local, pair1.server);
		let s2: ReturnType<typeof serveEnv> | undefined;
		const remote = createRemoteEnv(pair1.client, {
			cwd: dir,
			reconnectDelayMs: 1,
			maxReconnectAttempts: 2,
			reconnect: async () => {
				const pair2 = createMemoryTransportPair();
				s2 = serveEnv(local, pair2.server);
				return pair2.client;
			},
		});

		const oldReader = getOrThrow(await remote.openTextLineReader("data.txt", BACKGROUND_CONTEXT));
		expect(getOrThrow(await oldReader.readLine(BACKGROUND_CONTEXT))?.text).toBe("line1");

		await pair1.server.close();
		await s1.close();

		const newReader = getOrThrow(await remote.openTextLineReader("data.txt", BACKGROUND_CONTEXT));
		const staleRead = await oldReader.readLine(BACKGROUND_CONTEXT);
		expect(staleRead.ok).toBe(false);
		await oldReader.close(BACKGROUND_CONTEXT);
		expect(getOrThrow(await newReader.readLine(BACKGROUND_CONTEXT))?.text).toBe("line1");
		await newReader.close(BACKGROUND_CONTEXT);
		await remote.close();
		await s2?.close();

		const pW1 = createMemoryTransportPair();
		const sW1 = serveEnv(local, pW1.server);
		const watch2Events: FileChange[] = [];
		const watch3Events: FileChange[] = [];
		let watch2Ref: { stop(ctx: typeof BACKGROUND_CONTEXT): Promise<void> } | undefined;
		let watch3Ref: { stop(ctx: typeof BACKGROUND_CONTEXT): Promise<void> } | undefined;
		let watchReopenCount = 0;
		let sW2: ReturnType<typeof serveEnv> | undefined;

		const rWatch = createRemoteEnv(pW1.client, {
			cwd: dir,
			reconnectDelayMs: 1,
			maxReconnectAttempts: 2,
			reconnect: async () => {
				const pW2 = createMemoryTransportPair();
				const scriptedEnv = Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
					watch: async () => {
						watchReopenCount++;
						if (watchReopenCount === 1) {
							await watch2Ref?.stop(BACKGROUND_CONTEXT);
							return {
								ok: true as const,
								value: { mode: "polling" as const, stop: async () => {} },
							};
						}
						await watch3Ref?.stop(BACKGROUND_CONTEXT);
						return err(new FileError("not_found", "gone", dir));
					},
				});
				sW2 = serveEnv(scriptedEnv, pW2.server);
				return pW2.client;
			},
		});

		const w1 = getOrThrow(await rWatch.watch([{ path: dir }], () => {}, BACKGROUND_CONTEXT));
		const w2 = getOrThrow(await rWatch.watch([{ path: dir }], (c) => watch2Events.push(c), BACKGROUND_CONTEXT));
		const w3 = getOrThrow(await rWatch.watch([{ path: dir }], (c) => watch3Events.push(c), BACKGROUND_CONTEXT));
		watch2Ref = w2;
		watch3Ref = w3;

		await pW1.server.close();
		await sW1.close();
		expect(getOrThrow(await rWatch.exists(".", BACKGROUND_CONTEXT))).toBe(true);
		expect(watchReopenCount).toBe(2);
		expect(watch2Events).toEqual([]);
		expect(watch3Events).toEqual([]);

		await w1.stop(BACKGROUND_CONTEXT);
		await rWatch.close();
		await sW2?.close();
		await local.cleanup(BACKGROUND_CONTEXT);
	});

	it("rejects mismatched chunked binary transfers cleanly and keeps queued proc/term opens alive across intermediate reconnect drops", async () => {
		const dir = await makeTempDir("evu-env-chunk-mismatch-");
		{
			// 1) Short and oversized chunked binary transfers return typed FileError instead of zero-padding or RangeError
			for (const [sentBytes, reportedTotal] of [
				[4, 10],
				[12, 6],
			] as const) {
				const pair = createMemoryTransportPair();
				const unsub = pair.server.onMessage((msg) => {
					if (msg.kind === "req" && msg.method === "fs.readBinaryChunked") {
						const channel = (msg.params as { readonly channel: string }).channel;
						pair.server.send({
							kind: "evt",
							channel,
							data: Buffer.alloc(sentBytes, 0x41).toString("base64"),
						});
						pair.server.send({
							kind: "res",
							id: msg.id,
							ok: true,
							result: { totalBytes: reportedTotal },
						});
					}
				});
				const remote = createRemoteEnv(pair.client, { cwd: dir });
				try {
					const res = await remote.readBinaryFile("mismatch.bin", BACKGROUND_CONTEXT);
					expect(res.ok).toBe(false);
					if (!res.ok) {
						expect(res.error).toBeInstanceOf(FileError);
						expect(res.error.code).toBe("unknown");
						expect(res.error.message).toContain("Incomplete binary transfer");
					}
				} finally {
					unsub();
					await remote.close();
					await pair.server.close();
				}
			}

			// 2) openProcess/openTerminal queued during reconnect must not be killed by an intermediate drop before send
			const p1 = createMemoryTransportPair();
			let pMid: ReturnType<typeof createMemoryTransportPair> | undefined;
			let pFinal: ReturnType<typeof createMemoryTransportPair> | undefined;
			let pAfter: ReturnType<typeof createMemoryTransportPair> | undefined;
			let releaseReconnect1!: () => void;
			const reconnect1Gate = new Promise<void>((resolve) => {
				releaseReconnect1 = resolve;
			});
			let reconnect1Started!: () => void;
			const reconnect1Entered = new Promise<void>((resolve) => {
				reconnect1Started = resolve;
			});

			let procChannel = "";
			let termChannel = "";
			const pFinalReceived: string[] = [];
			const pAfterReceived: string[] = [];

			const u1 = p1.server.onMessage((msg) => {
				if (msg.kind === "req" && msg.method === "fs.watch") {
					p1.server.send({ kind: "res", id: msg.id, ok: true, result: { handleId: 1, mode: "native" } });
				}
			});
			let uMid: (() => void) | undefined;
			let uFinal: (() => void) | undefined;
			let uAfter: (() => void) | undefined;
			let reconnectCount = 0;

			const remote = createRemoteEnv(p1.client, {
				cwd: dir,
				chunkBytes: 4,
				reconnectDelayMs: 0,
				maxReconnectAttempts: 3,
				reconnect: async () => {
					reconnectCount++;
					if (reconnectCount === 1) {
						reconnect1Started();
						await reconnect1Gate;
						pMid = createMemoryTransportPair();
						uMid = pMid.server.onMessage((msg) => {
							if (msg.kind === "req" && msg.method === "fs.watch") {
								void pMid?.server.close();
							}
						});
						return pMid.client;
					}
					if (reconnectCount === 2) {
						pFinal = createMemoryTransportPair();
						uFinal = pFinal.server.onMessage((msg) => {
							if (msg.kind !== "req") return;
							pFinalReceived.push(msg.method);
							if (msg.method === "fs.watch") {
								pFinal!.server.send({ kind: "res", id: msg.id, ok: true, result: { handleId: 2, mode: "native" } });
							} else if (msg.method === "proc.open") {
								procChannel = (msg.params as { readonly channel: string }).channel;
								pFinal!.server.send({ kind: "res", id: msg.id, ok: true, result: { handleId: 1, pid: 101 } });
							} else if (msg.method === "term.open") {
								termChannel = (msg.params as { readonly channel: string }).channel;
								pFinal!.server.send({
									kind: "res",
									id: msg.id,
									ok: true,
									result: { handleId: 1, pid: 102, mode: "piped", cols: 80, rows: 24 },
								});
							} else if (msg.method === "proc.write") {
								const bytes = (msg.params as { readonly bytes: string }).bytes;
								pFinal!.server.send({ kind: "res", id: msg.id, ok: true, result: null });
								pFinal!.server.send({ kind: "evt", channel: procChannel, data: { kind: "stdout", bytes } });
								pFinal!.server.send({
									kind: "evt",
									channel: procChannel,
									data: { kind: "exit", exitCode: 0, signal: null },
								});
							} else if (msg.method === "term.write") {
								const data = (msg.params as { readonly data: string }).data;
								pFinal!.server.send({ kind: "res", id: msg.id, ok: true, result: null });
								pFinal!.server.send({ kind: "evt", channel: termChannel, data: { kind: "data", text: data } });
								pFinal!.server.send({
									kind: "evt",
									channel: termChannel,
									data: { kind: "exit", exitCode: 0, signal: null },
								});
							} else {
								pFinal!.server.send({ kind: "res", id: msg.id, ok: true, result: null });
							}
						});
						return pFinal.client;
					}
					pAfter = createMemoryTransportPair();
					uAfter = pAfter.server.onMessage((msg) => {
						if (msg.kind !== "req") return;
						pAfterReceived.push(msg.method);
						if (msg.method === "fs.watch") {
							pAfter!.server.send({ kind: "res", id: msg.id, ok: true, result: { handleId: 3, mode: "native" } });
						} else if (msg.method === "proc.open") {
							pAfter!.server.send({ kind: "res", id: msg.id, ok: true, result: { handleId: 1, pid: 201 } });
						} else {
							pAfter!.server.send({ kind: "res", id: msg.id, ok: true, result: null });
						}
					});
					return pAfter.client;
				},
			});
			try {
				const watcher = getOrThrow(await remote.watch([{ path: dir }], () => {}, BACKGROUND_CONTEXT));
				await p1.server.close();
				await reconnect1Entered;

				const stdoutChunks: string[] = [];
				const termData: string[] = [];
				const procPromise = remote.openProcess(
					"cat",
					{ onStdout: (chunk) => stdoutChunks.push(Buffer.from(chunk).toString("utf8")) },
					BACKGROUND_CONTEXT,
				);
				const termPromise = remote.openTerminal({ onData: (text) => termData.push(text) }, BACKGROUND_CONTEXT);

				releaseReconnect1();
				const proc = getOrThrow(await procPromise);
				const term = getOrThrow(await termPromise);

				await proc.write("ping");
				await term.write("pong");
				expect(stdoutChunks).toEqual(["ping"]);
				expect(termData).toEqual(["pong"]);
				await expect(proc.exited).resolves.toEqual({ exitCode: 0, signal: null });
				await expect(term.exited).resolves.toEqual({ exitCode: 0, signal: null });
				expect(pFinalReceived).toContain("proc.open");
				expect(pFinalReceived).toContain("term.open");
				expect(pFinalReceived).toContain("proc.write");
				expect(pFinalReceived).toContain("term.write");

				// Open a fresh process on pFinal, drop transport, reconnect on pAfter, and confirm old handle never targets pAfter
				const liveProc = getOrThrow(await remote.openProcess("cat", {}, BACKGROUND_CONTEXT));
				await pFinal!.server.close();
				await expect(liveProc.exited).resolves.toEqual({ exitCode: null, signal: null });
				const freshProc = getOrThrow(await remote.openProcess("cat", {}, BACKGROUND_CONTEXT));
				await freshProc.write("ok");
				await liveProc.write("stale");
				expect(pAfterReceived).toEqual(["fs.watch", "proc.open", "proc.write"]);
				await watcher.stop(BACKGROUND_CONTEXT);
			} finally {
				u1();
				uMid?.();
				uFinal?.();
				uAfter?.();
				await remote.close();
				await pMid?.server.close();
				await pFinal?.server.close();
				await pAfter?.server.close();
			}
		}
	});
});
