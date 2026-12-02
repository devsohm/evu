import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, Type } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import {
	asInboxId,
	asRunId,
	asStepKey,
	ExpectedHeadMismatchError,
	serializeError,
	type AdmitResult,
	type AppendRange,
	type EvuEngine,
	type CancelReason,
	type ChildHandle,
	type ChildJoinPolicy,
	type CommitEffect,
	type EventDraft,
	type EventStore,
	type ExecutionDriver,
	type GateDecision,
	type InboxId,
	type InboxRecord,
	type JsonObject,
	type RecordEntry,
	type RequestId,
	type ResolvedGateDecision,
	type RunHandler,
	type RunId,
	type RunOutcome,
	type RunSummary,
	type SignalDeliverResult,
	type SignalWaitOutcome,
	type StartRunRequest,
	type StepContext,
	type StepKey,
	type StepOptions,
	type StepOutcome,
	type StepPolicy,
	type StreamEvent,
	type StreamEventRecord,
	type StreamId,
	type SubmissionDraft,
	type WaitChildrenOutcome,
} from "@evu/engine";
import { describe, expect, it } from "vitest";
import {
	CompactionEntry,
	createEvu,
	createBrowserAgent,
	defineExtension,
	defineTool,
	ToolResultEntry,
} from "../src/index.ts";
import { readEnvString } from "../src/resolve-engine.ts";

interface CustomJournalStep {
	readonly status: "completed" | "failed" | "cancelled";
	readonly value?: JsonValue;
	readonly error?: ReturnType<typeof serializeError>;
	readonly cancelReason?: CancelReason;
	readonly startedAt: number;
	readonly completedAt: number;
	readonly headSeq?: number;
	readonly appendRanges?: readonly AppendRange[];
}

interface CustomRunEntry {
	readonly spec: StartRunRequest;
	state: RunSummary["state"];
	outcome?: RunOutcome;
	cancelReason?: CancelReason;
	journal: Record<string, CustomJournalStep>;
	waitKind?: "signal" | "gate" | "children";
	waitSignalName?: string;
	waitChildren?: readonly RunId[];
	createdAt: number;
	updatedAt: number;
}

interface CustomSnapshotState {
	streams: Record<
		string,
		{
			readonly streamId: StreamId;
			readonly rootStreamId: StreamId;
			readonly parentStreamId?: StreamId;
			readonly forkSeq?: number;
			nextSeq: number;
			readonly ownerRunId?: RunId;
			readonly formatVersion: number;
			readonly metadata: JsonObject;
			readonly createdAt: number;
		}
	>;
	events: Record<string, StreamEventRecord[]>;
	snapshots: Record<string, { seq: number; value: JsonValue }[]>;
	records: Record<string, RecordEntry>;
	inbox: InboxRecord[];
	signals: Record<string, { name: string; requestId: string; payload: JsonValue; consumed: boolean }[]>;
	runs: Record<string, CustomRunEntry>;
	idempotency: Record<string, { firstSeq: number; lastSeq: number; headSeq: number }>;
	nextOrdinal: number;
}

class CustomThirdPartyEngine implements EvuEngine {
	readonly capabilities = {
		durable: true,
		atomicEffects: true,
		durableMarkers: "os-cache" as const,
		timers: "in-process" as const,
		multiNodeLeases: false,
		supportsForks: true,
	};

	#state: CustomSnapshotState;
	#handlers = new Map<string, RunHandler<JsonValue, JsonValue>>();
	#waiters = new Map<RunId, Set<(outcome: RunOutcome) => void>>();
	#running = new Set<RunId>();
	#resumed = false;
	#closed = false;

	constructor(initial?: CustomSnapshotState) {
		this.#state = initial
			? (structuredClone(initial) as CustomSnapshotState)
			: {
					streams: {},
					events: {},
					snapshots: {},
					records: {},
					inbox: [],
					signals: {},
					runs: {},
					idempotency: {},
					nextOrdinal: 1,
				};
	}

	toJson(): string {
		return JSON.stringify(this.#state);
	}

	static fromJson(raw: string): CustomThirdPartyEngine {
		return new CustomThirdPartyEngine(JSON.parse(raw) as CustomSnapshotState);
	}

	#lineage(streamId: StreamId): Array<{ streamId: StreamId; upToSeq?: number }> {
		const chain: Array<{ streamId: StreamId; upToSeq?: number }> = [];
		let curId: StreamId | undefined = streamId;
		let limit: number | undefined;
		while (curId) {
			const rec: CustomSnapshotState["streams"][string] | undefined = this.#state.streams[curId];
			if (!rec) break;
			chain.unshift({ streamId: curId, upToSeq: limit });
			if (rec.parentStreamId !== undefined && rec.forkSeq !== undefined) {
				limit = limit === undefined ? rec.forkSeq : Math.min(limit, rec.forkSeq);
				curId = rec.parentStreamId;
			} else {
				break;
			}
		}
		return chain;
	}

