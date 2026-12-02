import { type Context, BACKGROUND_CONTEXT as context } from "@evu/core/context";
import type { JsonValue } from "@evu/core/json";
import type { FileSystem } from "@evu/env";
import {
	type AdmitResult,
	type CancelReason,
	type CommitEffect,
	type EngineCapabilities,
	type EventStore,
	type InboxId,
	type InboxRecord,
	type JournalBackend,
	type JournalRecord,
	MemoryJournalBackend,
	type RecordEntry,
	type RequestId,
	type RunId,
	type RunOutcome,
	type RunRecord,
	type RunState,
	type SerializedError,
	type SignalDeliverResult,
	type StartRunRequest,
	type StepKey,
	type StreamId,
	type SubmissionDraft,
	type WaitMeta,
} from "../../index.ts";
import {
	applyJournalFrame,
	cloneAndValidateFrame,
	compactJournalFrames,
	type JournalFrame,
	shouldPersistFrame,
} from "../journal-frames.ts";

export interface JsonlJournalBackendOptions {
	readonly fsync?: boolean;
	readonly readOnly?: boolean;
	readonly now?: () => number;
}

export class JsonlJournalReadOnlyError extends Error {
	constructor() {
		super("JSONL journal backend is open read-only");
		this.name = "JsonlJournalReadOnlyError";
	}
}

export class JsonlJournalLockedError extends Error {
	readonly directory: string;
	constructor(directory: string) {
		super(`JSONL journal "${directory}" is already open for writing by another handle or process`);
		this.name = "JsonlJournalLockedError";
		this.directory = directory;
	}
}

export class JsonlJournalCorruptionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "JsonlJournalCorruptionError";
	}
}

export const EXTERNAL_LOCK_SYMBOL = Symbol("evu.jsonl.externalLock");

export interface InternalJsonlOptions extends JsonlJournalBackendOptions {
	readonly [EXTERNAL_LOCK_SYMBOL]?: (resolvedDir: string) => Promise<() => Promise<void>>;
}
const activeWritersByFsId = new Map<string, Set<string>>();
const activeWritersByFsObject = new WeakMap<FileSystem, Set<string>>();

function writerSetFor(fs: FileSystem): Set<string> {
	if (typeof fs.id === "string" && fs.id.length > 0) {
		let set = activeWritersByFsId.get(fs.id);
		if (!set) {
			set = new Set();
			activeWritersByFsId.set(fs.id, set);
		}
		return set;
	}
	let set = activeWritersByFsObject.get(fs);
	if (!set) {
		set = new Set();
		activeWritersByFsObject.set(fs, set);
	}
	return set;
}

async function resolveLockKey(fs: FileSystem, absDir: string, ctx: Context): Promise<string> {
	if (typeof fs.canonicalPath === "function") {
		const canon = await fs.canonicalPath(absDir, ctx);
		if (canon.ok) return canon.value;
	}
	return absDir;
}

interface WireEnvelope {
	readonly v: 1;
	readonly ok: true;
	readonly frame: JournalFrame;
}

