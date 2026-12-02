import { copyJson, type JsonValue } from "@evu/core/json";
import type { TelemetryContext } from "@evu/telemetry";
import { createDirectStepContext, type DirectStepContextHost, type LiveRun } from "./direct/step-context.ts";
import { canonicalJson } from "./effects.ts";
import { InvalidCommitEffectError, PreconditionFailedError, serializeError } from "./errors.ts";
import { composeMiddleware } from "./middleware.ts";
import {
	asInboxId,
	asRunId,
	type AdmitResult,
	type AppendRange,
	type EvuEngine,
	type CancelReason,
	type CommitEffect,
	type EngineCapabilities,
	type EngineMiddleware,
	type EventStore,
	type ExecutionDriver,
	type InboxId,
	type InboxRecord,
	type RequestId,
	type RunHandler,
	type RunId,
	type RunOutcome,
	type RunSummary,
	type SetTimer,
	type SignalDeliverResult,
	type StartRunRequest,
	type StepKey,
	type StreamEventRecord,
	type StreamId,
	type SubmissionDraft,
} from "./types.ts";

interface StoredStreamAdmit {
	readonly kind: SubmissionDraft["kind"];
	readonly payloadDigest: string;
	readonly result: Extract<AdmitResult, { readonly status: "admitted" }>;
}

export interface DirectEngineOptions {
	readonly now?: () => number;
	readonly setTimer?: SetTimer;
	readonly middleware?: readonly EngineMiddleware[];
	readonly telemetry?: TelemetryContext;
	readonly onEventsAppended?: (streamId: StreamId, events: readonly StreamEventRecord[]) => void;
}

const MAX_TIMEOUT_MS = 2_147_483_647;
const clone = <T extends JsonValue>(value: T): T => copyJson(value, { omitUndefinedProperties: true }) as T;

