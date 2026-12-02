import type { AssistantMessage, DeferredHandle, Usage } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import type { EventStore, StreamId } from "@evu/engine";
import type { AgentConfig, AllUsageTotals, LiveProgress, UsageBreakdownEntry, UsageTotals } from "../types.ts";

export const AGENT_SNAPSHOT_KIND = "ark.agent";
export const USAGE_SNAPSHOT_KIND = "ark.usage";
export const COMPACTION_USAGE_SNAPSHOT_KIND = "ark.compaction_usage";
export const LIVE_PARTIAL_SNAPSHOT_KIND = "ark.live_partial";
export const YIELD_STATE_SNAPSHOT_KIND = "ark.yield_state";
export const DEFERRED_REQUEST_SNAPSHOT_KIND = "ark.deferred_request";
export const PROVIDER_SESSION_SNAPSHOT_KIND = "ark.provider_session";
export const CODEMODE_STORE_SNAPSHOT_KIND = "ark.codemode.store";

function addBreakdownEntry(base: UsageBreakdownEntry, delta: Usage | undefined): UsageBreakdownEntry {
	if (!delta) return { ...base, requests: base.requests + 1 };
	const cacheWrite1h = finiteOrZero(base.cacheWrite1h) + finiteOrZero(delta.cacheWrite1h);
	const reasoning = finiteOrZero(base.reasoning) + finiteOrZero(delta.reasoning);
	const imageOutput = finiteOrZero(base.imageOutput) + finiteOrZero(delta.imageOutput);
	return {
		input: base.input + finiteOrZero(delta.input),
		output: base.output + finiteOrZero(delta.output),
		cacheRead: base.cacheRead + finiteOrZero(delta.cacheRead),
		cacheWrite: base.cacheWrite + finiteOrZero(delta.cacheWrite),
		...(cacheWrite1h > 0 ? { cacheWrite1h } : {}),
		...(reasoning > 0 ? { reasoning } : {}),
		...(imageOutput > 0 ? { imageOutput } : {}),
		totalTokens: base.totalTokens + finiteOrZero(delta.totalTokens),
		cost: {
			input: base.cost.input + finiteOrZero(delta.cost?.input),
			output: base.cost.output + finiteOrZero(delta.cost?.output),
			cacheRead: base.cost.cacheRead + finiteOrZero(delta.cost?.cacheRead),
			cacheWrite: base.cost.cacheWrite + finiteOrZero(delta.cost?.cacheWrite),
			total: base.cost.total + finiteOrZero(delta.cost?.total),
		},
		requests: base.requests + 1,
	};
}

function sumBreakdownEntries(a: UsageBreakdownEntry, b: UsageBreakdownEntry): UsageBreakdownEntry {
	const cacheWrite1h = finiteOrZero(a.cacheWrite1h) + finiteOrZero(b.cacheWrite1h);
	const reasoning = finiteOrZero(a.reasoning) + finiteOrZero(b.reasoning);
	const imageOutput = finiteOrZero(a.imageOutput) + finiteOrZero(b.imageOutput);
	return {
		input: a.input + b.input,
		output: a.output + b.output,
		cacheRead: a.cacheRead + b.cacheRead,
		cacheWrite: a.cacheWrite + b.cacheWrite,
		...(cacheWrite1h > 0 ? { cacheWrite1h } : {}),
		...(reasoning > 0 ? { reasoning } : {}),
		...(imageOutput > 0 ? { imageOutput } : {}),
		totalTokens: a.totalTokens + b.totalTokens,
		cost: {
			input: a.cost.input + b.cost.input,
			output: a.cost.output + b.cost.output,
			cacheRead: a.cost.cacheRead + b.cost.cacheRead,
			cacheWrite: a.cost.cacheWrite + b.cost.cacheWrite,
			total: a.cost.total + b.cost.total,
		},
		requests: a.requests + b.requests,
	};
}

