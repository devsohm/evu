import type { Context } from "@evu/core/context";
import {
	err,
	type ExecutionEnv,
	ExecutionError,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	type ShellOutputInfo,
	type ShellOutputSkip,
	type ShellOutputWindow,
	toError,
} from "./index.ts";

const MAX_INTERVAL_MS = 2_147_483_647;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export interface WindowedOutputHandler {
	readonly onOutput: NonNullable<ShellExecOptions["onOutput"]>;
	flush(context: Context): void;
	dispose(): void;
}

interface BufferedPiece {
	readonly stream: "stdout" | "stderr";
	bytes: Uint8Array;
	lines: number;
}

function countNewlines(bytes: Uint8Array): number {
	let count = 0;
	for (let i = 0; i < bytes.byteLength; i++) {
		if (bytes[i] === 0x0a) count++;
	}
	return count;
}

function concatBytes(chunks: readonly Uint8Array[], totalBytes: number): Uint8Array {
	if (chunks.length === 1) return chunks[0]!;
	const out = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function normalizeWindow(window: ShellOutputWindow): ShellOutputWindow {
	if (!Number.isSafeInteger(window.maxBytes) || window.maxBytes < 0) {
		throw new RangeError("window.maxBytes must be a non-negative integer");
	}
	if (!Number.isSafeInteger(window.maxLines) || window.maxLines < 0) {
		throw new RangeError("window.maxLines must be a non-negative integer");
	}
	if (!Number.isFinite(window.minIntervalMs) || window.minIntervalMs > MAX_INTERVAL_MS) {
		throw new RangeError("window.minIntervalMs must be a finite number");
	}
	if (!Number.isFinite(window.bytesPerSecond)) {
		throw new RangeError("window.bytesPerSecond must be a finite number");
	}
	return {
		maxBytes: window.maxBytes,
		maxLines: window.maxLines,
		minIntervalMs: Math.max(0, window.minIntervalMs),
		bytesPerSecond: Math.max(1, window.bytesPerSecond),
	};
}

export function createWindowedOutputHandler(
	window: ShellOutputWindow,
	onOutput: NonNullable<ShellExecOptions["onOutput"]>,
	now: () => number = Date.now,
): WindowedOutputHandler {
	const limits = normalizeWindow(window);
	let pieces: BufferedPiece[] = [];
	let totalBytes = 0;
	let totalLines = 0;
	let omitted: { bytes: number; newlines: number; endsWithNewline: boolean } | undefined;
	let omittedStream: "stdout" | "stderr" = "stdout";
	let nextReadyAt = now();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let lastContext: Context | undefined;
	let failed = false;
	let asyncError: Error | undefined;

	function outside(bytes: number, lines: number): boolean {
		return bytes > limits.maxBytes || lines > limits.maxLines;
	}

	function clearPendingTimer(): void {
		if (timer !== undefined) {
			clearTimeout(timer);
			timer = undefined;
		}
	}

	function recordSkipped(skip: ShellOutputSkip): void {
		if (omitted === undefined) {
			omitted = { bytes: skip.bytes, newlines: skip.newlines, endsWithNewline: skip.endsWithNewline };
		} else {
			omitted.bytes += skip.bytes;
			omitted.newlines += skip.newlines;
			omitted.endsWithNewline = skip.endsWithNewline;
		}
	}

	function recordOmitted(bytes: Uint8Array, lines: number): void {
		recordSkipped({
			bytes: bytes.byteLength,
			newlines: lines,
			endsWithNewline: bytes[bytes.byteLength - 1] === 0x0a,
		});
	}

	function trim(): void {
		while (pieces.length > 1) {
			const first = pieces[0]!;
			if (!outside(totalBytes - first.bytes.byteLength, totalLines - first.lines)) {
				break;
			}
			pieces.shift();
			totalBytes -= first.bytes.byteLength;
			totalLines -= first.lines;
			recordOmitted(first.bytes, first.lines);
		}
		const first = pieces[0]!;
		const restBytes = totalBytes - first.bytes.byteLength;
		const restLines = totalLines - first.lines;
		const keepBytes = limits.maxBytes + 1 - restBytes;
		let cut = 0;
		if (first.bytes.byteLength > keepBytes) {
			cut = first.bytes.byteLength - keepBytes;
			while (cut > 0 && (first.bytes[cut]! & 0xc0) === 0x80) {
				cut--;
			}
		}
		const keepLines = limits.maxLines + 1 - restLines;
		const newlinePositions: number[] = [];
		for (let i = 0; i < first.bytes.byteLength; i++) {
			if (first.bytes[i] === 0x0a) newlinePositions.push(i);
		}
		if (newlinePositions.length >= keepLines) {
			cut = Math.max(cut, newlinePositions[newlinePositions.length - keepLines]!);
		}
		if (cut > 0) {
			const prefix = first.bytes.subarray(0, cut);
			const prefixLines = countNewlines(prefix);
			first.bytes = first.bytes.subarray(cut);
			first.lines -= prefixLines;
			totalBytes -= prefix.byteLength;
			totalLines -= prefixLines;
			recordOmitted(prefix, prefixLines);
		}
	}

	function invokeOutput(text: string, context: Context, info: ShellOutputInfo): void {
		try {
			onOutput(text, context, info);
		} catch (error) {
			failed = true;
			clearPendingTimer();
			throw error;
		}
	}

	function deliver(context: Context): void {
		if (pieces.length === 0 && omitted === undefined) return;
		if (outside(totalBytes, totalLines)) {
			trim();
		}
		const currentPieces = pieces;
		const deliveredBytes = totalBytes;
		const skip: ShellOutputSkip | undefined = omitted;
		const skipStream = omittedStream;
		pieces = [];
		totalBytes = 0;
		totalLines = 0;
		omitted = undefined;

		const paceMs = Math.min(
			(Math.min(deliveredBytes, limits.maxBytes) / limits.bytesPerSecond) * 1000,
			MAX_INTERVAL_MS,
		);
		const delayMs = Math.max(limits.minIntervalMs, paceMs);
		nextReadyAt = now() + delayMs;

		if (skip !== undefined) {
			const combined = concatBytes(
				currentPieces.map((p) => p.bytes),
				deliveredBytes,
			);
			const stream = currentPieces.length > 0 ? currentPieces[currentPieces.length - 1]!.stream : skipStream;
			invokeOutput(decoder.decode(combined), context, { stream, skipped: skip });
			return;
		}

		let i = 0;
		while (i < currentPieces.length) {
			const stream = currentPieces[i]!.stream;
			const run: Uint8Array[] = [];
			let runBytes = 0;
			while (i < currentPieces.length && currentPieces[i]!.stream === stream) {
				run.push(currentPieces[i]!.bytes);
				runBytes += currentPieces[i]!.bytes.byteLength;
				i++;
			}
			invokeOutput(decoder.decode(concatBytes(run, runBytes)), context, { stream });
		}
	}

	function rethrowAsyncError(): void {
		if (asyncError !== undefined) {
			const error = asyncError;
			asyncError = undefined;
			throw error;
		}
	}

	return {
		onOutput(text, context, info) {
			rethrowAsyncError();
			if (failed) return;
			if (info.skipped !== undefined) {
				for (const piece of pieces) {
					recordOmitted(piece.bytes, piece.lines);
				}
				pieces = [];
				totalBytes = 0;
				totalLines = 0;
				omittedStream = info.stream;
				recordSkipped(info.skipped);
			}
			if (text.length === 0) {
				if (omitted === undefined) return;
				lastContext = context;
			} else {
				lastContext = context;
				const bytes = encoder.encode(text);
				const lines = countNewlines(bytes);
				pieces.push({ stream: info.stream, bytes, lines });
				totalBytes += bytes.byteLength;
				totalLines += lines;

				if (totalBytes > (limits.maxBytes + 1) * 4 || totalLines > (limits.maxLines + 1) * 4) {
					trim();
				}
			}

			const currentNow = now();
			if (currentNow >= nextReadyAt) {
				clearPendingTimer();
				deliver(context);
			} else if (timer === undefined) {
				const delay = nextReadyAt - currentNow;
				timer = setTimeout(() => {
					timer = undefined;
					try {
						deliver(lastContext!);
					} catch (error) {
						asyncError = toError(error);
					}
				}, delay);
			}
		},
		flush(context) {
			rethrowAsyncError();
			if (failed) return;
			clearPendingTimer();
			deliver(context);
		},
		dispose() {
			clearPendingTimer();
			pieces = [];
			totalBytes = 0;
			totalLines = 0;
			omitted = undefined;
		},
	};
}

export function wrapEnvWithOutputWindow<E extends ExecutionEnv>(env: E): E {
	return new Proxy(env, {
		get(target, prop) {
			if (prop === "exec") {
				return async (
					command: string | readonly string[],
					options: ShellExecOptions | undefined,
					context: Context,
				): Promise<Result<ShellExecResult, ExecutionError>> => {
					if (!options?.window || !options.onOutput) {
						return target.exec(command, options, context);
					}
					const { window: win, ...rest } = options;
					const windowed = createWindowedOutputHandler(win, options.onOutput);
					try {
						const result = await target.exec(command, { ...rest, onOutput: windowed.onOutput }, context);
						windowed.flush(context);
						return result;
					} catch (error) {
						const errObj = toError(error);
						return err(new ExecutionError("callback_error", errObj.message, errObj));
					} finally {
						windowed.dispose();
					}
				};
			}
			const value = Reflect.get(target, prop, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
		set(target, prop, value) {
			return Reflect.set(target, prop, value, target);
		},
	});
}
