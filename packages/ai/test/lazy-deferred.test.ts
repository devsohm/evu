import { expect, test, vi } from "vitest";
import { lazyApi, lazyStream } from "../src/api/shared/lazy.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { DeferredHandle, Model, ProviderStreams } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"faux"> = {
	id: "lazy-deferred",
	name: "Lazy deferred",
	api: "faux",
	provider: "faux",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	contextWindow: 100,
	maxTokens: 10,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const handle: DeferredHandle = { api: "faux", provider: "faux", modelId: model.id, id: "saved-response" };
const context = normalizeContext({ messages: [] });
const response = fauxAssistantMessage("Saved answer");
function immediate(): AssistantMessageEventStream {
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "done", reason: "stop", message: response });
	stream.end(response);
	return stream;
}
const ordinary: ProviderStreams = { stream: immediate, streamSimple: immediate };

test("a missing deferred fetch implementation returns a terminal error without calling ordinary streaming", async () => {
	const stream = vi.fn(immediate);
	const api = lazyApi(async () => ({ stream, streamSimple: stream }), { fetchDeferred: true });
	if (!api.fetchDeferred) throw new Error("The advertised fetch operation must exist");
	const result = await api.fetchDeferred(model, handle).result();
	expect(result).toMatchObject({
		stopReason: "error",
		errorMessage: "API does not support deferred responses",
		content: [],
	});
	expect(stream).not.toHaveBeenCalled();
});

test("a missing deferred cancellation implementation rejects without pretending the response was cancelled", async () => {
	const api = lazyApi(async () => ordinary, { cancelDeferred: true });
	if (!api.cancelDeferred) throw new Error("The advertised cancellation operation must exist");
	await expect(api.cancelDeferred(model, handle)).rejects.toThrow("API cannot cancel deferred responses");
});

test("deferred fetch and cancellation retain their saved handle and caller options after loading", async () => {
	const fetchDeferred = vi.fn(immediate);
	const cancelDeferred = vi.fn(async () => {});
	const load = vi.fn(async (): Promise<ProviderStreams> => ({ ...ordinary, fetchDeferred, cancelDeferred }));
	const api = lazyApi(load, { fetchDeferred: true, cancelDeferred: true });
	const options = { signal: new AbortController().signal };
	expect(load).not.toHaveBeenCalled();
	if (!api.fetchDeferred || !api.cancelDeferred) throw new Error("Both deferred operations must exist");
	expect(await api.fetchDeferred(model, handle, options).result()).toBe(response);
	await api.cancelDeferred(model, handle, options);
	expect(fetchDeferred).toHaveBeenCalledExactlyOnceWith(model, handle, options);
	expect(cancelDeferred).toHaveBeenCalledExactlyOnceWith(model, handle, options);
});

test("a completed source notifies its result observer once even if that observer throws", async () => {
	const onResult = vi.fn(() => {
		throw new Error("Result observer refused");
	});
	const stream = lazyStream(model, async () => immediate(), { onResult });
	expect(await stream.result()).toBe(response);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(onResult).toHaveBeenCalledExactlyOnceWith(response);
});

test.each(["start", "done", "setup"] as const)("an event observer failure during %s settles once", async (stage) => {
	const onEvent = vi.fn(() => {
		throw new Error("Event observer refused");
	});
	const onResult = vi.fn();
	const stream = lazyStream(
		model,
		async () => {
			if (stage === "setup") throw new Error("Provider failed to load");
			if (stage === "done") return immediate();
			return {
				async *[Symbol.asyncIterator]() {
					yield { type: "start", partial: response } as const;
				},
			};
		},
		{ onEvent, onResult },
	);
	const events: string[] = [];
	for await (const event of stream) events.push(event.type);
	const result = await stream.result();
	await new Promise<void>((resolve) => setImmediate(resolve));
	if (stage === "done") {
		expect(result).toBe(response);
		expect(events).toEqual(["done"]);
	} else {
		expect(result).toMatchObject({
			stopReason: "error",
			errorMessage: stage === "start" ? "Event observer refused" : "Provider failed to load",
		});
		expect(events).toEqual(stage === "start" ? ["start", "error"] : ["error"]);
	}
	expect(onEvent).toHaveBeenCalledOnce();
	expect(onResult).toHaveBeenCalledExactlyOnceWith(result);
});

test("a non-Error loading rejection becomes an inspectable terminal result", async () => {
	const api = lazyApi(async () => {
		throw "Provider module is unavailable";
	});
	expect(await api.stream(model, context).result()).toMatchObject({
		stopReason: "error",
		errorMessage: "Provider module is unavailable",
		content: [],
	});
});

test("a plain async iterable completes from its terminal event without a result method", async () => {
	const onResult = vi.fn();
	const stream = lazyStream(
		model,
		async () =>
			(async function* () {
				yield { type: "done", reason: "stop", message: response } as const;
			})(),
		{ onResult },
	);
	expect(await stream.result()).toBe(response);
	await new Promise<void>((resolve) => setImmediate(resolve));
	expect(onResult).toHaveBeenCalledExactlyOnceWith(response);
});

test("a plain async iterable that ends without a result emits a terminal error", async () => {
	const onResult = vi.fn();
	const stream = lazyStream(model, async () => ({ async *[Symbol.asyncIterator]() {} }), { onResult });
	const events: string[] = [];
	for await (const event of stream) events.push(event.type);
	expect(events).toEqual(["error"]);
	const result = await stream.result();
	expect(result).toMatchObject({
		stopReason: "error",
		errorMessage: "Provider stream ended without a result",
		usage: { totalTokens: 0 },
	});
	expect(onResult).toHaveBeenCalledExactlyOnceWith(result);
});
