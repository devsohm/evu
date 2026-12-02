import type { Message, ToolCall, ToolResultMessage } from "@evu/ai";
import type { EventStore, StreamEventRecord, StreamId } from "@evu/engine";
import { type ContextEdit, extractEnvelope, SystemEntry } from "../history/entries.ts";
import type { ContextView } from "../types.ts";

function contribution(record: StreamEventRecord, edit: ContextEdit | undefined): readonly Message[] {
	const envelope = extractEnvelope(record);
	const raw = edit ? (edit.action === "omit" ? [] : edit.messages) : (envelope?.model ?? []);
	return raw.filter(
		(message) =>
			message.role !== "assistant" ||
			(message.stopReason !== "aborted" && message.stopReason !== "error" && message.stopReason !== "deferred"),
	);
}

function findBaselineSystem(
	head: (StreamEventRecord & { readonly headSeq: number }) | undefined,
	items: readonly StreamEventRecord[],
	contributions: readonly (readonly Message[])[],
): Message | null | undefined {
	for (let i = 0; i < items.length; i++) {
		const item = items[i]!;
		if (head && item.seq <= head.seq) continue;
		const contrib = contributions[i]!;
		if (SystemEntry.is(item)) {
			return contrib.find((message) => message.role === "system") ?? null;
		}
		if (head === undefined && contrib.some((message) => message.role === "system")) {
			return null;
		}
	}
	return undefined;
}

function placeLeadingSystem(messages: Message[], base: Message | null | undefined): Message[] {
	const index = messages.findIndex((message) => message.role === "system");
	if (index <= 0 || (messages[index] !== base && messages.slice(0, index).some((message) => message.role !== "user"))) {
		return messages;
	}
	return [messages[index]!, ...messages.slice(0, index), ...messages.slice(index + 1)];
}

export function orderToolResults(messages: readonly Message[]): Message[] {
	const unmatchedByCallId = new Map<string, { readonly msgIndex: number; readonly callIndex: number }[]>();
	const matched = new Map<string, ToolResultMessage>();
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role === "assistant") {
			const calls = message.content.filter((content): content is ToolCall => content.type === "toolCall");
			for (let c = calls.length - 1; c >= 0; c--) {
				const id = calls[c]!.id;
				let stack = unmatchedByCallId.get(id);
				if (!stack) {
					stack = [];
					unmatchedByCallId.set(id, stack);
				}
				stack.push({ msgIndex: i, callIndex: c });
			}
		} else if (message.role === "toolResult") {
			const slot = unmatchedByCallId.get(message.toolCallId)?.pop();
			if (slot) {
				matched.set(`${slot.msgIndex}:${slot.callIndex}`, message);
			}
		}
	}
	const result: Message[] = [];
	for (let i = 0; i < messages.length; i++) {
		const message = messages[i]!;
		if (message.role === "toolResult") continue;
		result.push(message);
		if (message.role !== "assistant") continue;
		const calls = message.content.filter((content): content is ToolCall => content.type === "toolCall");
		for (let c = 0; c < calls.length; c++) {
			const call = calls[c]!;
			result.push(
				matched.get(`${i}:${c}`) ?? {
					role: "toolResult",
					toolCallId: call.id,
					toolName: call.name,
					content: [{ type: "text", text: "Tool result unavailable: history ends before this call completed." }],
					isError: true,
					details: { reason: "missing_result" },
					timestamp: message.timestamp,
				},
			);
		}
	}
	return result;
}

export function buildContextView(records: readonly StreamEventRecord[]): ContextView {
	if (records.length === 0) {
		return { entries: [], contributions: [], messages: [] };
	}
	let head: (StreamEventRecord & { readonly headSeq: number }) | undefined;
	for (let i = records.length - 1; i >= 0; i--) {
		const record = records[i]!;
		const envelope = extractEnvelope(record);
		if (envelope?.headSeq !== undefined) {
			head = Object.assign({}, record, { headSeq: envelope.headSeq });
			break;
		}
	}
	const inWindow = head ? records.filter((record) => record.seq >= head.headSeq) : records;
	const edits = new Map<number, ContextEdit>();
	for (const record of inWindow) {
		const envelope = extractEnvelope(record);
		for (const edit of envelope?.edits ?? []) {
			edits.set(edit.targetSeq, edit);
		}
	}
	const active = head
		? [head, ...inWindow.filter((record) => extractEnvelope(record)?.headSeq === undefined)]
		: inWindow;
	const contributions = active.map((record) => contribution(record, edits.get(record.seq)));
	const flat = contributions.flat();
	const base = findBaselineSystem(head, active, contributions);
	const ordered = orderToolResults(flat);
	return {
		...(head ? { head } : {}),
		entries: active,
		contributions,
		messages: placeLeadingSystem(ordered, base),
	};
}

