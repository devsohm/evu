import { describe, expect, it, vi } from "vitest";
import { asStreamId, createBroadcastStreamSink, createDirectEngine, memoryStore } from "@evu/engine";
import {
	CommittedEventBus,
	createEvu,
	createUserEvent,
	subscribeToConversation,
	type EvuSubscribeOptions,
} from "../src/index.ts";

const callbacks = ["onEvent", "onStreamEvent", "onLiveUpdate"] as const;

it("releases polling when a subscription unsubscribes during hydration", async () => {
	const evu = await createEvu({ durable: false });
	try {
		const stream = await evu.createConversation();
		await evu.submit(stream, "hydrated", { kind: "write" });
		vi.useFakeTimers();
		const delivered = Promise.withResolvers<void>();
		const subscription = evu.subscribe(stream, {
			pollIntervalMs: 20,
			onEvent() {
				subscription.unsubscribe();
				delivered.resolve();
			},
		});
		await delivered.promise;
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
		await evu.close();
	}
});

async function fixture(callback: (typeof callbacks)[number]) {
	const engine = createDirectEngine(memoryStore());
	const streamId = asStreamId("async-subscription");
	await engine.events.createStream(streamId);
	const sink = createBroadcastStreamSink();
	const bus = new CommittedEventBus();
	const subscriptions: ReturnType<typeof subscribeToConversation>[] = [];
	let published = 0;
	return {
		subscribe(listener: () => unknown, onError?: (error: unknown) => void) {
			const options: EvuSubscribeOptions = { [callback]: listener, onError };
			const subscription = subscribeToConversation(engine, streamId, sink, bus, options);
			subscriptions.push(subscription);
			return subscription;
		},
		async publish() {
			if (callback === "onEvent") {
				const range = await engine.events.append(streamId, [createUserEvent(String(++published), published)]);
				bus.publish(streamId, await engine.events.read(streamId, { afterSeq: range.firstSeq - 1 }));
			} else {
				sink.emit(streamId, { type: "live_update", payload: { step: ++published } });
			}
		},
		async close() {
			for (const subscription of subscriptions) subscription.unsubscribe();
			await engine.close?.();
		},
	};
}

describe.each(callbacks)("%s subscription callbacks", (callback) => {
	it("reports an asynchronous rejection while other callbacks keep advancing in invocation order", async () => {
		const app = await fixture(callback);
		const gate = Promise.withResolvers<void>();
		const failure = new Error("async subscriber failed");
		const calls: number[] = [];
		const healthy: number[] = [];
		const errors: unknown[] = [];
		app.subscribe(
			() => {
				const call = calls.push(calls.length + 1);
				return call === 1
					? gate.promise.then(() => {
							throw failure;
						})
					: Promise.resolve();
			},
			(error) => errors.push(error),
		);
		app.subscribe(async () => {
			healthy.push(healthy.length + 1);
		});
		try {
			await app.publish();
			await app.publish();
			await expect.poll(() => calls).toEqual([1, 2]);
			await expect.poll(() => healthy).toEqual([1, 2]);
			expect(errors).toEqual([]);
			gate.resolve();
			await expect.poll(() => errors, { timeout: 300 }).toEqual([failure]);
			await app.publish();
			await expect.poll(() => calls).toEqual([1, 2, 3]);
			await expect.poll(() => healthy).toEqual([1, 2, 3]);
		} finally {
			gate.resolve();
			await app.close();
		}
	});

	it("keeps async successes and non-Promise return values compatible", async () => {
		const app = await fixture(callback);
		const gate = Promise.withResolvers<void>();
		const calls: number[] = [];
		const completed: number[] = [];
		const synchronous: number[] = [];
		const errors: unknown[] = [];
		app.subscribe(
			() => {
				const call = calls.push(calls.length + 1);
				return (call === 1 ? gate.promise : Promise.resolve()).then(() => {
					completed.push(call);
				});
			},
			(error) => errors.push(error),
		);
		const sync = app.subscribe(
			() => synchronous.push(synchronous.length + 1),
			(error) => errors.push(error),
		);
		app.subscribe(
			() => ({ then: "ordinary data" }),
			(error) => errors.push(error),
		);
		try {
			await app.publish();
			await app.publish();
			await expect.poll(() => calls).toEqual([1, 2]);
			await expect.poll(() => completed).toEqual([2]);
			expect(synchronous).toEqual([1, 2]);
			gate.resolve();
			await expect.poll(() => completed).toEqual([2, 1]);
			expect(errors).toEqual([]);
			sync.unsubscribe();
			await app.publish();
			await expect.poll(() => calls).toEqual([1, 2, 3]);
			expect(synchronous).toEqual([1, 2]);
		} finally {
			gate.resolve();
			await app.close();
		}
	});

	it.each(["sync", "async"] as const)(
		"contains a %s error callback failure without reporting recursively",
		async (kind) => {
			const app = await fixture(callback);
			const failure = new Error("listener failed");
			const reportFailure = new Error("reporter failed");
			const errors: unknown[] = [];
			const healthy: number[] = [];
			app.subscribe(
				() => {
					throw failure;
				},
				(error) => {
					errors.push(error);
					if (kind === "sync") throw reportFailure;
					return Promise.reject(reportFailure);
				},
			);
			app.subscribe(() => healthy.push(healthy.length + 1));
			try {
				await app.publish();
				await expect.poll(() => healthy).toEqual([1]);
				await expect.poll(() => errors).toEqual([failure]);
				await app.publish();
				await expect.poll(() => healthy).toEqual([1, 2]);
				await expect.poll(() => errors).toEqual([failure, failure]);
			} finally {
				await app.close();
			}
		},
	);
});
