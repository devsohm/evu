import { awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@evu/core/context";
import {
	type BinaryReader,
	type DirReader,
	err,
	type ExecutionEnv,
	ExecutionError,
	type FileChange,
	FileError,
	type FileInfo,
	type FileListing,
	type FileWatcher,
	type InteractiveExit,
	type InteractiveProcess,
	type InteractiveProcessOptions,
	type InteractiveTerminal,
	type InteractiveTerminalForeground,
	type InteractiveTerminalOptions,
	type LineScan,
	type ListFilesOptions,
	ok,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	type ShellOutputInfo,
	type TextLine,
	type TextLineReader,
	toError,
	type WatchTarget,
} from "../index.ts";
import {
	decodeBytes,
	DEFAULT_BINARY_CHUNK_BYTES,
	deserializeExecutionError,
	deserializeFileError,
	encodeBytes,
	type EnvRpcMessage,
	type EnvTransport,
	parseRpcLine,
	serializeEnvError,
	type SerializedEnvError,
} from "./protocol.ts";

export type {
	InteractiveExit,
	InteractiveProcess,
	InteractiveProcessOptions,
	InteractiveTerminal,
	InteractiveTerminalForeground,
	InteractiveTerminalOptions,
} from "../index.ts";
export {
	createMemoryTransportPair,
	DEFAULT_BINARY_CHUNK_BYTES,
	type EnvRpcMessage,
	type EnvTransport,
} from "./protocol.ts";

const textEncoder = new TextEncoder();
const abortedRequest: SerializedEnvError = { type: "Error", code: "aborted", message: "aborted" };

export interface RemoteEnvOptions {
	readonly id?: string;
	readonly cwd: string;
	readonly authToken?: string;
	readonly reconnect?: () => Promise<EnvTransport> | EnvTransport;
	readonly maxReconnectAttempts?: number;
	readonly reconnectDelayMs?: number;
	readonly chunkBytes?: number;
}

export interface RemoteExecutionEnv extends ExecutionEnv {
	openProcess(
		command: string | readonly string[],
		options?: InteractiveProcessOptions,
		context?: Context,
	): Promise<Result<InteractiveProcess, ExecutionError>>;
	openTerminal(
		options?: InteractiveTerminalOptions,
		context?: Context,
	): Promise<Result<InteractiveTerminal, ExecutionError>>;
	close(): Promise<void>;
}

type AbortedHandleKind = "reader" | "watch" | "upload" | "proc" | "term";

interface PendingCall {
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: SerializedEnvError) => void;
	readonly cleanupAbort?: () => void;
}

interface ActiveWatch {
	readonly channel: string;
	readonly targets: readonly WatchTarget[];
	readonly cwd: string;
	readonly onChange: (change: FileChange) => void;
	handleId: number | undefined;
	epoch: number;
	mode: "native" | "polling";
	stopped: boolean;
}

const ABORT_CLEANUP_METHOD: Record<AbortedHandleKind, { readonly method: string; readonly key: string }> = {
	reader: { method: "reader.close", key: "handleId" },
	watch: { method: "watch.stop", key: "handleId" },
	upload: { method: "fs.writeBinaryAbort", key: "transferId" },
	proc: { method: "proc.close", key: "handleId" },
	term: { method: "term.close", key: "handleId" },
};

function ignoreRejection(): void {}

