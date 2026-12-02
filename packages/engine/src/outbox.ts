import { copyJson, type JsonValue } from "@evu/core/json";
import { canonicalJson } from "./effects.ts";
import { ExpectedHeadMismatchError, InvalidCommitEffectError, PreconditionFailedError } from "./errors.ts";
import type {
	AppendRange,
	CommitEffect,
	EventStore,
	ExecutionDriver,
	RecordEntry,
	RunId,
	StepKey,
	StreamId,
} from "./types.ts";

export interface OutboxStepRecord {
	readonly runId: RunId;
	readonly stepKey: StepKey;
	readonly ordinal: number;
	readonly effects: readonly CommitEffect[];
	readonly applied: boolean;
	readonly appliedCasThrough?: number;
}

export interface OutboxStore {
	recordCompletedStep(record: Omit<OutboxStepRecord, "applied" | "appliedCasThrough">): Promise<void>;
	listPendingSteps(runId: RunId): Promise<readonly OutboxStepRecord[]>;
	markStepApplied(runId: RunId, stepKey: StepKey): Promise<void>;
	markCasApplied?(runId: RunId, stepKey: StepKey, effectIdx: number): Promise<void>;
	removePendingStep?(runId: RunId, stepKey: StepKey): Promise<void>;
}

function wasCasApplied(
	effects: readonly CommitEffect[],
	index: number,
	effect: Extract<CommitEffect, { readonly kind: "record.cas" }>,
	current: RecordEntry | undefined,
): boolean {
	if (effect.value === null) return current === undefined && effect.expectedVersion !== null;
	if (!current) return false;

	let version = effect.expectedVersion === null ? null : effect.expectedVersion + 1;
	if (
		(version === null ? current.version >= 1 : current.version === version) &&
		canonicalJson(current.value) === canonicalJson(effect.value)
	)
		return true;

	for (let i = index + 1; i < effects.length; i++) {
		const next = effects[i]!;
		if (next.kind !== "record.cas" || next.namespace !== effect.namespace || next.key !== effect.key) continue;
		if (
			next.value === null ||
			next.expectedVersion === null ||
			(version !== null && next.expectedVersion !== version)
		) {
			break;
		}
		version = next.expectedVersion + 1;
		if (version >= current.version) {
			return version === current.version && canonicalJson(current.value) === canonicalJson(next.value);
		}
	}
	return false;
}

export interface EffectsOutboxOptions {
	readonly events: EventStore;
	readonly store?: OutboxStore;
	readonly execution?: Pick<ExecutionDriver, "signal" | "startRun">;
	readonly applyInboxEffect?: (
		effect: Extract<CommitEffect, { readonly kind: "inbox.deliver" | "inbox.withdraw" }>,
		runId: RunId,
		stepKey: StepKey,
	) => Promise<void>;
	readonly onEventsAppended?: (streamId: StreamId, range: AppendRange) => void;
}

export interface AppliedEffectsResult {
	readonly appendRanges: readonly AppendRange[];
	readonly headSeq?: number;
}

export interface EffectsOutbox {
	readonly store: OutboxStore;
	recordAndApply(
		runId: RunId,
		streamId: StreamId,
		stepKey: StepKey,
		ordinal: number,
		effects: readonly CommitEffect[],
	): Promise<AppliedEffectsResult>;
	applyEffects(
		runId: RunId,
		streamId: StreamId,
		stepKey: StepKey,
		effects: readonly CommitEffect[],
	): Promise<AppliedEffectsResult>;
	flushReopenBarrier(runId: RunId, streamId: StreamId): Promise<number>;
}

export function createMemoryOutboxStore(): OutboxStore {
	const byRun = new Map<RunId, Map<StepKey, OutboxStepRecord>>();
	return {
		async recordCompletedStep(record) {
			let runMap = byRun.get(record.runId);
			if (!runMap) {
				runMap = new Map();
				byRun.set(record.runId, runMap);
			}
			const existing = runMap.get(record.stepKey);
			if (existing) return;
			runMap.set(record.stepKey, {
				runId: record.runId,
				stepKey: record.stepKey,
				ordinal: record.ordinal,
				effects: copyJson(record.effects as unknown as JsonValue, {
					omitUndefinedProperties: true,
				}) as unknown as readonly CommitEffect[],
				applied: false,
			});
		},
		async listPendingSteps(runId) {
			const runMap = byRun.get(runId);
			if (!runMap) return [];
			return [...runMap.values()]
				.filter((r) => !r.applied)
				.sort((a, b) => a.ordinal - b.ordinal || (a.stepKey < b.stepKey ? -1 : 1));
		},
		async markStepApplied(runId, stepKey) {
			const runMap = byRun.get(runId);
			const existing = runMap?.get(stepKey);
			if (runMap && existing) {
				runMap.set(stepKey, { ...existing, effects: [], applied: true });
			}
		},
		async markCasApplied(runId, stepKey, effectIdx) {
			const runMap = byRun.get(runId);
			const existing = runMap?.get(stepKey);
			if (runMap && existing && !existing.applied && effectIdx > (existing.appliedCasThrough ?? -1)) {
				runMap.set(stepKey, { ...existing, appliedCasThrough: effectIdx });
			}
		},
		async removePendingStep(runId, stepKey) {
			const runMap = byRun.get(runId);
			const existing = runMap?.get(stepKey);
			if (runMap && existing && !existing.applied) {
				runMap.delete(stepKey);
			}
		},
	};
}

