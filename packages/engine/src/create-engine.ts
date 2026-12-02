import type { JsonValue } from "@evu/core/json";
import type { TelemetryContext } from "@evu/telemetry";
import {
	DuplicateStepKeyError,
	LeaseLostError,
	PreconditionFailedError,
	ReplayDivergenceError,
	RunSuspendedError,
	serializeError,
} from "./errors.ts";
import { composeMiddleware } from "./middleware.ts";
import {
	ActiveInvocation,
	ENGINE_CLOSED,
	initAllFrameStorage,
	toCancelReason,
	toRunSummary,
	type JournalStepHost,
} from "./runner/invocation.ts";
import { ABORT_HOOK_PATCH } from "./stores/run-policy.ts";
import { createJournalStepContext } from "./runner/step-context.ts";
import { createEngineTelemetryMetrics, recordSpanEvent, type EngineTelemetryInstruments } from "./telemetry.ts";
import type {
	AdmitResult,
	AppendRange,
	EvuEngine,
	CancelReason,
	CommitEffect,
	EngineCapabilities,
	EngineMiddleware,
	EventStore,
	ExecutionDriver,
	InboxRecord,
	InspectCapability,
	JournalBackend,
	JournalEngineOptions,
	JournalRecord,
	RequestId,
	RunHandler,
	RunId,
	RunOutcome,
	RunRecord,
	RunSummary,
	SetTimer,
	SignalDeliverResult,
	StartRunRequest,
	StreamId,
	SubmissionDraft,
	TransactionalAdmit,
} from "./types.ts";

interface RunWaiter {
	readonly resolve: (outcome: RunOutcome) => void;
	readonly reject: (error: unknown) => void;
}

export class JournalEngineImpl implements EvuEngine {
	readonly capabilities: EngineCapabilities;
	readonly events: EventStore;
	readonly execution: ExecutionDriver;
	readonly inspect: InspectCapability;

	readonly #backend: JournalBackend;
	readonly #ownerId: string;
	readonly #leaseMs: number;
	readonly #leaseRenewMs: number;
	readonly #pollIntervalMs: number | undefined;
	readonly #multiNode: boolean;
	readonly #closeBackendOnClose: boolean;
	readonly #now: () => number;
	readonly #setTimer?: SetTimer;
	readonly #middleware: EngineMiddleware;
	readonly #telemetry?: TelemetryContext;
	readonly #telemetryMetrics?: EngineTelemetryInstruments;
	readonly #onEventsAppended?: (streamId: StreamId, range: AppendRange) => void;
	readonly #handlers = new Map<string, RunHandler<JsonValue, JsonValue>>();
	readonly #activeInvocations = new Map<RunId, ActiveInvocation>();
	readonly #activePromises = new Map<RunId, Promise<void>>();
	readonly #runWaiters = new Map<RunId, Set<RunWaiter>>();
	readonly #wakeListeners = new Set<(nextWakeAt: number | undefined) => void>();
	readonly #activeStepTimers = new Set<ReturnType<typeof setTimeout>>();
	#wakeTimer: ReturnType<typeof setTimeout> | undefined;
	#wakeCancel: (() => void) | undefined;
	#wakeGen = 0;
	#pollTimer: ReturnType<typeof setInterval> | undefined;
	#pumpPromise: Promise<void> | undefined;
	#closePromise: Promise<void> | undefined;
	#localRegistryVersion = 0;
	#scheduling = false;
	#pumpQueued = false;
	#pumping = false;
	#closed = false;
	#crashed = false;
	readonly #notifiedEndedRuns = new Set<RunId>();
	readonly #pendingControlOps = new Set<Promise<void>>();
	readonly #stepHost: JournalStepHost;