const NEWLINE_BYTE = 0x0a;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export class JsonlJournalBackend implements JournalBackend {
	readonly capabilities: EngineCapabilities;
	readonly events: EventStore;
	readonly now: () => number;

	readonly #fs: FileSystem;
	readonly #mainPath: string;
	readonly #fsync: boolean;
	readonly #readOnly: boolean;
	readonly #releaseLock: (() => Promise<void>) | undefined;
	readonly #mem: MemoryJournalBackend;
	#replayClock: number | undefined;
	#validByteLength = 0;
	#writeQueue: Promise<void> = Promise.resolve();
	#closed = false;
	#poisoned = false;

	private constructor(
		fs: FileSystem,
		mainPath: string,
		options: JsonlJournalBackendOptions,
		releaseLock?: () => Promise<void>,
	) {
		this.#fs = fs;
		this.#mainPath = mainPath;
		this.#fsync = options.fsync === true;
		this.#readOnly = options.readOnly === true;
		this.#releaseLock = releaseLock;
		const baseNow = options.now ?? (() => Date.now());
		this.now = baseNow;
		this.#mem = new MemoryJournalBackend({ now: () => this.#replayClock! });
		this.capabilities = {
			durable: true,
			atomicEffects: true,
			durableMarkers: this.#fsync ? "fsync" : "os-cache",
			timers: "in-process",
			multiNodeLeases: false,
			transactionalAdmit: false,
			supportsForks: true,
			supportsReplayDivergence: true,
			supportsConditionalSnapshots: true,
		};
		this.events = {
			createStream: (id, opts) =>
				this.#mutate({ op: "createStream", id, ...(opts === undefined ? {} : { options: opts }), now: this.now() }),
			getStream: (id) => this.#read(() => this.#mem.events.getStream(id)),
			append: (streamId, events, opts) =>
				this.#mutate({
					op: "append",
					streamId,
					events,
					...(opts === undefined ? {} : { options: opts }),
					now: this.now(),
				}),
			read: (streamId, opts) => this.#read(() => this.#mem.events.read(streamId, opts)),
			findLast: (streamId, opts) => this.#read(() => this.#mem.events.findLast(streamId, opts)),
			getSnapshot: <T extends JsonValue>(streamId: StreamId, kind: string, upToSeq?: number) =>
				this.#read(() => this.#mem.events.getSnapshot<T>(streamId, kind, upToSeq)),
			putSnapshot: (streamId, kind, seq, value) =>
				this.#mutate({ op: "putSnapshot", streamId, kind, seq, value, now: this.now() }),
			getRecord: <T extends JsonValue>(namespace: string, key: string) =>
				this.#read(() => this.#mem.events.getRecord<T>(namespace, key)),
			compareAndSetRecord: <T extends JsonValue>(
				namespace: string,
				key: string,
				expectedVersion: number | null,
				value: T | null,
			) => this.#mutate({ op: "casRecord", namespace, key, expectedVersion, value, now: this.now() }),
			listRecords: <T extends JsonValue>(
				namespace: string,
				opts?: { readonly prefix?: string; readonly limit?: number },
			) => this.#read(() => this.#mem.events.listRecords<T>(namespace, opts)),
			listStreams: (opts?: { readonly prefix?: string; readonly limit?: number }) =>
				this.#read(() => this.#mem.events.listStreams!(opts)),
		};
	}

	static async open(
		directory: string,
		fs: FileSystem,
		options: JsonlJournalBackendOptions = {},
		ctx: Context = context,
	): Promise<JsonlJournalBackend> {
		const abs = await fs.absolutePath(directory, ctx);
		if (!abs.ok) throw new Error(`JSONL path resolution failed: ${abs.error.message}`);
		if (!options.readOnly) {
			const mk = await fs.createDir(abs.value, { recursive: true }, ctx);
			if (!mk.ok) throw new Error(`JSONL directory creation failed: ${mk.error.message}`);
		}
		const joined = await fs.joinPath([abs.value, "main.jsonl"], ctx);
		if (!joined.ok) throw new Error(`JSONL path join failed: ${joined.error.message}`);

		let releaseLock: (() => Promise<void>) | undefined;
		if (!options.readOnly) {
			const lockKey = await resolveLockKey(fs, abs.value, ctx);
			const writers = writerSetFor(fs);
			if (writers.has(lockKey)) {
				throw new JsonlJournalLockedError(directory);
			}
			writers.add(lockKey);
			let releaseExternal: (() => Promise<void>) | undefined;
			let releasePromise: Promise<void> | undefined;
			const releaseAll = () => {
				if (!releasePromise) {
					releasePromise = Promise.resolve()
						.then(() => releaseExternal?.())
						.finally(() => {
							writers.delete(lockKey);
						});
				}
				return releasePromise;
			};
			const acquireExternalLock = (options as InternalJsonlOptions)[EXTERNAL_LOCK_SYMBOL];
			try {
				if (acquireExternalLock !== undefined) {
					releaseExternal = await acquireExternalLock(lockKey);
				}
			} catch (error) {
				await releaseAll();
				throw error;
			}
			releaseLock = releaseAll;
		}

		const backend = new JsonlJournalBackend(fs, joined.value, options, releaseLock);
		try {
			await backend.#recover(ctx);
			return backend;
		} catch (error) {
			await releaseLock?.();
			throw error;
		}
	}

	async #recover(ctx: Context): Promise<void> {
		const exists = await this.#fs.exists(this.#mainPath, ctx);
		if (!exists.ok) throw new Error(`JSONL exists check failed: ${exists.error.message}`);
		if (!exists.value) return;
		const read = await this.#fs.readBinaryFile(this.#mainPath, ctx);
		if (!read.ok) throw new Error(`JSONL read failed: ${read.error.message}`);
		const bytes = read.value;
		if (bytes.byteLength === 0) return;

		let offset = 0;
		let lineNumber = 0;
		let validByteLength = 0;

		while (offset < bytes.byteLength) {
			const nl = bytes.indexOf(NEWLINE_BYTE, offset);
			if (nl === -1) break;
			lineNumber++;
			const lineSlice = bytes.subarray(offset, nl);
			offset = nl + 1;
			if (lineSlice.byteLength === 0) {
				validByteLength = offset;
				continue;
			}
			let parsed: WireEnvelope;
			try {
				const text = decoder.decode(lineSlice);
				parsed = JSON.parse(text) as WireEnvelope;
			} catch {
				throw new JsonlJournalCorruptionError(`Corrupt JSONL commit frame at line ${lineNumber}`);
			}
			if (!parsed || parsed.v !== 1 || parsed.ok !== true || !parsed.frame) {
				throw new JsonlJournalCorruptionError(`Invalid JSONL frame envelope at line ${lineNumber}`);
			}
			try {
				await applyJournalFrame(this.#mem, parsed.frame, (now) => {
					this.#replayClock = now;
				});
			} catch (error) {
				throw new JsonlJournalCorruptionError(
					`Failed to replay JSONL frame at line ${lineNumber}: ${(error as Error).message}`,
				);
			}
			validByteLength = offset;
		}

		this.#validByteLength = validByteLength;
		if (!this.#readOnly && validByteLength < bytes.byteLength) {
			const trunc = await this.#fs.truncateFile(this.#mainPath, validByteLength, ctx);
			if (!trunc.ok) throw new Error(`JSONL torn-tail truncate failed: ${trunc.error.message}`);
			if (this.#fsync) {
				const flushed = await this.#fs.flushFile(this.#mainPath, ctx);
				if (!flushed.ok) throw new Error(`JSONL torn-tail fsync failed: ${flushed.error.message}`);
			}
		}
	}

	#read<R>(fn: () => Promise<R>): Promise<R> {
		return this.#writeQueue.then(() => {
			if (this.#poisoned) throw new Error("JsonlJournalBackend is poisoned after persist failure");
			if (this.#closed) throw new Error("JsonlJournalBackend is closed");
			return fn();
		});
	}

	#mutate<R>(rawFrame: JournalFrame): Promise<R> {
		if (this.#closed) return Promise.reject(new Error("JsonlJournalBackend is closed"));
		if (this.#readOnly) return Promise.reject(new JsonlJournalReadOnlyError());
		let frame: JournalFrame;
		let encodedLine: Uint8Array;
		try {
			frame = cloneAndValidateFrame(rawFrame);
			const envelope: WireEnvelope = { v: 1, ok: true, frame };
			encodedLine = encoder.encode(`${JSON.stringify(envelope)}\n`);
		} catch (error) {
			return Promise.reject(error);
		}
		const run = async (): Promise<R> => {
			if (this.#poisoned) throw new Error("JsonlJournalBackend is poisoned after persist failure");
			const wasRunningClaim = frame.op === "claimRun" && this.#mem.state.runs.get(frame.runId)?.state === "running";
			const expiredKey =
				frame.op === "consumeSignal" || frame.op === "deliverSignal" ? `${frame.runId}\0${frame.name}` : undefined;
			const prevExpiredStep = expiredKey !== undefined ? this.#mem.state.expiredSignals.get(expiredKey) : undefined;
			const result = await applyJournalFrame(this.#mem, frame, (now) => {
				this.#replayClock = now;
			});
			const nextExpiredStep = expiredKey !== undefined ? this.#mem.state.expiredSignals.get(expiredKey) : undefined;
			const forcedPersist =
				(frame.op === "claimRun" && wasRunningClaim && this.#mem.state.runs.get(frame.runId)?.state !== "running") ||
				prevExpiredStep !== nextExpiredStep;
			if (!forcedPersist && !shouldPersistFrame(frame.op, result)) {
				return result as R;
			}
			const appended = await this.#fs.appendFile(this.#mainPath, encodedLine, context);
			if (!appended.ok) {
				this.#poisoned = true;
				this.#closed = true;
				try {
					await this.#fs.truncateFile(this.#mainPath, this.#validByteLength, context);
				} catch {}
				await this.#releaseLock?.();
				throw new Error(`JSONL append failed: ${appended.error.message}`);
			}
			if (this.#fsync) {
				const flushed = await this.#fs.flushFile(this.#mainPath, context);
				if (!flushed.ok) {
					this.#poisoned = true;
					this.#closed = true;
					try {
						await this.#fs.truncateFile(this.#mainPath, this.#validByteLength, context);
					} catch {}
					await this.#releaseLock?.();
					throw new Error(`JSONL fsync failed: ${flushed.error.message}`);
				}
			}
			this.#validByteLength += encodedLine.byteLength;
			return result as R;
		};
		const next = this.#writeQueue.then(run, run);
		this.#writeQueue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	getRegistryVersion(): Promise<number> {
		return this.#read(async () => this.#mem.getRegistryVersion());
	}
	reopen(now: number, ownerId?: string): Promise<void> {
		if (this.#readOnly) return Promise.resolve();
		return this.#mutate({ op: "reopen", now, ...(ownerId === undefined ? {} : { ownerId }) });
	}
	releaseRun(runId: RunId, leaseEpoch: number, now: number): Promise<void> {
		return this.#mutate({ op: "releaseRun", runId, leaseEpoch, now });
	}
	submitInbox(draft: SubmissionDraft, now: number): Promise<AdmitResult> {
		return this.#mutate({ op: "submitInbox", draft, now });
	}
	withdrawInbox(ids: readonly InboxId[], reason?: string): Promise<void> {
		if (ids.length === 0) return Promise.resolve();
		return this.#mutate({ op: "withdrawInbox", ids, ...(reason === undefined ? {} : { reason }), now: this.now() });
	}
	listInbox(
		targetKind: "stream" | "run",
		targetId: string,
		state?: InboxRecord["state"],
	): Promise<readonly InboxRecord[]> {
		return this.#read(() => this.#mem.listInbox(targetKind, targetId, state));
	}
	deliverSignal(
		runId: RunId,
		name: string,
		requestId: RequestId,
		payload: JsonValue,
		now: number,
	): Promise<SignalDeliverResult> {
		return this.#mutate({ op: "deliverSignal", runId, name, requestId, payload, now, signalSemantics: 2 });
	}
	consumeSignal(
		runId: RunId,
		leaseEpoch: number,
		stepKey: StepKey,
		name: string,
		now: number,
		before?: number,
	): Promise<
		| { readonly status: "signaled"; readonly name: string; readonly value: JsonValue; readonly inboxId: InboxId }
		| { readonly status: "pending" }
	> {
		return this.#mutate({
			op: "consumeSignal",
			runId,
			leaseEpoch,
			stepKey,
			name,
			now,
			...(before === undefined ? {} : { before }),
		});
	}
	expireSignal(runId: RunId, leaseEpoch: number, stepKey: StepKey, name: string, now: number): Promise<void> {
		return this.#mutate({ op: "expireSignal", runId, leaseEpoch, stepKey, name, now });
	}
	startRun(spec: StartRunRequest, now: number): Promise<{ readonly runId: RunId; readonly deduplicated: boolean }> {
		return this.#mutate({ op: "startRun", spec, now });
	}
	getRun(runId: RunId): Promise<RunRecord | undefined> {
		return this.#read(() => this.#mem.getRun(runId));
	}
	listRuns(filter?: {
		readonly streamId?: StreamId;
		readonly parentRunId?: RunId;
		readonly states?: readonly RunState[];
	}): Promise<readonly RunRecord[]> {
		return this.#read(() => this.#mem.listRuns(filter));
	}
	findRunnableRuns(now: number): Promise<readonly RunRecord[]> {
		return this.#read(() => this.#mem.findRunnableRuns(now));
	}
	getNextWakeAt(now: number): Promise<number | undefined> {
		return this.#read(() => this.#mem.getNextWakeAt(now));
	}
	countActiveRuns(): Promise<number> {
		return this.#read(() => this.#mem.countActiveRuns());
	}
	claimRun(runId: RunId, ownerId: string, leaseMs: number, now: number): Promise<RunRecord | undefined> {
		return this.#mutate({ op: "claimRun", runId, ownerId, leaseMs, now });
	}
	renewLease(runId: RunId, ownerId: string, leaseEpoch: number, leaseMs: number, now: number): Promise<boolean> {
		return this.#mutate({ op: "renewLease", runId, ownerId, leaseEpoch, leaseMs, now });
	}
	addRunPatch(runId: RunId, leaseEpoch: number, patchId: string): Promise<void> {
		return this.#mutate({ op: "addRunPatch", runId, leaseEpoch, patchId, now: this.now() });
	}
	getJournal(runId: RunId): Promise<readonly JournalRecord[]> {
		return this.#read(() => this.#mem.getJournal(runId));
	}
	recordStepStarted(
		runId: RunId,
		leaseEpoch: number,
		entry: Parameters<JournalBackend["recordStepStarted"]>[2],
	): Promise<JournalRecord> {
		return this.#mutate({ op: "recordStepStarted", runId, leaseEpoch, entry, now: this.now() });
	}
	commitStepOutcome(
		runId: RunId,
		leaseEpoch: number,
		entry: Parameters<JournalBackend["commitStepOutcome"]>[2],
		effects: readonly CommitEffect[],
		now: number,
	): Promise<JournalRecord> {
		return this.#mutate({ op: "commitStepOutcome", runId, leaseEpoch, entry, effects, now, signalSemantics: 2 });
	}
	suspendRun(
		runId: RunId,
		leaseEpoch: number,
		nextState: "sleeping" | "waiting",
		wakeAt: number | undefined,
		waitMeta: WaitMeta,
		now: number,
	): Promise<void> {
		return this.#mutate({ op: "suspendRun", runId, leaseEpoch, nextState, wakeAt, waitMeta, now });
	}
	completeRun(
		runId: RunId,
		leaseEpoch: number,
		outcome: RunOutcome,
		now: number,
	): Promise<{ readonly state: "completing" | "terminal"; readonly cancelledChildren?: readonly RunId[] }> {
		return this.#mutate({ op: "completeRun", runId, leaseEpoch, outcome, now });
	}
	drainCompletingRun(runId: RunId, now: number): Promise<boolean> {
		return this.#mutate({ op: "drainCompletingRun", runId, now });
	}
	faultRun(runId: RunId, leaseEpoch: number, error: SerializedError, now: number): Promise<void> {
		return this.#mutate({ op: "faultRun", runId, leaseEpoch, error, now });
	}
	resolveFault(runId: RunId, action: "retry" | "abandon", now: number): Promise<readonly RunId[]> {
		return this.#mutate({ op: "resolveFault", runId, action, now });
	}
	cancelRun(
		runId: RunId,
		reason: CancelReason,
		now: number,
		options?: { readonly cascadeBackground?: boolean },
	): Promise<readonly RunId[]> {
		return this.#mutate({ op: "cancelRun", runId, reason, now, ...(options === undefined ? {} : { options }) });
	}
	cancelRunFrom(
		caller: Pick<RunRecord, "runId" | "leaseEpoch">,
		runId: RunId,
		reason: CancelReason,
		now: number,
	): Promise<readonly RunId[]> {
		return this.#mutate({ op: "cancelRun", runId, reason, now, caller });
	}
	cancelStream(
		streamId: StreamId,
		reason: CancelReason,
		now: number,
		options?: { readonly background?: boolean },
	): Promise<readonly RunId[]> {
		return this.#mutate({ op: "cancelStream", streamId, reason, now, ...(options === undefined ? {} : { options }) });
	}
	wakeParkedGates(now: number): Promise<readonly RunId[]> {
		return this.#mutate({ op: "wakeParkedGates", now });
	}
	compact(ctx: Context = context): Promise<{ readonly beforeBytes: number; readonly afterBytes: number }> {
		if (this.#readOnly) return Promise.reject(new JsonlJournalReadOnlyError());
		if (this.#closed || this.#poisoned) return Promise.reject(new Error("JSONL journal backend is closed"));
		const run = async (): Promise<{ readonly beforeBytes: number; readonly afterBytes: number }> => {
			if (this.#closed || this.#poisoned) throw new Error("JSONL journal backend is closed");
			const beforeBytes = this.#validByteLength;
			const read = await this.#fs.readBinaryFile(this.#mainPath, ctx);
			if (!read.ok) {
				if (read.error.code === "not_found") return { beforeBytes: 0, afterBytes: 0 };
				throw new Error(`JSONL compact read failed: ${read.error.message}`);
			}
			const text = decoder.decode(read.value.subarray(0, beforeBytes));
			const frames: JournalFrame[] = [];
			for (const line of text.split("\n")) {
				if (!line) continue;
				frames.push((JSON.parse(line) as WireEnvelope).frame);
			}
			const kept = compactJournalFrames(frames, this.#mem.state.records).map(
				(frame) => `${JSON.stringify({ v: 1, ok: true, frame })}\n`,
			);
			const compactedBytes = encoder.encode(kept.join(""));
			const tmpPath = `${this.#mainPath}.tmp`;
			try {
				const written = await this.#fs.writeFile(tmpPath, compactedBytes, ctx);
				if (!written.ok) throw new Error(`JSONL compact write failed: ${written.error.message}`);
				const flushed = await this.#fs.flushFile(tmpPath, ctx);
				if (!flushed.ok) throw new Error(`JSONL compact flush failed: ${flushed.error.message}`);
				const renamed = await this.#fs.renameFile(tmpPath, this.#mainPath, ctx);
				if (!renamed.ok) throw new Error(`JSONL compact rename failed: ${renamed.error.message}`);
			} catch (error) {
				await this.#fs.remove(tmpPath, { force: true }, ctx);
				throw error;
			}
			this.#validByteLength = compactedBytes.byteLength;
			return { beforeBytes, afterBytes: compactedBytes.byteLength };
		};
		const next = this.#writeQueue.then(run, run);
		this.#writeQueue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}
	async close(): Promise<void> {
		this.#closed = true;
		await this.#writeQueue;
		await this.#releaseLock?.();
	}
}

export function jsonlBackend(
	directory: string,
	fs: FileSystem,
	options: JsonlJournalBackendOptions = {},
	ctx: Context = context,
): Promise<JsonlJournalBackend> {
	return JsonlJournalBackend.open(directory, fs, options, ctx);
}

export async function jsonlStore(
	directory: string,
	fs: FileSystem,
	options: JsonlJournalBackendOptions = {},
	ctx: Context = context,
): Promise<EventStore & { close(): Promise<void> }> {
	const backend = await JsonlJournalBackend.open(directory, fs, options, ctx);
	return { ...backend.events, close: () => backend.close() };
}

export type { RecordEntry };
