import type { JsonValue } from "@evu/core/json";
import type { EventStore, JsonObject, StreamEvent, StreamId, StreamSink } from "./types.ts";

export function createNoopStreamSink(): StreamSink {
	return {
		emit(): void {},
	};
}

export interface MemoryStreamSink extends StreamSink {
	readonly events: readonly { readonly streamId: StreamId; readonly event: StreamEvent }[];
	eventsFor(streamId: StreamId): readonly StreamEvent[];
	clear(): void;
}

export function createMemoryStreamSink(): MemoryStreamSink {
	const buffer: { readonly streamId: StreamId; readonly event: StreamEvent }[] = [];
	return {
		get events() {
			return [...buffer];
		},
		emit(streamId: StreamId, event: StreamEvent): void {
			buffer.push({ streamId, event });
		},
		eventsFor(streamId: StreamId): readonly StreamEvent[] {
			return buffer.filter((item) => item.streamId === streamId).map((item) => item.event);
		},
		clear(): void {
			buffer.length = 0;
		},
	};
}

export interface BroadcastStreamSink extends StreamSink {
	subscribe(streamId: StreamId, listener: (event: StreamEvent) => void): () => void;
	subscribeAll(listener: (streamId: StreamId, event: StreamEvent) => void): () => void;
}

export interface BroadcastStreamSinkOptions {
	readonly onListenerError?: (error: unknown) => void;
}

export function createBroadcastStreamSink(options: BroadcastStreamSinkOptions = {}): BroadcastStreamSink {
	const byStream = new Map<StreamId, Set<(event: StreamEvent) => void>>();
	const all = new Set<(streamId: StreamId, event: StreamEvent) => void>();
	const reportError = (error: unknown) => {
		try {
			options.onListenerError?.(error);
		} catch {}
	};
	return {
		emit(streamId: StreamId, event: StreamEvent): void {
			const listeners = byStream.get(streamId);
			if (listeners) {
				for (const listener of [...listeners]) {
					try {
						listener(event);
					} catch (error) {
						reportError(error);
					}
				}
			}
			for (const listener of [...all]) {
				try {
					listener(streamId, event);
				} catch (error) {
					reportError(error);
				}
			}
		},
		subscribe(streamId: StreamId, listener: (event: StreamEvent) => void): () => void {
			let set = byStream.get(streamId);
			if (!set) {
				set = new Set();
				byStream.set(streamId, set);
			}
			set.add(listener);
			return () => {
				set.delete(listener);
				if (set.size === 0 && byStream.get(streamId) === set) byStream.delete(streamId);
			};
		},
		subscribeAll(listener: (streamId: StreamId, event: StreamEvent) => void): () => void {
			all.add(listener);
			return () => {
				all.delete(listener);
			};
		},
	};
}

export interface CheckpointingStreamSinkOptions {
	readonly flushIntervalMs?: number;
	readonly snapshotKind?: string;
	readonly onFlushError?: (error: unknown) => void;
}

export interface CheckpointingStreamSink extends StreamSink {
	flush(streamId?: StreamId): Promise<void>;
	drop(streamId: StreamId): void;
	close(): Promise<void>;
}

interface LiveStreamState {
	text: string;
	thinking: string;
	activeTools: Map<string, { readonly name: string; output: string; status: string }>;
	lastPayload: JsonValue | null;
	dirty: boolean;
	generation: number;
	dropped: boolean;
}