export function createRemoteEnv(transport: EnvTransport, options: RemoteEnvOptions): RemoteExecutionEnv {
	const chunkBytes = options.chunkBytes ?? DEFAULT_BINARY_CHUNK_BYTES;
	if (!Number.isSafeInteger(chunkBytes) || chunkBytes <= 0) {
		throw new RangeError("chunkBytes must be a positive integer");
	}
	const maxReconnectAttempts = options.maxReconnectAttempts ?? 5;
	if (!Number.isSafeInteger(maxReconnectAttempts) || maxReconnectAttempts < 0) {
		throw new RangeError("maxReconnectAttempts must be a non-negative integer");
	}
	const reconnectDelayMs = options.reconnectDelayMs ?? 50;
	if (!Number.isFinite(reconnectDelayMs) || reconnectDelayMs < 0) {
		throw new RangeError("reconnectDelayMs must be a non-negative finite number");
	}

	let activeTransport = transport;
	let unsubMsg!: () => void;
	let unsubClose!: () => void;
	let nextId = 1;
	let closed = false;
	let explicitlyClosed = false;
	let sessionEpoch = 0;
	let reconnectGen = 0;
	let reconnecting: Promise<boolean> | undefined;
	let cancelSleep: (() => void) | undefined;
	const disconnected = new AbortController();
	const pending = new Map<number, PendingCall>();
	const abortedHandles = new Map<number, AbortedHandleKind>();
	const channels = new Map<string, (data: unknown) => void>();
	const activeWatches = new Map<string, ActiveWatch>();

	function handleMessage(msg: EnvRpcMessage): void {
		if (msg.kind === "res") {
			const abortedKind = abortedHandles.get(msg.id);
			if (abortedKind !== undefined) {
				abortedHandles.delete(msg.id);
				const cleanup = ABORT_CLEANUP_METHOD[abortedKind];
				if (msg.ok && typeof msg.result === "object" && msg.result !== null && cleanup.key in msg.result) {
					const idValue = (msg.result as Record<string, unknown>)[cleanup.key];
					void sendRequest(cleanup.method, { [cleanup.key]: idValue }, BACKGROUND_CONTEXT).catch(ignoreRejection);
				}
				return;
			}
			const entry = pending.get(msg.id);
			if (!entry) return;
			pending.delete(msg.id);
			entry.cleanupAbort?.();
			if (msg.ok) entry.resolve(msg.result);
			else entry.reject(msg.error);
		} else if (msg.kind === "evt") {
			channels.get(msg.channel)?.(msg.data);
		}
	}

	function makeDisconnectError(reason?: Error): SerializedEnvError {
		return {
			type: "Error",
			code: "unknown",
			message: reason ? reason.message : "Remote environment connection closed",
		};
	}

	function settleVolatileOnDrop(error: SerializedEnvError): void {
		sessionEpoch++;
		for (const watch of activeWatches.values()) {
			watch.handleId = undefined;
		}
		for (const entry of pending.values()) {
			entry.cleanupAbort?.();
			entry.reject(error);
		}
		pending.clear();
		abortedHandles.clear();
		for (const [channel, cb] of [...channels]) {
			if (channel.startsWith("proc:") || channel.startsWith("term:")) {
				channels.delete(channel);
				try {
					cb({ kind: "exit", exitCode: null, signal: null });
				} catch {}
			}
		}
	}

	function failPending(reason?: Error): void {
		closed = true;
		disconnected.abort();
		const error = makeDisconnectError(reason);
		settleVolatileOnDrop(error);
		for (const [channel, cb] of [...channels]) {
			if (channel.startsWith("watch:")) {
				try {
					cb({ kind: "failed", error });
				} catch {}
			}
		}
		activeWatches.clear();
		channels.clear();
	}

	function sleep(ms: number): Promise<void> {
		return new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				cancelSleep = undefined;
				resolve();
			}, ms);
			cancelSleep = () => {
				clearTimeout(timer);
				cancelSleep = undefined;
				resolve();
			};
		});
	}

	async function attemptReconnect(gen: number, initialReason?: Error): Promise<boolean> {
		let lastError: Error | undefined = initialReason;
		try {
			for (let attempt = 1; attempt <= maxReconnectAttempts; attempt++) {
				const delay = reconnectDelayMs * 2 ** (attempt - 1);
				if (delay > 0) await sleep(delay);
				if (explicitlyClosed || gen !== reconnectGen) return false;
				let nextTransport: EnvTransport;
				try {
					nextTransport = await options.reconnect!();
				} catch (error) {
					lastError = new Error(serializeEnvError(error).message);
					continue;
				}
				if (explicitlyClosed || gen !== reconnectGen) {
					await nextTransport.close().catch(ignoreRejection);
					return false;
				}
				activeTransport = nextTransport;
				attachTransport(nextTransport);
				if (options.authToken !== undefined) {
					try {
						nextTransport.send({ kind: "auth", token: options.authToken });
					} catch (error) {
						if (explicitlyClosed || gen !== reconnectGen) return false;
						lastError = toError(error);
						unsubMsg();
						unsubClose();
						await nextTransport.close().catch(ignoreRejection);
						continue;
					}
				}
				for (const watch of [...activeWatches.values()]) {
					if (watch.stopped) continue;
					try {
						const opened = (await sendRequest(
							"fs.watch",
							{ targets: watch.targets, channel: watch.channel, cwd: watch.cwd },
							BACKGROUND_CONTEXT,
						)) as { readonly handleId: number; readonly mode: "native" | "polling" };
						if (watch.stopped) {
							void sendRequest("watch.stop", { handleId: opened.handleId }, BACKGROUND_CONTEXT).catch(ignoreRejection);
						} else {
							watch.handleId = opened.handleId;
							watch.epoch = sessionEpoch;
							watch.mode = opened.mode;
							watch.onChange({ kind: "overflow" });
						}
					} catch (raw) {
						if (explicitlyClosed || gen !== reconnectGen) return false;
						if (watch.stopped) continue;
						activeWatches.delete(watch.channel);
						channels.delete(watch.channel);
						watch.onChange({ kind: "failed", error: deserializeFileError(raw as SerializedEnvError) });
					}
				}
				if (explicitlyClosed || gen !== reconnectGen) return false;
				return true;
			}
			if (explicitlyClosed) return false;
			failPending(lastError);
			return false;
		} finally {
			if (gen === reconnectGen) reconnecting = undefined;
		}
	}

	function handleTransportClose(reason?: Error): void {
		unsubMsg();
		unsubClose();
		if (explicitlyClosed || !options.reconnect || maxReconnectAttempts === 0) {
			failPending(reason);
			return;
		}
		settleVolatileOnDrop(makeDisconnectError(reason));
		const gen = ++reconnectGen;
		reconnecting = attemptReconnect(gen, reason);
	}

	function attachTransport(tr: EnvTransport): void {
		unsubMsg = tr.onMessage(handleMessage);
		unsubClose = tr.onClose(handleTransportClose);
	}

	attachTransport(transport);
	if (options.authToken !== undefined) {
		transport.send({ kind: "auth", token: options.authToken });
	}

	function sendRequest(
		method: string,
		params: Record<string, unknown>,
		context: Context,
		explicitId?: number,
		handleKind?: AbortedHandleKind,
	): Promise<unknown> {
		if (closed) {
			return Promise.reject(makeDisconnectError());
		}
		if (context.abortSignal?.aborted) {
			return Promise.reject(abortedRequest);
		}
		const id = explicitId ?? nextId++;
		return new Promise<unknown>((resolve, reject) => {
			let cleanupAbort: (() => void) | undefined;
			const signal = context.abortSignal;
			if (signal) {
				const onAbort = () => {
					pending.delete(id);
					if (handleKind !== undefined) abortedHandles.set(id, handleKind);
					try {
						activeTransport.send({ kind: "cancel", id });
					} catch {}
					reject(abortedRequest);
				};
				signal.addEventListener("abort", onAbort, { once: true });
				cleanupAbort = () => signal.removeEventListener("abort", onAbort);
			}
			pending.set(id, { resolve, reject, ...(cleanupAbort ? { cleanupAbort } : {}) });
			try {
				activeTransport.send({ kind: "req", id, method, params });
			} catch (sendError) {
				pending.delete(id);
				cleanupAbort?.();
				reject({
					type: "Error",
					code: "unknown",
					message: String(sendError),
				});
			}
		});
	}

	async function callWithEpoch(
		method: string,
		params: Record<string, unknown>,
		context: Context,
		explicitId?: number,
		handleKind?: AbortedHandleKind,
		beforeSend?: () => void,
	): Promise<{ readonly value: unknown; readonly epoch: number }> {
		while (reconnecting !== undefined) {
			try {
				await awaitWithContext(reconnecting, withAbortSignal(disconnected.signal, context));
			} catch (error) {
				if (closed) throw makeDisconnectError();
				if (context.abortSignal?.aborted) throw abortedRequest;
				throw error;
			}
		}
		beforeSend?.();
		const epoch = sessionEpoch;
		const value = await sendRequest(method, params, context, explicitId, handleKind);
		return { value, epoch };
	}

	function call(
		method: string,
		params: Record<string, unknown>,
		context: Context,
		explicitId?: number,
		handleKind?: AbortedHandleKind,
	): Promise<unknown> {
		return callWithEpoch(method, params, context, explicitId, handleKind).then((r) => r.value);
	}

	async function openSessionHandle<T>(
		method: string,
		params: Record<string, unknown>,
		context: Context,
		handleKind: AbortedHandleKind,
		explicitId?: number,
		beforeSend?: () => void,
	): Promise<Result<{ readonly value: T; readonly epoch: number }, FileError>> {
		try {
			const res = await callWithEpoch(method, params, context, explicitId, handleKind, beforeSend);
			return ok({ value: res.value as T, epoch: res.epoch });
		} catch (raw) {
			return err(deserializeFileError(raw as SerializedEnvError));
		}
	}

	function callSession(
		expectedEpoch: number,
		method: string,
		params: Record<string, unknown>,
		context: Context,
	): Promise<unknown> {
		if (expectedEpoch !== sessionEpoch) {
			return Promise.reject(makeDisconnectError());
		}
		return sendRequest(method, params, context);
	}

	async function fileSessionCall<T>(
		epoch: number,
		method: string,
		params: Record<string, unknown>,
		context: Context,
	): Promise<Result<T, FileError>> {
		try {
			return ok((await callSession(epoch, method, params, context)) as T);
		} catch (raw) {
			return err(deserializeFileError(raw as SerializedEnvError));
		}
	}

	async function fileCall<T>(
		method: string,
		params: Record<string, unknown>,
		context: Context,
		explicitId?: number,
		handleKind?: AbortedHandleKind,
	): Promise<Result<T, FileError>> {
		try {
			return ok((await call(method, params, context, explicitId, handleKind)) as T);
		} catch (raw) {
			return err(deserializeFileError(raw as SerializedEnvError));
		}
	}

	async function callExec(
		epoch: number,
		method: string,
		params: Record<string, unknown>,
		context: Context,
	): Promise<unknown> {
		try {
			return await callSession(epoch, method, params, context);
		} catch (raw) {
			throw deserializeExecutionError(raw as SerializedEnvError);
		}
	}

	let currentCwd = options.cwd;

	return {
		id: options.id ?? "remote",
		get cwd() {
			return currentCwd;
		},
		set cwd(value: string) {
			currentCwd = value;
		},
		absolutePath(path, context) {
			return fileCall<string>("fs.absolutePath", { path, cwd: currentCwd }, context);
		},
		joinPath(parts, context) {
			return fileCall<string>("fs.joinPath", { parts }, context);
		},
		readTextFile(path, context) {
			return fileCall<string>("fs.readTextFile", { path, cwd: currentCwd }, context);
		},
		async readBinaryFile(path, context) {
			const callId = nextId++;
			const channel = `bin:${callId}`;
			const chunks: Uint8Array[] = [];
			channels.set(channel, (raw) => {
				chunks.push(decodeBytes(raw as string));
			});
			try {
				const res = await fileCall<{ readonly totalBytes: number }>(
					"fs.readBinaryChunked",
					{ path, cwd: currentCwd, channel, chunkBytes },
					context,
					callId,
				);
				if (!res.ok) return res;
				let receivedBytes = 0;
				for (const chunk of chunks) {
					receivedBytes += chunk.byteLength;
				}
				if (receivedBytes !== res.value.totalBytes) {
					return err(
						new FileError(
							"unknown",
							`Incomplete binary transfer for ${path}: expected ${res.value.totalBytes} bytes, received ${receivedBytes}`,
							path,
						),
					);
				}
				const out = new Uint8Array(res.value.totalBytes);
				let offset = 0;
				for (const chunk of chunks) {
					out.set(chunk, offset);
					offset += chunk.byteLength;
				}
				return ok(out);
			} finally {
				channels.delete(channel);
			}
		},
		async openTextLineReader(path, context) {
			const opened = await openSessionHandle<{ readonly handleId: number }>(
				"fs.openTextLineReader",
				{ path, cwd: currentCwd },
				context,
				"reader",
			);
			if (!opened.ok) return opened;
			const { handleId } = opened.value.value;
			const { epoch } = opened.value;
			const reader: TextLineReader = {
				readLine(ctx) {
					return fileSessionCall<TextLine | undefined>(epoch, "reader.textLine", { handleId }, ctx);
				},
				async close() {
					await fileSessionCall<void>(epoch, "reader.close", { handleId }, BACKGROUND_CONTEXT);
				},
			};
			return ok(reader);
		},
		readTextLines(path, opts, context) {
			return fileCall<string[]>("fs.readTextLines", { path, options: opts, cwd: currentCwd }, context);
		},
		async openBinaryReader(path, opts, context) {
			const opened = await openSessionHandle<{ readonly handleId: number }>(
				"fs.openBinaryReader",
				{ path, options: opts, cwd: currentCwd },
				context,
				"reader",
			);
			if (!opened.ok) return opened;
			const { handleId } = opened.value.value;
			const { epoch } = opened.value;
			const reader: BinaryReader = {
				info(ctx) {
					return fileSessionCall<FileInfo>(epoch, "reader.binaryInfo", { handleId }, ctx);
				},
				async read(offset, length, ctx) {
					const res = await fileSessionCall<string>(epoch, "reader.binaryRead", { handleId, offset, length }, ctx);
					return res.ok ? ok(decodeBytes(res.value)) : res;
				},
				scanLines(scanOpts, ctx) {
					const options = { ...scanOpts, endLine: scanOpts.endLine === Infinity ? undefined : scanOpts.endLine };
					return fileSessionCall<LineScan>(epoch, "reader.binaryScanLines", { handleId, options }, ctx);
				},
				async close() {
					await fileSessionCall<void>(epoch, "reader.close", { handleId }, BACKGROUND_CONTEXT);
				},
			};
			return ok(reader);
		},
		async writeFile(path, content, context) {
			if (content instanceof Uint8Array && content.byteLength > chunkBytes) {
				const began = await openSessionHandle<{ readonly transferId: number }>(
					"fs.writeBinaryBegin",
					{ path, cwd: currentCwd },
					context,
					"upload",
				);
				if (!began.ok) return began;
				const { transferId } = began.value.value;
				const { epoch } = began.value;
				for (let offset = 0; offset < content.byteLength; offset += chunkBytes) {
					const slice = content.subarray(offset, offset + chunkBytes);
					const chunkRes = await fileSessionCall<void>(
						epoch,
						"fs.writeBinaryChunk",
						{ transferId, bytes: encodeBytes(slice) },
						context,
					);
					if (!chunkRes.ok) {
						void callSession(epoch, "fs.writeBinaryAbort", { transferId }, BACKGROUND_CONTEXT).catch(ignoreRejection);
						return chunkRes;
					}
				}
				const committed = await fileSessionCall<void>(epoch, "fs.writeBinaryCommit", { transferId }, context);
				if (!committed.ok) {
					void callSession(epoch, "fs.writeBinaryAbort", { transferId }, BACKGROUND_CONTEXT).catch(ignoreRejection);
					return committed;
				}
				return ok(undefined);
			}
			const encoded = typeof content === "string" ? { text: content } : { bytes: encodeBytes(content) };
			return fileCall<void>("fs.writeFile", { path, ...encoded, cwd: currentCwd }, context);
		},
		async appendFile(path, content, context) {
			const cwd = currentCwd;
			if (content instanceof Uint8Array && content.byteLength > chunkBytes) {
				for (let offset = 0; offset < content.byteLength; offset += chunkBytes) {
					const slice = content.subarray(offset, offset + chunkBytes);
					const res = await fileCall<void>("fs.appendFile", { path, bytes: encodeBytes(slice), cwd }, context);
					if (!res.ok) return res;
				}
				return ok(undefined);
			}
			const encoded = typeof content === "string" ? { text: content } : { bytes: encodeBytes(content) };
			return fileCall<void>("fs.appendFile", { path, ...encoded, cwd }, context);
		},
		truncateFile(path, size, context) {
			return fileCall<void>("fs.truncateFile", { path, size, cwd: currentCwd }, context);
		},
		flushFile(path, context) {
			return fileCall<void>("fs.flushFile", { path, cwd: currentCwd }, context);
		},
		renameFile(sourcePath, destinationPath, context) {
			return fileCall<void>("fs.renameFile", { sourcePath, destinationPath, cwd: currentCwd }, context);
		},
		commitStagedFile(stagedPath, destinationPath, context) {
			return fileCall<void>("fs.commitStagedFile", { stagedPath, destinationPath, cwd: currentCwd }, context);
		},
		fileInfo(path, context) {
			return fileCall<FileInfo>("fs.fileInfo", { path, cwd: currentCwd }, context);
		},
		listDir(path, context) {
			return fileCall<FileInfo[]>("fs.listDir", { path, cwd: currentCwd }, context);
		},
		listFiles(path, opts: ListFilesOptions | undefined, context) {
			return fileCall<FileListing>("fs.listFiles", { path, options: opts, cwd: currentCwd }, context);
		},
		async openDirReader(path, context) {
			const opened = await openSessionHandle<{ readonly handleId: number }>(
				"fs.openDirReader",
				{ path, cwd: currentCwd },
				context,
				"reader",
			);
			if (!opened.ok) return opened;
			const { handleId } = opened.value.value;
			const { epoch } = opened.value;
			const reader: DirReader = {
				next(maxEntries, ctx) {
					return fileSessionCall<{ entries: FileInfo[]; done: boolean }>(
						epoch,
						"reader.dirNext",
						{ handleId, maxEntries },
						ctx,
					);
				},
				async close() {
					await fileSessionCall<void>(epoch, "reader.close", { handleId }, BACKGROUND_CONTEXT);
				},
			};
			return ok(reader);
		},
		async watch(targets: readonly WatchTarget[], onChange: (change: FileChange) => void, context: Context) {
			const watchTargets = targets.map((target) => ({
				...target,
				...(target.exclude === undefined
					? {}
					: { exclude: { ...target.exclude, names: [...(target.exclude.names ?? [])] } }),
			}));
			const emitChange = (change: FileChange) => {
				try {
					onChange(change);
				} catch {}
			};
			const callId = nextId++;
			const watchChannel = `watch:${callId}`;
			const watchCwd = currentCwd;
			channels.set(watchChannel, (raw) => {
				const ev = raw as
					| { kind: "paths"; paths: string[] }
					| { kind: "overflow" }
					| { kind: "failed"; error: SerializedEnvError };
				if (ev.kind === "failed") {
					emitChange({ kind: "failed", error: deserializeFileError(ev.error) });
				} else {
					emitChange(ev);
				}
			});
			const state: ActiveWatch = {
				channel: watchChannel,
				targets: watchTargets,
				cwd: watchCwd,
				onChange: emitChange,
				handleId: undefined,
				epoch: sessionEpoch,
				mode: "native",
				stopped: false,
			};
			const stop = async () => {
				state.stopped = true;
				activeWatches.delete(watchChannel);
				channels.delete(watchChannel);
				const id = state.handleId;
				state.handleId = undefined;
				if (id !== undefined) {
					await fileSessionCall<void>(state.epoch, "watch.stop", { handleId: id }, BACKGROUND_CONTEXT);
				}
			};
			const opened = await openSessionHandle<{ readonly handleId: number; readonly mode: "native" | "polling" }>(
				"fs.watch",
				{ targets: watchTargets, channel: watchChannel, cwd: watchCwd },
				context,
				"watch",
				callId,
				() => {
					state.epoch = sessionEpoch;
					activeWatches.set(watchChannel, state);
				},
			);
			if (!opened.ok) {
				await stop();
				return opened;
			}
			if (state.epoch === opened.value.epoch) {
				state.handleId = opened.value.value.handleId;
				state.mode = opened.value.value.mode;
			}
			const watcher: FileWatcher = {
				get mode() {
					return state.mode;
				},
				stop,
			};
			return ok(watcher);
		},
		canonicalPath(path, context, opts) {
			return fileCall<string>(
				"fs.canonicalPath",
				{ path, cwd: currentCwd, ...(opts === undefined ? {} : { options: opts }) },
				context,
			);
		},
		exists(path, context) {
			return fileCall<boolean>("fs.exists", { path, cwd: currentCwd }, context);
		},
		createDir(path, opts, context) {
			return fileCall<void>("fs.createDir", { path, options: opts, cwd: currentCwd }, context);
		},
		remove(path, opts, context) {
			return fileCall<void>("fs.remove", { path, options: opts, cwd: currentCwd }, context);
		},
		createTempDir(prefix, context) {
			return fileCall<string>("fs.createTempDir", { prefix }, context);
		},
		createTempFile(opts, context) {
			return fileCall<string>("fs.createTempFile", { options: opts }, context);
		},
		async exec(
			command,
			opts: ShellExecOptions | undefined,
			context: Context,
		): Promise<Result<ShellExecResult, ExecutionError>> {
			const callId = nextId++;
			const outputChannel = opts?.onOutput ? `exec:${callId}` : undefined;
			let callbackError: ExecutionError | undefined;
			if (outputChannel && opts?.onOutput) {
				const cb = opts.onOutput;
				channels.set(outputChannel, (raw) => {
					if (callbackError) return;
					const payload = raw as { readonly text: string; readonly info: ShellOutputInfo };
					try {
						cb(payload.text, context, payload.info);
					} catch (error) {
						const { message } = serializeEnvError(error);
						let cause: Error | undefined;
						try {
							if (error instanceof Error) cause = error;
						} catch {}
						callbackError = new ExecutionError("callback_error", message, cause ?? new Error(message));
						try {
							activeTransport.send({ kind: "cancel", id: callId });
						} catch {}
					}
				});
			}
			try {
				const res = (await call(
					"shell.exec",
					{
						command,
						cwd: currentCwd,
						options: {
							cwd: opts?.cwd,
							...(opts?.env === undefined ? {} : { env: opts.env }),
							...(opts?.inheritEnv === undefined ? {} : { inheritEnv: opts.inheritEnv }),
							...(opts?.timeout === undefined ? {} : { timeout: opts.timeout }),
							...(opts?.spill === undefined ? {} : { spill: opts.spill }),
							...(opts?.window === undefined ? {} : { window: opts.window }),
						},
						...(outputChannel ? { outputChannel } : {}),
					},
					context,
					callId,
				)) as ShellExecResult;
				if (callbackError) {
					return err(callbackError);
				}
				return ok(res);
			} catch (raw) {
				if (callbackError) {
					return err(callbackError);
				}
				return err(deserializeExecutionError(raw as SerializedEnvError));
			} finally {
				if (outputChannel) channels.delete(outputChannel);
			}
		},
		async openProcess(
			command,
			opts: InteractiveProcessOptions = {},
			context: Context = BACKGROUND_CONTEXT,
		): Promise<Result<InteractiveProcess, ExecutionError>> {
			const callId = nextId++;
			const channel = `proc:${callId}`;
			let exitedFlag = false;
			let resolveExited!: (exit: InteractiveExit) => void;
			const exited = new Promise<InteractiveExit>((resolve) => {
				resolveExited = resolve;
			});
			try {
				const openedRes = await callWithEpoch(
					"proc.open",
					{
						command,
						cwd: currentCwd,
						channel,
						options: {
							cwd: opts.cwd,
							...(opts.env === undefined ? {} : { env: opts.env }),
							...(opts.inheritEnv === undefined ? {} : { inheritEnv: opts.inheritEnv }),
						},
					},
					context,
					callId,
					"proc",
					() => {
						channels.set(channel, (raw) => {
							const ev = raw as
								| { readonly kind: "stdout"; readonly bytes: string }
								| { readonly kind: "stderr"; readonly bytes: string }
								| { readonly kind: "exit"; readonly exitCode: number | null; readonly signal: string | null };
							if (ev.kind === "stdout") {
								opts.onStdout?.(decodeBytes(ev.bytes));
							} else if (ev.kind === "stderr") {
								opts.onStderr?.(decodeBytes(ev.bytes));
							} else {
								exitedFlag = true;
								channels.delete(channel);
								resolveExited({ exitCode: ev.exitCode, signal: ev.signal });
							}
						});
					},
				);
				const { handleId, pid } = openedRes.value as { readonly handleId: number; readonly pid?: number };
				const { epoch } = openedRes;
				const proc: InteractiveProcess = {
					...(pid !== undefined ? { pid } : {}),
					async write(data) {
						const bytes = typeof data === "string" ? textEncoder.encode(data) : data;
						for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
							if (exitedFlag) return;
							const slice = bytes.subarray(offset, offset + chunkBytes);
							await callExec(epoch, "proc.write", { handleId, bytes: encodeBytes(slice) }, BACKGROUND_CONTEXT);
						}
					},
					async closeStdin() {
						if (exitedFlag) return;
						await callExec(epoch, "proc.closeStdin", { handleId }, BACKGROUND_CONTEXT);
					},
					async close(signal) {
						if (!exitedFlag) {
							await callExec(
								epoch,
								"proc.close",
								{ handleId, ...(signal !== undefined ? { signal } : {}) },
								BACKGROUND_CONTEXT,
							);
						}
						await exited;
					},
					exited,
				};
				return ok(proc);
			} catch (raw) {
				channels.delete(channel);
				return err(deserializeExecutionError(raw as SerializedEnvError));
			}
		},
		async openTerminal(
			opts: InteractiveTerminalOptions = {},
			context: Context = BACKGROUND_CONTEXT,
		): Promise<Result<InteractiveTerminal, ExecutionError>> {
			const callId = nextId++;
			const channel = `term:${callId}`;
			let exitedFlag = false;
			let resolveExited!: (exit: InteractiveExit) => void;
			const exited = new Promise<InteractiveExit>((resolve) => {
				resolveExited = resolve;
			});
			try {
				const openedRes = await callWithEpoch(
					"term.open",
					{
						cwd: currentCwd,
						channel,
						options: {
							...(opts.cols === undefined ? {} : { cols: opts.cols }),
							...(opts.rows === undefined ? {} : { rows: opts.rows }),
							cwd: opts.cwd,
							...(opts.env === undefined ? {} : { env: opts.env }),
							...(opts.inheritEnv === undefined ? {} : { inheritEnv: opts.inheritEnv }),
							...(opts.command === undefined ? {} : { command: opts.command }),
						},
					},
					context,
					callId,
					"term",
					() => {
						channels.set(channel, (raw) => {
							const ev = raw as
								| { readonly kind: "data"; readonly text: string }
								| { readonly kind: "exit"; readonly exitCode: number | null; readonly signal: string | null };
							if (ev.kind === "data") {
								opts.onData?.(ev.text);
							} else {
								exitedFlag = true;
								channels.delete(channel);
								resolveExited({ exitCode: ev.exitCode, signal: ev.signal });
							}
						});
					},
				);
				const opened = openedRes.value as {
					readonly handleId: number;
					readonly pid?: number;
					readonly mode?: "pty" | "piped";
					readonly cols: number;
					readonly rows: number;
				};
				const { epoch } = openedRes;
				const { handleId, pid, mode } = opened;
				let cols = opened.cols;
				let rows = opened.rows;
				const term: InteractiveTerminal = {
					...(pid !== undefined ? { pid } : {}),
					mode,
					get cols() {
						return cols;
					},
					get rows() {
						return rows;
					},
					async write(data) {
						let offset = 0;
						while (offset < data.length) {
							if (exitedFlag) return;
							let end = Math.min(data.length, offset + chunkBytes);
							if (end < data.length) {
								const lastCode = data.charCodeAt(end - 1);
								if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
									end = end > offset + 1 ? end - 1 : end + 1;
								}
							}
							await callExec(epoch, "term.write", { handleId, data: data.slice(offset, end) }, BACKGROUND_CONTEXT);
							offset = end;
						}
					},
					async resize(nextCols, nextRows) {
						if (exitedFlag) return;
						await callExec(epoch, "term.resize", { handleId, cols: nextCols, rows: nextRows }, BACKGROUND_CONTEXT);
						cols = nextCols;
						rows = nextRows;
					},
					async foreground() {
						if (exitedFlag) return undefined;
						const res = (await callExec(
							epoch,
							"term.foreground",
							{ handleId },
							BACKGROUND_CONTEXT,
						)) as InteractiveTerminalForeground | null;
						return res ?? undefined;
					},
					async close() {
						if (!exitedFlag) {
							await callExec(epoch, "term.close", { handleId }, BACKGROUND_CONTEXT);
						}
						await exited;
					},
					exited,
				};
				return ok(term);
			} catch (raw) {
				channels.delete(channel);
				return err(deserializeExecutionError(raw as SerializedEnvError));
			}
		},
		async cleanup() {
			if (!closed) {
				try {
					await call("env.cleanup", {}, BACKGROUND_CONTEXT);
				} catch {}
			}
		},
		async close() {
			explicitlyClosed = true;
			reconnectGen++;
			cancelSleep?.();
			reconnecting = undefined;
			failPending();
			unsubMsg();
			unsubClose();
			await activeTransport.close();
		},
	};
}

