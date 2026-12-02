import type { JsonValue } from "@evu/core/json";
import { assertSnapshotPrecondition, assertValidEffectsForPolicy, digestEvents } from "../../effects.ts";
import { ExpectedHeadMismatchError, PreconditionFailedError, type SerializedError } from "../../errors.ts";
import type { SignalCommandVersion } from "../signal-admission.ts";
import type {
	AppendRange,
	CommitEffect,
	InboxId,
	InboxRecord,
	JournalBackend,
	JournalRecord,
	RequestId,
	RunId,
	RunRecord,
	StartRunRequest,
	StreamId,
} from "../../types.ts";
import {
	appendMemoryEventsSync,
	compareAndSetMemoryRecordSync,
	ensureMemoryStreamSync,
	getMemorySnapshotSync,
	putMemorySnapshotSync,
} from "./events.ts";
import { cloneJournalRecord, cloneJson, type MemoryBackendState } from "./state.ts";

export interface MemoryJournalHost {
	readonly state: MemoryBackendState;
	readonly now: () => number;
	readonly assertLease: (runId: RunId, leaseEpoch: number) => RunRecord;
	readonly deliverSignalSync: (
		runId: RunId,
		name: string,
		requestId: RequestId,
		payload: JsonValue,
		now: number,
		commandVersion: SignalCommandVersion,
	) => unknown;
	readonly startRunSync: (
		spec: StartRunRequest,
		now: number,
	) => { readonly runId: RunId; readonly deduplicated: boolean };
}

export function recordMemoryStepStarted(
	host: MemoryJournalHost,
	runId: RunId,
	leaseEpoch: number,
	entry: Parameters<JournalBackend["recordStepStarted"]>[2],
): JournalRecord {
	const run = host.assertLease(runId, leaseEpoch);
	if (run.handlerVersion === 0) {
		host.state.runs.set(runId, { ...run, handlerVersion: entry.handlerVersion });
	}
	const map = host.state.journalByRun.get(runId)!;
	const prev = map.get(entry.stepKey);
	if (
		prev &&
		(prev.status === "completed" ||
			prev.status === "uncertain" ||
			prev.status === "failed" ||
			prev.status === "cancelled")
	) {
		return cloneJournalRecord(prev);
	}
	if (prev && prev.status === "started" && prev.policy === "once" && prev.leaseEpoch !== leaseEpoch) {
		const uncertain: JournalRecord = {
			...prev,
			status: "uncertain",
			uncertainReason: "lease_lost",
		};
		map.set(entry.stepKey, uncertain);
		return cloneJournalRecord(uncertain);
	}
	const rootRevisitVersion = entry.rootRevisitVersion ?? prev?.rootRevisitVersion;
	const record: JournalRecord = {
		runId,
		stepKey: entry.stepKey,
		scope: entry.scope,
		ordinalInScope: entry.ordinalInScope,
		stepKind: entry.stepKind,
		policy: prev?.policy ?? entry.policy,
		status: "started",
		attempt: (prev?.attempt ?? 0) + 1,
		leaseEpoch,
		handlerVersion: entry.handlerVersion,
		...(rootRevisitVersion === undefined ? {} : { rootRevisitVersion }),
		startedAt: entry.startedAt,
	};
	map.set(entry.stepKey, record);
	return cloneJournalRecord(record);
}