	#appendSync(
		streamId: StreamId,
		drafts: readonly EventDraft[],
		options?: {
			readonly expectedHeadSeq?: number;
			readonly idempotency?: { readonly runId: RunId; readonly stepKey: StepKey; readonly effectIdx: number };
		},
	): { readonly firstSeq: number; readonly lastSeq: number; readonly headSeq: number } {
		const stream = this.#state.streams[streamId];
		if (!stream) throw new Error(`Unknown stream: ${streamId}`);
		if (options?.idempotency) {
			const idemKey = `${options.idempotency.runId}:${options.idempotency.stepKey}:${options.idempotency.effectIdx}`;
			const existing = this.#state.idempotency[idemKey];
			if (existing) return existing;
		}
		const headSeq = Math.max(0, stream.nextSeq - 1);
		if (options?.expectedHeadSeq !== undefined && options.expectedHeadSeq !== headSeq) {
			throw new ExpectedHeadMismatchError(streamId, options.expectedHeadSeq, headSeq);
		}
		if (drafts.length === 0) {
			return { firstSeq: headSeq, lastSeq: headSeq, headSeq };
		}
		const list = (this.#state.events[streamId] ??= []);
		const firstSeq = stream.nextSeq;
		const now = Date.now();
		for (const draft of drafts) {
			list.push({
				streamId,
				seq: stream.nextSeq++,
				type: draft.type,
				payload: structuredClone(draft.payload),
				schemaVersion: draft.schemaVersion,
				...(draft.meta ? { meta: structuredClone(draft.meta) } : {}),
				...(options?.idempotency
					? {
							runId: options.idempotency.runId,
							stepKey: options.idempotency.stepKey,
							effectIdx: options.idempotency.effectIdx,
						}
					: {}),
				committedAt: now,
			});
		}
		const lastSeq = stream.nextSeq - 1;
		const res = { firstSeq, lastSeq, headSeq: lastSeq };
		if (options?.idempotency) {
			const idemKey = `${options.idempotency.runId}:${options.idempotency.stepKey}:${options.idempotency.effectIdx}`;
			this.#state.idempotency[idemKey] = res;
		}
		return res;
	}

	#applyEffects(
		runId: RunId,
		stepKey: StepKey,
		effects: readonly CommitEffect[],
	): {
		readonly appendRanges: AppendRange[];
		readonly headSeq?: number;
	} {
		const appendRanges: AppendRange[] = [];
		let headSeq: number | undefined;
		effects.forEach((effect, idx) => {
			if (effect.kind === "append") {
				const r = this.#appendSync(effect.streamId, effect.events, {
					expectedHeadSeq: effect.expectedHeadSeq,
					idempotency: { runId, stepKey, effectIdx: idx },
				});
				appendRanges.push({ streamId: effect.streamId, firstSeq: r.firstSeq, lastSeq: r.lastSeq });
				headSeq = r.headSeq;
			} else if (effect.kind === "snapshot") {
				const stream = this.#state.streams[effect.streamId];
				const seq = effect.seq ?? Math.max(0, (stream?.nextSeq ?? 1) - 1);
				const sk = `${effect.streamId}:${effect.snapshotKind}`;
				const list = (this.#state.snapshots[sk] ??= []);
				const existing = list.findIndex((s) => s.seq === seq);
				if (existing >= 0) list[existing] = { seq, value: structuredClone(effect.value) };
				else list.push({ seq, value: structuredClone(effect.value) });
			} else if (effect.kind === "record.cas") {
				const rk = `${effect.namespace}\0${effect.key}`;
				const cur = this.#state.records[rk];
				const curVer = cur?.version ?? null;
				if (curVer !== effect.expectedVersion) {
					throw new Error(`CAS mismatch on ${rk}`);
				}
				if (effect.value === null) {
					delete this.#state.records[rk];
				} else {
					this.#state.records[rk] = {
						namespace: effect.namespace,
						key: effect.key,
						value: structuredClone(effect.value),
						version: (cur?.version ?? 0) + 1,
					};
				}
			} else if (effect.kind === "inbox.deliver") {
				const set = new Set(effect.ids);
				this.#state.inbox = this.#state.inbox.map((item) =>
					set.has(item.id) ? { ...item, state: "delivered", deliveredRunId: runId, deliveredStepKey: stepKey } : item,
				);
			} else if (effect.kind === "inbox.withdraw") {
				const set = new Set(effect.ids);
				this.#state.inbox = this.#state.inbox.map((item) =>
					set.has(item.id) && item.state === "pending" ? { ...item, state: "withdrawn" } : item,
				);
			} else if (effect.kind === "signal") {
				void this.execution.signal(effect.runId, effect.name, effect.requestId, effect.payload);
			} else if (effect.kind === "child.start") {
				void this.execution.startRun(effect.spec);
			}
		});
		return { appendRanges, ...(headSeq !== undefined ? { headSeq } : {}) };
	}

	readonly events: EventStore = {
		createStream: async (id, options = {}) => {
			if (this.#state.streams[id]) throw new Error(`Stream already exists: ${id}`);
			let rootStreamId = id;
			let nextSeq = 1;
			if (options.fork) {
				const parent = this.#state.streams[options.fork.parentId];
				if (!parent) throw new Error(`Unknown parent stream: ${options.fork.parentId}`);
				rootStreamId = parent.rootStreamId;
				nextSeq = options.fork.forkSeq + 1;
			}
			const rec = {
				streamId: id,
				rootStreamId,
				...(options.fork ? { parentStreamId: options.fork.parentId, forkSeq: options.fork.forkSeq } : {}),
				nextSeq,
				...(options.ownerRunId ? { ownerRunId: options.ownerRunId } : {}),
				formatVersion: 1,
				metadata: structuredClone(options.metadata ?? {}),
				createdAt: Date.now(),
			};
			this.#state.streams[id] = rec;
			return structuredClone(rec);
		},
		getStream: async (id) => {
			const rec = this.#state.streams[id];
			return rec ? structuredClone(rec) : undefined;
		},
		append: async (streamId, drafts, options) => this.#appendSync(streamId, drafts, options),
		read: async (streamId, options = {}) => {
			const all: StreamEventRecord[] = [];
			for (const seg of this.#lineage(streamId)) {
				for (const ev of this.#state.events[seg.streamId] ?? []) {
					if (seg.upToSeq !== undefined && ev.seq > seg.upToSeq) continue;
					if (options.afterSeq !== undefined && ev.seq <= options.afterSeq) continue;
					if (options.upToSeq !== undefined && ev.seq > options.upToSeq) continue;
					if (options.types && !options.types.includes(ev.type)) continue;
					all.push(structuredClone(ev));
				}
			}
			all.sort((a, b) => (options.direction === "desc" ? b.seq - a.seq : a.seq - b.seq));
			return options.limit !== undefined ? all.slice(0, options.limit) : all;
		},
		findLast: async (streamId, options = {}) => {
			const list = await this.events.read(streamId, {
				types: options.types,
				upToSeq: options.upToSeq,
				direction: "desc",
				limit: 1,
			});
			return list[0];
		},
		getSnapshot: async <T extends JsonValue = JsonValue>(streamId: StreamId, kind: string, upToSeq?: number) => {
			let best: { seq: number; value: T } | undefined;
			for (const seg of this.#lineage(streamId)) {
				const maxSeq =
					seg.upToSeq !== undefined && upToSeq !== undefined
						? Math.min(seg.upToSeq, upToSeq)
						: (seg.upToSeq ?? upToSeq);
				for (const snap of this.#state.snapshots[`${seg.streamId}:${kind}`] ?? []) {
					if (maxSeq !== undefined && snap.seq > maxSeq) continue;
					if (!best || snap.seq >= best.seq) best = { seq: snap.seq, value: structuredClone(snap.value) as T };
				}
			}
			return best;
		},
		putSnapshot: async (streamId, kind, seq, value) => {
			const sk = `${streamId}:${kind}`;
			const list = (this.#state.snapshots[sk] ??= []);
			const idx = list.findIndex((s) => s.seq === seq);
			if (idx >= 0) list[idx] = { seq, value: structuredClone(value) };
			else list.push({ seq, value: structuredClone(value) });
		},
		getRecord: async <T extends JsonValue = JsonValue>(namespace: string, key: string) => {
			const entry = this.#state.records[`${namespace}\0${key}`];
			return entry ? (structuredClone(entry) as RecordEntry<T>) : undefined;
		},
		compareAndSetRecord: async (namespace, key, expectedVersion, value) => {
			const rk = `${namespace}\0${key}`;
			const cur = this.#state.records[rk];
			const curVer = cur?.version ?? null;
			if (curVer !== expectedVersion) return { ok: false, currentVersion: curVer };
			if (value === null) {
				delete this.#state.records[rk];
				return { ok: true, version: (cur?.version ?? 0) + 1 };
			}
			const nextVer = (cur?.version ?? 0) + 1;
			this.#state.records[rk] = { namespace, key, value: structuredClone(value), version: nextVer };
			return { ok: true, version: nextVer };
		},
		listRecords: async <T extends JsonValue = JsonValue>(
			namespace: string,
			options: { readonly prefix?: string; readonly limit?: number } = {},
		) => {
			const out: RecordEntry<T>[] = [];
			for (const entry of Object.values(this.#state.records)) {
				if (entry.namespace !== namespace) continue;
				if (options.prefix !== undefined && !entry.key.startsWith(options.prefix)) continue;
				out.push(structuredClone(entry) as RecordEntry<T>);
			}
			out.sort((a, b) => a.key.localeCompare(b.key));
			return options.limit !== undefined ? out.slice(0, options.limit) : out;
		},
	};

	#toSummary(entry: CustomRunEntry): RunSummary {
		return {
			runId: entry.spec.runId,
			streamId: entry.spec.streamId,
			handlerName: entry.spec.handler,
			handlerVersion: this.#handlers.get(entry.spec.handler)?.version ?? 1,
			state: entry.state,
			...(entry.spec.parentRunId ? { parentRunId: entry.spec.parentRunId } : {}),
			isBackground: entry.spec.isBackground ?? false,
			restartCount: 0,
			restartLimit: entry.spec.restartLimit ?? 5,
			...(entry.outcome ? { outcome: structuredClone(entry.outcome) } : {}),
			createdAt: entry.createdAt,
			updatedAt: entry.updatedAt,
		};
	}

	#notifyWaiters(runId: RunId, outcome: RunOutcome): void {
		const waiters = this.#waiters.get(runId);
		if (waiters) {
			this.#waiters.delete(runId);
			for (const resolve of waiters) resolve(structuredClone(outcome));
		}
		for (const other of Object.values(this.#state.runs)) {
			if (other.state === "waiting" && other.waitKind === "children" && other.waitChildren?.includes(runId)) {
				const allDone = other.waitChildren.every((id) => this.#state.runs[id]?.state === "terminal");
				if (allDone) {
					other.state = "pending";
					other.waitKind = undefined;
					other.waitChildren = undefined;
					this.#schedule(other.spec.runId);
				}
			}
		}
	}

	#schedule(runId: RunId): void {
		if (this.#closed || !this.#resumed || this.#running.has(runId)) return;
		const entry = this.#state.runs[runId];
		if (!entry || entry.state !== "pending") return;
		this.#running.add(runId);
		queueMicrotask(() => {
			void this.#executeRun(runId).finally(() => {
				this.#running.delete(runId);
			});
		});
	}

	async #executeRun(runId: RunId): Promise<void> {
		const entry = this.#state.runs[runId];
		if (!entry || entry.state !== "pending" || this.#closed) return;
		const handler = this.#handlers.get(entry.spec.handler);
		if (!handler) return;
		entry.state = "running";
		entry.updatedAt = Date.now();
		const abortCtrl = new AbortController();
		let suspended = false;
		let resolveAttempt!: () => void;
		const attemptDone = new Promise<void>((resolve) => {
			resolveAttempt = resolve;
		});
		const suspend = <T>(): Promise<T> => {
			suspended = true;
			entry.updatedAt = Date.now();
			resolveAttempt();
			return new Promise<T>(() => {});
		};

		const makeCtx = (prefix = ""): StepContext => {
			const fullKey = (key: StepKey): StepKey => asStepKey(prefix ? `${prefix}/${key}` : key);
			const runStep = async <T extends JsonValue>(
				key: StepKey,
				_policy: StepPolicy<T>,
				fn: (signal: AbortSignal) => Promise<T>,
				options: StepOptions<T> = { kind: "custom" },
			): Promise<Exclude<StepOutcome<T>, { readonly status: "uncertain" }>> => {
				if (suspended || this.#closed) return suspend();
				const fk = fullKey(key);
				const existing = entry.journal[fk];
				if (existing) {
					if (existing.status === "completed") {
						return {
							status: "completed",
							value: structuredClone(existing.value) as T,
							startedAt: existing.startedAt,
							completedAt: existing.completedAt,
							replayed: true,
							...(existing.headSeq !== undefined ? { headSeq: existing.headSeq } : {}),
							...(existing.appendRanges ? { appendRanges: structuredClone(existing.appendRanges) } : {}),
						};
					}
					if (existing.status === "cancelled") {
						return { status: "cancelled", reason: existing.cancelReason ?? "run_cancelled", acknowledged: true };
					}
					return { status: "failed", error: existing.error!, attempts: 1, notApplied: true };
				}
				const startedAt = Date.now();
				if (entry.cancelReason) {
					entry.journal[fk] = {
						status: "cancelled",
						cancelReason: entry.cancelReason,
						startedAt,
						completedAt: Date.now(),
					};
					return { status: "cancelled", reason: entry.cancelReason, acknowledged: true };
				}
				try {
					const value = await fn(abortCtrl.signal);
					if (suspended || this.#closed) return suspend();
					const effects = options.commit ? options.commit(value) : [];
					const applied = this.#applyEffects(runId, fk, effects);
					const completedAt = Date.now();
					entry.journal[fk] = {
						status: "completed",
						value: structuredClone(value),
						startedAt,
						completedAt,
						...(applied.headSeq !== undefined ? { headSeq: applied.headSeq } : {}),
						appendRanges: applied.appendRanges,
					};
					return {
						status: "completed",
						value: structuredClone(value),
						startedAt,
						completedAt,
						replayed: false,
						...(applied.headSeq !== undefined ? { headSeq: applied.headSeq } : {}),
						appendRanges: applied.appendRanges,
					};
				} catch (err) {
					if (suspended || this.#closed) return suspend();
					const serialized = serializeError(err);
					entry.journal[fk] = { status: "failed", error: serialized, startedAt, completedAt: Date.now() };
					return { status: "failed", error: serialized, attempts: 1, notApplied: true };
				}
			};
			const ctx: StepContext = {
				runId,
				streamId: entry.spec.streamId,
				pinned: entry.spec.pinned,
				startSeq: entry.spec.startSeq,
				signal: abortCtrl.signal,
				step: runStep as StepContext["step"],
				waitForSignal: async <T extends JsonValue = JsonValue>(
					key: StepKey,
					name: string,
				): Promise<SignalWaitOutcome<T>> => {
					const fk = fullKey(key);
					const existing = entry.journal[fk];
					if (existing?.status === "completed") {
						return { status: "signaled", value: structuredClone(existing.value) as T };
					}
					const queue = this.#state.signals[runId] ?? [];
					const match = queue.find((s) => s.name === name && !s.consumed);
					if (match) {
						match.consumed = true;
						const now = Date.now();
						entry.journal[fk] = {
							status: "completed",
							value: structuredClone(match.payload),
							startedAt: now,
							completedAt: now,
						};
						return { status: "signaled", value: structuredClone(match.payload) as T };
					}
					entry.state = "waiting";
					entry.waitKind = "signal";
					entry.waitSignalName = name;
					return suspend();
				},
				sleep: async (key: StepKey, ms: number): Promise<void> => {
					const fk = fullKey(key);
					if (entry.journal[fk]?.status === "completed") return;
					const startedAt = Date.now();
					await new Promise((r) => setTimeout(r, Math.min(ms, 25)));
					entry.journal[fk] = { status: "completed", value: null, startedAt, completedAt: Date.now() };
				},
				sleepUntil: async (key: StepKey, untilMs: number): Promise<void> => {
					const fk = fullKey(key);
					if (entry.journal[fk]?.status === "completed") return;
					const startedAt = Date.now();
					await new Promise((r) => setTimeout(r, Math.max(0, Math.min(untilMs - Date.now(), 25))));
					entry.journal[fk] = { status: "completed", value: null, startedAt, completedAt: Date.now() };
				},
				gate: async (
					key: StepKey,
					evaluate: (signal: AbortSignal) => Promise<GateDecision>,
				): Promise<ResolvedGateDecision> => {
					const fk = fullKey(key);
					const existing = entry.journal[fk];
					if (existing?.status === "completed") {
						return structuredClone(existing.value) as unknown as ResolvedGateDecision;
					}
					const startedAt = Date.now();
					const decision = await evaluate(abortCtrl.signal);
					if (decision.decision === "park") {
						entry.state = "waiting";
						entry.waitKind = "gate";
						return suspend();
					}
					entry.journal[fk] = {
						status: "completed",
						value: decision as unknown as JsonValue,
						startedAt,
						completedAt: Date.now(),
					};
					return decision;
				},
				spawnChild: async <I extends JsonValue, R extends JsonValue = JsonValue>(
					key: StepKey,
					childHandler: string,
					input: I,
					options: {
						readonly streamId?: StreamId;
						readonly pinned?: JsonValue;
						readonly startSeq?: number;
						readonly isBackground?: boolean;
					} = {},
				): Promise<ChildHandle<R>> => {
					const fk = fullKey(key);
					const existing = entry.journal[fk];
					const childRunId =
						existing?.status === "completed" ? asRunId(String(existing.value)) : asRunId(`child:${runId}:${fk}`);
					if (!existing) {
						const startedAt = Date.now();
						const targetStream = options.streamId ?? entry.spec.streamId;
						const s = this.#state.streams[targetStream];
						await this.execution.startRun({
							streamId: targetStream,
							runId: childRunId,
							requestId: `req:${childRunId}` as RequestId,
							handler: childHandler,
							input,
							pinned: options.pinned ?? { streamId: targetStream },
							startSeq: options.startSeq ?? Math.max(0, (s?.nextSeq ?? 1) - 1),
							parentRunId: runId,
							isBackground: options.isBackground ?? false,
						});
						entry.journal[fk] = { status: "completed", value: childRunId, startedAt, completedAt: Date.now() };
					}
					return {
						runId: childRunId,
						join: () => this.execution.waitForRun<R>(childRunId),
						cancel: (reason) => this.execution.cancel(childRunId, reason),
					};
				},
				waitChildren: async (
					key: StepKey,
					ids: readonly RunId[],
					_policy: ChildJoinPolicy,
				): Promise<WaitChildrenOutcome> => {
					const fk = fullKey(key);
					const existing = entry.journal[fk];
					if (existing?.status === "completed") {
						return structuredClone(existing.value) as unknown as WaitChildrenOutcome;
					}
					const allDone = ids.every((id) => this.#state.runs[id]?.state === "terminal");
					if (!allDone) {
						entry.state = "waiting";
						entry.waitKind = "children";
						entry.waitChildren = ids;
						return suspend();
					}
					const result: WaitChildrenOutcome = {
						status: "settled",
						ended: ids.map((id) => ({ runId: id, outcome: this.#state.runs[id]!.outcome! })),
					};
					const now = Date.now();
					entry.journal[fk] = {
						status: "completed",
						value: result as unknown as JsonValue,
						startedAt: now,
						completedAt: now,
					};
					return result;
				},
				all: async <T>(branches: readonly (() => Promise<T>)[]): Promise<readonly T[]> => {
					const results = await Promise.all(branches.map((branch) => branch()));
					return results;
				},
				scope: async <T>(scopeName: string, fn: (scoped: StepContext) => Promise<T>): Promise<T> => {
					return fn(makeCtx(prefix ? `${prefix}/${scopeName}` : scopeName));
				},
				now: async (key: StepKey): Promise<number> => {
					const res = await runStep(key, "safe", async () => Date.now(), { kind: "custom" });
					return res.status === "completed" ? res.value : Date.now();
				},
				randomSeed: async (key: StepKey): Promise<number> => {
					const res = await runStep(key, "safe", async () => Math.floor(Math.random() * 1_000_000_000), {
						kind: "custom",
					});
					return res.status === "completed" ? res.value : 0;
				},
				uuid: async (key: StepKey): Promise<string> => {
					const res = await runStep(key, "safe", async () => globalThis.crypto.randomUUID(), { kind: "custom" });
					return res.status === "completed" ? res.value : globalThis.crypto.randomUUID();
				},
				patched: () => true,
			};
			return ctx;
		};

		const runPromise = handler.run(makeCtx(), entry.spec.input).then(
			(value) => {
				if (suspended || this.#closed) return;
				entry.state = "terminal";
				entry.outcome = { status: "completed", value };
				entry.updatedAt = Date.now();
				this.#notifyWaiters(runId, entry.outcome);
				resolveAttempt();
			},
			(err) => {
				if (suspended || this.#closed) return;
				entry.state = "terminal";
				entry.outcome = entry.cancelReason
					? { status: "cancelled", reason: entry.cancelReason }
					: { status: "failed", error: serializeError(err) };
				entry.updatedAt = Date.now();
				this.#notifyWaiters(runId, entry.outcome);
				resolveAttempt();
			},
		);
		void runPromise;
		await attemptDone;
	}

	readonly execution: ExecutionDriver = {
		registerHandler: (handler) => {
			this.#handlers.set(handler.name, handler as RunHandler<JsonValue, JsonValue>);
		},
		submit: async (draft: SubmissionDraft): Promise<AdmitResult> => {
			const existing = this.#state.inbox.find(
				(i) => i.targetKind === "stream" && i.targetId === draft.streamId && i.requestId === draft.requestId,
			);
			if (existing) {
				if (existing.kind !== draft.kind) return { status: "rejected", reason: "request_id_conflict" };
				return { status: "admitted", inboxId: existing.id, deduplicated: true };
			}
			const activeRun = Object.values(this.#state.runs).find(
				(r) => r.spec.streamId === draft.streamId && !r.spec.isBackground && r.state !== "terminal",
			);
			if (activeRun && draft.whenBusy === "reject") {
				return { status: "rejected", reason: "busy" };
			}
			if (!activeRun && draft.whenIdle === "reject") {
				return { status: "rejected", reason: "idle" };
			}
			const inboxId: InboxId = asInboxId(`inb_${globalThis.crypto.randomUUID()}`);
			this.#state.inbox.push({
				id: inboxId,
				targetKind: "stream",
				targetId: draft.streamId,
				requestId: draft.requestId,
				kind: draft.kind,
				payload: structuredClone(draft.payload),
				policy: {
					...(draft.onAbort ? { onAbort: draft.onAbort } : {}),
					...(draft.afterFailedRun ? { afterFailedRun: draft.afterFailedRun } : {}),
					...(draft.notify ? { notify: draft.notify } : {}),
				},
				state: "pending",
				ordinal: this.#state.nextOrdinal++,
			});
			let runId = activeRun?.spec.runId;
			if (!activeRun && draft.startHandler) {
				const stream = this.#state.streams[draft.streamId];
				const started = await this.execution.startRun({
					streamId: draft.streamId,
					runId:
						draft.startHandler.runId ?? asRunId(`run:${draft.streamId}:${globalThis.crypto.randomUUID().slice(0, 8)}`),
					requestId: draft.requestId,
					handler: draft.startHandler.handler,
					input: draft.startHandler.input,
					pinned: draft.startHandler.pinned,
					startSeq: Math.max(0, (stream?.nextSeq ?? 1) - 1),
				});
				runId = started.runId;
			}
			return { status: "admitted", inboxId, ...(runId ? { runId } : {}), deduplicated: false };
		},
		startRun: async (spec: StartRunRequest) => {
			if (this.#state.runs[spec.runId]) {
				return { runId: spec.runId, deduplicated: true };
			}
			const now = Date.now();
			this.#state.runs[spec.runId] = {
				spec: structuredClone(spec),
				state: "pending",
				journal: {},
				createdAt: now,
				updatedAt: now,
			};
			this.#schedule(spec.runId);
			return { runId: spec.runId, deduplicated: false };
		},
		signal: async (runId, name, requestId, payload): Promise<SignalDeliverResult> => {
			const entry = this.#state.runs[runId];
			if (!entry) return "not_found";
			if (entry.state === "terminal") return "closed";
			const list = (this.#state.signals[runId] ??= []);
			if (list.some((s) => s.requestId === requestId)) return "duplicate";
			list.push({ name, requestId, payload: structuredClone(payload), consumed: false });
			if (entry.state === "waiting" && entry.waitKind === "signal" && entry.waitSignalName === name) {
				entry.state = "pending";
				entry.waitKind = undefined;
				entry.waitSignalName = undefined;
				this.#schedule(runId);
			}
			return "delivered";
		},
		cancel: async (runId, reason = "run_cancelled") => {
			const entry = this.#state.runs[runId];
			if (!entry || entry.state === "terminal") return;
			entry.cancelReason = reason;
			entry.state = "terminal";
			entry.outcome = { status: "cancelled", reason };
			entry.updatedAt = Date.now();
			this.#notifyWaiters(runId, entry.outcome);
		},
		resume: async () => {
			this.#resumed = true;
			for (const run of Object.values(this.#state.runs)) {
				if (run.state === "pending" || run.state === "running") {
					run.state = "pending";
					this.#schedule(run.spec.runId);
				}
			}
		},
		inspect: async () => Object.values(this.#state.runs).map((r) => this.#toSummary(r)),
		getRun: async (runId) => {
			const entry = this.#state.runs[runId];
			return entry ? this.#toSummary(entry) : undefined;
		},
		waitForRun: async <R extends JsonValue = JsonValue>(runId: RunId, signal?: AbortSignal) => {
			const entry = this.#state.runs[runId];
			if (!entry) throw new Error(`Unknown run: ${runId}`);
			if (entry.state === "terminal" && entry.outcome) return structuredClone(entry.outcome) as RunOutcome<R>;
			return new Promise<RunOutcome<R>>((resolve, reject) => {
				const onOutcome = (outcome: RunOutcome) => {
					signal?.removeEventListener("abort", onAbort);
					resolve(outcome as RunOutcome<R>);
				};
				const onAbort = () => {
					this.#waiters.get(runId)?.delete(onOutcome);
					reject(signal?.reason ?? new Error("Aborted"));
				};
				if (signal?.aborted) {
					reject(signal.reason ?? new Error("Aborted"));
					return;
				}
				signal?.addEventListener("abort", onAbort, { once: true });
				let set = this.#waiters.get(runId);
				if (!set) {
					set = new Set();
					this.#waiters.set(runId, set);
				}
				set.add(onOutcome);
			});
		},
		listInbox: async (targetKind, targetId, state) =>
			this.#state.inbox
				.filter((i) => i.targetKind === targetKind && i.targetId === targetId && (!state || i.state === state))
				.map((i) => structuredClone(i)),
		wake: async () => ({
			active: Object.values(this.#state.runs).filter((r) => r.state !== "terminal").length,
		}),
		notifyRegistryChanged: async () => {
			for (const run of Object.values(this.#state.runs)) {
				if (run.state === "waiting" && run.waitKind === "gate") {
					run.state = "pending";
					run.waitKind = undefined;
					this.#schedule(run.spec.runId);
				}
			}
		},
	};

	async close(): Promise<void> {
		this.#closed = true;
	}
}

describe("third-party custom EvuEngine swappability and browser portability", () => {
	it("runs multi-turn tools, streaming, manual compaction fan-out, and forks on a scratch-built EvuEngine", async () => {
		const engine = new CustomThirdPartyEngine();
		const faux = fauxProvider({
			provider: "faux",
			models: [{ id: "faux-1", contextWindow: 4000, maxTokens: 1000, input: ["text"] }],
		});
		const models = createModels();
		models.setProvider(faux.provider);

		let toolCalls = 0;
		const ext = defineExtension({
			name: "custom-math",
			tools: [
				defineTool({
					name: "double",
					description: "Doubles a number",
					parameters: Type.Object({ n: Type.Number() }),
					replay: "safe",
					execute: async ({ n }) => {
						toolCalls++;
						return { output: [{ type: "text", text: String(n * 2) }], structured: { out: n * 2 } };
					},
				}),
			],
		});

		const evu = await createEvu({
			engine,
			models,
			model: { provider: "faux", modelId: "faux-1" },
			config: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 } },
			extensions: [ext],
		});

		try {
			const streamId = await evu.createConversation();
			const committed: StreamEventRecord[] = [];
			const ephemeral: StreamEvent[] = [];
			const sub = evu.subscribe(streamId, {
				onEvent: (ev) => committed.push(ev),
				onStreamEvent: (ev) => ephemeral.push(ev),
			});

			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("double", { n: 21 }, { id: "c1" })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("Result is 42")]),
				fauxAssistantMessage([fauxText("Second turn complete.")]),
			]);

			const turn = await evu.prompt(streamId, "Double 21");
			expect(turn.text).toBe("Result is 42");
			expect(toolCalls).toBe(1);
			expect(ephemeral.some((e) => e.type === "tool_start" && e.name === "double")).toBe(true);
			expect(ephemeral.some((e) => e.type === "turn_done")).toBe(true);
			await new Promise((r) => setTimeout(r, 20));
			expect(committed.some(ToolResultEntry.is)).toBe(true);

			const turn2 = await evu.prompt(streamId, "Add one more turn for compaction cut");
			expect(turn2.text).toBe("Second turn complete.");

			// Fork conversation before compaction and verify independent lineage.
			const headBeforeFork = (await evu.view(streamId)).atSeq;
			const forkId = await evu.forkConversation(streamId, headBeforeFork);

			// Manual compaction on external custom engine must fan out CompactionEntry to subscribers.
			faux.setResponses([fauxAssistantMessage([fauxText("Compacted summary: doubled 21 -> 42.")])]);
			const compactRun = await evu.compact(streamId, { instructions: "Summarize briefly" });
			const compactOutcome = await compactRun.join();
			expect(compactOutcome.status).toBe("completed");
			await new Promise((r) => setTimeout(r, 20));
			expect(committed.some(CompactionEntry.is)).toBe(true);

			// Fork continues independently from pre-compaction history.
			faux.setResponses([fauxAssistantMessage([fauxText("Fork answer")])]);
			const forkTurn = await evu.prompt(forkId, "Continue on fork");
			expect(forkTurn.text).toBe("Fork answer");
			const forkView = await evu.view(forkId);
			expect(forkView.events.some(CompactionEntry.is)).toBe(false);

			sub.unsubscribe();
		} finally {
			await evu.close();
			await engine.close();
		}
	});

	it("simulates parked-gate recovery from serialized custom engine state without re-running completed model steps", async () => {
		let approved = false;
		let modelCalls = 0;
		let toolRuns = 0;

		const buildExt = () =>
			defineExtension({
				name: "gated-ext",
				tools: [
					defineTool({
						name: "deploy",
						description: "Deploys a build",
						parameters: Type.Object({ env: Type.String() }),
						replay: "safe",
						execute: async ({ env }) => {
							toolRuns++;
							return { output: [{ type: "text", text: `deployed:${env}` }] };
						},
					}),
				],
				toolHooks: [
					{
						beforeTool: async () => (approved ? { decision: "allow" } : { decision: "park", signals: ["approved"] }),
					},
				],
			});

		const engine1 = new CustomThirdPartyEngine();
		const faux1 = fauxProvider({
			provider: "faux",
			models: [{ id: "faux-1", contextWindow: 4000, maxTokens: 1000, input: ["text"] }],
		});
		faux1.setResponses([
			() => {
				modelCalls++;
				return fauxAssistantMessage([fauxToolCall("deploy", { env: "prod" }, { id: "dep-1" })], {
					stopReason: "toolUse",
				});
			},
		]);
		const models1 = createModels();
		models1.setProvider(faux1.provider);

		const evu1 = await createEvu({
			engine: engine1,
			models: models1,
			model: { provider: "faux", modelId: "faux-1" },
			extensions: [buildExt()],
		});
		const streamId = await evu1.createConversation();
		const sub1 = await evu1.submit(streamId, "Deploy to prod");

		// Wait until the run suspends at the parked gate.
		for (let i = 0; i < 40; i++) {
			const runs = await engine1.execution.inspect();
			if (runs.some((r) => r.state === "waiting")) break;
			await new Promise((r) => setTimeout(r, 10));
		}
		expect(modelCalls).toBe(1);
		expect(toolRuns).toBe(0);

		const crashJson = engine1.toJson();
		await evu1.close();
		await engine1.close();

		approved = true;
		const engine2 = CustomThirdPartyEngine.fromJson(crashJson);
		const faux2 = fauxProvider({
			provider: "faux",
			models: [{ id: "faux-1", contextWindow: 4000, maxTokens: 1000, input: ["text"] }],
		});
		faux2.setResponses([
			() => {
				modelCalls++;
				return fauxAssistantMessage([fauxText("Deploy confirmed.")]);
			},
		]);
		const models2 = createModels();
		models2.setProvider(faux2.provider);

		const evu2 = await createEvu({
			engine: engine2,
			models: models2,
			model: { provider: "faux", modelId: "faux-1" },
			extensions: [buildExt()],
		});
		try {
			// Wake parked gate via registry notification and await recovered run completion.
			await engine2.execution.notifyRegistryChanged?.();
			const outcome = await engine2.execution.waitForRun(sub1.runId!);
			expect(outcome.status).toBe("completed");
			expect(toolRuns).toBe(1);
			// First model turn was replayed from custom journal; only post-tool synthesis called the model.
			expect(modelCalls).toBe(2);
			const view = await evu2.view(streamId);
			const last = view.messages.at(-1);
			expect(last?.role).toBe("assistant");
			if (last?.role === "assistant") {
				expect(last.content.map((c) => (c.type === "text" ? c.text : "")).join("")).toBe("Deploy confirmed.");
			}
		} finally {
			await evu2.close();
			await engine2.close();
		}
	});

	it("reads environment without globalThis.process and runs the browser preset on a custom engine", async () => {
		const origProcess = globalThis.process;
		Object.defineProperty(globalThis, "process", { value: undefined, configurable: true, writable: true });
		let readResult: string | undefined;
		try {
			readResult = readEnvString("EVU_STORAGE");
		} finally {
			Object.defineProperty(globalThis, "process", { value: origProcess, configurable: true, writable: true });
		}
		expect(readResult).toBeUndefined();

		const engine = new CustomThirdPartyEngine();
		const faux = fauxProvider({
			provider: "faux",
			models: [{ id: "faux-1", contextWindow: 4000, maxTokens: 1000, input: ["text"] }],
		});
		faux.setResponses([fauxAssistantMessage([fauxText("Browser OK")])]);
		const models = createModels();
		models.setProvider(faux.provider);

		const browserAgent = await createBrowserAgent({
			engine,
			durable: true,
			models,
			model: { provider: "faux", modelId: "faux-1" },
		});
		try {
			const streamId = await browserAgent.createConversation();
			const res = await browserAgent.prompt(streamId, "Hi from browser");
			expect(res.text).toBe("Browser OK");
		} finally {
			await browserAgent.close();
			await engine.close();
		}
	});
});