export async function createWebSocketTransport(
	url: string,
	options: { readonly token?: string } = {},
): Promise<EnvTransport> {
	const ws = new WebSocket(url);
	ws.binaryType = "arraybuffer";
	const msgListeners = new Set<(m: EnvRpcMessage) => void>();
	const closeListeners = new Set<(err?: Error) => void>();
	let closed = false;

	const finish = (err?: Error): void => {
		if (closed) return;
		closed = true;
		for (const cb of [...closeListeners]) {
			try {
				cb(err);
			} catch {}
		}
		msgListeners.clear();
		closeListeners.clear();
	};

	ws.addEventListener("message", (event) => {
		if (closed) return;
		const text = typeof event.data === "string" ? event.data : new TextDecoder().decode(event.data as ArrayBuffer);
		for (const line of text.split("\n")) {
			if (closed) return;
			if (!line) continue;
			let parsed: EnvRpcMessage;
			try {
				parsed = parseRpcLine(line);
			} catch (error) {
				ws.close();
				finish(new Error(String(error)));
				return;
			}
			for (const cb of [...msgListeners]) {
				try {
					cb(parsed);
				} catch {}
			}
		}
	});

	ws.addEventListener("close", () => {
		finish();
	});

	await new Promise<void>((resolve, reject) => {
		const onOpen = () => {
			ws.removeEventListener("error", onError);
			if (options.token !== undefined) {
				ws.send(JSON.stringify({ kind: "auth", token: options.token } satisfies EnvRpcMessage));
			}
			resolve();
		};
		const onError = () => {
			ws.removeEventListener("open", onOpen);
			reject(new Error(`WebSocket connection failed: ${url}`));
		};
		ws.addEventListener("open", onOpen, { once: true });
		ws.addEventListener("error", onError, { once: true });
	});

	return {
		send(message) {
			if (closed) throw new Error("WebSocket transport is closed");
			ws.send(JSON.stringify(message));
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
			ws.close();
			finish();
		},
	};
}
