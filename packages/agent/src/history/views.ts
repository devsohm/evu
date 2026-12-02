import type { EvuEngine, BroadcastStreamSink, StreamEventRecord, StreamId } from "@evu/engine";
import { buildContextView } from "../turn/context.ts";
import { readAgentConfig, readLivePartial, readLiveProgress, readUsageTotals } from "./snapshots.ts";
import type {
	AgentConfig,
	EvuSubscribeOptions,
	EvuSubscription,
	ConversationView,
	ConversationViewOptions,
	ConversationViewWindow,
	LiveProgress,
	TranscriptItem,
} from "../types.ts";

export class CommittedEventBus {
	private readonly listeners = new Map<StreamId, Set<(event: StreamEventRecord) => void>>();

	subscribe(streamId: StreamId, listener: (event: StreamEventRecord) => void): () => void {
		let set = this.listeners.get(streamId);
		if (!set) {
			set = new Set();
			this.listeners.set(streamId, set);
		}
		const ownedSet = set;
		ownedSet.add(listener);
		return () => {
			ownedSet.delete(listener);
			if (ownedSet.size === 0 && this.listeners.get(streamId) === ownedSet) {
				this.listeners.delete(streamId);
			}
		};
	}

	publish(streamId: StreamId, events: readonly StreamEventRecord[]): void {
		const set = this.listeners.get(streamId);
		if (!set || set.size === 0) return;
		for (const event of events) {
			for (const listener of [...set]) {
				try {
					listener(event);
				} catch {}
			}
		}
	}
}

function requireFiniteNumber(value: number, name: string): number {
	if (!Number.isFinite(value)) {
		throw new RangeError(`${name} must be a finite number, got ${value}`);
	}
	return value;
}

export async function buildConversationView(
	engine: EvuEngine,
	streamId: StreamId,
	defaultConfig: AgentConfig,
	options?: ConversationViewOptions,
): Promise<ConversationView> {
	const stream = await engine.events.getStream(streamId);
	const streamHeadSeq = stream ? Math.max(0, stream.nextSeq - 1) : 0;
	const atSeq =
		options?.upToSeq !== undefined
			? Math.max(0, Math.min(streamHeadSeq, Math.floor(requireFiniteNumber(options.upToSeq, "upToSeq"))))
			: streamHeadSeq;
	const allEvents = await engine.events.read(streamId, { upToSeq: atSeq, direction: "asc" });
	const contextView = buildContextView(allEvents);

	let events: readonly StreamEventRecord[] = allEvents;
	let window: ConversationViewWindow | undefined;
	if (options && (options.from !== undefined || options.min !== undefined || options.max !== undefined)) {
		const maxCount =
			options.max !== undefined ? Math.max(0, Math.floor(requireFiniteNumber(options.max, "max"))) : undefined;
		const minCount = options.min !== undefined ? Math.max(0, Math.floor(requireFiniteNumber(options.min, "min"))) : 0;
		let fromSeq: number | undefined;
		if (options.from !== undefined) {
			fromSeq = Math.max(1, Math.floor(requireFiniteNumber(options.from, "from")));
			const rawStartIdx = allEvents.findIndex((ev) => ev.seq >= fromSeq!);
			const startIdx = rawStartIdx === -1 ? allEvents.length : rawStartIdx;
			const tail = allEvents.slice(startIdx);
			let sliced = maxCount !== undefined ? tail.slice(0, maxCount) : tail;
			if (minCount > sliced.length && startIdx > 0) {
				const expandedStart = Math.max(0, startIdx - (minCount - sliced.length));
				sliced = allEvents.slice(expandedStart, expandedStart + Math.max(minCount, sliced.length));
			}
			events = sliced;
		} else if (maxCount !== undefined) {
			const targetCount = Math.max(minCount, maxCount);
			events = targetCount === 0 ? [] : allEvents.slice(-targetCount);
		}
		const firstSeq = events[0]?.seq ?? 0;
		const lastSeq = events.at(-1)?.seq ?? 0;
		const minAllSeq = allEvents[0]?.seq ?? 0;
		const maxAllSeq = allEvents.at(-1)?.seq ?? 0;
		window = {
			fromSeq: firstSeq,
			toSeq: lastSeq,
			hasEarlier:
				events.length > 0
					? firstSeq > minAllSeq
					: allEvents.length > 0 && (fromSeq === undefined || minAllSeq < fromSeq),
			hasLater:
				events.length > 0 ? lastSeq < maxAllSeq : allEvents.length > 0 && fromSeq !== undefined && maxAllSeq >= fromSeq,
		};
	}

	const agent = await readAgentConfig(engine.events, streamId, defaultConfig, atSeq);
	const usage = await readUsageTotals(engine.events, streamId, atSeq);
	const liveProgress = await readLiveProgress(engine.events, streamId, atSeq);
	const livePartial = await readLivePartial(engine.events, streamId, atSeq);
	const pendingInbox = await engine.execution.listInbox("stream", streamId, "pending");
	const allRuns = await engine.execution.inspect();
	const activeRuns = allRuns.filter((run) => run.streamId === streamId && run.state !== "terminal");

	return {
		streamId,
		atSeq,
		events,
		messages: contextView.messages,
		agent,
		usage,
		...(livePartial ? { livePartial } : {}),
		...(liveProgress ? { liveProgress } : {}),
		...(window ? { window } : {}),
		pendingInbox,
		activeRuns,
	};
}

