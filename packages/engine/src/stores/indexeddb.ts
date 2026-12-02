import type { JsonValue } from "@evu/core/json";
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
} from "../index.ts";
import {
	applyJournalFrame,
	cloneAndValidateFrame,
	compactJournalFrames,
	type JournalFrame,
	shouldPersistFrame,
} from "./journal-frames.ts";

export interface IndexedDbLockManager {
	request<T>(
		name: string,
		options: { readonly mode?: "exclusive" | "shared"; readonly ifAvailable?: boolean },
		callback: (lock: unknown | null) => Promise<T> | T,
	): Promise<T>;
}

export interface IndexedDbJournalBackendOptions {
	readonly indexedDB?: IDBFactory;
	readonly locks?: IndexedDbLockManager;
	readonly readOnly?: boolean;
	readonly now?: () => number;
}

export class IndexedDbJournalReadOnlyError extends Error {
	constructor() {
		super("IndexedDB journal backend is open read-only");
		this.name = "IndexedDbJournalReadOnlyError";
	}
}

export class IndexedDbJournalLockedError extends Error {
	readonly databaseName: string;
	constructor(databaseName: string) {
		super(`IndexedDB journal "${databaseName}" is already open for writing in another tab or handle`);
		this.name = "IndexedDbJournalLockedError";
		this.databaseName = databaseName;
	}
}

const FRAMES_STORE = "ark_frames";
const WRITER_LOCK_PREFIX = "ark:indexeddb:writer:";
const activeWritersByFactory = new WeakMap<IDBFactory, Set<string>>();

function resolveLockManager(options: IndexedDbJournalBackendOptions): IndexedDbLockManager | undefined {
	if (options.locks !== undefined) return options.locks;
	if (options.indexedDB !== undefined && options.indexedDB !== globalThis.indexedDB) {
		return undefined;
	}
	const nav = (globalThis as { readonly navigator?: { readonly locks?: IndexedDbLockManager } }).navigator;
	return nav?.locks;
}

async function acquireWriterLock(
	factory: IDBFactory,
	name: string,
	locks: IndexedDbLockManager | undefined,
): Promise<() => Promise<void>> {
	let releaseWebLock: (() => Promise<void>) | undefined;
	if (locks !== undefined) {
		const acquired = Promise.withResolvers<boolean>();
		const release = Promise.withResolvers<void>();
		const lockDone = locks.request(`${WRITER_LOCK_PREFIX}${name}`, { mode: "exclusive", ifAvailable: true }, (lock) => {
			if (!lock) {
				acquired.resolve(false);
				return;
			}
			acquired.resolve(true);
			return release.promise;
		});
		const lockRequest = lockDone.then(
			() => undefined,
			(error) => {
				acquired.reject(error);
			},
		);
		const gotLock = await acquired.promise;
		if (!gotLock) {
			await lockRequest;
			throw new IndexedDbJournalLockedError(name);
		}
		releaseWebLock = async () => {
			release.resolve();
			await lockRequest;
		};
	}

	let active = activeWritersByFactory.get(factory);
	if (!active) {
		active = new Set();
		activeWritersByFactory.set(factory, active);
	}
	if (active.has(name)) {
		await releaseWebLock?.();
		throw new IndexedDbJournalLockedError(name);
	}
	active.add(name);

	let releasePromise: Promise<void> | undefined;
	return () => {
		if (!releasePromise) {
			releasePromise = Promise.resolve()
				.then(() => releaseWebLock?.())
				.finally(() => {
					active.delete(name);
				});
		}
		return releasePromise;
	};
}

function openDatabase(factory: IDBFactory, name: string): Promise<IDBDatabase> {
	return new Promise((resolve, reject) => {
		let rejected = false;
		const req = factory.open(name, 1);
		req.onupgradeneeded = () => {
			const db = req.result;
			if (!db.objectStoreNames.contains(FRAMES_STORE)) {
				db.createObjectStore(FRAMES_STORE, { keyPath: "seq", autoIncrement: true });
			}
		};
		req.onblocked = () => {
			rejected = true;
			reject(new Error(`IndexedDB open blocked for ${name}`));
		};
		req.onsuccess = () => {
			if (rejected) {
				req.result.close();
				return;
			}
			resolve(req.result);
		};
		req.onerror = () => {
			rejected = true;
			reject(req.error ?? new Error(`Failed to open IndexedDB ${name}`));
		};
	});
}

function readAllFrames(db: IDBDatabase): Promise<readonly { readonly seq: number; readonly frame: JournalFrame }[]> {
	return new Promise((resolve, reject) => {
		const tx = db.transaction(FRAMES_STORE, "readonly");
		const store = tx.objectStore(FRAMES_STORE);
		const req = store.getAll();
		req.onsuccess = () => resolve(req.result as { readonly seq: number; readonly frame: JournalFrame }[]);
		req.onerror = () => reject(req.error ?? new Error("IndexedDB read failed"));
	});
}

function appendFrameToIdb(db: IDBDatabase, frame: JournalFrame): Promise<void> {
	return new Promise((resolve, reject) => {
		const tx = db.transaction(FRAMES_STORE, "readwrite", { durability: "strict" });
		const store = tx.objectStore(FRAMES_STORE);
		store.add({ frame });
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error ?? new Error("IndexedDB write transaction failed"));
		tx.onabort = () => reject(tx.error ?? new Error("IndexedDB write transaction aborted"));
	});
}