export function setOwnProperty<T>(target: Record<string, T>, key: string, value: T): void {
	Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

function mergeBreakdownMaps(
	a: Readonly<Record<string, UsageBreakdownEntry>> | undefined,
	b: Readonly<Record<string, UsageBreakdownEntry>> | undefined,
): Readonly<Record<string, UsageBreakdownEntry>> | undefined {
	if (!a && !b) return undefined;
	const out: Record<string, UsageBreakdownEntry> = {};
	if (a) {
		for (const [k, v] of Object.entries(a)) setOwnProperty(out, k, v);
	}
	if (b) {
		for (const [k, v] of Object.entries(b)) {
			setOwnProperty(out, k, Object.hasOwn(out, k) ? sumBreakdownEntries(out[k]!, v) : v);
		}
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function updateBreakdownMap(
	base: Readonly<Record<string, UsageBreakdownEntry>> | undefined,
	key: string,
	delta: Usage | undefined,
): Readonly<Record<string, UsageBreakdownEntry>> {
	const next: Record<string, UsageBreakdownEntry> = {};
	if (base) {
		for (const [k, v] of Object.entries(base)) setOwnProperty(next, k, v);
	}
	const prev = base && Object.hasOwn(base, key) ? base[key]! : emptyUsageTotals();
	setOwnProperty(next, key, addBreakdownEntry(prev, delta));
	return next;
}

export function emptyUsageTotals(): UsageTotals {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		requests: 0,
	};
}

export function mergeRawUsage(base: Usage | undefined, delta: Usage | undefined): Usage | undefined {
	if (!delta) return base;
	if (!base) return delta;
	const cacheWrite1h = finiteOrZero(base.cacheWrite1h) + finiteOrZero(delta.cacheWrite1h);
	const reasoning = finiteOrZero(base.reasoning) + finiteOrZero(delta.reasoning);
	const imageOutput = finiteOrZero(base.imageOutput) + finiteOrZero(delta.imageOutput);
	return {
		input: finiteOrZero(base.input) + finiteOrZero(delta.input),
		output: finiteOrZero(base.output) + finiteOrZero(delta.output),
		cacheRead: finiteOrZero(base.cacheRead) + finiteOrZero(delta.cacheRead),
		cacheWrite: finiteOrZero(base.cacheWrite) + finiteOrZero(delta.cacheWrite),
		...(cacheWrite1h > 0 ? { cacheWrite1h } : {}),
		...(reasoning > 0 ? { reasoning } : {}),
		...(imageOutput > 0 ? { imageOutput } : {}),
		totalTokens: finiteOrZero(base.totalTokens) + finiteOrZero(delta.totalTokens),
		cost: {
			input: finiteOrZero(base.cost?.input) + finiteOrZero(delta.cost?.input),
			output: finiteOrZero(base.cost?.output) + finiteOrZero(delta.cost?.output),
			cacheRead: finiteOrZero(base.cost?.cacheRead) + finiteOrZero(delta.cost?.cacheRead),
			cacheWrite: finiteOrZero(base.cost?.cacheWrite) + finiteOrZero(delta.cost?.cacheWrite),
			total: finiteOrZero(base.cost?.total) + finiteOrZero(delta.cost?.total),
		},
	};
}

export function addUsageTotals(
	base: UsageTotals,
	delta: Usage | undefined,
	attribution?: { readonly modelKey?: string; readonly toolName?: string },
): UsageTotals {
	const totals = addBreakdownEntry(base, delta);
	const byModel = attribution?.modelKey ? updateBreakdownMap(base.byModel, attribution.modelKey, delta) : base.byModel;
	const byTool = attribution?.toolName ? updateBreakdownMap(base.byTool, attribution.toolName, delta) : base.byTool;
	return {
		...totals,
		...(byModel ? { byModel } : {}),
		...(byTool ? { byTool } : {}),
	};
}

export async function readAgentConfigSnapshot(
	events: EventStore,
	streamId: StreamId,
	upToSeq?: number,
): Promise<Record<string, unknown>> {
	const snap = await events.getSnapshot<JsonValue>(streamId, AGENT_SNAPSHOT_KIND, upToSeq);
	if (!snap || snap.value === null || typeof snap.value !== "object" || Array.isArray(snap.value)) {
		return {};
	}
	return { ...(snap.value as Record<string, unknown>) };
}

function stripNonJsonValue(value: unknown): JsonValue | undefined {
	if (value === null || typeof value === "boolean" || typeof value === "string") return value;
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (Array.isArray(value)) {
		const out: JsonValue[] = [];
		for (const item of value) {
			const clean = stripNonJsonValue(item);
			if (clean !== undefined) out.push(clean);
		}
		return out;
	}
	if (typeof value === "object") {
		const proto = Object.getPrototypeOf(value);
		if (proto !== Object.prototype && proto !== null) return undefined;
		const out: Record<string, JsonValue> = {};
		for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
			const clean = stripNonJsonValue(v);
			if (clean !== undefined) setOwnProperty(out, k, clean);
		}
		return out;
	}
	return undefined;
}

export function sanitizeStreamOptionsForStorage(options: Record<string, unknown>): Record<string, JsonValue> {
	const out: Record<string, JsonValue> = {};
	for (const [k, v] of Object.entries(options)) {
		const clean = stripNonJsonValue(v);
		if (clean !== undefined) setOwnProperty(out, k, clean);
	}
	return out;
}

const NULLABLE_CONFIG_KEYS: ReadonlySet<string> = new Set(["maxStepsPerTurn", "maxDeferredPolls"]);

export function mergeAgentConfig(defaults: AgentConfig, rawSnap: Record<string, unknown>): AgentConfig {
	const merged: Record<string, unknown> = { ...defaults };
	for (const [k, v] of Object.entries(rawSnap)) {
		if (v === null && !NULLABLE_CONFIG_KEYS.has(k)) {
			delete merged[k];
		} else if (
			k === "streamOptions" &&
			defaults.streamOptions !== undefined &&
			typeof v === "object" &&
			!Array.isArray(v)
		) {
			setOwnProperty(merged, k, { ...defaults.streamOptions, ...(v as Record<string, unknown>) });
		} else {
			setOwnProperty(merged, k, v);
		}
	}
	return merged as AgentConfig;
}

export async function readAgentConfig(
	events: EventStore,
	streamId: StreamId,
	defaults: AgentConfig = {},
	upToSeq?: number,
): Promise<AgentConfig> {
	const rawSnap = await readAgentConfigSnapshot(events, streamId, upToSeq);
	return mergeAgentConfig(defaults, rawSnap);
}

function finiteOrZero(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function normalizeNonNegativeMs(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isFinite(value) ? Math.max(0, Math.floor(value)) : fallback;
}

export function prepareAgentConfigSnapshot(config: AgentConfig | Record<string, unknown>): Record<string, unknown> {
	const rawConfig = config as Record<string, unknown>;
	return rawConfig.streamOptions !== null &&
		typeof rawConfig.streamOptions === "object" &&
		!Array.isArray(rawConfig.streamOptions)
		? {
				...rawConfig,
				streamOptions: sanitizeStreamOptionsForStorage(rawConfig.streamOptions as Record<string, unknown>),
			}
		: rawConfig;
}

export async function writeAgentConfig(
	events: EventStore,
	streamId: StreamId,
	config: AgentConfig | Record<string, unknown>,
	seq?: number,
): Promise<Record<string, unknown>> {
	const stream = await events.getStream(streamId);
	if (!stream) {
		throw new Error(`Conversation "${streamId}" does not exist`);
	}
	const targetSeq = seq ?? Math.max(0, stream.nextSeq - 1);
	const payload = prepareAgentConfigSnapshot(config);
	await events.putSnapshot(streamId, AGENT_SNAPSHOT_KIND, targetSeq, payload as unknown as JsonValue);
	return payload;
}

function parseBreakdownEntry(value: unknown): UsageBreakdownEntry {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return emptyUsageTotals();
	}
	const raw = value as Record<string, unknown>;
	const rawCost =
		raw.cost !== null && typeof raw.cost === "object" && !Array.isArray(raw.cost)
			? (raw.cost as Record<string, unknown>)
			: {};
	const cacheWrite1h = finiteOrZero(raw.cacheWrite1h);
	const reasoning = finiteOrZero(raw.reasoning);
	const imageOutput = finiteOrZero(raw.imageOutput);
	return {
		input: finiteOrZero(raw.input),
		output: finiteOrZero(raw.output),
		cacheRead: finiteOrZero(raw.cacheRead),
		cacheWrite: finiteOrZero(raw.cacheWrite),
		...(cacheWrite1h > 0 ? { cacheWrite1h } : {}),
		...(reasoning > 0 ? { reasoning } : {}),
		...(imageOutput > 0 ? { imageOutput } : {}),
		totalTokens: finiteOrZero(raw.totalTokens),
		cost: {
			input: finiteOrZero(rawCost.input),
			output: finiteOrZero(rawCost.output),
			cacheRead: finiteOrZero(rawCost.cacheRead),
			cacheWrite: finiteOrZero(rawCost.cacheWrite),
			total: finiteOrZero(rawCost.total),
		},
		requests: finiteOrZero(raw.requests),
	};
}

function parseBreakdownMap(value: unknown): Readonly<Record<string, UsageBreakdownEntry>> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entries = Object.entries(value as Record<string, unknown>);
	if (entries.length === 0) return undefined;
	const out: Record<string, UsageBreakdownEntry> = {};
	for (const [k, v] of entries) {
		setOwnProperty(out, k, parseBreakdownEntry(v));
	}
	return out;
}

