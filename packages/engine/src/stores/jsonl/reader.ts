import { type Context, BACKGROUND_CONTEXT as context } from "@evu/core/context";
import type { JsonValue } from "@evu/core/json";
import type { FileSystem } from "@evu/env";
import {
	type JournalRecord,
	MemoryJournalBackend,
	type RecordEntry,
	type RunId,
	type RunRecord,
	type RunState,
	type StreamEventRecord,
	type StreamId,
	type StreamRecord,
} from "../../index.ts";
import { applyJournalFrame, type JournalFrame } from "../journal-frames.ts";
import { JsonlJournalCorruptionError } from "./store.ts";

export interface JournalReader {
	getStream(id: StreamId): Promise<StreamRecord | undefined>;
	readEvents(
		streamId: StreamId,
		options?: {
			readonly afterSeq?: number;
			readonly upToSeq?: number;
			readonly direction?: "asc" | "desc";
			readonly limit?: number;
			readonly types?: readonly string[];
		},
	): Promise<readonly StreamEventRecord[]>;
	findLastEvent(
		streamId: StreamId,
		options?: { readonly types?: readonly string[]; readonly upToSeq?: number },
	): Promise<StreamEventRecord | undefined>;
	getSnapshot<T extends JsonValue = JsonValue>(
		streamId: StreamId,
		kind: string,
		upToSeq?: number,
	): Promise<{ readonly seq: number; readonly value: T } | undefined>;
	getRecord<T extends JsonValue = JsonValue>(namespace: string, key: string): Promise<RecordEntry<T> | undefined>;
	listRecords<T extends JsonValue = JsonValue>(
		namespace: string,
		options?: { readonly prefix?: string; readonly limit?: number },
	): Promise<readonly RecordEntry<T>[]>;
	getRun(runId: RunId): Promise<RunRecord | undefined>;
	listRuns(filter?: {
		readonly streamId?: StreamId;
		readonly parentRunId?: RunId;
		readonly state?: RunState;
		readonly states?: readonly RunState[];
	}): Promise<readonly RunRecord[]>;
	getJournal(runId: RunId): Promise<readonly JournalRecord[]>;
	refresh(ctx?: Context): Promise<number>;
	tail(
		streamId: StreamId,
		options?: { readonly afterSeq?: number; readonly pollMs?: number; readonly signal?: AbortSignal },
	): AsyncIterable<StreamEventRecord>;
	close(): Promise<void>;
}

interface WireEnvelope {
	readonly v: 1;
	readonly ok: true;
	readonly frame: JournalFrame;
}

const NEWLINE_BYTE = 0x0a;
const decoder = new TextDecoder("utf-8", { fatal: true });

function fingerprintPrefix(bytes: Uint8Array, length: number): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x050c5d1f;
	for (let i = 0; i < length; i++) {
		const b = bytes[i]!;
		h1 = Math.imul(h1 ^ b, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ b, 0x85ebca6b) >>> 0;
	}
	return `${h1.toString(16)}:${h2.toString(16)}`;
}

export class JsonlJournalReader implements JournalReader {
	readonly #fs: FileSystem;
	readonly #mainPath: string;
	#mem: MemoryJournalBackend;
	#replayClock = 0;
	#byteOffset = 0;
	#prefixFingerprint = "";
	#refreshing: Promise<number> | undefined;
	#closed = false;
	readonly #closeWakeups = new Set<() => void>();

	private constructor(fs: FileSystem, mainPath: string) {
		this.#fs = fs;
		this.#mainPath = mainPath;
		this.#mem = new MemoryJournalBackend({ now: () => this.#replayClock });
	}

	static async open(directory: string, fs: FileSystem, ctx: Context = context): Promise<JsonlJournalReader> {
		const abs = await fs.absolutePath(directory, ctx);
		if (!abs.ok) throw new Error(`JSONL reader path resolution failed: ${abs.error.message}`);
		const joined = await fs.joinPath([abs.value, "main.jsonl"], ctx);
		if (!joined.ok) throw new Error(`JSONL reader path join failed: ${joined.error.message}`);
		const reader = new JsonlJournalReader(fs, joined.value);
		await reader.refresh(ctx);
		return reader;
	}

	#assertOpen(): void {
		if (this.#closed) throw new Error("JSONL reader is closed");
	}