const FORBIDDEN_TOOL_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function createCheckpointingStreamSink(
	inner: StreamSink,
	events: Pick<EventStore, "getStream" | "putSnapshot">,
	options: CheckpointingStreamSinkOptions = {},
): CheckpointingStreamSink {
	const flushIntervalMs = options.flushIntervalMs ?? 1000;
	const snapshotKind = options.snapshotKind ?? "live_partial";
	if (!Number.isFinite(flushIntervalMs) || flushIntervalMs < 0) {
		throw new RangeError("flushIntervalMs must be a non-negative finite number");
	}
	const states = new Map<StreamId, LiveStreamState>();
	const timers = new Map<StreamId, ReturnType<typeof setTimeout>>();
	let inflight: Promise<void> = Promise.resolve();
	let closed = false;

	function getState(streamId: StreamId): LiveStreamState {
		let state = states.get(streamId);
		if (!state) {
			state = {
				text: "",
				thinking: "",
				activeTools: new Map(),
				lastPayload: null,
				dirty: false,
				generation: 0,
				dropped: false,
			};
			states.set(streamId, state);
		}
		return state;
	}

	function flushOne(streamId: StreamId, deleteAfterFlush = false): Promise<void> {
		const timer = timers.get(streamId);
		if (timer !== undefined) {
			clearTimeout(timer);
			timers.delete(streamId);
		}
		const state = states.get(streamId);
		if (!state || !state.dirty) return inflight;
		state.dirty = false;
		const capturedGeneration = state.generation;
		const activeToolsObj: Record<string, { readonly name: string; readonly output: string; readonly status: string }> =
			{};
		for (const [id, t] of state.activeTools) {
			if (!FORBIDDEN_TOOL_KEYS.has(id)) {
				activeToolsObj[id] = { name: t.name, output: t.output, status: t.status };
			}
		}
		const snapshot: JsonObject = {
			text: state.text,
			thinking: state.thinking,
			activeTools: activeToolsObj,
			lastPayload: state.lastPayload,
		};
		const task = inflight.then(async () => {
			try {
				if (state.dropped) return;
				const stream = await events.getStream(streamId);
				if (!stream || state.dropped) return;
				await events.putSnapshot(streamId, snapshotKind, Math.max(0, stream.nextSeq - 1), snapshot);
			} catch (error) {
				try {
					options.onFlushError?.(error);
				} catch {}
			} finally {
				if (deleteAfterFlush && states.get(streamId) === state && state.generation === capturedGeneration) {
					states.delete(streamId);
				}
			}
		});
		inflight = task;
		return task;
	}

	function schedule(streamId: StreamId): void {
		if (timers.has(streamId)) return;
		const timer = setTimeout(() => {
			timers.delete(streamId);
			void flushOne(streamId);
		}, flushIntervalMs);
		(timer as { unref?: () => void }).unref?.();
		timers.set(streamId, timer);
	}

	return {
		emit(streamId: StreamId, event: StreamEvent): void {
			inner.emit(streamId, event);
			if (closed) return;
			if (event.type === "text_delta") {
				const state = getState(streamId);
				state.text += event.text;
				state.dirty = true;
				state.generation++;
				schedule(streamId);
			} else if (event.type === "thinking_delta") {
				const state = getState(streamId);
				state.thinking += event.text;
				state.dirty = true;
				state.generation++;
				schedule(streamId);
			} else if (event.type === "tool_start") {
				const state = getState(streamId);
				state.activeTools.set(event.callId, { name: event.name, output: "", status: "running" });
				state.dirty = true;
				state.generation++;
				schedule(streamId);
			} else if (event.type === "tool_output") {
				const state = getState(streamId);
				const tool = state.activeTools.get(event.callId) ?? { name: "", output: "", status: "running" };
				tool.output += event.text;
				state.activeTools.set(event.callId, tool);
				state.dirty = true;
				state.generation++;
				schedule(streamId);
			} else if (event.type === "tool_end") {
				const state = getState(streamId);
				const tool = state.activeTools.get(event.callId);
				if (tool) tool.status = event.status;
				state.dirty = true;
				state.generation++;
				schedule(streamId);
			} else if (event.type === "live_update") {
				const state = getState(streamId);
				state.lastPayload = event.payload;
				state.dirty = true;
				state.generation++;
				schedule(streamId);
			} else if (event.type === "turn_done") {
				const state = getState(streamId);
				state.text = "";
				state.thinking = "";
				state.activeTools.clear();
				state.lastPayload = null;
				state.dirty = true;
				state.generation++;
				void flushOne(streamId, true);
			}
		},
		drop(streamId: StreamId): void {
			const state = states.get(streamId);
			if (state) state.dropped = true;
			const timer = timers.get(streamId);
			if (timer !== undefined) {
				clearTimeout(timer);
				timers.delete(streamId);
			}
			states.delete(streamId);
		},
		async flush(streamId?: StreamId): Promise<void> {
			if (streamId !== undefined) {
				await flushOne(streamId);
				return;
			}
			for (const id of [...states.keys()]) {
				await flushOne(id);
			}
			await inflight;
		},
		async close(): Promise<void> {
			closed = true;
			for (const timer of timers.values()) clearTimeout(timer);
			timers.clear();
			for (const id of [...states.keys()]) {
				await flushOne(id);
			}
			await inflight;
			states.clear();
		},
	};
}
