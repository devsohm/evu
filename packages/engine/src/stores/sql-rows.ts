import type { JsonValue } from "@evu/core/json";
import type { SerializedError } from "../errors.ts";
import {
	asInboxId,
	asRequestId,
	asRunId,
	asStepKey,
	asStreamId,
	type AppendRange,
	type CancelReason,
	type CommitEffect,
	type InboxRecord,
	type JournalRecord,
	type JsonObject,
	type RunOutcome,
	type RunRecord,
	type RunState,
	type StepKind,
	type StreamEventRecord,
	type StreamRecord,
	type WaitMeta,
} from "../types.ts";

export interface SqlStreamRow {
	stream_id: string;
	root_stream_id: string;
	parent_stream_id: string | null;
	fork_seq: number | string | null;
	fork_parent_head_seq?: number | string | null;
	next_seq: number | string;
	owner_run_id: string | null;
	format_version: number | string;
	metadata_json: string;
	created_at: number | string;
}

export interface SqlEventRow {
	stream_id: string;
	seq: number | string;
	type: string;
	payload_json: string;
	schema_v: number | string;
	meta_json: string | null;
	run_id: string | null;
	step_key: string | null;
	effect_idx: number | string | null;
	committed_at: number | string;
}

export interface SqlRunRow {
	run_id: string;
	stream_id: string;
	parent_run_id: string | null;
	is_background: number | string;
	request_id: string;
	handler_name: string;
	handler_version: number | string;
	input_json: string;
	pinned_json: string;
	start_seq: number | string;
	state: string;
	outcome_json: string | null;
	fault_json: string | null;
	owner_id: string | null;
	lease_epoch: number | string;
	lease_until: number | string | null;
	wake_at: number | string | null;
	wait_meta_json: string | null;
	restart_count: number | string;
	restart_limit: number | string;
	abandon_on_restart: number | string;
	cancel_requested: number | string;
	cancel_reason: string | null;
	patches_json: string;
	created_at: number | string;
	updated_at: number | string;
}

export interface SqlJournalRow {
	run_id: string;
	step_key: string;
	scope: string;
	ordinal_in_scope: number | string;
	step_kind: string;
	policy: "safe" | "once";
	status: string;
	value_json: string | null;
	error_json: string | null;
	cancel_reason: string | null;
	uncertain_reason: string | null;
	park_json: string | null;
	effects_json: string | null;
	append_ranges_json: string | null;
	head_seq: number | string | null;
	attempt: number | string;
	lease_epoch: number | string;
	handler_version: number | string;
	root_revisit_version?: number | string | null;
	started_at: number | string;
	completed_at: number | string | null;
}

export interface SqlInboxRow {
	id: string;
	target_kind: string;
	target_id: string;
	request_id: string;
	kind: string;
	mode: string | null;
	name: string | null;
	payload_json: string;
	policy_json: string;
	state: string;
	ordinal: number | string;
	delivered_run_id: string | null;
	delivered_step_key: string | null;
	signal_received_at?: number | string | null;
}

const parseJson = <T>(raw: string): T => JSON.parse(raw) as T;

export function rowToStream(row: SqlStreamRow): StreamRecord {
	return {
		streamId: asStreamId(row.stream_id),
		rootStreamId: asStreamId(row.root_stream_id),
		...(row.parent_stream_id === null ? {} : { parentStreamId: asStreamId(row.parent_stream_id) }),
		...(row.fork_seq === null ? {} : { forkSeq: Number(row.fork_seq) }),
		...(row.fork_parent_head_seq === null || row.fork_parent_head_seq === undefined
			? {}
			: { forkParentHeadSeq: Number(row.fork_parent_head_seq) }),
		nextSeq: Number(row.next_seq),
		...(row.owner_run_id === null ? {} : { ownerRunId: asRunId(row.owner_run_id) }),
		formatVersion: Number(row.format_version),
		metadata: parseJson<JsonObject>(row.metadata_json),
		createdAt: Number(row.created_at),
	};
}

export function rowToEvent(row: SqlEventRow): StreamEventRecord {
	return {
		streamId: asStreamId(row.stream_id),
		seq: Number(row.seq),
		type: row.type,
		payload: parseJson<JsonValue>(row.payload_json),
		schemaVersion: Number(row.schema_v),
		...(row.meta_json === null ? {} : { meta: parseJson<JsonObject>(row.meta_json) }),
		...(row.run_id === null ? {} : { runId: asRunId(row.run_id) }),
		...(row.step_key === null ? {} : { stepKey: asStepKey(row.step_key) }),
		...(row.effect_idx === null ? {} : { effectIdx: Number(row.effect_idx) }),
		committedAt: Number(row.committed_at),
	};
}

