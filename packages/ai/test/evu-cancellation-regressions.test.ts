import { getEventListeners } from "node:events";
import { expect, test, vi } from "vitest";
import { evuMessagesApi } from "../src/api/evu/messages.lazy.ts";
import { stream, type EvuMessagesEvent, type EvuMessagesOptions } from "../src/api/evu/messages.ts";
import { createModels, createProvider } from "../src/model-registry.ts";
import type { AssistantMessage, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"ark-messages"> = {
	id: "cancelled-wire",
	name: "Cancelled wire",
	api: "ark-messages",
	provider: "offline",
	baseUrl: "https://offline.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 1000,
	maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 0 }] });
const usage = {
	input: 4,
	output: 2,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 6,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const frames: EvuMessagesEvent[] = [
	{ type: "start" },
	{ type: "text_start", contentIndex: 0 },
	{ type: "text_delta", contentIndex: 0, delta: "Retained text" },
	{ type: "text_end", contentIndex: 0, content: "Retained text" },
	{ type: "done", reason: "stop", usage, responseId: "received" },
];
const encode = (events: EvuMessagesEvent[]) =>
	new TextEncoder().encode(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""));

for (const registry of [false, true]) {
	test.each(["text_delta", "done"])(
		`Evu cancellation on %s prevents success through Models=${registry}`,
		async (phase) => {
			const caller = new AbortController();
			const cancelled = vi.fn();
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(encode(frames));
				},
				cancel: cancelled,
			});
			const options = {
				apiKey: "offline",
				signal: caller.signal,
				fetch: async () => new Response(body),
				onProviderStreamEvent(event) {
					if (typeof event === "object" && event !== null && "type" in event && event.type === phase)
						caller.abort(new Error("Caller cancelled"));
				},
			} satisfies EvuMessagesOptions;
			const models = createModels();
			models.setProvider(
				createProvider({
					id: model.provider,
					models: [model],
					api: evuMessagesApi(),
					auth: { apiKey: { name: "Offline", resolve: async () => ({ auth: { apiKey: "offline" } }) } },
				}),
			);
			const response = registry ? models.streamSimple(model, context, options) : stream(model, context, options);
			const terminal: string[] = [];
			let partial: AssistantMessage | undefined;
			for await (const event of response) {
				if (event.type === "start") partial = event.partial;
				if (event.type === "done" || event.type === "error") terminal.push(event.type);
			}
			const result = await response.result();
			expect(result).toMatchObject({
				stopReason: "aborted",
				errorMessage: "Caller cancelled",
				content: [{ type: "text", text: "Retained text" }],
			});
			if (phase === "done") expect(result).toMatchObject({ usage, responseId: "received" });
			expect(partial?.stopReason).toBe("aborted");
			expect(terminal).toEqual(["error"]);
			expect(cancelled).toHaveBeenCalledOnce();
			expect(body.locked).toBe(false);
			expect(getEventListeners(caller.signal, "abort")).toEqual([]);
		},
	);
}

test("Evu cancellation interrupts a blocked body read and retains its partial answer", async () => {
	const caller = new AbortController();
	let release: () => void = () => {};
	let cancelled = false;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(encode(frames.slice(0, 3)));
			release = () => controller.close();
		},
		cancel() {
			cancelled = true;
		},
	});
	const response = stream(model, context, {
		apiKey: "offline",
		signal: caller.signal,
		fetch: async () => new Response(body),
	});
	const pending = (async () => {
		for await (const event of response) if (event.type === "text_delta") caller.abort(new Error("Reader cancelled"));
		return response.result();
	})();
	const deadline = Promise.withResolvers<undefined>();
	const timer = setTimeout(() => deadline.resolve(undefined), 40);
	try {
		const result = await Promise.race([pending, deadline.promise]);
		expect(result).toMatchObject({ stopReason: "aborted", content: [{ type: "text", text: "Retained text" }] });
	} finally {
		clearTimeout(timer);
		if (!cancelled) release();
		await pending;
	}
	expect(cancelled).toBe(true);
	expect(body.locked).toBe(false);
	expect(getEventListeners(caller.signal, "abort")).toEqual([]);
});

test("Evu preserves cancellation when cleanup rejects before the response observer runs", async () => {
	const caller = new AbortController();
	const requested = Promise.withResolvers<void>();
	const fetched = Promise.withResolvers<Response>();
	const cancel = vi.fn(async () => {
		throw new Error("Response cleanup failed");
	});
	const onResponse = vi.fn();
	const onProviderStreamEvent = vi.fn();
	const pending = stream(model, context, {
		apiKey: "offline",
		signal: caller.signal,
		fetch() {
			requested.resolve();
			return fetched.promise;
		},
		onResponse,
		onProviderStreamEvent,
	}).result();
	await requested.promise;
	fetched.resolve(new Response(new ReadableStream<Uint8Array>({ cancel })));
	await fetched.promise;
	// Let fetch win the response race before cancelling the handoff to the observer.
	await Promise.resolve();
	caller.abort(new Error("Caller cancelled before response observation"));
	expect(await pending).toMatchObject({
		stopReason: "aborted",
		errorMessage: "Caller cancelled before response observation",
		content: [],
	});
	expect(cancel).toHaveBeenCalledOnce();
	expect(onResponse).not.toHaveBeenCalled();
	expect(onProviderStreamEvent).not.toHaveBeenCalled();
});