function replaceFramesInIdb(db: IDBDatabase, frames: readonly JournalFrame[]): Promise<void> {
	return new Promise((resolve, reject) => {
		const tx = db.transaction(FRAMES_STORE, "readwrite", { durability: "strict" });
		const store = tx.objectStore(FRAMES_STORE);
		store.clear();
		for (const frame of frames) {
			store.add({ frame });
		}
		tx.oncomplete = () => resolve();
		tx.onerror = () => reject(tx.error ?? new Error("IndexedDB compact transaction failed"));
		tx.onabort = () => reject(tx.error ?? new Error("IndexedDB compact transaction aborted"));
	});
}

export class IndexedDbJournalBackend implements JournalBackend {
	readonly capabilities: EngineCapabilities = {
		durable: true,
		atomicEffects: true,
		durableMarkers: "fsync",
		timers: "in-process",
		multiNodeLeases: false,
		transactionalAdmit: false,
		supportsForks: true,
		supportsReplayDivergence: true,
		supportsConditionalSnapshots: true,
	};
	readonly events: EventStore;
	readonly now: () => number;

	readonly #db: IDBDatabase;
	readonly #readOnly: boolean;
	readonly #releaseLock: (() => Promise<void>) | undefined;
	readonly #mem: MemoryJournalBackend;
	#replayClock: number | undefined;
	#writeQueue: Promise<void> = Promise.resolve();
	#closed = false;
	#poisoned = false;

	private constructor(db: IDBDatabase, options: IndexedDbJournalBackendOptions, releaseLock?: () => Promise<void>) {
		this.#db = db;
		this.#readOnly = options.readOnly === true;
		this.#releaseLock = releaseLock;
		db.onversionchange = () => {
			this.#closed = true;
			db.close();
			void this.#releaseLock?.();
		};
		const baseNow = options.now ?? (() => Date.now());
		this.now = baseNow;
		this.#mem = new MemoryJournalBackend({ now: () => this.#replayClock! });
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

	/** Resolves after deletion. Open connections can delay settlement until they close. */
	static delete(name: string, indexedDB?: IDBFactory): Promise<void> {
		const factory = indexedDB ?? globalThis.indexedDB;
		if (!factory) return Promise.reject(new Error("IndexedDB factory is not available in this runtime"));
		return new Promise((resolve, reject) => {
			const req = factory.deleteDatabase(name);
			req.onsuccess = () => resolve();
			req.onerror = () => reject(req.error ?? new Error(`Failed to delete IndexedDB ${name}`));
		});
	}

	static async open(name: string, options: IndexedDbJournalBackendOptions = {}): Promise<IndexedDbJournalBackend> {
		const factory = options.indexedDB ?? globalThis.indexedDB;
		if (!factory) throw new Error("IndexedDB factory is not available in this runtime");
		const releaseLock =
			options.readOnly === true ? undefined : await acquireWriterLock(factory, name, resolveLockManager(options));
		let db: IDBDatabase | undefined;
		try {
			db = await openDatabase(factory, name);
			const backend = new IndexedDbJournalBackend(db, options, releaseLock);
			const rows = await readAllFrames(db);
			for (const row of rows) {
				const validated = cloneAndValidateFrame(row.frame);
				await applyJournalFrame(backend.#mem, validated, (now) => {
					backend.#replayClock = now;
				});
			}
			return backend;
		} catch (error) {
			db?.close();
			await releaseLock?.();
			throw error;
		}
	}

	#read<R>(fn: () => Promise<R>): Promise<R> {
		return this.#writeQueue.then(() => {
			if (this.#poisoned) throw new Error("IndexedDbJournalBackend is poisoned after persist failure");
			if (this.#closed) throw new Error("IndexedDbJournalBackend is closed");
			return fn();
		});
	}

	#mutate<R>(rawFrame: JournalFrame): Promise<R> {
		if (this.#closed) return Promise.reject(new Error("IndexedDbJournalBackend is closed"));
		if (this.#readOnly) return Promise.reject(new IndexedDbJournalReadOnlyError());
		let frame: JournalFrame;
		try {
			frame = cloneAndValidateFrame(rawFrame);
		} catch (error) {
			return Promise.reject(error);
		}
		const run = async (): Promise<R> => {
			if (this.#poisoned) throw new Error("IndexedDbJournalBackend is poisoned after persist failure");
			if (this.#closed) throw new Error("IndexedDbJournalBackend is closed");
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
			try {
				await appendFrameToIdb(this.#db, frame);
			} catch (error) {
				this.#poisoned = true;
				this.#closed = true;
				this.#db.close();
				await this.#releaseLock?.();
				throw error;
			}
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
	compact(): Promise<{ readonly beforeFrames: number; readonly afterFrames: number }> {
		if (this.#readOnly) return Promise.reject(new IndexedDbJournalReadOnlyError());
		if (this.#closed || this.#poisoned) return Promise.reject(new Error("IndexedDbJournalBackend is closed"));
		const run = async (): Promise<{ readonly beforeFrames: number; readonly afterFrames: number }> => {
			if (this.#closed || this.#poisoned) throw new Error("IndexedDbJournalBackend is closed");
			const rows = await readAllFrames(this.#db);
			const kept = compactJournalFrames(
				rows.map((r) => r.frame),
				this.#mem.state.records,
			);
			await replaceFramesInIdb(this.#db, kept);
			return { beforeFrames: rows.length, afterFrames: kept.length };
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
		this.#db.close();
		await this.#releaseLock?.();
	}
}

export function indexedDbBackend(
	name: string,
	options: IndexedDbJournalBackendOptions = {},
): Promise<IndexedDbJournalBackend> {
	return IndexedDbJournalBackend.open(name, options);
}

export async function indexedDbStore(
	name: string,
	options: IndexedDbJournalBackendOptions = {},
): Promise<EventStore & { close(): Promise<void> }> {
	const backend = await IndexedDbJournalBackend.open(name, options);
	return { ...backend.events, close: () => backend.close() };
}