export function subscribeToConversation(
	engine: EvuEngine,
	streamId: StreamId,
	sink: BroadcastStreamSink,
	eventBus: CommittedEventBus,
	options: EvuSubscribeOptions,
): EvuSubscription {
	let lastDeliveredSeq =
		options.afterSeq !== undefined ? Math.max(0, Math.floor(requireFiniteNumber(options.afterSeq, "afterSeq"))) : 0;
	let lastEnqueuedSeq = lastDeliveredSeq;
	let closed = false;
	const buffered: StreamEventRecord[] = [];
	let hydrated = false;
	let gapChain: Promise<void> = Promise.resolve();

	const invoke = (callback: () => unknown, onError: (error: unknown) => void): void => {
		try {
			const result = callback();
			if (result !== undefined) void Promise.resolve(result).catch(onError);
		} catch (error) {
			onError(error);
		}
	};
	const reportError = (error: unknown) =>
		invoke(
			() => options.onError?.(error),
			() => {},
		);

	const needsStreamSub = options.onStreamEvent !== undefined || options.onLiveUpdate !== undefined;
	const unsubStream = needsStreamSub
		? sink.subscribe(streamId, (ev) => {
				if (options.onStreamEvent) {
					invoke(() => options.onStreamEvent?.(ev), reportError);
				}
				if (options.onLiveUpdate && ev.type === "live_update") {
					invoke(() => options.onLiveUpdate?.(ev.payload as unknown as LiveProgress), reportError);
				}
			})
		: () => {};

	const onEvent = options.onEvent;
	if (!onEvent) {
		return {
			unsubscribe() {
				closed = true;
				unsubStream();
			},
		};
	}

	const deliverInOrder = (ev: StreamEventRecord) => {
		if (closed || ev.seq <= lastDeliveredSeq) return;
		lastDeliveredSeq = ev.seq;
		invoke(() => onEvent(ev), reportError);
	};

	let pollTimer: ReturnType<typeof setInterval> | undefined;
	const clearPoll = () => {
		if (pollTimer !== undefined) {
			clearInterval(pollTimer);
			pollTimer = undefined;
		}
	};

	const fail = (error: unknown) => {
		closed = true;
		clearPoll();
		unsubCommitted();
		unsubStream();
		buffered.length = 0;
		reportError(error);
	};

	const fillTo = async (targetSeq: number) => {
		if (closed || targetSeq <= lastDeliveredSeq) return;
		try {
			const filled = await engine.events.read(streamId, {
				afterSeq: lastDeliveredSeq,
				upToSeq: targetSeq,
				direction: "asc",
			});
			for (const item of filled) deliverInOrder(item);
		} catch (error) {
			fail(error);
		}
	};

	const enqueueEvent = (ev: StreamEventRecord) => {
		if (closed || ev.seq <= lastEnqueuedSeq) return;
		lastEnqueuedSeq = ev.seq;
		gapChain = gapChain.then(() => (ev.seq === lastDeliveredSeq + 1 ? deliverInOrder(ev) : fillTo(ev.seq)));
	};

	const unsubCommitted = eventBus.subscribe(streamId, (ev) => {
		if (!hydrated) {
			buffered.push(ev);
			return;
		}
		enqueueEvent(ev);
	});

	void (async () => {
		try {
			const missed = await engine.events.read(streamId, {
				afterSeq: lastDeliveredSeq,
				direction: "asc",
			});
			if (closed) return;
			for (const ev of missed) deliverInOrder(ev);
			if (closed) return;
			lastEnqueuedSeq = lastDeliveredSeq;
			hydrated = true;
			const pending = buffered.splice(0, buffered.length);
			for (const ev of pending) enqueueEvent(ev);
			if (
				options.pollIntervalMs !== undefined &&
				Number.isFinite(options.pollIntervalMs) &&
				options.pollIntervalMs > 0
			) {
				let polling = false;
				pollTimer = setInterval(() => {
					if (polling) return;
					polling = true;
					gapChain = gapChain.then(async () => {
						try {
							if (closed) return;
							const newer = await engine.events.read(streamId, {
								afterSeq: lastDeliveredSeq,
								direction: "asc",
							});
							for (const ev of newer) deliverInOrder(ev);
							lastEnqueuedSeq = Math.max(lastEnqueuedSeq, lastDeliveredSeq);
						} catch (error) {
							fail(error);
						} finally {
							polling = false;
						}
					});
				}, options.pollIntervalMs);
				pollTimer.unref?.();
			}
		} catch (error) {
			fail(error);
		}
	})();

	return {
		unsubscribe() {
			closed = true;
			clearPoll();
			unsubCommitted();
			unsubStream();
			buffered.length = 0;
		},
	};
}

