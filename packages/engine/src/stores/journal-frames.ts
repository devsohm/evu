import { copyJson, type JsonValue } from "@evu/core/json";
import type {
	CancelReason,
	CommitEffect,
	EventDraft,
	InboxId,
	JournalBackend,
	JsonObject,
	MemoryJournalBackend,
	RequestId,
	RunId,
	RunOutcome,
	RunRecord,
	SerializedError,
	StartRunRequest,
	StepKey,
	StreamId,
	SubmissionDraft,
	WaitMeta,
} from "../index.ts";

export type JournalFrame =
	| {
			readonly op: "createStream";
			readonly id: StreamId;
			readonly options?: {
				readonly fork?: { readonly parentId: StreamId; readonly forkSeq: number };
				readonly ownerRunId?: RunId;
				readonly metadata?: JsonObject;
			};
			readonly now: number;
	  }
	| {
			readonly op: "append";
			readonly streamId: StreamId;
			readonly events: readonly EventDraft[];
			readonly options?: {
				readonly expectedHeadSeq?: number;
				readonly idempotency?: { readonly runId: RunId; readonly stepKey: StepKey; readonly effectIdx: number };
			};
			readonly now: number;
	  }
	| {
			readonly op: "putSnapshot";
			readonly streamId: StreamId;
			readonly kind: string;
			readonly seq: number;
			readonly value: JsonValue;
			readonly now: number;
	  }
	| {
			readonly op: "casRecord";
			readonly namespace: string;
			readonly key: string;
			readonly expectedVersion: number | null;
			readonly value: JsonValue | null;
			readonly compactedVersion?: number;
			readonly now: number;
	  }
	| { readonly op: "reopen"; readonly now: number; readonly ownerId?: string }
	| { readonly op: "releaseRun"; readonly runId: RunId; readonly leaseEpoch: number; readonly now: number }
	| { readonly op: "submitInbox"; readonly draft: SubmissionDraft; readonly now: number }
	| { readonly op: "withdrawInbox"; readonly ids: readonly InboxId[]; readonly reason?: string; readonly now: number }
	| {
			readonly op: "deliverSignal";
			readonly runId: RunId;
			readonly name: string;
			readonly requestId: RequestId;
			readonly payload: JsonValue;
			readonly now: number;
			readonly signalSemantics?: 2;
	  }
	| {
			readonly op: "consumeSignal";
			readonly runId: RunId;
			readonly leaseEpoch: number;
			readonly stepKey: StepKey;
			readonly name: string;
			readonly now: number;
			readonly before?: number;
	  }
	| {
			readonly op: "expireSignal";
			readonly runId: RunId;
			readonly leaseEpoch: number;
			readonly stepKey: StepKey;
			readonly name: string;
			readonly now: number;
	  }
	| { readonly op: "startRun"; readonly spec: StartRunRequest; readonly now: number }
	| {
			readonly op: "claimRun";
			readonly runId: RunId;
			readonly ownerId: string;
			readonly leaseMs: number;
			readonly now: number;
	  }
	| {
			readonly op: "renewLease";
			readonly runId: RunId;
			readonly ownerId: string;
			readonly leaseEpoch: number;
			readonly leaseMs: number;
			readonly now: number;
	  }
	| {
			readonly op: "addRunPatch";
			readonly runId: RunId;
			readonly leaseEpoch: number;
			readonly patchId: string;
			readonly now: number;
	  }
	| {
			readonly op: "recordStepStarted";
			readonly runId: RunId;
			readonly leaseEpoch: number;
			readonly entry: Parameters<JournalBackend["recordStepStarted"]>[2];
			readonly now: number;
	  }
	| {
			readonly op: "commitStepOutcome";
			readonly runId: RunId;
			readonly leaseEpoch: number;
			readonly entry: Parameters<JournalBackend["commitStepOutcome"]>[2];
			readonly effects: readonly CommitEffect[];
			readonly now: number;
			readonly signalSemantics?: 2;
	  }
	| {
			readonly op: "suspendRun";
			readonly runId: RunId;
			readonly leaseEpoch: number;
			readonly nextState: "sleeping" | "waiting";
			readonly wakeAt: number | undefined;
			readonly waitMeta: WaitMeta;
			readonly now: number;
	  }
	| {
			readonly op: "completeRun";
			readonly runId: RunId;
			readonly leaseEpoch: number;
			readonly outcome: RunOutcome;
			readonly now: number;
	  }
	| { readonly op: "drainCompletingRun"; readonly runId: RunId; readonly now: number }
	| {
			readonly op: "faultRun";
			readonly runId: RunId;
			readonly leaseEpoch: number;
			readonly error: SerializedError;
			readonly now: number;
	  }
	| { readonly op: "resolveFault"; readonly runId: RunId; readonly action: "retry" | "abandon"; readonly now: number }
	| {
			readonly op: "cancelRun";
			readonly runId: RunId;
			readonly reason: CancelReason;
			readonly now: number;
			readonly caller?: Pick<RunRecord, "runId" | "leaseEpoch">;
			readonly options?: { readonly cascadeBackground?: boolean };
	  }
	| {
			readonly op: "cancelStream";
			readonly streamId: StreamId;
			readonly reason: CancelReason;
			readonly now: number;
			readonly options?: { readonly background?: boolean };
	  }
	| { readonly op: "wakeParkedGates"; readonly now: number };