export function commitMemoryStepOutcome(
	host: MemoryJournalHost,
	runId: RunId,
	leaseEpoch: number,
	entry: Parameters<JournalBackend["commitStepOutcome"]>[2],
	effects: readonly CommitEffect[],
	now: number,
	commandVersion: SignalCommandVersion,
): JournalRecord {
	const run = host.assertLease(runId, leaseEpoch);
	const { state } = host;
	const map = state.journalByRun.get(runId)!;
	const prev = map.get(entry.stepKey);
	const effectivePolicy = prev?.policy ?? entry.policy;
	assertValidEffectsForPolicy(effectivePolicy, effects);
	if (prev && prev.status !== "started" && prev.status !== "parked") {
		if (prev.status === entry.status) {
			if (run.handlerVersion === 0) {
				state.runs.set(runId, { ...run, handlerVersion: entry.handlerVersion });
			}
			return cloneJournalRecord(prev);
		}
		throw new PreconditionFailedError(`Step "${entry.stepKey}" is already settled as "${prev.status}"`);
	}

	const simHeads = new Map<StreamId, number>();
	const simRecords = new Map<string, { version: number; deleted: boolean }>();
	const simInbox = new Map<InboxId, InboxRecord["state"]>();
	const simSignals = new Map<string, string>();
	const simChildRunIds = new Map<RunId, { streamId: StreamId; requestId: RequestId }>();

	for (let idx = 0; idx < effects.length; idx++) {
		const effect = effects[idx]!;
		if (effect.kind === "append") {
			const idempKey = `${runId}\0${entry.stepKey}\0${idx}`;
			const existingIdemp = state.eventIdempotency.get(idempKey);
			if (existingIdemp) {
				const digest = digestEvents(effect.events);
				if (existingIdemp.streamId !== effect.streamId || existingIdemp.digest !== digest) {
					throw new PreconditionFailedError(`Idempotent append conflict for ${idempKey}`);
				}
				continue;
			}
			const currentHead = simHeads.get(effect.streamId) ?? (state.streams.get(effect.streamId)?.nextSeq ?? 1) - 1;
			if (effect.expectedHeadSeq !== undefined && currentHead !== effect.expectedHeadSeq) {
				throw new ExpectedHeadMismatchError(effect.streamId, effect.expectedHeadSeq, currentHead);
			}
			simHeads.set(effect.streamId, currentHead + effect.events.length);
		} else if (effect.kind === "inbox.deliver") {
			for (const id of effect.ids) {
				const st = simInbox.get(id) ?? state.inbox.get(id)?.state;
				if (st !== "pending") {
					throw new PreconditionFailedError(`Inbox item ${id} is not pending`);
				}
				simInbox.set(id, "delivered");
			}
		} else if (effect.kind === "inbox.withdraw") {
			for (const id of effect.ids) {
				const st = simInbox.get(id) ?? state.inbox.get(id)?.state;
				if (st === "pending") {
					simInbox.set(id, "withdrawn");
				}
			}
		} else if (effect.kind === "record.cas") {
			const fullKey = `${effect.namespace}\0${effect.key}`;
			const sim = simRecords.get(fullKey);
			const rec = sim ?? state.records.get(fullKey);
			const currentVersion = rec && !rec.deleted ? rec.version : null;
			if (effect.expectedVersion !== currentVersion) {
				throw new PreconditionFailedError(
					`Record CAS mismatch for ${effect.namespace}/${effect.key}: expected ${effect.expectedVersion}, got ${currentVersion}`,
				);
			}
			if (effect.value === null && currentVersion === null) {
				throw new PreconditionFailedError(`Cannot delete non-existent record ${effect.namespace}/${effect.key}`);
			}
			simRecords.set(fullKey, {
				version: (rec?.version ?? 0) + 1,
				deleted: effect.value === null,
			});
		} else if (effect.kind === "signal") {
			if (!effect.name || !effect.requestId) {
				throw new PreconditionFailedError(`Invalid signal effect for run ${effect.runId}/${effect.name}`);
			}
			const sigKey = `run\0${effect.runId}\0${effect.requestId}`;
			const existingSigId = state.inboxByTargetRequest.get(sigKey);
			const existingName =
				simSignals.get(sigKey) ?? (existingSigId !== undefined ? state.inbox.get(existingSigId)?.name : undefined);
			if (existingName !== undefined && existingName !== effect.name) {
				throw new PreconditionFailedError(`Invalid signal effect for run ${effect.runId}/${effect.name}`);
			}
			simSignals.set(sigKey, effect.name);
		} else if (effect.kind === "snapshot") {
			if (effect.seq !== undefined && (!Number.isSafeInteger(effect.seq) || effect.seq < 0)) {
				throw new RangeError(`Snapshot seq must be a non-negative safe integer; got ${effect.seq}`);
			}
			if (effect.expectedSnapshot !== undefined) {
				assertSnapshotPrecondition(effect, getMemorySnapshotSync(state, effect.streamId, effect.snapshotKind));
			}
		} else {
			const existingRun = state.runs.get(effect.spec.runId);
			if (
				existingRun &&
				(existingRun.streamId !== effect.spec.streamId || existingRun.requestId !== effect.spec.requestId)
			) {
				throw new PreconditionFailedError(`RunId "${effect.spec.runId}" already exists for another stream or request`);
			}
			const batchRun = simChildRunIds.get(effect.spec.runId);
			if (batchRun && (batchRun.streamId !== effect.spec.streamId || batchRun.requestId !== effect.spec.requestId)) {
				throw new PreconditionFailedError(`Conflicting child.start for runId "${effect.spec.runId}"`);
			}
			simChildRunIds.set(effect.spec.runId, {
				streamId: effect.spec.streamId,
				requestId: effect.spec.requestId,
			});
		}
	}

	const preparedEffects =
		effects.length === 0 ? effects : (cloneJson(effects as unknown as JsonValue) as unknown as readonly CommitEffect[]);
	const value = entry.value === undefined ? undefined : cloneJson(entry.value);
	const error =
		entry.error === undefined
			? undefined
			: (cloneJson(entry.error as unknown as JsonValue) as unknown as SerializedError);
	const park = entry.park === undefined ? undefined : cloneJson(entry.park);

	if (run.handlerVersion === 0) {
		state.runs.set(runId, { ...run, handlerVersion: entry.handlerVersion });
	}
	const appendRanges: AppendRange[] = [];
	let lastOwnHeadSeq: number | undefined;
	let lastOtherHeadSeq: number | undefined;
	for (const [idx, effect] of preparedEffects.entries()) {
		switch (effect.kind) {
			case "append": {
				const range = appendMemoryEventsSync(state, host.now, effect.streamId, effect.events, {
					...(effect.expectedHeadSeq === undefined ? {} : { expectedHeadSeq: effect.expectedHeadSeq }),
					idempotency: { runId, stepKey: entry.stepKey, effectIdx: idx },
				});
				if (range.firstSeq <= range.lastSeq) {
					appendRanges.push({ streamId: effect.streamId, firstSeq: range.firstSeq, lastSeq: range.lastSeq });
				}
				if (effect.streamId === run.streamId) lastOwnHeadSeq = range.headSeq;
				else lastOtherHeadSeq = range.headSeq;
				break;
			}
			case "snapshot": {
				const stream = ensureMemoryStreamSync(state, host.now, effect.streamId);
				const seq = effect.seq ?? stream.nextSeq - 1;
				putMemorySnapshotSync(state, host.now, effect.streamId, effect.snapshotKind, seq, effect.value);
				break;
			}
			case "record.cas": {
				compareAndSetMemoryRecordSync(state, effect.namespace, effect.key, effect.expectedVersion, effect.value);
				break;
			}
			case "inbox.deliver": {
				for (const id of effect.ids) {
					const row = state.inbox.get(id)!;
					if (
						entry.stepKind === "wait" &&
						entry.status === "completed" &&
						row.targetKind === "run" &&
						row.targetId === runId &&
						row.kind === "signal" &&
						row.name !== undefined
					) {
						const key = `${runId}\0${row.name}`;
						if (state.expiredSignals.get(key) !== entry.stepKey) state.expiredSignals.delete(key);
					}
					state.inbox.set(id, {
						...row,
						state: "delivered",
						deliveredRunId: runId,
						deliveredStepKey: entry.stepKey,
					});
				}
				break;
			}
			case "inbox.withdraw": {
				for (const id of effect.ids) {
					const row = state.inbox.get(id);
					if (row && row.state === "pending") {
						state.inbox.set(id, { ...row, state: "withdrawn" });
					}
				}
				break;
			}
			case "signal": {
				host.deliverSignalSync(effect.runId, effect.name, effect.requestId, effect.payload, now, commandVersion);
				break;
			}
			case "child.start": {
				host.startRunSync(effect.spec, now);
				break;
			}
		}
	}

	const lastHeadSeq = lastOwnHeadSeq ?? lastOtherHeadSeq;
	const rootRevisitVersion = entry.rootRevisitVersion ?? prev?.rootRevisitVersion;
	const record: JournalRecord = {
		runId,
		stepKey: entry.stepKey,
		scope: entry.scope,
		ordinalInScope: entry.ordinalInScope,
		stepKind: entry.stepKind,
		policy: prev?.policy ?? entry.policy,
		status: entry.status,
		...(value === undefined ? {} : { value }),
		...(error === undefined ? {} : { error }),
		...(entry.cancelReason === undefined ? {} : { cancelReason: entry.cancelReason }),
		...(entry.uncertainReason === undefined ? {} : { uncertainReason: entry.uncertainReason }),
		...(park === undefined ? {} : { park }),
		...(preparedEffects.length === 0 ? {} : { effects: preparedEffects }),
		...(appendRanges.length === 0 ? {} : { appendRanges }),
		...(lastHeadSeq === undefined ? {} : { headSeq: lastHeadSeq }),
		attempt: prev?.attempt ?? 1,
		leaseEpoch: prev?.status === "started" && entry.status === "uncertain" ? prev.leaseEpoch : leaseEpoch,
		handlerVersion: entry.handlerVersion,
		...(rootRevisitVersion === undefined ? {} : { rootRevisitVersion }),
		startedAt: prev?.startedAt ?? entry.startedAt,
		...(entry.completedAt === undefined ? {} : { completedAt: entry.completedAt }),
	};
	map.set(entry.stepKey, record);
	return cloneJournalRecord(record);
}
