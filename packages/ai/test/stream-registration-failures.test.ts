import { getEventListeners } from "node:events";
import { afterEach, expect, test, vi } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { AssistantMessageEvent } from "../src/types.ts";
import { raceWithAbortSignal } from "../src/utils/abort.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { retryAssistantCall } from "../src/utils/retry.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

test("cancellation during listener registration releases the listener and preserves the reason", async () => {
	const controller = new AbortController();
	const reason = new Error("Caller cancelled during registration");
	const operation = Promise.withResolvers<number>();
	const register = controller.signal.addEventListener.bind(controller.signal);
	vi.spyOn(controller.signal, "addEventListener").mockImplementation((...args) => {
		register(...args);
		controller.abort(reason);
	});
	await expect(raceWithAbortSignal(operation.promise, controller.signal)).rejects.toBe(reason);
	expect(getEventListeners(controller.signal, "abort")).toEqual([]);
	operation.resolve(42);
	await expect(operation.promise).resolves.toBe(42);
});

test("a failure to attach cancellation rejects a retry without calling the provider again", async () => {
	vi.useFakeTimers();
	const controller = new AbortController();
	const cause = new Error("Cannot register cancellation");
	vi.spyOn(controller.signal, "addEventListener").mockImplementationOnce(() => {
		throw cause;
	});
	const failure = fauxAssistantMessage([], { stopReason: "error", errorMessage: "503 service unavailable" });
	const provider = vi.fn(async () => failure);
	const finished = vi.fn();
	await expect(
		retryAssistantCall(provider, { enabled: true, maxRetries: 2, baseDelayMs: 10 }, controller.signal, {
			onRetryFinished: finished,
		}),
	).rejects.toBe(cause);
	expect(provider).toHaveBeenCalledOnce();
	expect(finished).toHaveBeenCalledExactlyOnceWith(false, 1, "503 service unavailable");
	await vi.advanceTimersByTimeAsync(10);
	expect(provider).toHaveBeenCalledOnce();
	expect(vi.getTimerCount()).toBe(0);
});

test("a final event whose discriminator changes during delivery is rejected", async () => {
	const stream = new AssistantMessageEventStream();
	const event: AssistantMessageEvent = { type: "done", reason: "stop", message: fauxAssistantMessage([]) };
	let reads = 0;
	Object.defineProperty(event, "type", { get: () => (++reads <= 2 ? "done" : "start") });
	expect(() => stream.push(event)).toThrow("Unexpected event type for final result");
	expect(await stream[Symbol.asyncIterator]().next()).toEqual({ value: undefined, done: true });
});
