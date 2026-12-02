import type { UserMessage } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import {
	asRequestId,
	asRunId,
	asStepKey,
	ExpectedHeadMismatchError,
	hasTransactionalAdmit,
	PreconditionFailedError,
	type AdmitResult,
	type EvuEngine,
	type CommitEffect,
	type EventDraft,
	type InboxId,
	type InboxRecord,
	type RequestId,
	type RunId,
	type StreamId,
} from "@evu/engine";
import type { TelemetryCarrier } from "@evu/telemetry";
import { readModelContext } from "./context.ts";
import { createUserEvent } from "../history/entries.ts";
import { readActiveYieldAnswerSeq } from "../history/snapshots.ts";
import type { EvuSubmissionOptions, SubmissionHandle, SubmissionRecord, SubmissionState } from "../types.ts";

export const SUBMISSIONS_NAMESPACE = "ark.submissions";
export const AGENT_TURN_HANDLER = "ark.agent_turn";

export class EvuReadOnlyError extends Error {
	constructor(operation: string) {
		super(`Evu instance is open read-only; "${operation}" is not permitted.`);
		this.name = "EvuReadOnlyError";
	}
}

function validateCustomEntry(entry: EventDraft | undefined): void {
	if (entry === undefined) return;
	if (typeof entry.type !== "string" || entry.type.trim().length === 0) {
		throw new Error("Custom submission entry must have a non-empty type.");
	}
	if (entry.type.startsWith("evu.")) {
		throw new Error(`Custom submission entry type "${entry.type}" cannot use the reserved "evu." prefix.`);
	}
}

