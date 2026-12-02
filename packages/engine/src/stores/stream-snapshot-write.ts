import type { EventStore } from "../types.ts";

export function attachStreamWriters(
	events: EventStore,
	writers: Required<Pick<EventStore, "tryWriteStreamFork">> & Pick<EventStore, "tryWriteStreamSnapshot">,
): EventStore {
	const { createStream, getStream, getSnapshot, putSnapshot, getRecord, compareAndSetRecord } = events;
	// A wrapper must explicitly opt in when it replaces one of the operations.
	const unwrapped = (candidate: EventStore) =>
		candidate === events &&
		candidate.createStream === createStream &&
		candidate.getStream === getStream &&
		candidate.getSnapshot === getSnapshot &&
		candidate.putSnapshot === putSnapshot;
	if (writers.tryWriteStreamSnapshot) {
		Object.defineProperty(events, "tryWriteStreamSnapshot", {
			get(this: EventStore) {
				return unwrapped(this) ? writers.tryWriteStreamSnapshot : undefined;
			},
		});
	}
	Object.defineProperty(events, "tryWriteStreamFork", {
		get(this: EventStore) {
			return unwrapped(this) && this.getRecord === getRecord && this.compareAndSetRecord === compareAndSetRecord
				? writers.tryWriteStreamFork
				: undefined;
		},
	});
	return events;
}