	constructor(backend: JournalBackend, options: JournalEngineOptions = {}) {
		this.#backend = backend;
		this.capabilities = backend.capabilities;
		this.events = backend.events;
		this.#ownerId = options.ownerId ?? `worker_${globalThis.crypto.randomUUID().slice(0, 8)}`;
		const leaseMs = options.leaseMs ?? 30_000;
		if (!Number.isFinite(leaseMs) || leaseMs <= 0) {
			throw new RangeError(`leaseMs must be a positive finite number; got ${leaseMs}`);
		}
		const leaseRenewMs = options.leaseRenewMs ?? Math.max(50, Math.floor(leaseMs / 3));
		if (Number.isNaN(leaseRenewMs) || leaseRenewMs <= 0) {
			throw new RangeError(`leaseRenewMs must be a positive number; got ${leaseRenewMs}`);
		}
		this.#leaseMs = leaseMs;
		this.#leaseRenewMs = leaseRenewMs;
		this.#pollIntervalMs =
			options.pollIntervalMs !== undefined && Number.isFinite(options.pollIntervalMs) && options.pollIntervalMs > 0
				? options.pollIntervalMs
				: undefined;
		this.#multiNode = options.multiNode === true;
		this.#closeBackendOnClose = options.closeBackendOnClose !== false;
		this.#now = options.now ?? backend.now ?? (() => Date.now());
		this.#setTimer = options.setTimer;
		this.#middleware = composeMiddleware(options.middleware ?? []);
		this.#telemetry = options.telemetry;
		this.#telemetryMetrics = createEngineTelemetryMetrics(options.telemetry);
		this.#onEventsAppended = options.onEventsAppended;

		this.inspect = {
			getJournal: (runId) => this.#backend.getJournal(runId),
			getRunRecord: (runId) => this.#backend.getRun(runId),
		};

		this.execution = {
			registerHandler: <I extends JsonValue = JsonValue, R extends JsonValue = JsonValue>(
				handler: RunHandler<I, R>,
			) => {
				this.#handlers.set(handler.name, handler as unknown as RunHandler<JsonValue, JsonValue>);
				if (this.#scheduling) this.#schedulePump();
			},
			unregisterHandler: (name: string) => {
				this.#handlers.delete(name);
			},
			isHandlerCurrent: (handler: RunHandler) => this.#handlers.get(handler.name) === handler,
			getHandlerInfo: (name: string) => {
				const handler = this.#handlers.get(name);
				if (!handler) return undefined;
				return {
					version: handler.version,
					...(handler.replayCompatibleWith ? { replayCompatibleWith: handler.replayCompatibleWith } : {}),
					hasMigrate: typeof handler.migrate === "function",
				};
			},
			submit: async (draft: SubmissionDraft): Promise<AdmitResult> => {
				this.#assertOpen();
				const result = await this.#backend.submitInbox(draft, this.#now());
				if (this.#scheduling) this.#schedulePump();
				return result;
			},
			startRun: async (spec: StartRunRequest) => {
				this.#assertOpen();
				const result = await this.#backend.startRun(spec, this.#now());
				if (this.#scheduling) this.#schedulePump();
				return result;
			},
			signal: async (
				runId: RunId,
				name: string,
				requestId: RequestId,
				payload: JsonValue,
			): Promise<SignalDeliverResult> => {
				this.#assertOpen();
				const result = await this.#backend.deliverSignal(runId, name, requestId, payload, this.#now());
				if (result === "delivered" && this.#scheduling) this.#schedulePump();
				return result;
			},
			cancel: (
				runId: RunId,
				reason: CancelReason = "run_cancelled",
				opts?: { readonly cascadeBackground?: boolean },
			): Promise<void> => this.#runCancellation(reason, (now) => this.#backend.cancelRun(runId, reason, now, opts)),
			cancelStream: (
				streamId: StreamId,
				reason: CancelReason = "conversation_aborted",
				opts?: { readonly background?: boolean },
			): Promise<void> =>
				this.#trackControlOp(async () => {
					this.#assertOpen();
					const affected = await this.#backend.cancelStream(streamId, reason, this.#now(), opts);
					await this.#handleAffectedRuns(affected, reason);
					if (this.#scheduling) this.#schedulePump();
				}),
			resume: async (): Promise<void> => {
				this.#assertOpen();
				this.#scheduling = true;
				this.#ensurePollTimer();
				await this.#pump();
			},
			inspect: async (): Promise<readonly RunSummary[]> => {
				const runs = await this.#backend.listRuns();
				return runs.map(toRunSummary);
			},
			getRun: async (runId: RunId): Promise<RunSummary | undefined> => {
				const run = await this.#backend.getRun(runId);
				return run ? toRunSummary(run) : undefined;
			},
			waitForRun: <R extends JsonValue = JsonValue>(runId: RunId, signal?: AbortSignal): Promise<RunOutcome<R>> => {
				return this.#waitForRun<R>(runId, signal);
			},
			listInbox: (targetKind: "stream" | "run", targetId: string, state?: InboxRecord["state"]) => {
				return this.#backend.listInbox(targetKind, targetId, state);
			},
			withdrawInbox: async (ids, reason) => {
				this.#assertOpen();
				if (ids.length === 0) return;
				await this.#backend.withdrawInbox?.(ids, reason);
			},
			wake: async () => {
				const active = await this.#backend.countActiveRuns();
				const nextWakeAt = await this.#backend.getNextWakeAt(this.#now());
				return { active, ...(nextWakeAt === undefined ? {} : { nextWakeAt }) };
			},
			onWake: (listener: (nextWakeAt: number | undefined) => void) => {
				this.#wakeListeners.add(listener);
				return () => {
					this.#wakeListeners.delete(listener);
				};
			},
			notifyRegistryChanged: async (): Promise<void> => {
				this.#assertOpen();
				this.#localRegistryVersion++;
				const woken = await this.#backend.wakeParkedGates(this.#now());
				if (woken.length > 0 && this.#scheduling) this.#schedulePump();
			},
			resolveFault: (runId: RunId, action: "retry" | "abandon"): Promise<void> =>
				this.#trackControlOp(async () => {
					this.#assertOpen();
					const before = await this.#backend.getRun(runId);
					const cancelledChildren = await this.#backend.resolveFault(runId, action, this.#now());
					if (cancelledChildren && cancelledChildren.length > 0) {
						await this.#handleAffectedRuns(cancelledChildren, "run_cancelled");
					}
					if (before?.state === "faulted") {
						const updated = await this.#backend.getRun(runId);
						if (updated?.state === "terminal" && updated.outcome) {
							this.#resolveWaiters(runId, updated.outcome);
							this.#notifyRunEnd(updated, updated.outcome);
						}
					}
					if (this.#scheduling) this.#schedulePump();
				}),
		};
		this.#stepHost = {
			backend: this.#backend,
			middleware: this.#middleware,
			...(this.#telemetry !== undefined ? { telemetry: this.#telemetry } : {}),
			...(this.#telemetryMetrics !== undefined ? { telemetryMetrics: this.#telemetryMetrics } : {}),
			now: this.#now,
			currentTime: () => this.#currentTime(),
			isCrashed: () => this.#crashed,
			getLocalRegistryVersion: () => this.#localRegistryVersion,
			flushPendingPatches: (inv, lockUncertain) => this.#flushPendingPatches(inv, lockUncertain),
			afterStepCommitted: (committed, effects) => this.#afterStepCommitted(committed, effects),
			cancelRunFrom: (caller, runId, reason) =>
				this.#runCancellation(reason, async (now) => {
					if (this.#backend.cancelRunFrom) return this.#backend.cancelRunFrom(caller, runId, reason, now);
					if (this.#multiNode) {
						throw new PreconditionFailedError(
							"The backend must support lease-scoped run cancellation in multi-node mode",
						);
					}
					const current = await this.#backend.getRun(caller.runId);
					if (current?.state !== "running" || current.leaseEpoch !== caller.leaseEpoch) {
						throw new LeaseLostError(caller.runId, caller.leaseEpoch);
					}
					return this.#backend.cancelRun(runId, reason, now);
				}),
			trackStepTimer: (timer) => {
				this.#activeStepTimers.add(timer);
				if (this.#runWaiters.size > 0) timer.ref?.();
				else timer.unref?.();
				return () => {
					this.#activeStepTimers.delete(timer);
					clearTimeout(timer);
				};
			},
			getActiveWaitTargets: (id) => {
				const active = this.#activeInvocations.get(id);
				if (!active) return [];
				const targets: RunId[] = [];
				for (const wait of active.blockedWaits) {
					if (wait.kind === "children") targets.push(...wait.childRunIds);
				}
				for (const pendingIds of active.pendingWaitTargets) {
					targets.push(...pendingIds);
				}
				return targets;
			},
		};
	}

	async init(): Promise<void> {
		await initAllFrameStorage();
		if (this.#multiNode) {
			await this.#backend.reopen(this.#now(), this.#ownerId);
		} else {
			await this.#backend.reopen(this.#now());
		}
	}

	close(): Promise<void> {
		if (this.#closePromise) return this.#closePromise;
		if (this.#crashed) return Promise.resolve();
		this.#closed = true;
		this.#scheduling = false;
		this.#clearTimers();
		for (const inv of this.#activeInvocations.values()) {
			inv.abortController.abort(ENGINE_CLOSED);
		}
		this.#rejectAllWaiters(new Error("EvuEngine is closed"));
		this.#closePromise = (async () => {
			if (this.#pumpPromise) {
				await this.#pumpPromise;
			}
			await Promise.allSettled([...this.#activePromises.values(), ...this.#pendingControlOps]);
			this.#clearStepTimers();
			this.#notifiedEndedRuns.clear();
			if (this.#closeBackendOnClose) {
				await this.#backend.close?.();
			}
		})();
		return this.#closePromise;
	}

	abortForCrashTest(): void {
		this.#crashed = true;
		this.#closed = true;
		this.#scheduling = false;
		this.#clearTimers();
		this.#clearStepTimers();
		for (const inv of this.#activeInvocations.values()) {
			inv.stopRenew?.();
			inv.finished = true;
			inv.suspended = true;
		}
		this.#rejectAllWaiters(new Error("EvuEngine crashed"));
	}

	async #safeReleaseRun(runId: RunId, leaseEpoch: number): Promise<void> {
		try {
			await this.#backend.releaseRun?.(runId, leaseEpoch, this.#now());
		} catch {}
	}

	#clearWakeTimer(): void {
		this.#wakeGen++;
		if (this.#wakeCancel !== undefined) {
			this.#wakeCancel();
			this.#wakeCancel = undefined;
		}
		if (this.#wakeTimer !== undefined) {
			clearTimeout(this.#wakeTimer);
			this.#wakeTimer = undefined;
		}
	}

	#clearTimers(): void {
		this.#clearWakeTimer();
		if (this.#pollTimer !== undefined) {
			clearInterval(this.#pollTimer);
			this.#pollTimer = undefined;
		}
	}

	#clearStepTimers(): void {
		for (const timer of this.#activeStepTimers) {
			clearTimeout(timer);
		}
		this.#activeStepTimers.clear();
	}

	#ensurePollTimer(): void {
		if (this.#pollIntervalMs === undefined || this.#pollTimer !== undefined) return;
		this.#pollTimer = setInterval(() => this.#schedulePump(), this.#pollIntervalMs);
		this.#pollTimer.unref?.();
	}

	#assertOpen(): void {
		if (this.#closed) throw new Error("EvuEngine is closed");
	}

	#notifyRunStart(run: RunRecord): void {
		try {
			this.#middleware.onRunStart?.(toRunSummary(run));
		} catch {}
	}

	#currentTime(): Promise<number> {
		return this.#backend.currentTime ? this.#backend.currentTime() : Promise.resolve(this.#now());
	}

	#runCancellation(reason: CancelReason, cancel: (now: number) => Promise<readonly RunId[]>): Promise<void> {
		return this.#trackControlOp(async () => {
			this.#assertOpen();
			await this.#handleAffectedRuns(await cancel(this.#now()), reason);
			if (this.#scheduling) this.#schedulePump();
		});
	}

