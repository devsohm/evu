import { BACKGROUND_CONTEXT, withAbortSignal } from "@evu/core/context";
import {
	type BinaryReader,
	createWindowedOutputHandler,
	type DirReader,
	type ExecutionEnv,
	ExecutionError,
	FileError,
	type FileWatcher,
	getOrThrow,
	type InteractiveProcess,
	type InteractiveProcessOptions,
	type InteractiveTerminal,
	type InteractiveTerminalOptions,
	type ListFilesOptions,
	type ShellExecOptions,
	type TextLineReader,
	type WatchTarget,
} from "../index.ts";
import { openLocalProcess, openLocalTerminal } from "./interactive.ts";
import {
	constantTimeTokenEqual,
	decodeBytes,
	DEFAULT_BINARY_CHUNK_BYTES,
	encodeBytes,
	type EnvRpcMessage,
	type EnvRpcRequest,
	type EnvTransport,
	serializeEnvError,
} from "./protocol.ts";

export interface ServeEnvOptions {
	readonly authToken?: string;
	readonly authTimeoutMs?: number;
	readonly openProcess?: (
		command: string | readonly string[],
		options?: InteractiveProcessOptions,
	) => Promise<InteractiveProcess>;
	readonly openTerminal?: (options?: InteractiveTerminalOptions) => Promise<InteractiveTerminal>;
}

export interface ServedEnvHandle {
	close(): Promise<void>;
}

type TerminalHandle = {
	readonly kind: "term";
	readonly term: InteractiveTerminal;
	closing?: Promise<void>;
};

type StoredHandle =
	| { readonly kind: "text"; readonly reader: TextLineReader }
	| { readonly kind: "binary"; readonly reader: BinaryReader }
	| { readonly kind: "dir"; readonly reader: DirReader }
	| { readonly kind: "watch"; readonly watcher: FileWatcher }
	| {
			readonly kind: "upload";
			readonly targetPath: string;
			readonly stagingPath: string;
			readonly pendingChunks: Set<Promise<unknown>>;
	  }
	| { readonly kind: "proc"; readonly proc: InteractiveProcess }
	| TerminalHandle;

function closeTerminal(handle: TerminalHandle): Promise<void> {
	return (handle.closing ??= Promise.resolve()
		.then(() => handle.term.close())
		.catch((error: unknown) => {
			handle.closing = undefined;
			throw error;
		}));
}

interface CwdState {
	queue: Promise<void>;
	activeDefaultOps: number;
	pendingSwaps: number;
	drainWaiters: (() => void)[];
}

const cwdStates = new WeakMap<ExecutionEnv, CwdState>();