function parseUsageSnapshot(value: JsonValue | undefined): UsageTotals {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		return emptyUsageTotals();
	}
	const raw = value as Record<string, unknown>;
	const base = parseBreakdownEntry(raw);
	const byModel = parseBreakdownMap(raw.byModel);
	const byTool = parseBreakdownMap(raw.byTool);
	return {
		...base,
		...(byModel ? { byModel } : {}),
		...(byTool ? { byTool } : {}),
	};
}

export function sumUsageTotals(a: UsageTotals, b: UsageTotals): UsageTotals {
	const totals = sumBreakdownEntries(a, b);
	const byModel = mergeBreakdownMaps(a.byModel, b.byModel);
	const byTool = mergeBreakdownMaps(a.byTool, b.byTool);
	return {
		...totals,
		...(byModel ? { byModel } : {}),
		...(byTool ? { byTool } : {}),
	};
}

export async function readForegroundUsageTotals(
	events: EventStore,
	streamId: StreamId,
	upToSeq?: number,
): Promise<UsageTotals> {
	const snap = await events.getSnapshot<JsonValue>(streamId, USAGE_SNAPSHOT_KIND, upToSeq);
	return parseUsageSnapshot(snap?.value);
}

export async function readCompactionUsageTotals(
	events: EventStore,
	streamId: StreamId,
	upToSeq?: number,
): Promise<UsageTotals> {
	const snap = await events.getSnapshot<JsonValue>(streamId, COMPACTION_USAGE_SNAPSHOT_KIND, upToSeq);
	return parseUsageSnapshot(snap?.value);
}