interface CachedContextEntry {
	readonly createdAt: number;
	readonly lastSeq: number;
	readonly retainedFromSeq: number;
	readonly records: readonly StreamEventRecord[];
	readonly view: ContextView;
	expiresAt: number;
}

interface ContextCacheBucket {
	retentionMs: number;
	now: () => number;
	readonly entries: Map<StreamId, CachedContextEntry>;
}

const contextCaches = new WeakMap<EventStore, ContextCacheBucket>();

export function configureContextCache(
	events: EventStore,
	options: { readonly retentionMs?: number; readonly now?: () => number },
): void {
	const retentionMs = options.retentionMs ?? 60_000;
	const existing = contextCaches.get(events);
	if (existing) {
		existing.retentionMs = retentionMs;
		if (options.now) existing.now = options.now;
		if (!(retentionMs > 0)) existing.entries.clear();
		return;
	}
	contextCaches.set(events, {
		retentionMs,
		now: options.now ?? (() => Date.now()),
		entries: new Map(),
	});
}

export function clearContextCache(events: EventStore, streamId?: StreamId): void {
	const bucket = contextCaches.get(events);
	if (!bucket) return;
	if (streamId !== undefined) bucket.entries.delete(streamId);
	else bucket.entries.clear();
}

function retainActiveWindow(records: readonly StreamEventRecord[]): {
	readonly retainedFromSeq: number;
	readonly records: readonly StreamEventRecord[];
} {
	for (let i = records.length - 1; i >= 0; i--) {
		const envelope = extractEnvelope(records[i]!);
		if (envelope?.headSeq !== undefined) {
			const headSeq = envelope.headSeq;
			return { retainedFromSeq: headSeq, records: records.filter((r) => r.seq >= headSeq) };
		}
	}
	return { retainedFromSeq: 0, records };
}

function deltaNeedsEarlierHistory(delta: readonly StreamEventRecord[], retainedFromSeq: number): boolean {
	if (retainedFromSeq <= 0) return false;
	for (const rec of delta) {
		const envelope = extractEnvelope(rec);
		if (envelope?.headSeq !== undefined && envelope.headSeq < retainedFromSeq) {
			return true;
		}
	}
	return false;
}

export async function readModelContext(events: EventStore, streamId: StreamId, upToSeq?: number): Promise<ContextView> {
	const bucket = upToSeq === undefined ? contextCaches.get(events) : undefined;
	if (bucket && bucket.retentionMs > 0) {
		const stream = await events.getStream(streamId);
		if (!stream) {
			bucket.entries.delete(streamId);
			return { entries: [], contributions: [], messages: [] };
		}
		const headSeq = Math.max(0, stream.nextSeq - 1);
		const nowMs = bucket.now();
		const cached = bucket.entries.get(streamId);
		if (cached && nowMs < cached.expiresAt && cached.createdAt === stream.createdAt && headSeq >= cached.lastSeq) {
			if (headSeq === cached.lastSeq) {
				cached.expiresAt = nowMs + bucket.retentionMs;
				return cached.view;
			}
			const delta = await events.read(streamId, {
				afterSeq: cached.lastSeq,
				upToSeq: headSeq,
				direction: "asc",
			});
			if (!deltaNeedsEarlierHistory(delta, cached.retainedFromSeq)) {
				const trimmed = retainActiveWindow([...cached.records, ...delta]);
				const view = buildContextView(trimmed.records);
				bucket.entries.set(streamId, {
					createdAt: stream.createdAt,
					lastSeq: headSeq,
					retainedFromSeq: Math.max(cached.retainedFromSeq, trimmed.retainedFromSeq),
					records: trimmed.records,
					view,
					expiresAt: nowMs + bucket.retentionMs,
				});
				return view;
			}
		}
		const records = await events.read(streamId, { upToSeq: headSeq, direction: "asc" });
		const trimmed = retainActiveWindow(records);
		const view = buildContextView(trimmed.records);
		bucket.entries.set(streamId, {
			createdAt: stream.createdAt,
			lastSeq: headSeq,
			retainedFromSeq: trimmed.retainedFromSeq,
			records: trimmed.records,
			view,
			expiresAt: nowMs + bucket.retentionMs,
		});
		return view;
	}
	const records = await events.read(streamId, {
		...(upToSeq !== undefined ? { upToSeq } : {}),
		direction: "asc",
	});
	return buildContextView(records);
}