interface SeqRange {
	start: number;
	end: number;
}

export class ConversationTranscript {
	private readonly engine: EvuEngine;
	private readonly streamId: StreamId;
	private readonly pageSize: number;
	private _entries: StreamEventRecord[] = [];
	private _ranges: SeqRange[] = [];
	private _hasOlder = false;
	private _hasNewer = false;
	private queue: Promise<unknown> = Promise.resolve();
	private readonly inFlightGaps = new Map<string, Promise<readonly StreamEventRecord[]>>();

	constructor(engine: EvuEngine, streamId: StreamId, options: { readonly pageSize?: number } = {}) {
		this.engine = engine;
		this.streamId = streamId;
		const rawPageSize = options.pageSize ?? 50;
		this.pageSize = Number.isFinite(rawPageSize) ? Math.max(1, Math.floor(rawPageSize)) : 50;
	}

	private serialize<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.queue.then(fn, fn);
		this.queue = next.then(
			() => undefined,
			() => undefined,
		);
		return next;
	}

	private addRange(start: number, end: number): void {
		if (start > end) return;
		this._ranges.push({ start, end });
		this._ranges.sort((a, b) => a.start - b.start);
		const merged: SeqRange[] = [];
		for (const range of this._ranges) {
			const prev = merged.at(-1);
			if (prev && range.start <= prev.end + 1) {
				prev.end = Math.max(prev.end, range.end);
			} else {
				merged.push({ start: range.start, end: range.end });
			}
		}
		this._ranges = merged;
	}

	private mergeEntries(records: readonly StreamEventRecord[], explicitRange?: SeqRange): void {
		const bySeq = new Map<number, StreamEventRecord>();
		for (const ev of this._entries) bySeq.set(ev.seq, ev);
		for (const ev of records) bySeq.set(ev.seq, ev);
		this._entries = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
		if (explicitRange) {
			this.addRange(explicitRange.start, explicitRange.end);
		} else if (records.length > 0) {
			const sorted = [...records].sort((a, b) => a.seq - b.seq);
			let runStart = sorted[0]!.seq;
			let runEnd = runStart;
			for (let i = 1; i < sorted.length; i++) {
				const seq = sorted[i]!.seq;
				if (seq <= runEnd + 1) {
					runEnd = Math.max(runEnd, seq);
				} else {
					this.addRange(runStart, runEnd);
					runStart = seq;
					runEnd = seq;
				}
			}
			this.addRange(runStart, runEnd);
		}
	}

	get entries(): readonly StreamEventRecord[] {
		return this._entries;
	}

	get items(): readonly TranscriptItem[] {
		const out: TranscriptItem[] = [];
		const firstRange = this._ranges[0];
		if (this._hasOlder && firstRange && firstRange.start > 1) {
			out.push({ kind: "earlier", upTo: firstRange.start - 1 });
		}
		const bySeq = new Map<number, StreamEventRecord>();
		for (const ev of this._entries) bySeq.set(ev.seq, ev);
		for (let r = 0; r < this._ranges.length; r++) {
			const range = this._ranges[r]!;
			if (r > 0) {
				const prev = this._ranges[r - 1]!;
				out.push({ kind: "gap", after: prev.end, upTo: range.start - 1 });
			}
			for (let seq = range.start; seq <= range.end; seq++) {
				const entry = bySeq.get(seq);
				if (entry) out.push({ kind: "entry", entry });
			}
		}
		return out;
	}

	get hasOlder(): boolean {
		return this._hasOlder;
	}

	get hasNewer(): boolean {
		return this._hasNewer;
	}

	merge(source: readonly StreamEventRecord[] | ConversationView): readonly TranscriptItem[] {
		if (Array.isArray(source)) {
			this.mergeEntries(source);
			return this.items;
		}
		const view = source as ConversationView;
		if (view.window) {
			const prevMin = this._ranges[0]?.start;
			const prevMax = this._ranges.at(-1)?.end;
			if (view.window.fromSeq > 0 && view.window.toSeq >= view.window.fromSeq) {
				this.mergeEntries(view.events, { start: view.window.fromSeq, end: view.window.toSeq });
			}
			if (prevMin === undefined || (view.window.fromSeq > 0 && view.window.fromSeq <= prevMin)) {
				this._hasOlder = view.window.hasEarlier;
			}
			if (prevMax === undefined || view.window.toSeq >= prevMax) {
				this._hasNewer = view.window.hasLater;
			}
		} else {
			this._hasOlder = false;
			this._hasNewer = false;
			this.mergeEntries(view.events);
		}
		return this.items;
	}

	loadLatest(): Promise<readonly StreamEventRecord[]> {
		return this.serialize(async () => {
			const desc = await this.engine.events.read(this.streamId, {
				direction: "desc",
				limit: this.pageSize + 1,
			});
			this._hasOlder = desc.length > this.pageSize;
			this._hasNewer = false;
			const page = desc.slice(0, this.pageSize).reverse();
			this._entries = [...page];
			this._ranges = page.length > 0 ? [{ start: page[0]!.seq, end: page.at(-1)!.seq }] : [];
			return this._entries;
		});
	}

	loadOlder(): Promise<readonly StreamEventRecord[]> {
		return this.serialize(async () => {
			const earliest = this._entries[0]?.seq;
			if (earliest === undefined || earliest <= 1) {
				this._hasOlder = false;
				return [];
			}
			const desc = await this.engine.events.read(this.streamId, {
				upToSeq: earliest - 1,
				direction: "desc",
				limit: this.pageSize + 1,
			});
			this._hasOlder = desc.length > this.pageSize;
			const page = desc.slice(0, this.pageSize).reverse();
			this.mergeEntries(
				page,
				page.length > 0 ? { start: page[0]!.seq, end: earliest - 1 } : { start: 1, end: earliest - 1 },
			);
			return page;
		});
	}

	loadNewer(): Promise<readonly StreamEventRecord[]> {
		return this.serialize(async () => {
			const latest = this._entries.at(-1)?.seq ?? 0;
			const asc = await this.engine.events.read(this.streamId, {
				afterSeq: latest,
				direction: "asc",
				limit: this.pageSize + 1,
			});
			this._hasNewer = asc.length > this.pageSize;
			const page = asc.slice(0, this.pageSize);
			if (page.length > 0) {
				this.mergeEntries(page, { start: latest + 1, end: page.at(-1)!.seq });
			}
			return page;
		});
	}

	gapFill(fromSeq: number, toSeq: number): Promise<readonly StreamEventRecord[]> {
		const start = Math.max(1, Math.floor(requireFiniteNumber(fromSeq, "fromSeq")));
		const end = Math.floor(requireFiniteNumber(toSeq, "toSeq"));
		const key = `${start}:${end}`;
		const existing = this.inFlightGaps.get(key);
		if (existing) return existing;
		const op = this.serialize(async () => {
			const events = await this.engine.events.read(this.streamId, {
				afterSeq: Math.max(0, start - 1),
				upToSeq: end,
				direction: "asc",
			});
			this.mergeEntries(events, { start, end });
			return events;
		}).finally(() => {
			this.inFlightGaps.delete(key);
		});
		this.inFlightGaps.set(key, op);
		return op;
	}

	fillGap(gap: { readonly after: number; readonly upTo: number }): Promise<readonly StreamEventRecord[]> {
		return this.gapFill(gap.after + 1, gap.upTo);
	}

	resume(afterSeq?: number): Promise<readonly StreamEventRecord[]> {
		const explicitCursor =
			afterSeq !== undefined ? Math.max(0, Math.floor(requireFiniteNumber(afterSeq, "afterSeq"))) : undefined;
		return this.serialize(async () => {
			const cursor = explicitCursor ?? this._entries.at(-1)?.seq ?? 0;
			const newer = await this.engine.events.read(this.streamId, {
				afterSeq: cursor,
				direction: "asc",
			});
			this._hasNewer = false;
			if (newer.length > 0) {
				this.mergeEntries(newer, { start: cursor + 1, end: newer.at(-1)!.seq });
			}
			return newer;
		});
	}
}