export function createDirectEngine(events: EventStore, options: DirectEngineOptions = {}): EvuEngine {
	const clock = options.now ?? (() => Date.now());
	const middleware = options.middleware?.length ? composeMiddleware(options.middleware) : undefined;
	const telemetry = options.telemetry;
	const handlers = new Map<string, RunHandler<JsonValue, JsonValue>>();
	const runs = new Map<RunId, LiveRun>();
	const reservedRunIds = new Set<RunId>();
	const runByStreamRequest = new Map<string, RunId>();
	const foregroundWriters = new Map<StreamId, Set<RunId>>();
	const addForegroundWriter = (streamId: StreamId, runId: RunId): void => {
		let set = foregroundWriters.get(streamId);
		if (!set) {
			set = new Set();
			foregroundWriters.set(streamId, set);
		}
		set.add(runId);
	};
	const removeForegroundWriter = (streamId: StreamId, runId: RunId): boolean => {
		const set = foregroundWriters.get(streamId)!;
		set.delete(runId);
		if (set.size === 0) {
			foregroundWriters.delete(streamId);
			return true;
		}
		return false;
	};
	const activeForegroundWriter = (streamId: StreamId): RunId | undefined => {
		const set = foregroundWriters.get(streamId);
		if (!set || set.size === 0) return undefined;
		return set.values().next().value;
	};
	const streamInbox = new Map<StreamId, InboxRecord[]>();
	const runInbox = new Map<RunId, InboxRecord[]>();
	const inboxById = new Map<InboxId, InboxRecord>();
	const pendingStartHandlers = new Map<InboxId, NonNullable<SubmissionDraft["startHandler"]>>();
	const admitReceipts = new Map<string, StoredStreamAdmit>();
	const inFlightAdmits = new Map<string, Promise<AdmitResult>>();
	const signalRequestByRun = new Map<string, string>();
	let inboxSeq = 0;
	let registryVersion = 0;
	let closed = false;
	let activeWaiters = 0;
	const activeTimers = new Set<ReturnType<typeof setTimeout>>();

	function syncTimerRefs(): void {
		const keepAlive = activeWaiters > 0;
		for (const timer of activeTimers) {
			if (keepAlive) timer.ref?.();
			else timer.unref?.();
		}
	}

	function scheduleTimer(cb: () => void, ms: number): () => void {
		let cancelled = false;
		let cancelCurrent: (() => void) | undefined;
		let remaining = Math.max(0, ms);
		const arm = (): void => {
			const chunk = Math.min(remaining, MAX_TIMEOUT_MS);
			remaining -= chunk;
			let fired = false;
			const onFire = () => {
				if (cancelled) return;
				fired = true;
				cancelCurrent = undefined;
				if (remaining > 0) {
					arm();
					return;
				}
				cancelled = true;
				cb();
			};
			if (options.setTimer) {
				const cancel = options.setTimer(onFire, chunk, { background: activeWaiters === 0 });
				if (!fired) cancelCurrent = cancel;
				return;
			}
			const timer = setTimeout(() => {
				activeTimers.delete(timer);
				onFire();
			}, chunk);
			activeTimers.add(timer);
			if (activeWaiters > 0) timer.ref?.();
			else timer.unref?.();
			cancelCurrent = () => {
				activeTimers.delete(timer);
				clearTimeout(timer);
			};
		};
		arm();
		return () => {
			cancelled = true;
			cancelCurrent?.();
			cancelCurrent = undefined;
		};
	}

	function awaitLiveRun<R extends JsonValue = JsonValue>(live: LiveRun, signal?: AbortSignal): Promise<RunOutcome<R>> {
		if (!signal) return live.promise as Promise<RunOutcome<R>>;
		if (signal.aborted) {
			return Promise.reject(signal.reason ?? new Error("Aborted"));
		}
		return new Promise<RunOutcome<R>>((resolve, reject) => {
			const onAbort = () => reject(signal.reason ?? new Error("Aborted"));
			signal.addEventListener("abort", onAbort, { once: true });
			live.promise.then((outcome) => {
				signal.removeEventListener("abort", onAbort);
				resolve(outcome as RunOutcome<R>);
			});
		});
	}

	function assertOpen(): void {
		if (closed) throw new Error("EvuEngine is closed");
	}

	const capabilities: EngineCapabilities = {
		durable: false,
		atomicEffects: false,
		durableMarkers: "os-cache",
		timers: "in-process",
		multiNodeLeases: false,
		transactionalAdmit: false,
		supportsForks: true,
		supportsReplayDivergence: false,
		get supportsConditionalSnapshots() {
			return events.tryWriteStreamSnapshot !== undefined;
		},
	};

	function replaceInbox(updated: InboxRecord): void {
		inboxById.set(updated.id, updated);
		const list = (
			updated.targetKind === "stream"
				? streamInbox.get(updated.targetId as StreamId)
				: runInbox.get(updated.targetId as RunId)
		)!;
		list[list.findIndex((item) => item.id === updated.id)] = updated;
		pendingStartHandlers.delete(updated.id);
		if (updated.targetKind === "run" && updated.state !== "pending") {
			const queue = runs.get(updated.targetId as RunId)!.signals.get(updated.name!)!;
			const index = queue.findIndex((entry) => entry.inboxId === updated.id);
			if (index !== -1) queue.splice(index, 1);
		}
	}

	async function applyEffects(
		effects: readonly CommitEffect[],
		live: LiveRun,
		stepKey: StepKey,
	): Promise<{ readonly appendRanges: AppendRange[]; readonly headSeq?: number }> {
		for (const effect of effects) {
			if (effect.kind !== "snapshot" || effect.expectedSnapshot === undefined) continue;
			const compareAndWrite = events.tryWriteStreamSnapshot;
			if (!compareAndWrite || effects.length !== 1 || effect.seq !== undefined) {
				throw new InvalidCommitEffectError(
					"Direct execution requires an atomic store for a standalone guarded snapshot at the current head",
				);
			}
			const expectedStream = (await events.getStream(effect.streamId)) !== undefined;
			const committed = await compareAndWrite.call(events, effect.streamId, {
				kind: effect.snapshotKind,
				expectedStream,
				...(effect.expectedSnapshot !== null ? { expectedSnapshot: effect.expectedSnapshot } : {}),
				...(!expectedStream ? { create: {} } : {}),
				value: effect.value,
			});
			if (!committed)
				throw new PreconditionFailedError(`Snapshot changed for ${effect.streamId}/${effect.snapshotKind}`);
			return { appendRanges: [] };
		}
		const appendRanges: AppendRange[] = [];
		const lastSeqByStream = new Map<StreamId, number>();
		let lastOwnHeadSeq: number | undefined;
		let lastOtherHeadSeq: number | undefined;
		for (let idx = 0; idx < effects.length; idx++) {
			const effect = effects[idx]!;
			switch (effect.kind) {
				case "append": {
					const appended = await events.append(effect.streamId, effect.events, {
						...(effect.expectedHeadSeq !== undefined ? { expectedHeadSeq: effect.expectedHeadSeq } : {}),
						idempotency: { runId: live.spec.runId, stepKey, effectIdx: idx },
					});
					lastSeqByStream.set(effect.streamId, appended.lastSeq);
					if (appended.lastSeq >= appended.firstSeq) {
						appendRanges.push({
							streamId: effect.streamId,
							firstSeq: appended.firstSeq,
							lastSeq: appended.lastSeq,
						});
						if (options.onEventsAppended) {
							try {
								const committed = await events.read(effect.streamId, {
									afterSeq: appended.firstSeq - 1,
									upToSeq: appended.lastSeq,
									direction: "asc",
								});
								options.onEventsAppended(effect.streamId, committed);
							} catch {}
						}
					}
					if (effect.streamId === live.spec.streamId) lastOwnHeadSeq = appended.headSeq;
					else lastOtherHeadSeq = appended.headSeq;
					break;
				}
				case "snapshot": {
					const seq =
						effect.seq ??
						lastSeqByStream.get(effect.streamId) ??
						Math.max(0, ((await events.getStream(effect.streamId))?.nextSeq ?? 1) - 1);
					await events.putSnapshot(effect.streamId, effect.snapshotKind, seq, effect.value);
					break;
				}
				case "record.cas": {
					const res = await events.compareAndSetRecord(
						effect.namespace,
						effect.key,
						effect.expectedVersion,
						effect.value,
					);
					if (!res.ok) {
						throw new PreconditionFailedError(`CAS conflict on ${effect.namespace}/${effect.key}`);
					}
					break;
				}
				case "inbox.deliver": {
					const seen = new Set<InboxId>();
					for (const id of effect.ids) {
						const item = inboxById.get(id);
						if (seen.has(id) || !item || item.state !== "pending") {
							throw new PreconditionFailedError(`Inbox item ${id} is not pending`);
						}
						seen.add(id);
					}
					for (const id of effect.ids) {
						const item = inboxById.get(id)!;
						replaceInbox({
							...item,
							state: "delivered",
							deliveredRunId: live.spec.runId,
							deliveredStepKey: stepKey,
						});
					}
					break;
				}
				case "inbox.withdraw": {
					for (const id of effect.ids) {
						const item = inboxById.get(id);
						if (item && item.state === "pending") {
							replaceInbox({ ...item, state: "withdrawn" });
						}
					}
					break;
				}
				case "signal": {
					const sigRes = await execution.signal(effect.runId, effect.name, effect.requestId, effect.payload);
					if (sigRes === "invalid") {
						throw new PreconditionFailedError(`Invalid signal effect for run ${effect.runId}`);
					}
					break;
				}
				case "child.start": {
					const started = await execution.startRun(effect.spec);
					if (effect.spec.parentRunId === live.spec.runId) {
						live.children.add(started.runId);
					}
					break;
				}
			}
		}
		const headSeq = lastOwnHeadSeq ?? lastOtherHeadSeq;
		return { appendRanges, ...(headSeq !== undefined ? { headSeq } : {}) };
	}

	function schedulePendingStreamFollowUp(streamId: StreamId, lastOutcome: RunOutcome): Promise<void> | undefined {
		if (closed || activeForegroundWriter(streamId) !== undefined) return undefined;
		const list = streamInbox.get(streamId);
		if (!list) return undefined;
		if (lastOutcome.status === "cancelled") {
			for (const item of list) {
				if (item.state === "pending" && item.kind !== "write" && item.policy.onAbort !== "keep") {
					replaceInbox({ ...item, state: "withdrawn" });
				}
			}
		} else if (lastOutcome.status === "failed") {
			for (const item of list) {
				if (item.state === "pending" && item.policy.afterFailedRun === "withdraw") {
					replaceInbox({ ...item, state: "withdrawn" });
				}
			}
		}
		const nextPending = list.find(
			(item) =>
				item.state === "pending" &&
				(item.kind === "input" || item.kind === "continue") &&
				pendingStartHandlers.has(item.id) &&
				(lastOutcome.status === "completed" ||
					(lastOutcome.status === "failed" && item.policy.afterFailedRun === "continue") ||
					(lastOutcome.status === "cancelled" && item.policy.onAbort === "keep")),
		);
		if (!nextPending) return undefined;
		const startHandler = pendingStartHandlers.get(nextPending.id)!;
		if (!handlers.has(startHandler.handler)) return undefined;
		const runId = startHandler.runId ?? asRunId(`run:${streamId}:${globalThis.crypto.randomUUID().slice(0, 8)}`);
		if (runs.has(runId) || reservedRunIds.has(runId)) return undefined;
		reservedRunIds.add(runId);
		addForegroundWriter(streamId, runId);
		return (async () => {
			try {
				const stream = await events.getStream(streamId);
				if (closed || inboxById.get(nextPending.id)?.state !== "pending") {
					removeForegroundWriter(streamId, runId);
					return;
				}
				const startSeq = startHandler.startSeq ?? (stream ? Math.max(0, stream.nextSeq - 1) : 0);
				pendingStartHandlers.delete(nextPending.id);
				launchRun(
					{
						streamId,
						runId,
						requestId: `followup:${nextPending.id}` as RequestId,
						handler: startHandler.handler,
						input: startHandler.input,
						pinned: startHandler.pinned,
						startSeq,
						...(startHandler.abandonOnRestart === undefined ? {} : { abandonOnRestart: startHandler.abandonOnRestart }),
						...(startHandler.restartLimit === undefined ? {} : { restartLimit: startHandler.restartLimit }),
					},
					true,
				);
			} catch {
				removeForegroundWriter(streamId, runId);
			} finally {
				reservedRunIds.delete(runId);
			}
		})();
	}

	let stepContextHost!: DirectStepContextHost;

	function launchRun(spec: StartRunRequest, writerAlreadyReserved = false): LiveRun {
		const handler = handlers.get(spec.handler);
		if (!handler) {
			throw new Error(`No handler registered for "${spec.handler}"`);
		}
		const createdAt = clock();
		const controller = new AbortController();
		let resolveOutcome!: (outcome: RunOutcome) => void;
		const promise = new Promise<RunOutcome>((resolve) => {
			resolveOutcome = resolve;
		});

		const live: LiveRun = {
			spec,
			controller,
			promise,
			signals: new Map(),
			signalWaiters: new Map(),
			expiredSignals: new Set(),
			gateWaiters: new Set(),
			children: new Set(),
			activeWaitSets: new Set(),
			seenSteps: new Set(),
			signalSeq: 0,
			summary: {
				runId: spec.runId,
				streamId: spec.streamId,
				...(spec.parentRunId ? { parentRunId: spec.parentRunId } : {}),
				isBackground: spec.isBackground ?? false,
				handlerName: handler.name,
				handlerVersion: handler.version,
				state: "running",
				restartCount: 0,
				restartLimit: spec.restartLimit ?? 5,
				createdAt,
				updatedAt: createdAt,
			},
		};
		const isForegroundRoot = !spec.parentRunId && !spec.isBackground;
		if (isForegroundRoot && !writerAlreadyReserved) {
			addForegroundWriter(spec.streamId, spec.runId);
		}
		runs.set(spec.runId, live);
		if (spec.parentRunId) {
			runs.get(spec.parentRunId)?.children.add(spec.runId);
		}
		runByStreamRequest.set(`${spec.streamId}\0${spec.requestId}`, spec.runId);
		try {
			middleware?.onRunStart?.(live.summary);
		} catch {}

		queueMicrotask(async () => {
			let outcome: RunOutcome = { status: "cancelled", reason: "run_cancelled" };
			try {
				const ctx = createDirectStepContext(stepContextHost, live, "");
				const value = telemetry
					? await telemetry.startSpan(
							{
								name: "evu.engine.run",
								attributes: {
									"evu.run_id": spec.runId,
									"evu.stream_id": spec.streamId,
									"evu.handler": handler.name,
								},
							},
							async (runSpan) => {
								live.telemetry = runSpan;
								return await handler.run(ctx, spec.input);
							},
						)
					: await handler.run(ctx, spec.input);
				if (live.controller.signal.aborted && !handler.supportsAbortHook) {
					outcome = { status: "cancelled", reason: live.cancelReason! };
				} else {
					outcome = { status: "completed", value };
				}
			} catch (error) {
				if (live.controller.signal.aborted) {
					outcome = { status: "cancelled", reason: live.cancelReason! };
				} else {
					outcome = { status: "failed", error: serializeError(error) };
				}
			} finally {
				const waitChildrenToDrain: Promise<RunOutcome>[] = [];
				for (const childId of live.children) {
					const child = runs.get(childId);
					if (child && !child.spec.isBackground && child.summary.state !== "terminal") {
						await execution.cancel(childId, live.cancelReason ?? "run_cancelled");
						waitChildrenToDrain.push(child.promise);
					}
				}
				if (waitChildrenToDrain.length > 0) {
					live.summary = {
						...live.summary,
						state: "completing",
						outcome,
						updatedAt: clock(),
					};
					await Promise.all(waitChildrenToDrain);
				}
				live.summary = {
					...live.summary,
					state: "terminal",
					outcome,
					updatedAt: clock(),
				};
				live.cancelReason ??= "run_cancelled";
				live.controller.abort("run_finished");
				if (isForegroundRoot) {
					removeForegroundWriter(spec.streamId, spec.runId);
				}
				try {
					middleware?.onRunEnd?.(live.summary, outcome);
				} catch {}
				resolveOutcome(outcome);
				if (isForegroundRoot) {
					schedulePendingStreamFollowUp(spec.streamId, outcome);
				}
			}
		});

		return live;
	}

	const execution: ExecutionDriver = {
		registerHandler<I extends JsonValue = JsonValue, R extends JsonValue = JsonValue>(handler: RunHandler<I, R>): void {
			handlers.set(handler.name, handler as unknown as RunHandler<JsonValue, JsonValue>);
		},

		unregisterHandler(name: string): void {
			handlers.delete(name);
		},

		isHandlerCurrent(handler: RunHandler): boolean {
			return handlers.get(handler.name) === handler;
		},

		getHandlerInfo(name: string) {
			const handler = handlers.get(name);
			if (!handler) return undefined;
			return {
				version: handler.version,
				...(handler.replayCompatibleWith ? { replayCompatibleWith: handler.replayCompatibleWith } : {}),
				hasMigrate: typeof handler.migrate === "function",
			};
		},

		async submit(draft: SubmissionDraft): Promise<AdmitResult> {
			assertOpen();
			const dedupeKey = `${draft.streamId}\0${draft.requestId}`;
			const payloadDigest = canonicalJson(draft.payload);
			for (
				let pendingAdmit = inFlightAdmits.get(dedupeKey);
				pendingAdmit;
				pendingAdmit = inFlightAdmits.get(dedupeKey)
			) {
				await pendingAdmit.catch(() => {});
			}
			assertOpen();
			const existing = admitReceipts.get(dedupeKey);
			if (existing) {
				if (existing.kind !== draft.kind || existing.payloadDigest !== payloadDigest) {
					return { status: "rejected", reason: "request_id_conflict" };
				}
				return { ...existing.result, deduplicated: true };
			}

			const activeRunId = activeForegroundWriter(draft.streamId);
			const isBusy = activeRunId !== undefined;

			if (isBusy) {
				if (draft.whenBusy === "reject" || draft.kind === "continue") {
					return { status: "rejected", reason: "busy" };
				}
				const busyAdmitOp = (async (): Promise<AdmitResult> => {
					if (draft.record !== undefined) {
						await events.compareAndSetRecord(draft.record.namespace, draft.record.key, null, draft.record.value);
						assertOpen();
					}
					const inboxId = asInboxId(`inbox:${++inboxSeq}`);
					const record: InboxRecord = {
						id: inboxId,
						targetKind: "stream",
						targetId: draft.streamId,
						requestId: draft.requestId,
						kind: draft.kind,
						mode: draft.whenBusy === "steer" ? "steer" : "followUp",
						payload: clone(draft.payload),
						policy: {
							...(draft.onAbort ? { onAbort: draft.onAbort } : {}),
							...(draft.afterFailedRun ? { afterFailedRun: draft.afterFailedRun } : {}),
							...(draft.notify ? { notify: { ...draft.notify } } : {}),
						},
						state: "pending",
						ordinal: inboxSeq,
					};
					let list = streamInbox.get(draft.streamId);
					if (!list) {
						list = [];
						streamInbox.set(draft.streamId, list);
					}
					list.push(record);
					inboxById.set(inboxId, record);
					if (draft.startHandler) {
						pendingStartHandlers.set(inboxId, draft.startHandler);
					}
					let currentWriter = activeForegroundWriter(draft.streamId);
					const prevRun = runs.get(activeRunId);
					const prevOutcome = prevRun ? prevRun.summary.outcome : { status: "completed" as const, value: null };
					if (currentWriter === undefined && prevOutcome !== undefined) {
						await schedulePendingStreamFollowUp(draft.streamId, prevOutcome);
						currentWriter = activeForegroundWriter(draft.streamId);
					}
					const resolvedRunId = currentWriter ?? (prevRun ? activeRunId : undefined);
					const result: Extract<AdmitResult, { readonly status: "admitted" }> = {
						status: "admitted",
						inboxId,
						...(resolvedRunId !== undefined ? { runId: resolvedRunId } : {}),
						deduplicated: false,
					};
					admitReceipts.set(dedupeKey, { kind: draft.kind, payloadDigest, result });
					return { ...result };
				})();
				inFlightAdmits.set(dedupeKey, busyAdmitOp);
				try {
					return await busyAdmitOp;
				} finally {
					inFlightAdmits.delete(dedupeKey);
				}
			}

			if (draft.whenIdle === "reject") {
				return { status: "rejected", reason: "idle" };
			}

			const shouldStart = draft.startHandler !== undefined;
			if (shouldStart && !handlers.has(draft.startHandler.handler)) {
				throw new Error(`No handler registered for "${draft.startHandler.handler}"`);
			}

			let reservedRunId: RunId | undefined;
			if (shouldStart) {
				reservedRunId =
					draft.startHandler.runId ?? asRunId(`run:${draft.streamId}:${globalThis.crypto.randomUUID().slice(0, 8)}`);
				if (runs.has(reservedRunId) || reservedRunIds.has(reservedRunId)) {
					throw new PreconditionFailedError(`RunId "${reservedRunId}" already exists for another stream or request`);
				}
			}

			const inboxId = asInboxId(`inbox:${++inboxSeq}`);
			const record: InboxRecord = {
				id: inboxId,
				targetKind: "stream",
				targetId: draft.streamId,
				requestId: draft.requestId,
				kind: draft.kind,
				...(draft.kind !== "continue" ? { mode: draft.whenBusy === "steer" ? "steer" : "followUp" } : {}),
				payload: clone(draft.payload),
				policy: {
					...(draft.onAbort ? { onAbort: draft.onAbort } : {}),
					...(draft.afterFailedRun ? { afterFailedRun: draft.afterFailedRun } : {}),
					...(draft.notify ? { notify: { ...draft.notify } } : {}),
				},
				state: "pending",
				ordinal: inboxSeq,
			};
			let list = streamInbox.get(draft.streamId);
			if (!list) {
				list = [];
				streamInbox.set(draft.streamId, list);
			}
			list.push(record);
			inboxById.set(inboxId, record);

			if (shouldStart) {
				reservedRunIds.add(reservedRunId!);
				addForegroundWriter(draft.streamId, reservedRunId!);
			}

			const admitOp = (async (): Promise<AdmitResult> => {
				try {
					let startSeq = draft.startHandler?.startSeq;
					if (shouldStart && startSeq === undefined) {
						const stream = await events.getStream(draft.streamId);
						startSeq = stream ? Math.max(0, stream.nextSeq - 1) : 0;
					}
					assertOpen();

					if (draft.record !== undefined) {
						await events.compareAndSetRecord(draft.record.namespace, draft.record.key, null, draft.record.value);
						assertOpen();
					}

					let runId: RunId | undefined;
					if (shouldStart) {
						const started = launchRun(
							{
								streamId: draft.streamId,
								runId: reservedRunId!,
								requestId: draft.requestId,
								handler: draft.startHandler!.handler,
								input: draft.startHandler!.input,
								pinned: draft.startHandler!.pinned,
								startSeq: startSeq!,
								...(draft.startHandler!.abandonOnRestart === undefined
									? {}
									: { abandonOnRestart: draft.startHandler!.abandonOnRestart }),
								...(draft.startHandler!.restartLimit === undefined
									? {}
									: { restartLimit: draft.startHandler!.restartLimit }),
							},
							true,
						);
						reservedRunIds.delete(reservedRunId!);
						runId = started.spec.runId;
					}

					const result: Extract<AdmitResult, { readonly status: "admitted" }> = {
						status: "admitted",
						inboxId,
						...(runId !== undefined ? { runId } : {}),
						deduplicated: false,
					};
					admitReceipts.set(dedupeKey, { kind: draft.kind, payloadDigest, result });
					return { ...result };
				} catch (error) {
					inboxById.delete(inboxId);
					list.splice(
						list.findIndex((item) => item.id === inboxId),
						1,
					);
					if (shouldStart) {
						reservedRunIds.delete(reservedRunId!);
						removeForegroundWriter(draft.streamId, reservedRunId!);
						schedulePendingStreamFollowUp(draft.streamId, { status: "completed", value: null });
					}
					throw error;
				}
			})();
			inFlightAdmits.set(dedupeKey, admitOp);
			try {
				return await admitOp;
			} finally {
				inFlightAdmits.delete(dedupeKey);
			}
		},

		async startRun(spec: StartRunRequest): Promise<{ readonly runId: RunId; readonly deduplicated: boolean }> {
			assertOpen();
			const reqKey = `${spec.streamId}\0${spec.requestId}`;
			const existingByReq = runByStreamRequest.get(reqKey);
			if (existingByReq) {
				return { runId: existingByReq, deduplicated: true };
			}
			if (runs.has(spec.runId) || reservedRunIds.has(spec.runId)) {
				throw new PreconditionFailedError(`RunId "${spec.runId}" already exists for another stream or request`);
			}
			launchRun(spec);
			return { runId: spec.runId, deduplicated: false };
		},

		async signal(runId: RunId, name: string, requestId: RequestId, payload: JsonValue): Promise<SignalDeliverResult> {
			assertOpen();
			if (!name || !requestId) return "invalid";
			const live = runs.get(runId);
			if (!live) return "not_found";
			const key = `${runId}\0${requestId}`;
			const existingName = signalRequestByRun.get(key);
			if (existingName !== undefined) {
				return existingName !== name ? "invalid" : "duplicate";
			}
			if (live.summary.state === "terminal" || live.summary.state === "completing" || live.controller.signal.aborted) {
				return "closed";
			}
			const activeWaiters = live.signalWaiters.get(name);
			if (activeWaiters) {
				const receivedAt = clock();
				for (const waiter of activeWaiters) waiter.expireIfDue?.(receivedAt);
			}
			if (live.expiredSignals.has(name) && !live.signalWaiters.has(name)) return "closed";
			const clonedPayload = clone(payload);
			live.expiredSignals.delete(name);
			signalRequestByRun.set(key, name);
			const inboxId = asInboxId(`sig:${++inboxSeq}`);
			const seq = ++live.signalSeq;
			let queue = live.signals.get(name);
			if (!queue) {
				queue = [];
				live.signals.set(name, queue);
			}
			queue.push({ seq, inboxId, payload: clonedPayload });
			const record: InboxRecord = {
				id: inboxId,
				targetKind: "run",
				targetId: runId,
				requestId,
				kind: "signal",
				name,
				payload: clonedPayload,
				policy: {},
				state: "pending",
				ordinal: inboxSeq,
			};
			let rList = runInbox.get(runId);
			if (!rList) {
				rList = [];
				runInbox.set(runId, rList);
			}
			rList.push(record);
			inboxById.set(inboxId, record);

			const waiters = live.signalWaiters.get(name);
			if (waiters) {
				for (const wake of [...waiters]) wake();
			}
			return "delivered";
		},

		async cancel(
			runId: RunId,
			reason: CancelReason = "run_cancelled",
			cancelOptions?: { readonly cascadeBackground?: boolean },
		): Promise<void> {
			const live = runs.get(runId);
			if (!live || live.summary.state === "terminal") return;
			live.cancelReason ??= reason;
			live.controller.abort(new Error(live.cancelReason));
			for (const childId of live.children) {
				const child = runs.get(childId)!;
				if (!child.spec.isBackground || cancelOptions?.cascadeBackground) {
					await execution.cancel(childId, reason, cancelOptions);
				}
			}
		},

		async cancelStream(
			streamId: StreamId,
			reason: CancelReason = "conversation_aborted",
			cancelOptions?: { readonly background?: boolean },
		): Promise<void> {
			assertOpen();
			const list = streamInbox.get(streamId);
			if (list) {
				for (const item of list) {
					if (item.state === "pending" && item.kind !== "write" && item.policy.onAbort !== "keep") {
						replaceInbox({ ...item, state: "withdrawn" });
					}
				}
			}
			for (const live of runs.values()) {
				if (live.spec.streamId !== streamId || live.summary.state === "terminal") continue;
				if (!live.spec.isBackground || cancelOptions?.background) {
					await execution.cancel(live.spec.runId, reason, { cascadeBackground: cancelOptions?.background });
				}
			}
		},

		async resume(): Promise<void> {},

		async inspect(): Promise<readonly RunSummary[]> {
			return [...runs.values()].map((live) => live.summary);
		},

		async getRun(runId: RunId): Promise<RunSummary | undefined> {
			return runs.get(runId)?.summary;
		},

		async waitForRun<R extends JsonValue = JsonValue>(runId: RunId, signal?: AbortSignal): Promise<RunOutcome<R>> {
			const live = runs.get(runId);
			if (!live) {
				throw new Error(`Unknown runId "${runId}"`);
			}
			activeWaiters++;
			syncTimerRefs();
			try {
				return await awaitLiveRun<R>(live, signal);
			} finally {
				activeWaiters--;
				syncTimerRefs();
			}
		},

		async listInbox(
			targetKind: "stream" | "run",
			targetId: string,
			state?: InboxRecord["state"],
		): Promise<readonly InboxRecord[]> {
			const list =
				targetKind === "stream"
					? (streamInbox.get(targetId as StreamId) ?? [])
					: (runInbox.get(targetId as RunId) ?? []);
			return list
				.filter((item) => state === undefined || item.state === state)
				.map((item) => ({
					...item,
					payload: clone(item.payload),
					policy: {
						...item.policy,
						...(item.policy.notify === undefined ? {} : { notify: { ...item.policy.notify } }),
					},
				}));
		},

		async withdrawInbox(ids: readonly InboxId[]): Promise<void> {
			assertOpen();
			for (const id of ids) {
				const item = inboxById.get(id);
				if (item && item.state === "pending") {
					replaceInbox({ ...item, state: "withdrawn" });
				}
			}
		},

		async wake(): Promise<{ readonly active: number; readonly nextWakeAt?: number }> {
			let active = 0;
			for (const live of runs.values()) {
				if (live.summary.state !== "terminal") active++;
			}
			return { active };
		},

		async notifyRegistryChanged(): Promise<void> {
			assertOpen();
			registryVersion++;
			for (const live of runs.values()) {
				for (const wake of [...live.gateWaiters]) wake();
			}
		},
	};

	stepContextHost = {
		events,
		execution,
		runs,
		inboxById,
		middleware,
		telemetry,
		clock,
		getRegistryVersion: () => registryVersion,
		assertOpen,
		replaceInbox,
		scheduleTimer,
		awaitRun: awaitLiveRun,
		applyEffects,
	};

	return {
		capabilities,
		execution,
		events,
		async close() {
			closed = true;
			for (const live of runs.values()) {
				if (live.summary.state !== "terminal") {
					await execution.cancel(live.spec.runId, "run_cancelled", { cascadeBackground: true });
				}
			}
			await Promise.allSettled([...runs.values()].map((live) => live.promise));
		},
	};
}