export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
	const keys = Object.keys(value as Record<string, unknown>)
		.filter((k) => (value as Record<string, unknown>)[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

function submissionDigest(
	kind: "input" | "write" | "continue",
	content: UserMessage["content"] | undefined,
	metadata: Record<string, JsonValue> | undefined,
	entry: EventDraft | undefined,
	data: JsonValue | undefined,
): string {
	return canonicalJson({
		kind,
		content: content ?? null,
		metadata: metadata ?? null,
		entry: entry ?? null,
		...(data !== undefined ? { data } : {}),
	});
}

function isModelAffectingEntry(entry: EventDraft | undefined): boolean {
	if (!entry || entry.payload === null || typeof entry.payload !== "object" || Array.isArray(entry.payload)) {
		return false;
	}
	const obj = entry.payload as Record<string, unknown>;
	if (Array.isArray(obj.model) && obj.model.length > 0) return true;
	if (Array.isArray(obj.edits) && obj.edits.length > 0) return true;
	if (typeof obj.headSeq === "number") return true;
	return false;
}

export interface SubmissionInboxPayload {
	readonly submissionId: string;
	readonly content?: UserMessage["content"];
	readonly entry?: EventDraft;
	readonly displayOnly?: boolean;
	readonly data?: JsonValue;
	readonly expectedHeadSeq?: number;
	readonly metadata?: Record<string, JsonValue>;
}

export class SubmissionRejectedError extends Error {
	readonly reason: "busy" | "idle" | "request_id_conflict" | "stale_head" | "nothing_to_answer";
	constructor(reason: "busy" | "idle" | "request_id_conflict" | "stale_head" | "nothing_to_answer", message?: string) {
		super(message ?? `Submission rejected: ${reason}`);
		this.name = "SubmissionRejectedError";
		this.reason = reason;
	}
}

export async function readSubmissionRecord(
	engine: EvuEngine,
	submissionId: string,
): Promise<{ readonly record: SubmissionRecord; readonly version: number } | undefined> {
	const entry = await engine.events.getRecord<JsonValue>(SUBMISSIONS_NAMESPACE, submissionId);
	if (!entry) return undefined;
	return { record: entry.value as unknown as SubmissionRecord, version: entry.version };
}

function canTransitionSubmissionState(from: "queued" | "placed", to: SubmissionState): boolean {
	return from === "queued" ? to !== "queued" : to === "done" || to === "unanswered";
}

export async function updateSubmissionState(
	engine: EvuEngine,
	submissionId: string,
	patch: Partial<Pick<SubmissionRecord, "state" | "placedSeq" | "answerSeq" | "reason" | "runId" | "inboxId">> & {
		readonly updatedAt: number;
	},
): Promise<SubmissionRecord | undefined> {
	for (let attempt = 0; attempt < 8; attempt++) {
		const existing = await readSubmissionRecord(engine, submissionId);
		if (!existing) return undefined;
		const cur = existing.record;
		if (patch.state !== undefined) {
			if (isTerminalSubmissionState(cur.state)) {
				return cur;
			}
			if (patch.state !== cur.state && !canTransitionSubmissionState(cur.state, patch.state)) {
				return cur;
			}
		} else if (isTerminalSubmissionState(cur.state)) {
			const hasNewMetadata =
				(patch.inboxId !== undefined && cur.inboxId === undefined) ||
				(patch.runId !== undefined && cur.runId === undefined) ||
				(patch.placedSeq !== undefined && cur.placedSeq === undefined) ||
				(patch.answerSeq !== undefined && cur.answerSeq === undefined);
			if (!hasNewMetadata) return cur;
		}
		const next: SubmissionRecord = {
			...cur,
			...(patch.state !== undefined ? { state: patch.state } : {}),
			...(patch.placedSeq !== undefined ? { placedSeq: patch.placedSeq } : {}),
			...(patch.answerSeq !== undefined ? { answerSeq: patch.answerSeq } : {}),
			...(patch.reason !== undefined && !isTerminalSubmissionState(cur.state) ? { reason: patch.reason } : {}),
			...(patch.runId !== undefined ? { runId: patch.runId } : {}),
			...(patch.inboxId !== undefined ? { inboxId: patch.inboxId } : {}),
			updatedAt: patch.updatedAt,
		};
		const res = await engine.events.compareAndSetRecord(
			SUBMISSIONS_NAMESPACE,
			submissionId,
			existing.version,
			next as unknown as JsonValue,
		);
		if (res.ok) return next;
	}
	return (await readSubmissionRecord(engine, submissionId))?.record;
}

export async function claimSubmissionForPlacement(
	engine: EvuEngine,
	submissionId: string,
	patch: {
		readonly state: "placed" | "done";
		readonly runId: RunId;
		readonly inboxId: InboxId;
		readonly updatedAt: number;
	},
): Promise<"claimed" | "aborted" | "already_placed"> {
	for (let attempt = 0; attempt < 8; attempt++) {
		const existing = await readSubmissionRecord(engine, submissionId);
		if (!existing) return "claimed";
		const cur = existing.record;
		if (cur.state === "unanswered") return "aborted";
		if (cur.state === "placed" && cur.runId === patch.runId && cur.inboxId === patch.inboxId) return "claimed";
		if (cur.state === "placed" || cur.state === "done") return "already_placed";
		const next: SubmissionRecord = {
			...cur,
			state: patch.state,
			runId: patch.runId,
			inboxId: patch.inboxId,
			updatedAt: patch.updatedAt,
		};
		const res = await engine.events.compareAndSetRecord(
			SUBMISSIONS_NAMESPACE,
			submissionId,
			existing.version,
			next as unknown as JsonValue,
		);
		if (res.ok) return "claimed";
	}
	const latest = (await readSubmissionRecord(engine, submissionId))?.record;
	if (!latest) return "claimed";
	if (latest.state === "unanswered") return "aborted";
	if (latest.state === "placed" && latest.runId === patch.runId && latest.inboxId === patch.inboxId) return "claimed";
	if (latest.state === "placed" || latest.state === "done") return "already_placed";
	throw new PreconditionFailedError(`Failed to claim submission "${submissionId}" after concurrent contention`);
}

export function isTerminalSubmissionState(state: SubmissionState): state is "done" | "unanswered" {
	return state === "done" || state === "unanswered";
}

export interface PlacedSubmissionInfo {
	readonly submissionId: string;
	readonly inboxId: InboxId;
	readonly isWrite: boolean;
	readonly eventOffset?: number;
}

export async function buildPlacementEffects(
	_engine: EvuEngine,
	streamId: StreamId,
	items: readonly InboxRecord[],
	_runId: RunId,
	now: number,
	expectedHeadSeq?: number,
): Promise<{
	readonly effects: CommitEffect[];
	readonly placedIds: readonly string[];
	readonly placedItems: readonly PlacedSubmissionInfo[];
	readonly hasUserContent: boolean;
	readonly hasModelContent: boolean;
}> {
	const effects: CommitEffect[] = [];
	const placedIds: string[] = [];
	const placedItems: PlacedSubmissionInfo[] = [];
	const eventsToAppend: EventDraft[] = [];
	let hasUserContent = false;
	let hasModelContent = false;

	for (const item of items) {
		const payload = item.payload as unknown as SubmissionInboxPayload;
		const submissionId = payload?.submissionId;
		let eventOffset: number | undefined;
		if (item.kind === "input" || item.kind === "write") {
			const content = payload?.content ?? "";
			const displayOnly = item.kind === "write" || payload?.displayOnly === true;
			if (!displayOnly) {
				hasUserContent = true;
				hasModelContent = true;
			}
			eventOffset = eventsToAppend.length;
			eventsToAppend.push(
				payload?.entry ??
					createUserEvent(content, now, {
						submissionId,
						displayOnly,
						...(payload?.data !== undefined ? { data: payload.data } : {}),
						meta: payload?.metadata,
					}),
			);
		} else {
			hasModelContent = true;
		}
		if (submissionId) {
			const isWrite = item.kind === "write" || payload?.displayOnly === true;
			placedIds.push(submissionId);
			placedItems.push({
				submissionId,
				inboxId: item.id,
				isWrite,
				...(eventOffset !== undefined ? { eventOffset } : {}),
			});
		}
		if (item.policy.notify) {
			effects.push({
				kind: "signal",
				runId: item.policy.notify.runId,
				name: item.policy.notify.name,
				requestId: asRequestId(`notify:${item.id}`),
				payload: {
					streamId,
					inboxId: item.id,
					submissionId: submissionId ?? null,
					placedAt: now,
				},
			});
		}
	}

	if (eventsToAppend.length > 0) {
		effects.unshift({
			kind: "append",
			streamId,
			events: eventsToAppend,
			...(expectedHeadSeq !== undefined ? { expectedHeadSeq } : {}),
		});
	}
	if (items.length > 0) {
		effects.push({
			kind: "inbox.deliver",
			ids: items.map((item) => item.id),
		});
	}
	return { effects, placedIds, placedItems, hasUserContent, hasModelContent };
}

function buildInboxSubmissionDraft(
	streamId: StreamId,
	requestId: RequestId,
	submissionId: string,
	kind: "input" | "write" | "continue",
	content: UserMessage["content"] | undefined,
	options: EvuSubmissionOptions,
	startSeq: number | undefined,
	telemetryCarrier?: TelemetryCarrier,
	record?: { readonly namespace: string; readonly key: string; readonly value: JsonValue },
) {
	const payload: SubmissionInboxPayload = {
		submissionId,
		...(content !== undefined ? { content } : {}),
		...(options.entry !== undefined ? { entry: options.entry } : {}),
		...(options.data !== undefined ? { data: options.data } : {}),
		...(options.expectedHeadSeq !== undefined ? { expectedHeadSeq: options.expectedHeadSeq } : {}),
		...(options.metadata ? { metadata: options.metadata } : {}),
	};
	return {
		streamId,
		requestId,
		kind,
		whenBusy: options.whenBusy ?? (kind === "continue" ? "reject" : "followUp"),
		whenIdle: options.whenIdle ?? "start",
		onAbort: options.onAbort ?? (kind === "write" ? "keep" : "withdraw"),
		afterFailedRun: options.afterFailedRun ?? "keep",
		notify: options.notify,
		payload: payload as unknown as JsonValue,
		startHandler:
			options.whenIdle === "reject"
				? undefined
				: {
						handler: AGENT_TURN_HANDLER,
						input: {
							streamId,
							fromInbox: true,
							...(telemetryCarrier ? { telemetryCarrier } : {}),
						},
						pinned: { streamId },
						...(startSeq !== undefined ? { startSeq } : {}),
					},
		...(record !== undefined ? { record } : {}),
	};
}

export async function submitToStream(
	engine: EvuEngine,
	streamId: StreamId,
	content: UserMessage["content"] | undefined,
	options: EvuSubmissionOptions,
	now: () => number,
	onWriteAppended?: (streamId: StreamId, seq: number) => void,
	telemetryCarrier?: TelemetryCarrier,
): Promise<SubmissionHandle> {
	const kind = options.kind ?? "input";
	const requestId = asRequestId(options.requestId ?? `req:${globalThis.crypto.randomUUID()}`);
	const stream = await engine.events.getStream(streamId);
	if (!stream) {
		throw new Error(`Conversation "${streamId}" does not exist`);
	}
	const submissionId = options.requestId
		? `sub:${JSON.stringify([streamId, requestId])}`
		: `sub:${globalThis.crypto.randomUUID()}`;
	const payloadDigest = submissionDigest(kind, content, options.metadata, options.entry, options.data);

	const resolveDuplicateRecord = async (): Promise<SubmissionHandle | undefined> => {
		for (let poll = 0; poll < 40; poll++) {
			const existing = await readSubmissionRecord(engine, submissionId);
			if (!existing) return undefined;
			const rec = existing.record;
			if (rec.kind !== kind || (rec.payloadDigest !== undefined && rec.payloadDigest !== payloadDigest)) {
				throw new SubmissionRejectedError("request_id_conflict");
			}
			if (rec.inboxId !== undefined || rec.state !== "queued") {
				return createSubmissionHandle(engine, submissionId, requestId, streamId, rec.runId, true, now);
			}
			await sleepAbortable(5);
		}
		const finalExisting = await readSubmissionRecord(engine, submissionId);
		if (finalExisting && (finalExisting.record.inboxId !== undefined || finalExisting.record.state !== "queued")) {
			return createSubmissionHandle(engine, submissionId, requestId, streamId, finalExisting.record.runId, true, now);
		}
		return undefined;
	};

	if (options.requestId) {
		const dup = await resolveDuplicateRecord();
		if (dup) return dup;
	}

	const currentHeadSeq = Math.max(0, stream.nextSeq - 1);
	if (options.expectedHeadSeq !== undefined && options.expectedHeadSeq !== currentHeadSeq) {
		throw new SubmissionRejectedError(
			"stale_head",
			`Expected head sequence ${options.expectedHeadSeq}, actual ${currentHeadSeq}`,
		);
	}

	if (kind === "continue") {
		const view = await readModelContext(engine.events, streamId);
		const last = view.messages.findLast((m) => m.role !== "system");
		const hasPendingInput = (await engine.execution.listInbox("stream", streamId, "pending")).some(
			(item) => item.kind === "input",
		);
		if (!hasPendingInput && (!last || (last.role === "assistant" && last.stopReason !== "toolUse"))) {
			throw new SubmissionRejectedError("nothing_to_answer", "Conversation has no unanswered input to continue.");
		}
	}

	validateCustomEntry(options.entry);

	const createdAt = now();
	const initialRecord: SubmissionRecord = {
		id: submissionId,
		streamId,
		requestId,
		kind,
		state: "queued",
		payloadDigest,
		onAbort: options.onAbort ?? (kind === "write" ? "keep" : "withdraw"),
		afterFailedRun: options.afterFailedRun ?? "keep",
		...(options.notify ? { notify: options.notify } : {}),
		createdAt,
		updatedAt: createdAt,
	};

	let createdVersion: number | undefined;
	for (let attempt = 0; attempt < 8; attempt++) {
		const claimed = await engine.events.compareAndSetRecord(
			SUBMISSIONS_NAMESPACE,
			submissionId,
			null,
			initialRecord as unknown as JsonValue,
		);
		if (claimed.ok) {
			createdVersion = claimed.version;
			break;
		}
		const dup = await resolveDuplicateRecord();
		if (dup) return dup;
		const stale = await readSubmissionRecord(engine, submissionId);
		if (stale?.record.state === "queued" && stale.record.inboxId === undefined) {
			const takeover = await engine.events.compareAndSetRecord(
				SUBMISSIONS_NAMESPACE,
				submissionId,
				stale.version,
				initialRecord as unknown as JsonValue,
			);
			if (takeover.ok) {
				createdVersion = takeover.version;
				break;
			}
		}
	}
	if (createdVersion === undefined) {
		throw new Error(`Failed to claim submission request "${requestId}" after concurrent contention`);
	}

	const deleteCreatedRecord = async () => {
		await engine.events.compareAndSetRecord(SUBMISSIONS_NAMESPACE, submissionId, createdVersion, null);
	};

	if (kind === "write") {
		const modelAffecting = isModelAffectingEntry(options.entry);
		const needsActiveCheck = modelAffecting || options.whenBusy === "reject" || options.whenIdle === "reject";
		const hasActive = needsActiveCheck
			? (await engine.execution.inspect()).some(
					(r) => r.streamId === streamId && r.state !== "terminal" && !r.isBackground,
				)
			: false;
		if (hasActive && options.whenBusy === "reject") {
			await deleteCreatedRecord();
			throw new SubmissionRejectedError("busy", `Conversation "${streamId}" is busy.`);
		}
		if (!hasActive && options.whenIdle === "reject") {
			await deleteCreatedRecord();
			throw new SubmissionRejectedError("idle", `Conversation "${streamId}" is idle.`);
		}
		if (!hasActive || !modelAffecting) {
			const writeDraft: EventDraft =
				options.entry ??
				createUserEvent(content ?? "", createdAt, {
					submissionId,
					displayOnly: true,
					...(options.data !== undefined ? { data: options.data } : {}),
					meta: options.metadata,
				});
			let appended: { readonly firstSeq: number; readonly lastSeq: number };
			try {
				appended = await engine.events.append(streamId, [writeDraft], {
					...(options.expectedHeadSeq !== undefined ? { expectedHeadSeq: options.expectedHeadSeq } : {}),
					idempotency: {
						runId: asRunId(`write:${submissionId}`),
						stepKey: asStepKey("write"),
						effectIdx: 0,
					},
				});
			} catch (error) {
				await deleteCreatedRecord();
				if (error instanceof ExpectedHeadMismatchError) {
					throw new SubmissionRejectedError("stale_head", error.message);
				}
				throw error;
			}
			onWriteAppended?.(streamId, appended.lastSeq);
			await updateSubmissionState(engine, submissionId, {
				state: "done",
				placedSeq: appended.lastSeq,
				updatedAt: createdAt,
			});
			if (options.notify) {
				await engine.execution.signal(
					options.notify.runId,
					options.notify.name,
					asRequestId(`notify:${submissionId}`),
					{
						streamId,
						submissionId,
						placedSeq: appended.lastSeq,
					},
				);
			}
			return createSubmissionHandle(engine, submissionId, requestId, streamId, undefined, false, now);
		}
	}

	let admit;
	try {
		admit = await engine.execution.submit(
			buildInboxSubmissionDraft(
				streamId,
				requestId,
				submissionId,
				kind,
				content,
				options,
				currentHeadSeq,
				telemetryCarrier,
			),
		);
	} catch (error) {
		await deleteCreatedRecord();
		throw error;
	}

	if (admit.status === "rejected") {
		await deleteCreatedRecord();
		throw new SubmissionRejectedError(admit.reason);
	}

	let canonicalId = submissionId;
	if (admit.deduplicated) {
		const inboxItems = await engine.execution.listInbox("stream", streamId);
		const matched = inboxItems.find((item) => item.id === admit.inboxId);
		const existingSubId = (matched?.payload as unknown as SubmissionInboxPayload | undefined)?.submissionId;
		if (existingSubId && existingSubId !== submissionId) {
			await deleteCreatedRecord();
			canonicalId = existingSubId;
		}
	}

	await updateSubmissionState(engine, canonicalId, {
		inboxId: admit.inboxId,
		...(admit.runId ? { runId: admit.runId } : {}),
		updatedAt: now(),
	});

	return createSubmissionHandle(engine, canonicalId, requestId, streamId, admit.runId, admit.deduplicated, now);
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
	if (signal?.aborted) {
		return Promise.reject(signal.reason ?? new Error("Aborted"));
	}
	return new Promise<void>((resolve, reject) => {
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error("Aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		(timer as { unref?: () => void }).unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export async function getSubmissionHandle(
	engine: EvuEngine,
	submissionId: string,
	now: () => number,
	readOnly = false,
): Promise<SubmissionHandle | undefined> {
	const found = await readSubmissionRecord(engine, submissionId);
	if (!found) return undefined;
	const rec = found.record;
	return createSubmissionHandle(engine, rec.id, rec.requestId, rec.streamId, rec.runId, false, now, readOnly);
}

export async function abortSubmissionById(
	engine: EvuEngine,
	submissionId: string,
	now: () => number,
): Promise<"aborted" | "already_placed" | "settled"> {
	const handle = await getSubmissionHandle(engine, submissionId, now);
	if (!handle) return "settled";
	return handle.abort();
}

export async function admitSubmissionInTransaction<Tx>(
	engine: EvuEngine,
	tx: Tx,
	streamId: StreamId,
	content: UserMessage["content"] | undefined,
	options: EvuSubmissionOptions,
	telemetryCarrier: TelemetryCarrier | undefined,
	now: () => number,
): Promise<{ readonly admit: AdmitResult; readonly submissionId: string; readonly requestId: RequestId }> {
	if (!hasTransactionalAdmit<Tx>(engine)) {
		throw new Error("Engine does not support transactional submission admit.");
	}
	validateCustomEntry(options.entry);
	const kind = options.kind ?? "input";
	const requestId = asRequestId(options.requestId ?? `req:${globalThis.crypto.randomUUID()}`);
	const submissionId = options.requestId
		? `sub:${JSON.stringify([streamId, requestId])}`
		: `sub:${globalThis.crypto.randomUUID()}`;
	const createdAt = now();
	const initialRecord: SubmissionRecord = {
		id: submissionId,
		streamId,
		requestId,
		kind,
		state: "queued",
		onAbort: options.onAbort ?? (kind === "write" ? "keep" : "withdraw"),
		afterFailedRun: options.afterFailedRun ?? "keep",
		...(options.notify ? { notify: options.notify } : {}),
		payloadDigest: submissionDigest(kind, content, options.metadata, options.entry, options.data),
		createdAt,
		updatedAt: createdAt,
	};
	const admit = await engine.admitInTransaction(
		tx,
		buildInboxSubmissionDraft(
			streamId,
			requestId,
			submissionId,
			kind,
			content,
			options,
			options.expectedHeadSeq,
			telemetryCarrier,
			{
				namespace: SUBMISSIONS_NAMESPACE,
				key: submissionId,
				value: initialRecord as unknown as JsonValue,
			},
		),
	);
	return { admit, submissionId, requestId };
}

function createSubmissionHandle(
	engine: EvuEngine,
	id: string,
	requestId: RequestId,
	streamId: StreamId,
	initialRunId: RunId | undefined,
	deduplicated: boolean,
	now: () => number,
	readOnly = false,
): SubmissionHandle {
	return {
		id,
		requestId,
		streamId,
		runId: initialRunId,
		deduplicated,
		async status(): Promise<SubmissionRecord | undefined> {
			return (await readSubmissionRecord(engine, id))?.record;
		},
		async wait(signal?: AbortSignal): Promise<SubmissionRecord> {
			let observedRunId = initialRunId;
			for (;;) {
				if (signal?.aborted) {
					throw signal.reason ?? new Error("Aborted");
				}
				const snap = await readSubmissionRecord(engine, id);
				if (!snap) {
					throw new Error(`Submission "${id}" not found`);
				}
				const current = snap.record;
				if (isTerminalSubmissionState(current.state)) {
					return current;
				}
				const targetRunId = current.runId ?? observedRunId;
				const run = targetRunId ? await engine.execution.getRun(targetRunId) : undefined;
				if (run && run.state !== "terminal") {
					await engine.execution.waitForRun(targetRunId!, signal);
					const after = (await readSubmissionRecord(engine, id))?.record;
					if (after && isTerminalSubmissionState(after.state)) return after;
				} else {
					const allRuns = await engine.execution.inspect();
					const activeOnStream = allRuns.find(
						(r) => r.streamId === streamId && r.state !== "terminal" && !r.isBackground,
					);
					if (activeOnStream) {
						observedRunId = activeOnStream.runId;
						await engine.execution.waitForRun(activeOnStream.runId, signal);
						continue;
					}
					if (!readOnly) {
						let latestEndedRun = run;
						if (!latestEndedRun) {
							for (const r of allRuns) {
								if (
									r.streamId === streamId &&
									r.state === "terminal" &&
									!r.isBackground &&
									r.updatedAt >= current.createdAt &&
									(!latestEndedRun || r.updatedAt > latestEndedRun.updatedAt)
								) {
									latestEndedRun = r;
								}
							}
						}
						const allInbox = await engine.execution.listInbox("stream", streamId);
						const matchedItem =
							current.inboxId !== undefined
								? allInbox.find((item) => item.id === current.inboxId)
								: allInbox.find((item) => item.requestId === current.requestId);
						const matchedPending = matchedItem?.state === "pending" ? matchedItem : undefined;
						if (
							matchedItem === undefined &&
							current.inboxId === undefined &&
							current.state === "queued" &&
							latestEndedRun?.state !== "terminal"
						) {
							await sleepAbortable(10, signal);
							continue;
						}
						if (matchedPending) {
							const canAutoWake =
								latestEndedRun === undefined ||
								latestEndedRun.outcome?.status === "completed" ||
								(latestEndedRun.outcome?.status === "failed" && current.afterFailedRun === "continue") ||
								(latestEndedRun.outcome?.status === "cancelled" && current.onAbort === "keep");
							if (canAutoWake) {
								const recheckActive = (await engine.execution.inspect()).find(
									(r) => r.streamId === streamId && r.state !== "terminal" && !r.isBackground,
								);
								if (!recheckActive) {
									try {
										const st = await engine.events.getStream(streamId);
										await engine.execution.startRun({
											streamId,
											runId: asRunId(`run:${streamId}:wake:${matchedPending.id}`),
											requestId: asRequestId(`wake:${matchedPending.id}`),
											handler: AGENT_TURN_HANDLER,
											input: { streamId, fromInbox: true },
											pinned: { streamId },
											startSeq: Math.max(0, (st?.nextSeq ?? 1) - 1),
										});
									} catch {}
								}
							}
						} else {
							const recheckActive = (await engine.execution.inspect()).find(
								(r) => r.streamId === streamId && r.state !== "terminal" && !r.isBackground,
							);
							if (!recheckActive) {
								const preservedAnswerSeq =
									current.state === "placed"
										? await readActiveYieldAnswerSeq(engine.events, streamId, current.runId)
										: undefined;
								const nextRecord: SubmissionRecord =
									preservedAnswerSeq !== undefined
										? {
												...current,
												state: "done",
												answerSeq: preservedAnswerSeq,
												updatedAt: now(),
											}
										: {
												...current,
												state: "unanswered",
												reason: run?.state === "terminal" ? "run_ended" : "withdrawn",
												updatedAt: now(),
											};
								const cas = await engine.events.compareAndSetRecord(
									SUBMISSIONS_NAMESPACE,
									id,
									snap.version,
									nextRecord as unknown as JsonValue,
								);
								if (cas.ok) return nextRecord;
							}
						}
					}
				}
				await sleepAbortable(10, signal);
			}
		},
		async abort(): Promise<"aborted" | "already_placed" | "settled"> {
			if (readOnly) {
				throw new EvuReadOnlyError("submission.abort");
			}
			for (let attempt = 0; attempt < 8; attempt++) {
				const current = await readSubmissionRecord(engine, id);
				if (!current) return "settled";
				if (isTerminalSubmissionState(current.record.state)) return "settled";
				if (current.record.state === "placed") return "already_placed";

				const next: SubmissionRecord = {
					...current.record,
					state: "unanswered",
					reason: "aborted",
					updatedAt: now(),
				};
				const res = await engine.events.compareAndSetRecord(
					SUBMISSIONS_NAMESPACE,
					id,
					current.version,
					next as unknown as JsonValue,
				);
				if (res.ok) {
					let inboxIdToWithdraw = current.record.inboxId;
					if (inboxIdToWithdraw === undefined) {
						try {
							const pending = await engine.execution.listInbox("stream", streamId, "pending");
							inboxIdToWithdraw = pending.find((item) => item.requestId === current.record.requestId)?.id;
						} catch {}
					}
					if (inboxIdToWithdraw !== undefined) {
						try {
							await engine.execution.withdrawInbox?.([inboxIdToWithdraw], "aborted");
						} catch {}
					}
					return "aborted";
				}
			}
			const latest = (await readSubmissionRecord(engine, id))?.record;
			if (latest?.state === "queued") {
				throw new Error(`Failed to abort submission "${id}" after concurrent contention; retry abort().`);
			}
			return latest?.state === "placed" ? "already_placed" : "settled";
		},
	};
}