function assertAndCloneValue(value: unknown, seen: Set<object>): unknown {
	if (value === null || typeof value === "boolean" || typeof value === "string") return value;
	if (typeof value === "number") {
		if (!Number.isFinite(value)) {
			throw new TypeError(`Journal frame contains non-finite number: ${String(value)}`);
		}
		return value;
	}
	if (typeof value !== "object") {
		throw new TypeError(`Journal frame contains non-JSON value of type ${typeof value}`);
	}
	if (seen.has(value)) {
		throw new TypeError("Journal frame contains a circular reference");
	}
	seen.add(value);
	try {
		if (Array.isArray(value)) {
			const out: unknown[] = [];
			for (let i = 0; i < value.length; i++) {
				if (!(i in value)) {
					throw new TypeError("Journal frame contains sparse array hole");
				}
				out.push(assertAndCloneValue(value[i], seen));
			}
			return out;
		}
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) {
			throw new TypeError("Journal frame contains non-plain object");
		}
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			if (item === undefined) continue;
			Object.defineProperty(out, key, {
				value: assertAndCloneValue(item, seen),
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
		return out;
	} finally {
		seen.delete(value);
	}
}

export function cloneAndValidateFrame(frame: JournalFrame): JournalFrame {
	return assertAndCloneValue(frame, new Set()) as JournalFrame;
}

export function compactJournalFrames(
	frames: readonly JournalFrame[],
	records: ReadonlyMap<string, { readonly version: number }>,
): readonly JournalFrame[] {
	const lastSnapshotIdx = new Map<string, number>();
	const lastRecordIdx = new Map<string, number>();
	const stepReferencedRecords = new Set<string>();
	const stepStartCount = new Map<string, number>();
	for (let i = 0; i < frames.length; i++) {
		const frame = frames[i]!;
		if (frame.op === "putSnapshot") {
			lastSnapshotIdx.set(`${frame.streamId}\0${frame.kind}\0${frame.seq}`, i);
		} else if (frame.op === "casRecord") {
			lastRecordIdx.set(`${frame.namespace}\0${frame.key}`, i);
		} else if (frame.op === "recordStepStarted") {
			const k = `${frame.runId}\0${frame.entry.stepKey}`;
			stepStartCount.set(k, (stepStartCount.get(k) ?? 0) + 1);
		} else if (frame.op === "commitStepOutcome") {
			for (const eff of frame.effects) {
				if (eff.kind === "record.cas") stepReferencedRecords.add(`${eff.namespace}\0${eff.key}`);
			}
		} else if (frame.op === "submitInbox" && frame.draft.record !== undefined) {
			stepReferencedRecords.add(`${frame.draft.record.namespace}\0${frame.draft.record.key}`);
		}
	}
	const dropIndices = new Set<number>();
	const supersededRenew = new Set<RunId>();
	const settledStep = new Map<
		string,
		{
			readonly leaseEpoch: number;
			readonly startedAt: number;
			readonly policy: string;
			readonly rootRevisitVersion?: number;
		}
	>();
	for (let i = frames.length - 1; i >= 0; i--) {
		const frame = frames[i]!;
		if (frame.op === "reopen") {
			supersededRenew.clear();
			settledStep.clear();
		} else if (frame.op === "renewLease") {
			if (supersededRenew.has(frame.runId)) {
				dropIndices.add(i);
			} else {
				supersededRenew.add(frame.runId);
			}
		} else if (
			frame.op === "completeRun" ||
			frame.op === "suspendRun" ||
			frame.op === "releaseRun" ||
			frame.op === "faultRun" ||
			frame.op === "claimRun"
		) {
			supersededRenew.add(frame.runId);
		} else if (frame.op === "commitStepOutcome") {
			if (frame.entry.status === "completed" || frame.entry.status === "failed" || frame.entry.status === "cancelled") {
				settledStep.set(`${frame.runId}\0${frame.entry.stepKey}`, {
					leaseEpoch: frame.leaseEpoch,
					startedAt: frame.entry.startedAt,
					policy: frame.entry.policy,
					...(frame.entry.rootRevisitVersion === undefined
						? {}
						: { rootRevisitVersion: frame.entry.rootRevisitVersion }),
				});
			}
		} else if (frame.op === "recordStepStarted") {
			const k = `${frame.runId}\0${frame.entry.stepKey}`;
			const settled = settledStep.get(k);
			if (
				stepStartCount.get(k) === 1 &&
				settled &&
				settled.leaseEpoch === frame.leaseEpoch &&
				settled.startedAt === frame.entry.startedAt &&
				settled.policy === frame.entry.policy &&
				(frame.entry.rootRevisitVersion === undefined || settled.rootRevisitVersion !== undefined)
			) {
				dropIndices.add(i);
			}
		}
	}
	const kept: JournalFrame[] = [];
	const seenStreams = new Set<StreamId>();
	const recordStream = (frame: JournalFrame): void => {
		if (frame.op === "createStream") {
			seenStreams.add(frame.id);
		} else if (frame.op === "append" || frame.op === "putSnapshot") {
			seenStreams.add(frame.streamId);
		} else if (frame.op === "startRun") {
			seenStreams.add(frame.spec.streamId);
		}
	};
	for (let i = 0; i < frames.length; i++) {
		if (dropIndices.has(i)) continue;
		const frame = frames[i]!;
		if (frame.op === "putSnapshot") {
			if (lastSnapshotIdx.get(`${frame.streamId}\0${frame.kind}\0${frame.seq}`) !== i) {
				if (!seenStreams.has(frame.streamId)) {
					seenStreams.add(frame.streamId);
					kept.push({ op: "createStream", id: frame.streamId, now: frame.now });
				}
				continue;
			}
		} else if (frame.op === "casRecord" && !stepReferencedRecords.has(`${frame.namespace}\0${frame.key}`)) {
			if (lastRecordIdx.get(`${frame.namespace}\0${frame.key}`) !== i) continue;
			const live = records.get(`${frame.namespace}\0${frame.key}`)!;
			kept.push({
				...frame,
				expectedVersion: null,
				compactedVersion: live.version,
			});
			continue;
		}
		recordStream(frame);
		kept.push(frame);
	}
	return kept;
}

export function shouldPersistFrame(op: JournalFrame["op"], result: unknown): boolean {
	switch (op) {
		case "claimRun":
			return result !== undefined;
		case "renewLease":
		case "drainCompletingRun":
			return result === true;
		case "casRecord":
			return (result as { readonly ok: boolean }).ok === true;
		case "deliverSignal":
			return result === "delivered";
		case "consumeSignal":
			return (result as { readonly status: string }).status === "signaled";
		case "cancelRun":
			return (result as readonly unknown[]).length > 0;
		default:
			return true;
	}
}

export async function applyJournalFrame(
	mem: MemoryJournalBackend,
	frame: JournalFrame,
	setClock: (now: number | undefined) => void,
): Promise<unknown> {
	setClock(frame.now);
	try {
		switch (frame.op) {
			case "createStream":
				return await mem.events.createStream(frame.id, frame.options);
			case "append":
				return await mem.events.append(frame.streamId, frame.events, frame.options);
			case "putSnapshot":
				return await mem.events.putSnapshot(frame.streamId, frame.kind, frame.seq, frame.value);
			case "casRecord":
				if (frame.compactedVersion !== undefined) {
					mem.state.records.set(`${frame.namespace}\0${frame.key}`, {
						namespace: frame.namespace,
						key: frame.key,
						value: frame.value === null ? null : copyJson(frame.value),
						version: frame.compactedVersion,
						deleted: frame.value === null,
					});
					return { ok: true, version: frame.compactedVersion };
				}
				return await mem.events.compareAndSetRecord(frame.namespace, frame.key, frame.expectedVersion, frame.value);
			case "reopen":
				return await mem.reopen(frame.now, frame.ownerId);
			case "releaseRun":
				return await mem.releaseRun(frame.runId, frame.leaseEpoch, frame.now);
			case "submitInbox":
				return await mem.submitInbox(frame.draft, frame.now);
			case "withdrawInbox":
				return await mem.withdrawInbox(frame.ids, frame.reason);
			case "deliverSignal":
				return await mem.deliverSignal(
					frame.runId,
					frame.name,
					frame.requestId,
					frame.payload,
					frame.now,
					frame.signalSemantics ?? 1,
				);
			case "consumeSignal":
				return await mem.consumeSignal(
					frame.runId,
					frame.leaseEpoch,
					frame.stepKey,
					frame.name,
					frame.now,
					frame.before,
				);
			case "expireSignal":
				return await mem.expireSignal(frame.runId, frame.leaseEpoch, frame.stepKey, frame.name, frame.now);
			case "startRun":
				return await mem.startRun(frame.spec, frame.now);
			case "claimRun":
				return await mem.claimRun(frame.runId, frame.ownerId, frame.leaseMs, frame.now);
			case "renewLease":
				return await mem.renewLease(frame.runId, frame.ownerId, frame.leaseEpoch, frame.leaseMs, frame.now);
			case "addRunPatch":
				return await mem.addRunPatch(frame.runId, frame.leaseEpoch, frame.patchId);
			case "recordStepStarted":
				return await mem.recordStepStarted(frame.runId, frame.leaseEpoch, frame.entry);
			case "commitStepOutcome":
				return await mem.commitStepOutcome(
					frame.runId,
					frame.leaseEpoch,
					frame.entry,
					frame.effects,
					frame.now,
					frame.signalSemantics ?? 1,
				);
			case "suspendRun":
				return await mem.suspendRun(
					frame.runId,
					frame.leaseEpoch,
					frame.nextState,
					frame.wakeAt,
					frame.waitMeta,
					frame.now,
				);
			case "completeRun":
				return await mem.completeRun(frame.runId, frame.leaseEpoch, frame.outcome, frame.now);
			case "drainCompletingRun":
				return await mem.drainCompletingRun(frame.runId, frame.now);
			case "faultRun":
				return await mem.faultRun(frame.runId, frame.leaseEpoch, frame.error, frame.now);
			case "resolveFault":
				return await mem.resolveFault(frame.runId, frame.action, frame.now);
			case "cancelRun":
				return frame.caller
					? await mem.cancelRunFrom(frame.caller, frame.runId, frame.reason, frame.now)
					: await mem.cancelRun(frame.runId, frame.reason, frame.now, frame.options);
			case "cancelStream":
				return await mem.cancelStream(frame.streamId, frame.reason, frame.now, frame.options);
			case "wakeParkedGates":
				return await mem.wakeParkedGates(frame.now);
			default:
				throw new Error(`Unknown journal frame op: ${String((frame as { op?: unknown }).op)}`);
		}
	} finally {
		setClock(undefined);
	}
}