export async function readUsageTotals(events: EventStore, streamId: StreamId, upToSeq?: number): Promise<UsageTotals> {
	const [fg, compact] = await Promise.all([
		readForegroundUsageTotals(events, streamId, upToSeq),
		readCompactionUsageTotals(events, streamId, upToSeq),
	]);
	return sumUsageTotals(fg, compact);
}

export async function readAllUsageTotals(
	events: EventStore,
	options?: { readonly prefix?: string },
): Promise<AllUsageTotals> {
	if (!events.listStreams) {
		return { total: emptyUsageTotals(), byConversation: {} };
	}
	const streams = await events.listStreams(options);
	let total = emptyUsageTotals();
	const byConversation: Record<string, UsageTotals> = {};
	for (const stream of streams) {
		const usage = await readUsageTotals(events, stream.streamId);
		setOwnProperty(byConversation, stream.streamId, usage);
		total = sumUsageTotals(total, usage);
	}
	return { total, byConversation };
}

export async function readLiveProgress(
	events: EventStore,
	streamId: StreamId,
	upToSeq?: number,
): Promise<LiveProgress | undefined> {
	const snap = await events.getSnapshot<JsonValue>(streamId, LIVE_PARTIAL_SNAPSHOT_KIND, upToSeq);
	if (!snap || snap.value === null || typeof snap.value !== "object" || Array.isArray(snap.value)) {
		return undefined;
	}
	const value = snap.value as Record<string, unknown>;
	if (typeof value.active !== "boolean") return undefined;
	return value as unknown as LiveProgress;
}

export async function readActiveYieldAnswerSeq(
	events: EventStore,
	streamId: StreamId,
	runId: string | undefined,
): Promise<number | undefined> {
	const snap = await events.getSnapshot<{
		readonly active?: boolean;
		readonly runId?: string;
		readonly answerSeq?: number;
	}>(streamId, YIELD_STATE_SNAPSHOT_KIND);
	const val = snap?.value;
	return val?.active === true && val.runId === runId ? val.answerSeq : undefined;
}

export interface ActiveDeferredRequest {
	readonly runId: string;
	readonly provider: string;
	readonly modelId: string;
	readonly handle: DeferredHandle;
}

export async function readActiveDeferredRequest(
	events: EventStore,
	streamId: StreamId,
): Promise<ActiveDeferredRequest | undefined> {
	const snap = await events.getSnapshot<JsonValue>(streamId, DEFERRED_REQUEST_SNAPSHOT_KIND);
	const val = snap?.value as
		| {
				readonly active?: boolean;
				readonly runId?: string;
				readonly provider?: string;
				readonly modelId?: string;
				readonly handle?: DeferredHandle;
		  }
		| undefined;
	return val?.active === true
		? { runId: val.runId!, provider: val.provider!, modelId: val.modelId!, handle: val.handle! }
		: undefined;
}

export async function readLivePartial(
	events: EventStore,
	streamId: StreamId,
	upToSeq?: number,
): Promise<AssistantMessage | undefined> {
	const progress = await readLiveProgress(events, streamId, upToSeq);
	if (
		progress?.active === true &&
		progress.message !== null &&
		typeof progress.message === "object" &&
		!Array.isArray(progress.message) &&
		(progress.message as { readonly role?: unknown }).role === "assistant"
	) {
		return progress.message;
	}
	return undefined;
}