	async #trackControlOp<T>(fn: () => Promise<T>): Promise<T> {
		let release!: () => void;
		const done = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.#pendingControlOps.add(done);
		try {
			return await fn();
		} finally {
			this.#pendingControlOps.delete(done);
			release();
		}
	}

	#notifyRunEnd(run: RunRecord, outcome: RunOutcome): void {
		if (this.#notifiedEndedRuns.has(run.runId)) return;
		this.#notifiedEndedRuns.add(run.runId);
		const pending: Promise<unknown>[] = [...this.#pendingControlOps];
		const active = this.#activePromises.get(run.runId);
		if (active) pending.push(active);
		if (this.#pumpPromise) pending.push(this.#pumpPromise);
		void Promise.allSettled(pending).then(() => {
			this.#notifiedEndedRuns.delete(run.runId);
		});
		try {
			this.#middleware.onRunEnd?.(toRunSummary(run), outcome);
		} catch {}
	}

	async #handleAffectedRuns(runIds: readonly RunId[], reason: CancelReason): Promise<void> {
		for (const id of runIds) {
			const inv = this.#activeInvocations.get(id);
			if (inv) inv.abortController.abort(reason);
			const updated = await this.#backend.getRun(id);
			if (updated?.state === "terminal" && updated.outcome) {
				this.#resolveWaiters(id, updated.outcome);
				if (!inv?.notifiedEnd) {
					if (inv) inv.notifiedEnd = true;
					this.#notifyRunEnd(updated, updated.outcome);
				}
			}
		}
	}

	async #waitForRun<R extends JsonValue>(runId: RunId, signal?: AbortSignal): Promise<RunOutcome<R>> {
		if (signal?.aborted) throw signal.reason;
		if (this.#closed) throw new Error("EvuEngine is closed");
		const existing = await this.#backend.getRun(runId);
		if (this.#closed) throw new Error("EvuEngine is closed");
		if (signal?.aborted) throw signal.reason;
		if (!existing) {
			throw new Error(`Run ${runId} not found`);
		}
		if (existing.state === "terminal" && existing.outcome) {
			return existing.outcome as RunOutcome<R>;
		}
		if (existing.state === "faulted") {
			throw new Error(`Run ${runId} faulted: ${existing.fault!.message}`);
		}
		if (!this.#scheduling) {
			this.#scheduling = true;
			this.#ensurePollTimer();
			this.#schedulePump();
		}
		return new Promise<RunOutcome<R>>((resolve, reject) => {
			const removeWaiter = (w: RunWaiter) => {
				const current = this.#runWaiters.get(runId);
				if (current) {
					current.delete(w);
					if (current.size === 0) this.#runWaiters.delete(runId);
				}
				this.#syncWakeTimerRef();
			};
			const onAbort = () => {
				removeWaiter(waiter);
				reject(signal!.reason);
			};
			const waiter: RunWaiter = {
				resolve: (outcome) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(outcome as RunOutcome<R>);
				},
				reject: (error) => {
					signal?.removeEventListener("abort", onAbort);
					reject(error);
				},
			};
			let set = this.#runWaiters.get(runId);
			if (!set) {
				set = new Set();
				this.#runWaiters.set(runId, set);
			}
			set.add(waiter);
			this.#syncWakeTimerRef();
			signal?.addEventListener("abort", onAbort, { once: true });
			if (!this.#activeInvocations.has(runId)) {
				this.#schedulePump();
			}

			void this.#backend
				.getRun(runId)
				.then((run) => {
					if (!run) {
						removeWaiter(waiter);
						waiter.reject(new Error(`Run ${runId} not found`));
					} else if (run.state === "terminal" && run.outcome) {
						removeWaiter(waiter);
						waiter.resolve(run.outcome);
					} else if (run.state === "faulted") {
						removeWaiter(waiter);
						waiter.reject(new Error(`Run ${runId} faulted: ${run.fault!.message}`));
					}
				})
				.catch((error) => {
					removeWaiter(waiter);
					waiter.reject(error);
				});
		});
	}

	#resolveWaiters(runId: RunId, outcome: RunOutcome): void {
		const set = this.#runWaiters.get(runId);
		if (!set) return;
		this.#runWaiters.delete(runId);
		this.#syncWakeTimerRef();
		for (const waiter of set) waiter.resolve(outcome);
	}

	#rejectWaiters(runId: RunId, error: Error): void {
		const set = this.#runWaiters.get(runId);
		if (!set) return;
		this.#runWaiters.delete(runId);
		this.#syncWakeTimerRef();
		for (const waiter of set) waiter.reject(error);
	}

	#rejectAllWaiters(error: Error): void {
		for (const [runId, set] of [...this.#runWaiters.entries()]) {
			this.#runWaiters.delete(runId);
			for (const waiter of set) waiter.reject(error);
		}
		this.#syncWakeTimerRef();
	}

	#schedulePump(): void {
		if (this.#closed || !this.#scheduling || this.#pumpQueued) return;
		this.#pumpQueued = true;
		queueMicrotask(() => {
			this.#pumpQueued = false;
			void this.#pump();
		});
	}

	async #pump(): Promise<void> {
		if (this.#closed || !this.#scheduling) return;
		if (this.#pumping) {
			this.#pumpQueued = true;
			return this.#pumpPromise;
		}
		this.#pumping = true;
		const runPump = async () => {
			let anyProgress = false;
			try {
				while (!this.#closed && this.#scheduling) {
					const now = this.#now();
					const candidates = await this.#backend.findRunnableRuns(now);
					let progressed = false;
					for (const candidate of candidates) {
						if (this.#closed || !this.#scheduling) break;
						if (candidate.state === "completing") {
							const drained = await this.#backend.drainCompletingRun(candidate.runId, this.#now());
							if (drained) {
								progressed = true;
								anyProgress = true;
								const done = (await this.#backend.getRun(candidate.runId))!;
								this.#resolveWaiters(done.runId, done.outcome!);
								this.#notifyRunEnd(done, done.outcome!);
							}
							continue;
						}
						if (this.#activePromises.has(candidate.runId)) continue;
						const handler = this.#handlers.get(candidate.handlerName);
						if (!handler) continue;
						const claimed = await this.#backend.claimRun(candidate.runId, this.#ownerId, this.#leaseMs, this.#now());
						if (!claimed) {
							const afterClaim = await this.#backend.getRun(candidate.runId);
							if (afterClaim && afterClaim.state === "terminal" && afterClaim.outcome) {
								progressed = true;
								anyProgress = true;
								this.#resolveWaiters(afterClaim.runId, afterClaim.outcome);
								this.#notifyRunEnd(afterClaim, afterClaim.outcome);
							}
							continue;
						}
						if (this.#closed) {
							await this.#safeReleaseRun(claimed.runId, claimed.leaseEpoch);
							break;
						}
						progressed = true;
						anyProgress = true;
						this.#launchRun(claimed, handler);
					}
					await this.#reconcileExternalWaiters();
					if (!progressed && !this.#pumpQueued) break;
					this.#pumpQueued = false;
				}
				await this.#armWakeTimer(anyProgress);
			} catch {
				if (!this.#closed && this.#scheduling) {
					this.#armBackoffTimer(50);
				}
			} finally {
				this.#pumping = false;
				this.#pumpPromise = undefined;
				if (this.#pumpQueued && !this.#closed && this.#scheduling) {
					this.#pumpQueued = false;
					this.#schedulePump();
				}
			}
		};
		this.#pumpPromise = runPump();
		return this.#pumpPromise;
	}

	async #reconcileExternalWaiters(): Promise<void> {
		if (this.#runWaiters.size === 0) return;
		for (const runId of [...this.#runWaiters.keys()]) {
			const run = await this.#backend.getRun(runId);
			if (!run) {
				this.#rejectWaiters(runId, new Error(`Run ${runId} not found`));
			} else if (run.state === "terminal" && run.outcome) {
				this.#resolveWaiters(runId, run.outcome);
			} else if (run.state === "faulted") {
				this.#rejectWaiters(runId, new Error(`Run ${runId} faulted: ${run.fault!.message}`));
			}
		}
	}

	#syncWakeTimerRef(): void {
		const keepAlive = this.#runWaiters.size > 0;
		if (this.#wakeTimer) {
			if (keepAlive) this.#wakeTimer.ref?.();
			else this.#wakeTimer.unref?.();
		}
		for (const timer of this.#activeStepTimers) {
			if (keepAlive) timer.ref?.();
			else timer.unref?.();
		}
	}

	#armBackoffTimer(delayMs: number): void {
		this.#clearWakeTimer();
		const gen = this.#wakeGen;
		if (this.#setTimer) {
			this.#wakeCancel = this.#setTimer(
				() => {
					if (gen !== this.#wakeGen) return;
					this.#wakeCancel = undefined;
					this.#schedulePump();
				},
				delayMs,
				{ background: this.#runWaiters.size === 0 },
			);
			return;
		}
		this.#wakeTimer = setTimeout(() => {
			this.#wakeTimer = undefined;
			this.#schedulePump();
		}, delayMs);
		this.#syncWakeTimerRef();
	}

	async #armWakeTimer(progressed: boolean): Promise<void> {
		if (this.#closed) return;
		const now = await this.#currentTime();
		const nextWakeAt = await this.#backend.getNextWakeAt(now);
		if (this.#closed) return;
		for (const listener of [...this.#wakeListeners]) {
			try {
				listener(nextWakeAt);
			} catch {}
		}
		if (this.#closed) return;
		const hasExternalWaiter = [...this.#runWaiters.keys()].some((id) => !this.#activeInvocations.has(id));
		if (nextWakeAt === undefined) {
			if (hasExternalWaiter) {
				this.#armBackoffTimer(Math.min(this.#pollIntervalMs ?? 250, 250));
				return;
			}
			this.#clearWakeTimer();
			return;
		}
		const rawDelay = nextWakeAt - now;
		let delay = rawDelay <= 0 ? (progressed ? 0 : 50) : Math.min(rawDelay, 2_147_483_647);
		if (hasExternalWaiter) {
			delay = Math.min(delay, this.#pollIntervalMs ?? 250);
		}
		this.#armBackoffTimer(delay);
	}

	#launchRun(run: RunRecord, handler: RunHandler<JsonValue, JsonValue>): void {
		const promise = this.#executeRun(run, handler)
			.catch(async (error) => {
				if (this.#crashed || error instanceof LeaseLostError || error instanceof RunSuspendedError) return;
				try {
					const serialized = serializeError(error);
					await this.#backend.faultRun(run.runId, run.leaseEpoch, serialized, this.#now());
					this.#rejectWaiters(run.runId, new Error(`Run ${run.runId} faulted: ${serialized.message}`));
				} catch {}
			})
			.finally(() => {
				this.#activePromises.delete(run.runId);
				this.#activeInvocations.delete(run.runId);
				if (!this.#closed && this.#scheduling) this.#schedulePump();
			});
		this.#activePromises.set(run.runId, promise);
	}

	async #flushPendingPatches(inv: ActiveInvocation, lockUncertain = true): Promise<void> {
		if (lockUncertain) inv.lockObservedUncertainSteps();
		if (inv.pendingPatches.size === 0) return;
		for (const patchId of [...inv.pendingPatches]) {
			await this.#backend.addRunPatch(inv.run.runId, inv.run.leaseEpoch, patchId);
			inv.pendingPatches.delete(patchId);
		}
	}

	#afterStepCommitted(committed: JournalRecord, effects: readonly CommitEffect[]): void {
		if (this.#onEventsAppended && committed.appendRanges) {
			for (const range of committed.appendRanges) {
				try {
					this.#onEventsAppended(range.streamId, range);
				} catch {}
			}
		}
		if (this.#scheduling && effects.some((e) => e.kind === "signal" || e.kind === "child.start")) {
			this.#schedulePump();
		}
	}

	async #finalizeCompletion(run: RunRecord, outcome: RunOutcome, inv?: ActiveInvocation): Promise<void> {
		let doneState: { readonly state: "completing" | "terminal"; readonly cancelledChildren?: readonly RunId[] };
		try {
			doneState = await this.#backend.completeRun(run.runId, run.leaseEpoch, outcome, this.#now());
		} catch (error) {
			if (error instanceof LeaseLostError) return;
			throw error;
		}
		if (doneState.cancelledChildren && doneState.cancelledChildren.length > 0) {
			const reason: CancelReason = outcome.status === "cancelled" ? outcome.reason : "run_cancelled";
			await this.#handleAffectedRuns(doneState.cancelledChildren, reason);
		}
		if (doneState.state === "terminal") {
			this.#resolveWaiters(run.runId, outcome);
			const done = (await this.#backend.getRun(run.runId))!;
			if (!inv?.notifiedEnd) {
				if (inv) inv.notifiedEnd = true;
				this.#notifyRunEnd(done, outcome);
			}
		}
	}

	async #tryFaultRun(run: RunRecord, error: unknown, runSpan?: TelemetryContext, codeOverride?: string): Promise<void> {
		const base = serializeError(error);
		const serialized = codeOverride ? { ...base, code: codeOverride } : base;
		recordSpanEvent(runSpan ?? this.#telemetry, "run.fault", { "evu.error": serialized.message });
		this.#telemetryMetrics?.faults.add(1, { "evu.handler": run.handlerName });
		try {
			await this.#backend.faultRun(run.runId, run.leaseEpoch, serialized, this.#now());
			this.#rejectWaiters(run.runId, new Error(`Run ${run.runId} faulted: ${serialized.message}`));
		} catch (e) {
			if (e instanceof LeaseLostError) return;
			throw e;
		}
	}

	async #executeRun(run: RunRecord, handler: RunHandler<JsonValue, JsonValue>): Promise<void> {
		this.#telemetryMetrics?.activeRuns.add(1, { "evu.handler": run.handlerName });
		try {
			if (this.#telemetry) {
				await this.#telemetry.startSpan(
					{
						name: "evu.engine.run",
						attributes: {
							"evu.run_id": run.runId,
							"evu.stream_id": run.streamId,
							"evu.handler": run.handlerName,
							"evu.restart_count": run.restartCount,
						},
					},
					(span) => this.#executeRunBody(run, handler, span),
				);
				return;
			}
			await this.#executeRunBody(run, handler, undefined);
		} finally {
			this.#telemetryMetrics?.activeRuns.add(-1, { "evu.handler": run.handlerName });
		}
	}

	async #executeRunBody(
		run: RunRecord,
		handler: RunHandler<JsonValue, JsonValue>,
		runSpan: TelemetryContext | undefined,
	): Promise<void> {
		if (run.cancelRequested && !handler.supportsAbortHook) {
			const outcome: RunOutcome = { status: "cancelled", reason: run.cancelReason! };
			await this.#finalizeCompletion(run, outcome);
			return;
		}

		let effectiveInput: JsonValue = run.input;
		if (run.handlerVersion > 0 && run.handlerVersion !== handler.version) {
			const compatible = handler.replayCompatibleWith?.includes(run.handlerVersion) === true;
			if (run.handlerVersion < handler.version && handler.migrate) {
				try {
					effectiveInput = handler.migrate(run.handlerVersion, run.input);
				} catch (error) {
					await this.#tryFaultRun(run, error, runSpan, "migration_failed");
					return;
				}
			} else if (!compatible) {
				const err = new ReplayDivergenceError(
					run.runId,
					`Handler "${handler.name}" version mismatch: run recorded v${run.handlerVersion}, registered v${handler.version} without ${run.handlerVersion > handler.version ? "replayCompatibleWith" : "migrate or replayCompatibleWith"}`,
				);
				await this.#tryFaultRun(run, err, runSpan);
				return;
			}
		}

		const initialJournal = await this.#backend.getJournal(run.runId);
		if (this.#crashed) return;
		if (this.#closed) {
			await this.#safeReleaseRun(run.runId, run.leaseEpoch);
			return;
		}
		const allFrameStorage = await initAllFrameStorage();

		let resolveSuspend!: () => void;
		const suspendSignalPromise = new Promise<{ readonly tag: "suspended" }>((resolve) => {
			resolveSuspend = () => resolve({ tag: "suspended" });
		});

		const inv = new ActiveInvocation(
			run,
			handler,
			initialJournal,
			() => this.#closed,
			() => {
				inv.suspended = true;
				inv.suspendController.abort("run_suspended");
				resolveSuspend();
			},
			allFrameStorage,
		);
		inv.telemetry = runSpan;
		this.#activeInvocations.set(run.runId, inv);

		const refreshed = await this.#backend.getRun(run.runId);
		if (this.#crashed) return;
		if (this.#closed) {
			await this.#safeReleaseRun(run.runId, run.leaseEpoch);
			return;
		}
		if (!refreshed || refreshed.leaseEpoch !== run.leaseEpoch || refreshed.state !== "running") return;
		if (refreshed.cancelRequested || inv.abortController.signal.aborted) {
			const reason = refreshed.cancelReason ?? toCancelReason(inv.abortController.signal.reason);
			if (!handler.supportsAbortHook) {
				inv.finished = true;
				await this.#finalizeCompletion(refreshed, { status: "cancelled", reason }, inv);
				return;
			}
			inv.abortController.abort(reason);
		}
		if (handler.supportsAbortHook && !refreshed.patches.includes(ABORT_HOOK_PATCH)) {
			inv.patches.add(ABORT_HOOK_PATCH);
			inv.pendingPatches.add(ABORT_HOOK_PATCH);
			await this.#flushPendingPatches(inv);
			if (this.#crashed) return;
			if (this.#closed) {
				await this.#safeReleaseRun(run.runId, run.leaseEpoch);
				return;
			}
		}
		if (run.restartCount === 0 && initialJournal.length === 0) {
			this.#notifyRunStart(run);
		}

		let renewing = false;
		const renewTimer = Number.isFinite(this.#leaseRenewMs)
			? setInterval(() => {
					if (renewing || this.#closed || inv.finished || inv.suspended) return;
					renewing = true;
					void this.#backend
						.renewLease(run.runId, this.#ownerId, run.leaseEpoch, this.#leaseMs, this.#now())
						.then(async (ok) => {
							if (this.#closed || inv.finished || inv.suspended) return;
							if (!ok) {
								inv.abortController.abort(new LeaseLostError(run.runId, run.leaseEpoch));
								return;
							}
							const current = await this.#backend.getRun(run.runId);
							if (current?.cancelRequested && !inv.finished && !inv.suspended) {
								inv.abortController.abort(current.cancelReason!);
							}
						})
						.catch(() => {})
						.finally(() => {
							renewing = false;
						});
				}, this.#leaseRenewMs)
			: undefined;
		renewTimer?.unref?.();
		inv.stopRenew = () => {
			if (renewTimer !== undefined) clearInterval(renewTimer);
		};

		const rootCtx = createJournalStepContext(this.#stepHost, inv, "");

		const runPromise = inv
			.runInAllFrame(undefined, () => {
				try {
					return Promise.resolve(handler.run(rootCtx, effectiveInput));
				} catch (error) {
					return Promise.reject(error);
				}
			})
			.then((value) => {
				inv.assertReplayComplete();
				return { tag: "completed" as const, value };
			})
			.catch((error: unknown) => ({ tag: "rejected" as const, error }));

		try {
			const race = await Promise.race([runPromise, suspendSignalPromise]);

			if (this.#crashed) return;

			if (race.tag === "suspended" || inv.suspended) {
				const { nextState, wakeAt, meta } = inv.buildWaitMeta();
				recordSpanEvent(runSpan, "run.suspend", { "evu.next_state": nextState });
				try {
					inv.checkpointReplaySteps();
					await this.#flushPendingPatches(inv);
					await this.#backend.suspendRun(run.runId, run.leaseEpoch, nextState, wakeAt, meta, await this.#currentTime());
				} catch (error) {
					if (error instanceof LeaseLostError) return;
					throw error;
				}
				return;
			}

			inv.finished = true;

			if (this.#closed) {
				await this.#safeReleaseRun(run.runId, run.leaseEpoch);
				return;
			}

			if (race.tag === "completed") {
				await this.#flushPendingPatches(inv);
				const latest = handler.supportsAbortHook ? undefined : await this.#backend.getRun(run.runId);
				const outcome: RunOutcome = latest?.cancelRequested
					? { status: "cancelled", reason: latest.cancelReason ?? "run_cancelled" }
					: { status: "completed", value: race.value };
				await this.#finalizeCompletion(run, outcome, inv);
				return;
			}

			const error = race.error;
			if (error instanceof LeaseLostError) {
				return;
			}
			if (error instanceof ReplayDivergenceError || error instanceof DuplicateStepKeyError) {
				await this.#tryFaultRun(run, error, runSpan);
				return;
			}
			const latestRun = await this.#backend.getRun(run.runId);
			const outcome: RunOutcome = latestRun?.cancelRequested
				? { status: "cancelled", reason: latestRun.cancelReason! }
				: { status: "failed", error: serializeError(error) };
			await this.#finalizeCompletion(run, outcome, inv);
		} finally {
			inv.stopRenew?.();
			if (!inv.suspendController.signal.aborted) {
				inv.suspendController.abort("run_finished");
			}
			if (!inv.suspended && !inv.abortController.signal.aborted) {
				inv.abortController.abort("run_finished");
			}
		}
	}
}

export interface TransactionalJournalBackend<Tx> extends JournalBackend {
	admitInTransaction(tx: Tx, draft: SubmissionDraft, now: number): Promise<AdmitResult>;
}

function isTransactionalBackend<Tx>(backend: JournalBackend): backend is TransactionalJournalBackend<Tx> {
	return (
		backend.capabilities.transactionalAdmit === true &&
		"admitInTransaction" in backend &&
		typeof (backend as { admitInTransaction?: unknown }).admitInTransaction === "function"
	);
}

export async function createEngine<Tx = never>(
	backend: TransactionalJournalBackend<Tx>,
	options?: JournalEngineOptions,
): Promise<JournalEngineImpl & TransactionalAdmit<Tx>>;
export async function createEngine(backend: JournalBackend, options?: JournalEngineOptions): Promise<JournalEngineImpl>;
export async function createEngine(
	backend: JournalBackend,
	options: JournalEngineOptions = {},
): Promise<JournalEngineImpl> {
	await initAllFrameStorage();
	const engine = new JournalEngineImpl(backend, options);
	if (!options.skipReopen) await engine.init();
	if (isTransactionalBackend<unknown>(backend)) {
		const clock = options.now ?? backend.now ?? (() => Date.now());
		const txEngine = engine as JournalEngineImpl & TransactionalAdmit<unknown>;
		Object.defineProperty(txEngine, "admitInTransaction", {
			enumerable: true,
			configurable: true,
			writable: true,
			value: (tx: unknown, draft: SubmissionDraft) => backend.admitInTransaction(tx, draft, clock()),
		});
		Object.defineProperty(txEngine, "notifyCommitted", {
			enumerable: true,
			configurable: true,
			writable: true,
			value: (_streamId: StreamId) => {
				void engine.execution.resume().catch(() => {});
			},
		});
		return txEngine;
	}
	return engine;
}