const outboxQueues = new WeakMap<OutboxStore, Map<RunId, Promise<unknown>>>();

export function createEffectsOutbox(options: EffectsOutboxOptions): EffectsOutbox {
	const store = options.store ?? createMemoryOutboxStore();
	const execution = options.execution;
	const applyInboxEffect = options.applyInboxEffect?.bind(options);
	const queue = outboxQueues.get(store) ?? new Map<RunId, Promise<unknown>>();
	outboxQueues.set(store, queue);

	function serializeRun<T>(runId: RunId, apply: () => Promise<T>): Promise<T> {
		const previous = queue.get(runId) ?? Promise.resolve();
		const current = previous.then(apply, apply);
		queue.set(runId, current);
		return current.finally(() => {
			if (queue.get(runId) === current) queue.delete(runId);
		});
	}

	function assertSupportedEffects(effects: readonly CommitEffect[]): void {
		for (const effect of effects) {
			if (effect.kind === "snapshot" && effect.expectedSnapshot !== undefined) {
				throw new InvalidCommitEffectError("External outbox cannot replay guarded snapshots safely");
			}
			if ((effect.kind === "inbox.deliver" || effect.kind === "inbox.withdraw") && !applyInboxEffect) {
				throw new PreconditionFailedError(`External outbox ${effect.kind} effect requires inbox effect handler`);
			}
			if ((effect.kind === "signal" || effect.kind === "child.start") && !execution) {
				throw new PreconditionFailedError(`External outbox ${effect.kind} effect requires execution driver`);
			}
		}
	}

	async function applyEffectsInternal(
		runId: RunId,
		streamId: StreamId,
		stepKey: StepKey,
		effects: readonly CommitEffect[],
		attempt: {
			readonly pending?: OutboxStepRecord;
			readonly recorded?: boolean;
			readonly reopening?: boolean;
			readonly onFirstEffectRejected?: () => void;
		} = {},
	): Promise<AppliedEffectsResult> {
		assertSupportedEffects(effects);
		const appendRanges: AppendRange[] = [];
		const lastSeqByStream = new Map<StreamId, number>();
		let lastOwnHeadSeq: number | undefined;
		let lastOtherHeadSeq: number | undefined;
		const casCheckpointKind =
			attempt.recorded &&
			store.markCasApplied === undefined &&
			effects.some((effect) => effect.kind === "record.cas" && effect.value === null)
				? `@evu/engine/outbox/cas/${JSON.stringify([runId, stepKey])}`
				: undefined;
		const casCheckpoint =
			attempt.pending && casCheckpointKind !== undefined
				? await options.events.getSnapshot(streamId, casCheckpointKind)
				: undefined;
		let checkpointedCasThrough = Math.max(attempt.pending?.appliedCasThrough ?? -1, casCheckpoint?.seq ?? -1);
		let appliedCasThrough = checkpointedCasThrough;

		for (let idx = 0; idx < effects.length; idx++) {
			const effect = effects[idx]!;
			switch (effect.kind) {
				case "append": {
					let appended: Awaited<ReturnType<EventStore["append"]>>;
					try {
						appended = await options.events.append(effect.streamId, effect.events, {
							...(effect.expectedHeadSeq === undefined ? {} : { expectedHeadSeq: effect.expectedHeadSeq }),
							idempotency: { runId, stepKey, effectIdx: idx },
						});
					} catch (error) {
						if (idx === 0 && error instanceof ExpectedHeadMismatchError) attempt.onFirstEffectRejected?.();
						throw error;
					}
					lastSeqByStream.set(effect.streamId, appended.lastSeq);
					if (appended.lastSeq >= appended.firstSeq) {
						const range: AppendRange = {
							streamId: effect.streamId,
							firstSeq: appended.firstSeq,
							lastSeq: appended.lastSeq,
						};
						appendRanges.push(range);
						if (!attempt.reopening) {
							try {
								options.onEventsAppended?.(effect.streamId, range);
							} catch {}
						}
					}
					if (effect.streamId === streamId) lastOwnHeadSeq = appended.headSeq;
					else lastOtherHeadSeq = appended.headSeq;
					break;
				}
				case "snapshot": {
					const trackedSeq = lastSeqByStream.get(effect.streamId);
					const seq: number =
						effect.seq ??
						trackedSeq ??
						Math.max(0, ((await options.events.getStream(effect.streamId))?.nextSeq ?? 1) - 1);
					await options.events.putSnapshot(effect.streamId, effect.snapshotKind, seq, effect.value);
					break;
				}
				case "record.cas": {
					if (idx <= appliedCasThrough) break;
					if (casCheckpointKind !== undefined && effect.value === null && appliedCasThrough > checkpointedCasThrough) {
						// Preserve completed CAS progress before deletion hides the record's version and value.
						await options.events.putSnapshot(streamId, casCheckpointKind, appliedCasThrough, null);
						checkpointedCasThrough = appliedCasThrough;
					}
					const cas = await options.events.compareAndSetRecord(
						effect.namespace,
						effect.key,
						effect.expectedVersion,
						effect.value,
					);
					if (
						!cas.ok &&
						!(
							attempt.pending &&
							wasCasApplied(effects, idx, effect, await options.events.getRecord(effect.namespace, effect.key))
						)
					) {
						if (idx === 0) attempt.onFirstEffectRejected?.();
						throw new PreconditionFailedError(`Record CAS failed for ${effect.namespace}/${effect.key}`);
					}
					if (attempt.recorded) await store.markCasApplied?.(runId, stepKey, idx);
					appliedCasThrough = idx;
					break;
				}
				case "inbox.deliver":
				case "inbox.withdraw": {
					await applyInboxEffect!(effect, runId, stepKey);
					break;
				}
				case "signal": {
					const res = await execution!.signal(effect.runId, effect.name, effect.requestId, effect.payload);
					if (res === "invalid") {
						throw new PreconditionFailedError(`Invalid signal effect for run ${effect.runId}`);
					}
					break;
				}
				case "child.start": {
					await execution!.startRun(effect.spec);
					break;
				}
			}
		}

		const headSeq = lastOwnHeadSeq ?? lastOtherHeadSeq;
		return {
			appendRanges,
			...(headSeq === undefined ? {} : { headSeq }),
		};
	}

	const applyEffects: EffectsOutbox["applyEffects"] = (runId, streamId, stepKey, effects) =>
		applyEffectsInternal(runId, streamId, stepKey, effects);

	return {
		store,
		recordAndApply(runId, streamId, stepKey, ordinal, effects) {
			return serializeRun(runId, async () => {
				const pending = (await store.listPendingSteps(runId)).find((step) => step.stepKey === stepKey);
				if (pending) {
					const applied = await applyEffectsInternal(runId, streamId, stepKey, pending.effects, {
						pending,
						recorded: true,
					});
					await store.markStepApplied(runId, stepKey);
					return applied;
				}
				assertSupportedEffects(effects);
				await store.recordCompletedStep({ runId, stepKey, ordinal, effects });
				// Recording an already applied step does not make it pending again.
				const recorded = (await store.listPendingSteps(runId)).find((step) => step.stepKey === stepKey);
				if (!recorded) {
					return { appendRanges: [] };
				}
				let applied: AppliedEffectsResult;
				let firstEffectRejected = false;
				try {
					applied = await applyEffectsInternal(runId, streamId, stepKey, recorded.effects, {
						recorded: true,
						onFirstEffectRejected() {
							firstEffectRejected = true;
						},
					});
				} catch (error) {
					if (firstEffectRejected) {
						await store.removePendingStep?.(runId, stepKey);
					}
					throw error;
				}
				await store.markStepApplied(runId, stepKey);
				return applied;
			});
		},
		applyEffects,
		flushReopenBarrier(runId, streamId) {
			return serializeRun(runId, async () => {
				const pending = await store.listPendingSteps(runId);
				for (const step of pending) {
					await applyEffectsInternal(runId, streamId, step.stepKey, step.effects, {
						pending: step,
						recorded: true,
						reopening: true,
					});
					await store.markStepApplied(runId, step.stepKey);
				}
				return pending.length;
			});
		},
	};
}