test.each(["response observer", "stream observer", "HTTP error body"] as const)(
	"Evu cancellation settles while the %s and body cleanup are pending",
	async (phase) => {
		const caller = new AbortController();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const cleanup = Promise.withResolvers<void>();
		const cancel = vi.fn(() => cleanup.promise);
		const wait = () => {
			entered.resolve();
			return release.promise;
		};
		const body = new ReadableStream<Uint8Array>(
			{
				async pull(controller) {
					if (phase === "HTTP error body") {
						await wait();
						if (cancel.mock.calls.length === 0) controller.close();
					} else controller.enqueue(encode(frames));
				},
				cancel,
			},
			{ highWaterMark: 0 },
		);
		const response = stream(model, context, {
			apiKey: "offline",
			signal: caller.signal,
			fetch: async () => new Response(body, { status: phase === "HTTP error body" ? 503 : 200 }),
			onResponse() {
				if (phase === "response observer") return wait();
			},
			onProviderStreamEvent(raw) {
				if (phase === "stream observer" && raw && typeof raw === "object" && "type" in raw && raw.type === "text_end")
					return wait();
			},
		});
		const pending = response.result();
		try {
			await entered.promise;
			caller.abort(new Error("Caller stopped waiting"));
			const beforeRelease = await Promise.race([
				pending,
				new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined))),
			]);
			expect(beforeRelease).toMatchObject({
				stopReason: "aborted",
				errorMessage: "Caller stopped waiting",
				content: phase === "stream observer" ? [{ type: "text", text: "Retained text" }] : [],
			});
			expect(cancel).toHaveBeenCalledOnce();
			expect(body.locked).toBe(false);
			expect(getEventListeners(caller.signal, "abort")).toEqual([]);
		} finally {
			release.resolve();
			if (cancel.mock.calls.length > 0) cleanup.reject(new Error("Late body cleanup rejection"));
			else cleanup.resolve();
			await pending;
		}
		expect((await response.result()).stopReason).toBe("aborted");
	},
);

test("synchronous cancellation from a pending stream observer retains the terminal metadata", async () => {
	const caller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const response = stream(model, context, {
		apiKey: "offline",
		signal: caller.signal,
		fetch: async () => new Response(encode(frames)),
		onProviderStreamEvent(raw) {
			if (raw && typeof raw === "object" && "type" in raw && raw.type === "done") {
				caller.abort(new Error("Terminal observer cancelled"));
				entered.resolve();
				return release.promise;
			}
		},
	});
	const pending = response.result();
	try {
		await entered.promise;
		const beforeRelease = await Promise.race([
			pending,
			new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined))),
		]);
		expect(beforeRelease).toMatchObject({
			stopReason: "aborted",
			errorMessage: "Terminal observer cancelled",
			responseId: "received",
			usage,
			content: [{ type: "text", text: "Retained text" }],
		});
	} finally {
		release.reject(new Error("Late observer rejection"));
		await pending;
	}
	expect((await response.result()).errorMessage).toBe("Terminal observer cancelled");
});

test.each([false, true])("an active signal preserves HTTP diagnostics with a body=%s", async (withBody) => {
	const bytes = new TextEncoder().encode("Café");
	const body = withBody
		? new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(bytes.subarray(0, 4));
					controller.enqueue(bytes.subarray(4));
					controller.close();
				},
			})
		: null;
	const result = await stream(model, context, {
		apiKey: "offline",
		signal: new AbortController().signal,
		fetch: async () => new Response(body, { status: 503 }),
	}).result();
	expect(result).toMatchObject({
		stopReason: "error",
		diagnostics: [{ type: "evu_messages_response_failure", details: { status: 503, body: withBody ? "Café" : "" } }],
	});
});

test("Evu cancellation releases a pending payload hook before dispatch", async () => {
	const caller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<unknown>();
	const fetch = vi.fn(async () => new Response(encode(frames)));
	const result = stream(model, context, {
		apiKey: "offline",
		signal: caller.signal,
		onPayload() {
			entered.resolve();
			return release.promise;
		},
		fetch,
	}).result();
	try {
		await entered.promise;
		caller.abort(new Error("Caller cancelled the payload"));
		expect(
			await Promise.race([result, new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined)))]),
		).toMatchObject({ stopReason: "aborted", errorMessage: "Caller cancelled the payload" });
	} finally {
		release.resolve({ ignored: true });
		await result;
	}
	expect(fetch).not.toHaveBeenCalled();
	expect(getEventListeners(caller.signal, "abort")).toEqual([]);
});

test("an already cancelled Evu call skips its payload hook and transport", async () => {
	const fetch = vi.fn(async () => new Response(encode(frames)));
	const onPayload = vi.fn();
	const result = await stream(model, context, {
		apiKey: "offline",
		signal: AbortSignal.abort(),
		fetch,
		onPayload,
	}).result();
	expect(result.stopReason).toBe("aborted");
	expect(onPayload).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
});

test("Evu cancellation during request serialization skips transport", async () => {
	const caller = new AbortController();
	const fetch = vi.fn(async () => new Response(encode(frames)));
	const result = await stream(model, context, {
		apiKey: "offline",
		signal: caller.signal,
		fetch,
		onPayload: () => ({
			toJSON() {
				caller.abort(new Error("Serialization cancelled"));
				return {};
			},
		}),
	}).result();
	expect(result).toMatchObject({ stopReason: "aborted", errorMessage: "Serialization cancelled" });
	expect(fetch).not.toHaveBeenCalled();
});
