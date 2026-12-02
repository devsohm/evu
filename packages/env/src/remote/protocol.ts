import { ExecutionError, FileError, type ExecutionErrorCode, type FileErrorCode } from "../index.ts";

export const DEFAULT_BINARY_CHUNK_BYTES = 256 * 1024;

export interface EnvRpcRequest {
	readonly kind: "req";
	readonly id: number;
	readonly method: string;
	readonly params?: Record<string, unknown>;
}

export interface EnvRpcResponse {
	readonly kind: "res";
	readonly id: number;
	readonly ok: true;
	readonly result?: unknown;
}

export interface EnvRpcErrorResponse {
	readonly kind: "res";
	readonly id: number;
	readonly ok: false;
	readonly error: SerializedEnvError;
}

export interface EnvRpcEvent {
	readonly kind: "evt";
	readonly channel: string;
	readonly data: unknown;
}

export interface EnvRpcCancel {
	readonly kind: "cancel";
	readonly id: number;
}

export interface EnvRpcAuth {
	readonly kind: "auth";
	readonly token: string;
}

export type EnvRpcMessage =
	| EnvRpcRequest
	| EnvRpcResponse
	| EnvRpcErrorResponse
	| EnvRpcEvent
	| EnvRpcCancel
	| EnvRpcAuth;

export interface SerializedEnvError {
	readonly type: "FileError" | "ExecutionError" | "Error";
	readonly code?: string;
	readonly message: string;
	readonly path?: string;
	readonly spillPath?: string;
}

export interface EnvTransport {
	send(message: EnvRpcMessage): void;
	onMessage(listener: (message: EnvRpcMessage) => void): () => void;
	onClose(listener: (reason?: Error) => void): () => void;
	close(): Promise<void>;
}

export function serializeEnvError(error: unknown): SerializedEnvError {
	try {
		const message = String(error instanceof Error ? error.message : error);
		if (error instanceof FileError) {
			const { code, path } = error;
			return {
				type: "FileError",
				...(typeof code === "string" ? { code } : {}),
				message,
				...(typeof path === "string" ? { path } : {}),
			};
		}
		if (error instanceof ExecutionError) {
			const { code, spillPath } = error;
			return {
				type: "ExecutionError",
				...(typeof code === "string" ? { code } : {}),
				message,
				...(typeof spillPath === "string" ? { spillPath } : {}),
			};
		}
		return { type: "Error", message };
	} catch {
		return { type: "Error", message: "Unprintable thrown value" };
	}
}

export function deserializeFileError(data: SerializedEnvError): FileError {
	const code = (data.code ?? "unknown") as FileErrorCode;
	return new FileError(code, data.message, data.path);
}

export function deserializeExecutionError(data: SerializedEnvError): ExecutionError {
	const code = (data.code ?? "unknown") as ExecutionErrorCode;
	const error = new ExecutionError(code, data.message);
	if (data.spillPath !== undefined) error.spillPath = data.spillPath;
	return error;
}

export function encodeBytes(bytes: Uint8Array): string {
	let binary = "";
	for (let i = 0; i < bytes.byteLength; i++) {
		binary += String.fromCharCode(bytes[i]!);
	}
	return btoa(binary);
}

export function decodeBytes(encoded: string): Uint8Array {
	const binary = atob(encoded);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

export function encodeRpcLine(message: EnvRpcMessage): string {
	return `${JSON.stringify(message)}\n`;
}

export function parseRpcLine(line: string): EnvRpcMessage {
	const parsed = JSON.parse(line) as Partial<EnvRpcMessage>;
	if (!parsed || typeof parsed !== "object" || typeof parsed.kind !== "string") {
		throw new Error("Invalid EnvRpcMessage");
	}
	return parsed as EnvRpcMessage;
}

const tokenEncoder = new TextEncoder();

export function constantTimeTokenEqual(provided: string, expected: string): boolean {
	if (typeof provided !== "string" || typeof expected !== "string") return false;
	const a = tokenEncoder.encode(provided);
	const b = tokenEncoder.encode(expected);
	const len = Math.max(a.byteLength, b.byteLength);
	let diff = a.byteLength ^ b.byteLength;
	for (let i = 0; i < len; i++) {
		diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
	}
	return diff === 0;
}

export function createMemoryTransportPair(): { readonly client: EnvTransport; readonly server: EnvTransport } {
	let closed = false;
	const clientMsg = new Set<(m: EnvRpcMessage) => void>();
	const serverMsg = new Set<(m: EnvRpcMessage) => void>();
	const clientClose = new Set<(err?: Error) => void>();
	const serverClose = new Set<(err?: Error) => void>();

	const closeBoth = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		for (const cb of [...clientClose]) {
			try {
				cb();
			} catch {}
		}
		for (const cb of [...serverClose]) {
			try {
				cb();
			} catch {}
		}
		clientMsg.clear();
		serverMsg.clear();
		clientClose.clear();
		serverClose.clear();
	};

	const makeEnd = (
		peerListeners: Set<(m: EnvRpcMessage) => void>,
		ownListeners: Set<(m: EnvRpcMessage) => void>,
		ownClose: Set<(err?: Error) => void>,
	): EnvTransport => ({
		send(message) {
			if (closed) throw new Error("Transport is closed");
			const copy = parseRpcLine(JSON.stringify(message));
			queueMicrotask(() => {
				if (closed) return;
				for (const cb of [...peerListeners]) {
					try {
						cb(copy);
					} catch {}
				}
			});
		},
		onMessage(listener) {
			ownListeners.add(listener);
			return () => {
				ownListeners.delete(listener);
			};
		},
		onClose(listener) {
			ownClose.add(listener);
			return () => {
				ownClose.delete(listener);
			};
		},
		close: closeBoth,
	});

	return {
		client: makeEnd(serverMsg, clientMsg, clientClose),
		server: makeEnd(clientMsg, serverMsg, serverClose),
	};
}
