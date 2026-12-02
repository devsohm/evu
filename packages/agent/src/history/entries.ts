import type { AssistantMessage, Message, SystemMessage, ToolResultMessage, UserMessage } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import type { EventDraft, JsonObject, StreamEventRecord } from "@evu/engine";

export type ContextEdit =
	| { readonly targetSeq: number; readonly action: "omit" }
	| { readonly targetSeq: number; readonly action: "replace"; readonly messages: readonly Message[] };

export interface EntryEnvelope<T extends JsonValue = JsonValue> {
	readonly data: T;
	readonly model?: readonly Message[];
	readonly edits?: readonly ContextEdit[];
	readonly headSeq?: number;
}

export interface EntryDefinition<T extends JsonValue = JsonValue> {
	readonly type: string;
	readonly schemaVersion: number;
	is(record: StreamEventRecord): boolean;
	decode(record: StreamEventRecord): EntryEnvelope<T>;
	draft(envelope: EntryEnvelope<T>, meta?: JsonObject): EventDraft;
}

export function defineEntry<T extends JsonValue = JsonValue>(type: string, schemaVersion = 1): EntryDefinition<T> {
	return {
		type,
		schemaVersion,
		is(record: StreamEventRecord): boolean {
			return record.type === type && record.schemaVersion === schemaVersion;
		},
		decode(record: StreamEventRecord): EntryEnvelope<T> {
			return record.payload as unknown as EntryEnvelope<T>;
		},
		draft(envelope: EntryEnvelope<T>, meta?: JsonObject): EventDraft {
			return {
				type,
				schemaVersion,
				payload: envelope as unknown as JsonValue,
				...(meta ? { meta } : {}),
			};
		},
	};
}

export const UserEntry = defineEntry<{
	readonly submissionId?: string;
	readonly displayOnly?: boolean;
	readonly data?: JsonValue;
}>("ark.user");
export const AssistantEntry = defineEntry<{ readonly step: number; readonly runId?: string }>("ark.assistant");
export const SystemEntry = defineEntry<{ readonly reason?: string }>("ark.system");
export const ToolResultEntry = defineEntry<{
	readonly callId: string;
	readonly toolName: string;
	readonly isError: boolean;
	readonly structured?: JsonValue;
	readonly details?: JsonValue;
	readonly diagnostics?: { readonly severity: string; readonly code: string; readonly message: string }[];
}>("ark.tool_result");
export const ResetEntry = defineEntry<{ readonly reason: string }>("ark.reset");
export const CompactionEntry = defineEntry<{
	readonly reason: "manual" | "threshold" | "overflow";
	readonly summary: string;
	readonly firstKeptSeq: number;
}>("ark.compaction");

function isMessageLike(value: unknown): boolean {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		typeof (value as { role?: unknown }).role === "string"
	);
}

function isContextEditLike(value: unknown): boolean {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const edit = value as { targetSeq?: unknown; action?: unknown; messages?: unknown };
	if (typeof edit.targetSeq !== "number" || !Number.isInteger(edit.targetSeq)) return false;
	if (edit.action === "omit") return true;
	return edit.action === "replace" && Array.isArray(edit.messages) && edit.messages.every(isMessageLike);
}

export function extractEnvelope(record: StreamEventRecord): EntryEnvelope | undefined {
	if (record.payload === null || typeof record.payload !== "object" || Array.isArray(record.payload)) {
		return undefined;
	}
	const obj = record.payload as Record<string, unknown>;
	if (obj.model !== undefined && (!Array.isArray(obj.model) || !obj.model.every(isMessageLike))) return undefined;
	if (obj.edits !== undefined && (!Array.isArray(obj.edits) || !obj.edits.every(isContextEditLike))) return undefined;
	if (
		obj.headSeq !== undefined &&
		(typeof obj.headSeq !== "number" || !Number.isInteger(obj.headSeq) || obj.headSeq < 0 || obj.headSeq > record.seq)
	) {
		return undefined;
	}
	if ("data" in obj || obj.model !== undefined || obj.edits !== undefined || obj.headSeq !== undefined) {
		return obj as unknown as EntryEnvelope;
	}
	return undefined;
}

export function createUserEvent(
	content: UserMessage["content"],
	timestamp: number,
	options: {
		readonly submissionId?: string;
		readonly displayOnly?: boolean;
		readonly data?: JsonValue;
		readonly edits?: readonly ContextEdit[];
		readonly meta?: JsonObject;
	} = {},
): EventDraft {
	const message: UserMessage = { role: "user", content, timestamp };
	return UserEntry.draft(
		{
			data: {
				...(options.submissionId !== undefined ? { submissionId: options.submissionId } : {}),
				...(options.displayOnly ? { displayOnly: true } : {}),
				...(options.data !== undefined ? { data: options.data } : {}),
			},
			model: options.displayOnly ? [] : [message],
			...(options.edits?.length ? { edits: options.edits } : {}),
		},
		options.meta,
	);
}

export function createAssistantEvent(
	message: AssistantMessage,
	step: number,
	runId?: string,
	meta?: JsonObject,
): EventDraft {
	return AssistantEntry.draft(
		{
			data: { step, ...(runId !== undefined ? { runId } : {}) },
			model: [message],
		},
		meta,
	);
}

export function createSystemEvent(message: SystemMessage, edits?: readonly ContextEdit[], reason?: string): EventDraft {
	return SystemEntry.draft({
		data: reason !== undefined ? { reason } : {},
		model: [message],
		...(edits?.length ? { edits } : {}),
	});
}

export function createToolResultEvent(
	message: ToolResultMessage,
	extra: {
		readonly structured?: JsonValue;
		readonly diagnostics?: readonly { readonly severity: string; readonly code: string; readonly message: string }[];
	} = {},
): EventDraft {
	return ToolResultEntry.draft({
		data: {
			callId: message.toolCallId,
			toolName: message.toolName,
			isError: message.isError,
			...(extra.structured !== undefined ? { structured: extra.structured } : {}),
			...(message.details !== undefined ? { details: message.details as JsonValue } : {}),
			...(extra.diagnostics?.length ? { diagnostics: [...extra.diagnostics] } : {}),
		},
		model: [message],
	});
}

export function createCompactionEvent(
	summary: string,
	firstKeptSeq: number,
	reason: "manual" | "threshold" | "overflow",
	timestamp: number,
): EventDraft {
	const safeSummary = summary.replace(/<\/compaction_summary>/gi, "<\\/compaction_summary>");
	const message: UserMessage = {
		role: "user",
		content: `<compaction_summary>\n${safeSummary}\n</compaction_summary>`,
		timestamp,
	};
	return CompactionEntry.draft({
		data: { reason, summary, firstKeptSeq },
		model: [message],
		headSeq: firstKeptSeq,
	});
}

export function createResetEvent(
	headSeq: number,
	reason: string,
	summary: string | undefined,
	timestamp: number,
): EventDraft {
	const model: Message[] = summary ? [{ role: "user", content: summary, timestamp }] : [];
	return ResetEntry.draft({
		data: { reason },
		model,
		headSeq,
	});
}