export function rowToRun(row: SqlRunRow): RunRecord {
	return {
		runId: asRunId(row.run_id),
		streamId: asStreamId(row.stream_id),
		...(row.parent_run_id === null ? {} : { parentRunId: asRunId(row.parent_run_id) }),
		isBackground: Number(row.is_background) !== 0,
		requestId: asRequestId(row.request_id),
		handlerName: row.handler_name,
		handlerVersion: Number(row.handler_version),
		input: parseJson<JsonValue>(row.input_json),
		pinned: parseJson<JsonValue>(row.pinned_json),
		startSeq: Number(row.start_seq),
		state: row.state as RunState,
		...(row.outcome_json === null ? {} : { outcome: parseJson<RunOutcome>(row.outcome_json) }),
		...(row.fault_json === null ? {} : { fault: parseJson<SerializedError>(row.fault_json) }),
		...(row.owner_id === null ? {} : { ownerId: row.owner_id }),
		leaseEpoch: Number(row.lease_epoch),
		...(row.lease_until === null ? {} : { leaseUntil: Number(row.lease_until) }),
		...(row.wake_at === null ? {} : { wakeAt: Number(row.wake_at) }),
		...(row.wait_meta_json === null ? {} : { waitMeta: parseJson<WaitMeta>(row.wait_meta_json) }),
		restartCount: Number(row.restart_count),
		restartLimit: Number(row.restart_limit),
		abandonOnRestart: Number(row.abandon_on_restart) !== 0,
		cancelRequested: Number(row.cancel_requested) !== 0,
		...(row.cancel_reason === null ? {} : { cancelReason: row.cancel_reason as CancelReason }),
		patches: parseJson<string[]>(row.patches_json),
		createdAt: Number(row.created_at),
		updatedAt: Number(row.updated_at),
	};
}

export function rowToJournal(row: SqlJournalRow): JournalRecord {
	return {
		runId: asRunId(row.run_id),
		stepKey: asStepKey(row.step_key),
		scope: row.scope,
		ordinalInScope: Number(row.ordinal_in_scope),
		stepKind: row.step_kind as StepKind,
		policy: row.policy as "safe" | "once",
		status: row.status as JournalRecord["status"],
		...(row.value_json === null ? {} : { value: parseJson<JsonValue>(row.value_json) }),
		...(row.error_json === null ? {} : { error: parseJson<SerializedError>(row.error_json) }),
		...(row.cancel_reason === null ? {} : { cancelReason: row.cancel_reason as CancelReason }),
		...(row.uncertain_reason === null
			? {}
			: { uncertainReason: row.uncertain_reason as NonNullable<JournalRecord["uncertainReason"]> }),
		...(row.park_json === null ? {} : { park: parseJson<JsonValue>(row.park_json) }),
		...(row.effects_json === null ? {} : { effects: parseJson<readonly CommitEffect[]>(row.effects_json) }),
		...(row.append_ranges_json === null
			? {}
			: { appendRanges: parseJson<readonly AppendRange[]>(row.append_ranges_json) }),
		...(row.head_seq === null ? {} : { headSeq: Number(row.head_seq) }),
		attempt: Number(row.attempt),
		leaseEpoch: Number(row.lease_epoch),
		handlerVersion: Number(row.handler_version),
		...(row.root_revisit_version === null || row.root_revisit_version === undefined
			? {}
			: { rootRevisitVersion: Number(row.root_revisit_version) }),
		startedAt: Number(row.started_at),
		...(row.completed_at === null ? {} : { completedAt: Number(row.completed_at) }),
	};
}

export function rowToInbox(row: SqlInboxRow): InboxRecord {
	return {
		id: asInboxId(row.id),
		targetKind: row.target_kind as "stream" | "run",
		targetId: row.target_id,
		requestId: asRequestId(row.request_id),
		kind: row.kind as InboxRecord["kind"],
		...(row.mode === null ? {} : { mode: row.mode as "steer" | "followUp" }),
		...(row.name === null ? {} : { name: row.name }),
		payload: parseJson<JsonValue>(row.payload_json),
		policy: parseJson<InboxRecord["policy"]>(row.policy_json),
		state: row.state as InboxRecord["state"],
		ordinal: Number(row.ordinal),
		...(row.delivered_run_id === null ? {} : { deliveredRunId: asRunId(row.delivered_run_id) }),
		...(row.delivered_step_key === null ? {} : { deliveredStepKey: asStepKey(row.delivered_step_key) }),
		...(row.signal_received_at === null || row.signal_received_at === undefined
			? {}
			: { signalReceivedAt: Number(row.signal_received_at) }),
	};
}