	refresh(ctx: Context = context): Promise<number> {
		this.#assertOpen();
		if (this.#refreshing) return this.#refreshing;
		const run = this.#refreshOnce(ctx).finally(() => {
			this.#refreshing = undefined;
		});
		this.#refreshing = run;
		return run;
	}

	async #refreshOnce(ctx: Context): Promise<number> {
		const exists = await this.#fs.exists(this.#mainPath, ctx);
		if (!exists.ok) throw new Error(`JSONL reader exists check failed: ${exists.error.message}`);
		if (!exists.value) return 0;
		const read = await this.#fs.readBinaryFile(this.#mainPath, ctx);
		if (!read.ok) throw new Error(`JSONL reader read failed: ${read.error.message}`);
		const bytes = read.value;
		if (
			bytes.byteLength < this.#byteOffset ||
			(this.#byteOffset > 0 && fingerprintPrefix(bytes, this.#byteOffset) !== this.#prefixFingerprint)
		) {
			this.#replayClock = 0;
			this.#mem = new MemoryJournalBackend({ now: () => this.#replayClock });
			this.#byteOffset = 0;
			this.#prefixFingerprint = "";
		}
		if (bytes.byteLength === this.#byteOffset) return 0;

		let applied = 0;
		let offset = this.#byteOffset;
		while (offset < bytes.byteLength) {
			const nl = bytes.indexOf(NEWLINE_BYTE, offset);
			if (nl === -1) break;
			const lineBytes = bytes.subarray(offset, nl);
			const nextOffset = nl + 1;
			if (lineBytes.byteLength === 0) {
				offset = nextOffset;
				this.#byteOffset = offset;
				continue;
			}
			let envelope: WireEnvelope;
			try {
				const text = decoder.decode(lineBytes);
				const parsed = JSON.parse(text) as Partial<WireEnvelope>;
				if (!parsed || parsed.v !== 1 || parsed.ok !== true || !parsed.frame || typeof parsed.frame !== "object") {
					throw new Error("Invalid wire envelope");
				}
				envelope = parsed as WireEnvelope;
			} catch (err) {
				if (nextOffset >= bytes.byteLength) {
					break;
				}
				throw new JsonlJournalCorruptionError(`Corrupt mid-file JSONL frame at byte offset ${offset}: ${String(err)}`);
			}
			try {
				await applyJournalFrame(this.#mem, envelope.frame, (now) => {
					this.#replayClock = now ?? 0;
				});
			} catch (err) {
				throw new JsonlJournalCorruptionError(`Failed to replay JSONL frame at byte offset ${offset}: ${String(err)}`);
			}
			offset = nextOffset;
			this.#byteOffset = offset;
			applied++;
		}
		this.#prefixFingerprint = fingerprintPrefix(bytes, this.#byteOffset);
		return applied;
	}

	getStream(id: StreamId): Promise<StreamRecord | undefined> {
		this.#assertOpen();
		return this.#mem.events.getStream(id);
	}

	readEvents(
		streamId: StreamId,
		options?: {
			readonly afterSeq?: number;
			readonly upToSeq?: number;
			readonly direction?: "asc" | "desc";
			readonly limit?: number;
			readonly types?: readonly string[];
		},
	): Promise<readonly StreamEventRecord[]> {
		this.#assertOpen();
		return this.#mem.events.read(streamId, options);
	}

	findLastEvent(
		streamId: StreamId,
		options?: { readonly types?: readonly string[]; readonly upToSeq?: number },
	): Promise<StreamEventRecord | undefined> {
		this.#assertOpen();
		return this.#mem.events.findLast(streamId, options);
	}

	getSnapshot<T extends JsonValue = JsonValue>(
		streamId: StreamId,
		kind: string,
		upToSeq?: number,
	): Promise<{ readonly seq: number; readonly value: T } | undefined> {
		this.#assertOpen();
		return this.#mem.events.getSnapshot<T>(streamId, kind, upToSeq);
	}

	getRecord<T extends JsonValue = JsonValue>(namespace: string, key: string): Promise<RecordEntry<T> | undefined> {
		this.#assertOpen();
		return this.#mem.events.getRecord<T>(namespace, key);
	}

	listRecords<T extends JsonValue = JsonValue>(
		namespace: string,
		options?: { readonly prefix?: string; readonly limit?: number },
	): Promise<readonly RecordEntry<T>[]> {
		this.#assertOpen();
		return this.#mem.events.listRecords<T>(namespace, options);
	}

	getRun(runId: RunId): Promise<RunRecord | undefined> {
		this.#assertOpen();
		return this.#mem.getRun(runId);
	}

	listRuns(filter?: {
		readonly streamId?: StreamId;
		readonly parentRunId?: RunId;
		readonly state?: RunState;
		readonly states?: readonly RunState[];
	}): Promise<readonly RunRecord[]> {
		this.#assertOpen();
		if (!filter) return this.#mem.listRuns();
		const states = filter.states ?? (filter.state !== undefined ? [filter.state] : undefined);
		return this.#mem.listRuns({
			...(filter.streamId === undefined ? {} : { streamId: filter.streamId }),
			...(filter.parentRunId === undefined ? {} : { parentRunId: filter.parentRunId }),
			...(states === undefined ? {} : { states }),
		});
	}

	getJournal(runId: RunId): Promise<readonly JournalRecord[]> {
		this.#assertOpen();
		return this.#mem.getJournal(runId);
	}

	async *tail(
		streamId: StreamId,
		options: { readonly afterSeq?: number; readonly pollMs?: number; readonly signal?: AbortSignal } = {},
	): AsyncIterable<StreamEventRecord> {
		this.#assertOpen();
		const pollMs = options.pollMs ?? 25;
		let cursor = options.afterSeq ?? 0;
		if (!Number.isFinite(pollMs) || pollMs < 0) {
			throw new RangeError(`pollMs must be a non-negative finite number, got ${pollMs}`);
		}
		if (!Number.isSafeInteger(cursor) || cursor < 0) {
			throw new RangeError(`afterSeq must be a non-negative safe integer, got ${cursor}`);
		}

		while (!this.#closed && !options.signal?.aborted) {
			await this.refresh();
			if (this.#closed || options.signal?.aborted) return;
			const batch = await this.#mem.events.read(streamId, { afterSeq: cursor });
			if (this.#closed || options.signal?.aborted) return;
			for (const event of batch) {
				cursor = event.seq;
				yield event;
				if (this.#closed || options.signal?.aborted) return;
			}
			await new Promise<void>((resolve) => {
				const finish = () => {
					clearTimeout(timer);
					options.signal?.removeEventListener("abort", finish);
					this.#closeWakeups.delete(finish);
					resolve();
				};
				const timer = setTimeout(finish, pollMs);
				this.#closeWakeups.add(finish);
				options.signal?.addEventListener("abort", finish, { once: true });
			});
		}
	}

	async close(): Promise<void> {
		this.#closed = true;
		for (const wake of [...this.#closeWakeups]) {
			wake();
		}
		this.#closeWakeups.clear();
	}
}

export function openJsonlReader(directory: string, fs: FileSystem, ctx: Context = context): Promise<JournalReader> {
	return JsonlJournalReader.open(directory, fs, ctx);
}
