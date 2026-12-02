import { getEventListeners } from "node:events";
import { setImmediate } from "node:timers/promises";
import type { GenerateContentParameters } from "@google/genai";
import { afterEach, expect, test, vi } from "vitest";
import { stream as google } from "../src/api/google/generative-ai.ts";
import { stream as vertex } from "../src/api/google/vertex.ts";
import type { GoogleOptions } from "../src/api/shared/options.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"google-generative-ai"> = {
	id: "gemini-timeout",
	name: "Google timeout",
	api: "google-generative-ai",
	provider: "offline",
	baseUrl: "https://offline.invalid/v1",
	reasoning: false,
	input: ["text"],
	contextWindow: 1000,
	maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] });
const encode = (finished: boolean) =>
	new TextEncoder().encode(
		`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: [{ text: "Retained" }] }, ...(finished ? { finishReason: "STOP" } : {}) }] })}\n\n`,
	);

afterEach(() => vi.useRealTimers());

for (const api of ["google", "vertex"] as const) {
	const invoke = (options: GoogleOptions) =>
		api === "google" ? google(model, context, options) : vertex({ ...model, api: "google-vertex" }, context, options);

	test.each(["caller", "replacement"] as const)(
		`${api} releases a pending raw observer on %s cancellation`,
		async (cancelledBy) => {
			const caller = new AbortController();
			const replacement = new AbortController();
			const reason = new Error(`${cancelledBy} stopped waiting for the observer`);
			const entered = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const cancel = vi.fn();
			let observed = 0;
			let close = () => {};
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encode(false));
					controller.enqueue(encode(true));
					close = () => controller.close();
				},
				cancel,
			});
			let settled = false;
			const pending = invoke({
				apiKey: "offline",
				signal: caller.signal,
				onPayload:
					cancelledBy === "replacement"
						? (payload) => {
								const request = payload as GenerateContentParameters;
								return { ...request, config: { ...request.config, abortSignal: replacement.signal } };
							}
						: undefined,
				fetch: async () => new Response(body),
				async onProviderStreamEvent() {
					if (++observed === 2) {
						entered.resolve();
						await release.promise;
					}
				},
			})
				.result()
				.then((result) => {
					settled = true;
					return result;
				});
			try {
				await entered.promise;
				const selected = cancelledBy === "caller" ? caller : replacement;
				selected.abort(reason);
				await setImmediate();
				expect(settled).toBe(true);
				expect(body.locked).toBe(false);
				expect(cancel).toHaveBeenCalledOnce();
			} finally {
				release.resolve();
				if (!cancel.mock.calls.length) close();
				await pending;
			}
			expect(caller.signal.aborted).toBe(cancelledBy === "caller");
			expect(await pending).toMatchObject({
				stopReason: cancelledBy === "caller" ? "aborted" : "error",
				errorMessage: reason.message,
				content: [{ type: "text", text: "Retained" }],
			});
		},
	);

	test(`${api} keeps cancellation when a late response fails to close`, async () => {
		const caller = new AbortController();
		const entered = Promise.withResolvers<void>();
		const returned = Promise.withResolvers<Response>();
		const cancelled = Promise.withResolvers<void>();
		const onProviderStreamEvent = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			async cancel() {
				cancelled.resolve();
				throw new Error("Late response cleanup failed");
			},
		});
		const pending = invoke({
			apiKey: "offline",
			signal: caller.signal,
			onProviderStreamEvent,
			fetch() {
				entered.resolve();
				return returned.promise;
			},
		}).result();
		await entered.promise;
		caller.abort(new Error("Caller cancelled before headers"));
		expect(await pending).toMatchObject({ stopReason: "aborted", errorMessage: "Caller cancelled before headers" });
		returned.resolve(new Response(body));
		await cancelled.promise;
		await setImmediate();
		expect(onProviderStreamEvent).not.toHaveBeenCalled();
	});

	test.each([
		{ cancelFrom: "caller", replaceSignal: false, stopReason: "aborted" },
		{ cancelFrom: "caller", replaceSignal: true, stopReason: "aborted" },
		{ cancelFrom: "payload", replaceSignal: true, stopReason: "error" },
	])(
		`${api} cancels from $cancelFrom after payload replacement with a second signal=$replaceSignal`,
		async ({ cancelFrom, replaceSignal, stopReason }) => {
			const caller = new AbortController();
			const replacement = new AbortController();
			const entered = Promise.withResolvers<void>();
			const cancellation = new Error("Wire request cancelled");
			let wireSignal: AbortSignal | null | undefined;
			let close = () => {};
			const source = invoke({
				apiKey: "offline",
				signal: caller.signal,
				onPayload: (payload) => ({
					...(payload as object),
					config: { temperature: 0.5, ...(replaceSignal ? { abortSignal: replacement.signal } : {}) },
				}),
				onProviderStreamEvent: () => entered.resolve(),
				fetch: async (_url, init) => {
					wireSignal = init?.signal;
					expect(JSON.parse(String(init?.body))).toMatchObject({ generationConfig: { temperature: 0.5 } });
					return new Response(
						new ReadableStream({
							start(controller) {
								controller.enqueue(encode(false));
								close = () => controller.close();
								wireSignal?.addEventListener("abort", () => controller.error(cancellation), { once: true });
							},
						}),
					);
				},
			});
			await Promise.race([entered.promise, source.result()]);
			const [selected, other] = cancelFrom === "caller" ? [caller, replacement] : [replacement, caller];
			selected.abort();
			const wireAborted = wireSignal?.aborted;
			if (!wireAborted) close();
			expect(await source.result()).toMatchObject({
				stopReason,
				content: [{ type: "text", text: "Retained" }],
				errorMessage: cancellation.message,
			});
			expect(wireAborted).toBe(true);
			expect(other.signal.aborted).toBe(false);
		},
	);

	test.each(["headers", "body"])(`${api} times out a stalled %s operation and releases its caller`, async (phase) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const caller = new AbortController();
		const entered = Promise.withResolvers<void>();
		let release = () => {};
		const source = invoke({
			apiKey: "offline",
			maxRetries: 0,
			timeoutMs: 20,
			signal: caller.signal,
			onProviderStreamEvent() {
				if (phase === "body") entered.resolve();
			},
			fetch: async (_url, init) => {
				const signal = init?.signal;
				if (phase === "headers") {
					entered.resolve();
					return new Promise<Response>((resolve, reject) => {
						release = () => resolve(new Response(encode(true)));
						if (signal?.aborted) reject(signal.reason);
					});
				}
				let finished = false;
				return new Response(
					new ReadableStream<Uint8Array>({
						start(controller) {
							controller.enqueue(encode(false));
							release = () => {
								if (finished) return;
								finished = true;
								controller.close();
							};
							signal?.addEventListener(
								"abort",
								() => {
									if (finished) return;
									finished = true;
									controller.error(signal.reason);
								},
								{ once: true },
							);
						},
					}),
				);
			},
		});
		let settled = false;
		const pending = source.result().then((result) => {
			settled = true;
			return result;
		});
		await entered.promise;
		await vi.advanceTimersByTimeAsync(20);
		const metDeadline = settled;
		release();
		const result = await pending;
		expect(metDeadline).toBe(true);
		expect(result).toMatchObject({ stopReason: "error", errorMessage: "Request timed out after 20ms" });
		if (phase === "body") expect(result.content).toEqual([{ type: "text", text: "Retained" }]);
		expect(caller.signal.aborted).toBe(false);
		expect(getEventListeners(caller.signal, "abort")).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	test.each(["complete", "cancel"])(`${api} releases its deadline after %s`, async (outcome) => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const caller = new AbortController();
		const source = invoke({
			apiKey: "offline",
			maxRetries: 0,
			timeoutMs: 1000,
			signal: caller.signal,
			fetch: async (_url, init) => {
				if (outcome === "cancel") {
					caller.abort(new Error("Caller cancelled"));
					init?.signal?.throwIfAborted();
				}
				return new Response(encode(true));
			},
		});
		expect((await source.result()).stopReason).toBe(outcome === "cancel" ? "aborted" : "stop");
		expect(getEventListeners(caller.signal, "abort")).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
		await vi.advanceTimersByTimeAsync(1000);
		expect(caller.signal.aborted).toBe(outcome === "cancel");
	});

	test.each([-1, Number.NaN, Number.POSITIVE_INFINITY])(
		`${api} rejects an invalid deadline %s before transport`,
		async (timeoutMs) => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
			const fetch = vi.fn(async () => new Response(encode(true)));
			const result = await invoke({ apiKey: "offline", timeoutMs, fetch }).result();
			expect(result).toMatchObject({ stopReason: "error", errorMessage: `Invalid timeoutMs: ${String(timeoutMs)}` });
			expect(fetch).not.toHaveBeenCalled();
			expect(vi.getTimerCount()).toBe(0);
		},
	);

	test(`${api} applies a zero deadline to a pending request`, async () => {
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<Response>();
		const response = invoke({
			apiKey: "offline",
			maxRetries: 0,
			timeoutMs: 0,
			fetch: async () => {
				entered.resolve();
				return release.promise;
			},
		});
		await entered.promise;
		await vi.advanceTimersByTimeAsync(0);
		expect(await response.result()).toMatchObject({ stopReason: "error", errorMessage: "Request timed out after 0ms" });
		release.resolve(new Response(encode(true)));
		expect(vi.getTimerCount()).toBe(0);
	});
}