export function serveEnv(env: ExecutionEnv, transport: EnvTransport, options: ServeEnvOptions = {}): ServedEnvHandle {
	if (options.authToken !== undefined && options.authToken.trim().length === 0) {
		throw new RangeError("authToken must not be empty");
	}
	if (options.authTimeoutMs !== undefined && (!Number.isFinite(options.authTimeoutMs) || options.authTimeoutMs <= 0)) {
		throw new RangeError("authTimeoutMs must be a positive finite number");
	}
	const processOpener = options.openProcess ?? openLocalProcess;
	const terminalOpener = options.openTerminal ?? openLocalTerminal;
	let authenticated = options.authToken === undefined;
	let nextHandleId = 1;
	let nextUploadSeq = 1;
	const uploadNonce = globalThis.crypto.randomUUID().slice(0, 12);
	let closed = false;
	let authTimer: ReturnType<typeof setTimeout> | undefined;
	const handles = new Map<number, StoredHandle>();
	const inflight = new Map<number, AbortController>();
	const pendingUploads = new Set<Promise<unknown>>();

	if (!authenticated && options.authTimeoutMs !== undefined) {
		authTimer = setTimeout(() => {
			void teardown().finally(() => {
				void transport.close().catch(() => {});
			});
		}, options.authTimeoutMs);
		authTimer.unref?.();
	}

	const cwdState: CwdState = cwdStates.get(env) ?? {
		queue: Promise.resolve(),
		activeDefaultOps: 0,
		pendingSwaps: 0,
		drainWaiters: [],
	};
	cwdStates.set(env, cwdState);

	async function withCwd<T>(cwd: unknown, run: () => Promise<T>): Promise<T> {
		if (cwdState.pendingSwaps === 0 && (typeof cwd !== "string" || cwd === env.cwd)) {
			cwdState.activeDefaultOps++;
			try {
				return await run();
			} finally {
				cwdState.activeDefaultOps--;
				if (cwdState.activeDefaultOps === 0) {
					while (cwdState.drainWaiters.length > 0) cwdState.drainWaiters.pop()!();
				}
			}
		}
		cwdState.pendingSwaps++;
		let release!: () => void;
		const gate = new Promise<void>((r) => {
			release = r;
		});
		const prev = cwdState.queue;
		cwdState.queue = prev.then(() => gate);
		await prev;
		while (cwdState.activeDefaultOps > 0) {
			await new Promise<void>((r) => cwdState.drainWaiters.push(r));
		}
		const previous = env.cwd;
		if (typeof cwd === "string") env.cwd = cwd;
		try {
			return await run();
		} finally {
			env.cwd = previous;
			cwdState.pendingSwaps--;
			release();
		}
	}

	function safeSend(message: EnvRpcMessage): void {
		if (closed) return;
		try {
			transport.send(message);
		} catch {
			void teardown().finally(() => {
				void transport.close().catch(() => {});
			});
		}
	}

	async function disposeHandle(handle: StoredHandle): Promise<void> {
		if (handle.kind === "watch") {
			await handle.watcher.stop(BACKGROUND_CONTEXT);
		} else if (handle.kind === "upload") {
			await trackUpload(async () => {
				await Promise.allSettled(handle.pendingChunks);
				await env.remove(handle.stagingPath, { force: true }, BACKGROUND_CONTEXT);
			});
		} else if (handle.kind === "proc") {
			await handle.proc.close();
		} else if (handle.kind === "term") {
			await closeTerminal(handle);
		} else {
			await handle.reader.close(BACKGROUND_CONTEXT);
		}
	}

	async function registerHandle(handle: StoredHandle, signal: AbortSignal): Promise<number> {
		if (closed || signal.aborted) {
			await disposeHandle(handle);
			throw new FileError("aborted", closed ? "Connection closed" : "Operation aborted");
		}
		const handleId = nextHandleId++;
		handles.set(handleId, handle);
		return handleId;
	}

	async function closeHandle(id: number, filter?: "reader" | "watch" | "upload"): Promise<void> {
		const handle = handles.get(id);
		if (!handle) return;
		if (filter === "reader" && handle.kind !== "text" && handle.kind !== "binary" && handle.kind !== "dir") {
			throw new FileError("invalid", "Invalid reader handle");
		}
		if (filter === "watch" && handle.kind !== "watch") {
			throw new FileError("invalid", "Invalid watcher handle");
		}
		if (filter === "upload" && handle.kind !== "upload") {
			throw new FileError("invalid", "Invalid upload handle");
		}
		handles.delete(id);
		await disposeHandle(handle);
	}

	async function resolveOperationCwd(
		explicitCwd: string | undefined,
		requestCwd: unknown,
		ctx: ReturnType<typeof withAbortSignal>,
	): Promise<string> {
		return explicitCwd !== undefined || typeof requestCwd === "string"
			? getOrThrow(await withCwd(requestCwd, () => env.absolutePath(explicitCwd ?? ".", ctx)))
			: withCwd(undefined, async () => env.cwd);
	}

	function commitStagedFile(stagedPath: string, destinationPath: string, ctx: ReturnType<typeof withAbortSignal>) {
		return env.commitStagedFile
			? env.commitStagedFile(stagedPath, destinationPath, ctx)
			: env.renameFile(stagedPath, destinationPath, ctx);
	}

	async function trackUpload<T>(operation: () => Promise<T>, pending = pendingUploads): Promise<T> {
		const task = Promise.resolve().then(operation);
		pending.add(task);
		try {
			return await task;
		} finally {
			pending.delete(task);
		}
	}

	async function dispatch(req: EnvRpcRequest, signal: AbortSignal): Promise<unknown> {
		const ctx = withAbortSignal(signal, BACKGROUND_CONTEXT);
		const p = (req.params ?? {}) as Record<string, unknown>;
		switch (req.method) {
			case "fs.absolutePath":
				return getOrThrow(await withCwd(p.cwd, () => env.absolutePath(p.path as string, ctx)));
			case "fs.joinPath":
				return getOrThrow(await env.joinPath(p.parts as string[], ctx));
			case "fs.readTextFile":
				return getOrThrow(await withCwd(p.cwd, () => env.readTextFile(p.path as string, ctx)));
			case "fs.readBinaryFile":
				return encodeBytes(getOrThrow(await withCwd(p.cwd, () => env.readBinaryFile(p.path as string, ctx))));
			case "fs.readBinaryChunked": {
				const channel = p.channel as string;
				const chunkBytes = p.chunkBytes === undefined ? DEFAULT_BINARY_CHUNK_BYTES : (p.chunkBytes as number);
				if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
					throw new FileError("invalid", "chunkBytes must be a positive integer", p.path as string);
				}
				const reader = getOrThrow(await withCwd(p.cwd, () => env.openBinaryReader(p.path as string, undefined, ctx)));
				let offset = 0;
				try {
					while (true) {
						const chunk = getOrThrow(await reader.read(offset, chunkBytes, ctx));
						if (chunk.byteLength === 0) break;
						safeSend({ kind: "evt", channel, data: encodeBytes(chunk) });
						offset += chunk.byteLength;
					}
				} finally {
					await reader.close(BACKGROUND_CONTEXT);
				}
				return { totalBytes: offset };
			}
			case "fs.writeBinaryBegin": {
				const targetPath = getOrThrow(await withCwd(p.cwd, () => env.absolutePath(p.path as string, ctx)));
				const stagingName = `.evu-upload-${uploadNonce}-${nextUploadSeq++}.tmp`;
				const stagingPath = getOrThrow(await env.joinPath([targetPath, "..", stagingName], ctx));
				const transferId = await trackUpload(async () => {
					if (signal.aborted) throw new FileError("aborted", "Operation aborted", targetPath);
					try {
						getOrThrow(await env.writeFile(stagingPath, new Uint8Array(0), ctx));
					} catch (error) {
						await env.remove(stagingPath, { force: true }, BACKGROUND_CONTEXT).catch(() => {});
						throw error;
					}
					return registerHandle({ kind: "upload", targetPath, stagingPath, pendingChunks: new Set() }, signal);
				});
				return { transferId };
			}
			case "fs.writeBinaryChunk": {
				const h = handles.get(p.transferId as number);
				if (!h || h.kind !== "upload") throw new FileError("invalid", "Invalid upload handle");
				return trackUpload(async () => {
					getOrThrow(await env.appendFile(h.stagingPath, decodeBytes(p.bytes as string), ctx));
					return null;
				}, h.pendingChunks);
			}
			case "fs.writeBinaryCommit": {
				const transferId = p.transferId as number;
				const h = handles.get(transferId);
				if (!h || h.kind !== "upload") throw new FileError("invalid", "Invalid upload handle");
				handles.delete(transferId);
				return trackUpload(async () => {
					try {
						await Promise.allSettled(h.pendingChunks);
						getOrThrow(await env.flushFile(h.stagingPath, ctx));
						getOrThrow(await commitStagedFile(h.stagingPath, h.targetPath, ctx));
					} catch (error) {
						await env.remove(h.stagingPath, { force: true }, BACKGROUND_CONTEXT);
						throw error;
					}
					return null;
				});
			}
			case "fs.writeBinaryAbort": {
				await closeHandle(p.transferId as number, "upload");
				return null;
			}
			case "fs.openTextLineReader": {
				const reader = getOrThrow(await withCwd(p.cwd, () => env.openTextLineReader(p.path as string, ctx)));
				return { handleId: await registerHandle({ kind: "text", reader }, signal) };
			}
			case "reader.textLine": {
				const h = handles.get(p.handleId as number);
				if (!h || h.kind !== "text") throw new FileError("invalid", "Invalid text reader handle");
				return getOrThrow(await h.reader.readLine(ctx));
			}
			case "fs.readTextLines":
				return getOrThrow(
					await withCwd(p.cwd, () =>
						env.readTextLines(p.path as string, p.options as { maxLines?: number } | undefined, ctx),
					),
				);
			case "fs.openBinaryReader": {
				const reader = getOrThrow(
					await withCwd(p.cwd, () =>
						env.openBinaryReader(p.path as string, p.options as { noFollow?: boolean } | undefined, ctx),
					),
				);
				return { handleId: await registerHandle({ kind: "binary", reader }, signal) };
			}
			case "reader.binaryInfo": {
				const h = handles.get(p.handleId as number);
				if (!h || h.kind !== "binary") throw new FileError("invalid", "Invalid binary reader handle");
				return getOrThrow(await h.reader.info(ctx));
			}
			case "reader.binaryRead": {
				const h = handles.get(p.handleId as number);
				if (!h || h.kind !== "binary") throw new FileError("invalid", "Invalid binary reader handle");
				return encodeBytes(getOrThrow(await h.reader.read(p.offset as number, p.length as number, ctx)));
			}
			case "reader.binaryScanLines": {
				const h = handles.get(p.handleId as number);
				if (!h || h.kind !== "binary") throw new FileError("invalid", "Invalid binary reader handle");
				return getOrThrow(await h.reader.scanLines(p.options as { startLine: number; endLine?: number }, ctx));
			}
			case "fs.writeFile": {
				const content = typeof p.text === "string" ? p.text : decodeBytes(p.bytes as string);
				getOrThrow(await withCwd(p.cwd, () => env.writeFile(p.path as string, content, ctx)));
				return null;
			}
			case "fs.appendFile": {
				const content = typeof p.text === "string" ? p.text : decodeBytes(p.bytes as string);
				getOrThrow(await withCwd(p.cwd, () => env.appendFile(p.path as string, content, ctx)));
				return null;
			}
			case "fs.truncateFile":
				getOrThrow(await withCwd(p.cwd, () => env.truncateFile(p.path as string, p.size as number, ctx)));
				return null;
			case "fs.flushFile":
				getOrThrow(await withCwd(p.cwd, () => env.flushFile(p.path as string, ctx)));
				return null;
			case "fs.renameFile":
				getOrThrow(
					await withCwd(p.cwd, () => env.renameFile(p.sourcePath as string, p.destinationPath as string, ctx)),
				);
				return null;
			case "fs.commitStagedFile":
				getOrThrow(
					await withCwd(p.cwd, () => commitStagedFile(p.stagedPath as string, p.destinationPath as string, ctx)),
				);
				return null;
			case "fs.fileInfo":
				return getOrThrow(await withCwd(p.cwd, () => env.fileInfo(p.path as string, ctx)));
			case "fs.listDir":
				return getOrThrow(await withCwd(p.cwd, () => env.listDir(p.path as string, ctx)));
			case "fs.listFiles": {
				if (!env.listFiles) throw new FileError("not_supported", "listFiles is not supported");
				return getOrThrow(
					await withCwd(p.cwd, () => env.listFiles!(p.path as string, p.options as ListFilesOptions | undefined, ctx)),
				);
			}
			case "fs.openDirReader": {
				const reader = getOrThrow(await withCwd(p.cwd, () => env.openDirReader(p.path as string, ctx)));
				return { handleId: await registerHandle({ kind: "dir", reader }, signal) };
			}
			case "reader.dirNext": {
				const h = handles.get(p.handleId as number);
				if (!h || h.kind !== "dir") throw new FileError("invalid", "Invalid directory reader handle");
				return getOrThrow(await h.reader.next(p.maxEntries as number, ctx));
			}
			case "reader.close": {
				await closeHandle(p.handleId as number, "reader");
				return null;
			}
			case "fs.watch": {
				const channel = p.channel as string;
				const watcher = getOrThrow(
					await withCwd(p.cwd, () =>
						env.watch(
							p.targets as readonly WatchTarget[],
							(change) => {
								const data =
									change.kind === "failed" ? { kind: "failed", error: serializeEnvError(change.error) } : change;
								safeSend({ kind: "evt", channel, data });
							},
							ctx,
						),
					),
				);
				return { handleId: await registerHandle({ kind: "watch", watcher }, signal), mode: watcher.mode };
			}
			case "watch.stop": {
				await closeHandle(p.handleId as number, "watch");
				return null;
			}
			case "fs.canonicalPath":
				return getOrThrow(
					await withCwd(p.cwd, () =>
						env.canonicalPath(p.path as string, ctx, p.options as { allowMissing?: boolean } | undefined),
					),
				);
			case "fs.exists":
				return getOrThrow(await withCwd(p.cwd, () => env.exists(p.path as string, ctx)));
			case "fs.createDir":
				getOrThrow(
					await withCwd(p.cwd, () =>
						env.createDir(p.path as string, p.options as { recursive?: boolean } | undefined, ctx),
					),
				);
				return null;
			case "fs.remove":
				getOrThrow(
					await withCwd(p.cwd, () =>
						env.remove(p.path as string, p.options as { recursive?: boolean; force?: boolean } | undefined, ctx),
					),
				);
				return null;
			case "fs.createTempDir":
				return getOrThrow(await env.createTempDir(p.prefix as string | undefined, ctx));
			case "fs.createTempFile":
				return getOrThrow(await env.createTempFile(p.options as { prefix?: string; suffix?: string } | undefined, ctx));
			case "shell.exec": {
				const rawOpts = (p.options ?? {}) as Partial<ShellExecOptions>;
				const outputChannel = p.outputChannel as string | undefined;
				const resolvedCwd = await resolveOperationCwd(rawOpts.cwd, p.cwd, ctx);
				const emitOutput: NonNullable<ShellExecOptions["onOutput"]> | undefined = outputChannel
					? (text, _ctx, info) => {
							safeSend({ kind: "evt", channel: outputChannel, data: { text, info } });
						}
					: undefined;
				const windowed =
					emitOutput !== undefined && rawOpts.window !== undefined
						? createWindowedOutputHandler(rawOpts.window, emitOutput)
						: undefined;
				const execOpts: ShellExecOptions = {
					cwd: resolvedCwd,
					...(rawOpts.env === undefined ? {} : { env: rawOpts.env }),
					...(rawOpts.inheritEnv === undefined ? {} : { inheritEnv: rawOpts.inheritEnv }),
					...(rawOpts.timeout === undefined ? {} : { timeout: rawOpts.timeout }),
					...(rawOpts.spill === undefined ? {} : { spill: rawOpts.spill }),
					...(windowed !== undefined
						? { onOutput: windowed.onOutput }
						: emitOutput !== undefined
							? { onOutput: emitOutput }
							: {}),
				};
				try {
					const res = await env.exec(p.command as string | readonly string[], execOpts, ctx);
					windowed?.flush(ctx);
					return getOrThrow(res);
				} finally {
					windowed?.dispose();
				}
			}
			case "proc.open": {
				const rawOpts = (p.options ?? {}) as Partial<InteractiveProcessOptions>;
				const channel = p.channel as string;
				const resolvedCwd = await resolveOperationCwd(rawOpts.cwd, p.cwd, ctx);
				const proc = await processOpener(p.command as string | readonly string[], {
					cwd: resolvedCwd,
					...(rawOpts.env === undefined ? {} : { env: rawOpts.env }),
					...(rawOpts.inheritEnv === undefined ? {} : { inheritEnv: rawOpts.inheritEnv }),
					onStdout: (chunk) => {
						safeSend({ kind: "evt", channel, data: { kind: "stdout", bytes: encodeBytes(chunk) } });
					},
					onStderr: (chunk) => {
						safeSend({ kind: "evt", channel, data: { kind: "stderr", bytes: encodeBytes(chunk) } });
					},
				});
				const handleId = await registerHandle({ kind: "proc", proc }, signal);
				void proc.exited.then((exit) => {
					handles.delete(handleId);
					safeSend({ kind: "evt", channel, data: { kind: "exit", ...exit } });
				});
				return { handleId, ...(proc.pid !== undefined ? { pid: proc.pid } : {}) };
			}
			case "proc.write": {
				const h = handles.get(p.handleId as number);
				if (!h || h.kind !== "proc") throw new ExecutionError("unknown", "Invalid process handle");
				await h.proc.write(decodeBytes(p.bytes as string));
				return null;
			}
			case "proc.closeStdin": {
				const h = handles.get(p.handleId as number);
				if (!h || h.kind !== "proc") throw new ExecutionError("unknown", "Invalid process handle");
				await h.proc.closeStdin();
				return null;
			}
			case "proc.close": {
				const id = p.handleId as number;
				const h = handles.get(id);
				if (!h) return null;
				if (h.kind !== "proc") throw new ExecutionError("unknown", "Invalid process handle");
				await h.proc.close(p.signal as string | undefined);
				handles.delete(id);
				return null;
			}
			case "term.open": {
				const rawOpts = (p.options ?? {}) as Partial<InteractiveTerminalOptions>;
				const channel = p.channel as string;
				const resolvedCwd = await resolveOperationCwd(rawOpts.cwd, p.cwd, ctx);
				const term = await terminalOpener({
					...(rawOpts.cols === undefined ? {} : { cols: rawOpts.cols }),
					...(rawOpts.rows === undefined ? {} : { rows: rawOpts.rows }),
					cwd: resolvedCwd,
					...(rawOpts.env === undefined ? {} : { env: rawOpts.env }),
					...(rawOpts.inheritEnv === undefined ? {} : { inheritEnv: rawOpts.inheritEnv }),
					...(rawOpts.command === undefined ? {} : { command: rawOpts.command }),
					onData: (text) => {
						safeSend({ kind: "evt", channel, data: { kind: "data", text } });
					},
				});
				const handleId = await registerHandle({ kind: "term", term }, signal);
				void term.exited.then((exit) => {
					handles.delete(handleId);
					safeSend({ kind: "evt", channel, data: { kind: "exit", ...exit } });
				});
				return {
					handleId,
					...(term.pid !== undefined ? { pid: term.pid } : {}),
					mode: term.mode,
					cols: term.cols,
					rows: term.rows,
				};
			}
			case "term.write": {
				const h = handles.get(p.handleId as number);
				if (!h || h.kind !== "term") throw new ExecutionError("unknown", "Invalid terminal handle");
				await h.term.write(p.data as string);
				return null;
			}
			case "term.resize": {
				const h = handles.get(p.handleId as number);
				if (!h || h.kind !== "term") throw new ExecutionError("unknown", "Invalid terminal handle");
				await h.term.resize(p.cols as number, p.rows as number);
				return null;
			}
			case "term.foreground": {
				const h = handles.get(p.handleId as number);
				if (!h || h.kind !== "term") throw new ExecutionError("unknown", "Invalid terminal handle");
				return (await h.term.foreground()) ?? null;
			}
			case "term.close": {
				const id = p.handleId as number;
				const h = handles.get(id);
				if (!h) return null;
				if (h.kind !== "term") throw new ExecutionError("unknown", "Invalid terminal handle");
				await closeTerminal(h);
				handles.delete(id);
				return null;
			}
			case "env.cleanup":
				await env.cleanup(ctx);
				return null;
			default:
				throw new FileError("not_supported", `Unknown method: ${req.method}`);
		}
	}

	const unsubMsg = transport.onMessage((msg) => {
		if (msg.kind === "auth") {
			if (options.authToken !== undefined) {
				if (typeof msg.token === "string" && constantTimeTokenEqual(msg.token, options.authToken)) {
					authenticated = true;
					clearTimeout(authTimer);
					authTimer = undefined;
				} else {
					void Promise.allSettled([transport.close()]);
				}
			}
			return;
		}
		if (msg.kind === "cancel") {
			inflight.get(msg.id)?.abort();
			return;
		}
		if (msg.kind !== "req") return;
		if (!authenticated) {
			safeSend({
				kind: "res",
				id: msg.id,
				ok: false,
				error: { type: "FileError", code: "permission_denied", message: "Authentication required" },
			});
			return;
		}
		if (inflight.has(msg.id)) {
			safeSend({
				kind: "res",
				id: msg.id,
				ok: false,
				error: { type: "FileError", code: "invalid", message: `Duplicate in-flight request id: ${msg.id}` },
			});
			return;
		}
		const controller = new AbortController();
		inflight.set(msg.id, controller);
		void dispatch(msg, controller.signal)
			.then((result) => {
				inflight.delete(msg.id);
				safeSend({ kind: "res", id: msg.id, ok: true, result });
			})
			.catch((error) => {
				inflight.delete(msg.id);
				safeSend({ kind: "res", id: msg.id, ok: false, error: serializeEnvError(error) });
			});
	});

	let teardownPromise: Promise<void> | undefined;

	function teardown(): Promise<void> {
		if (teardownPromise) return teardownPromise;
		closed = true;
		teardownPromise = (async () => {
			clearTimeout(authTimer);
			authTimer = undefined;
			unsubMsg();
			unsubClose();
			for (const controller of inflight.values()) controller.abort();
			inflight.clear();
			await Promise.allSettled([...pendingUploads, ...Array.from(handles.keys(), (id) => closeHandle(id))]);
			try {
				await env.cleanup(BACKGROUND_CONTEXT);
			} catch {}
		})();
		return teardownPromise;
	}

	const unsubClose = transport.onClose(() => {
		void teardown();
	});

	return {
		async close() {
			try {
				await teardown();
			} finally {
				await transport.close();
			}
		},
	};
}
