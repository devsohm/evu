import { expect, test, vi } from "vitest";
import { createFauxCore, fauxAssistantMessage, fauxProvider, type FauxContentBlock } from "../src/providers/faux.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const context = normalizeContext({ messages: [] });

test("cancelling while the scripted response resolves emits only an aborted terminal event", async () => {
	const provider = fauxProvider(),
		cancel = new AbortController(),
		entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	provider.setResponses([
		async () => {
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage("Must not stream");
		},
	]);
	const source = provider.provider.streamSimple(provider.getModel(), context, { signal: cancel.signal });
	await entered.promise;
	cancel.abort();
	release.resolve();
	const seen: string[] = [];
	for await (const event of source) seen.push(event.type);
	expect(seen).toEqual(["error"]);
	expect(await source.result()).toMatchObject({
		stopReason: "aborted",
		content: [],
		errorMessage: "Request was aborted",
	});
	expect(provider.getPendingResponseCount()).toBe(0);
});

test("cancellation at each launch microtask preserves a content prefix and exactly one terminal event", async () => {
	const blocks: FauxContentBlock[] = [
		{ type: "text", text: "First" },
		{ type: "thinking", thinking: "Checked" },
		{ type: "text", text: "Last" },
	];
	const endings = new Set<string>();
	for (let delay = 0; delay <= 32; delay++) {
		const provider = fauxProvider({ tokenSize: { min: 100, max: 100 } }),
			cancel = new AbortController(),
			cancelled = Promise.withResolvers<void>();
		provider.setResponses([fauxAssistantMessage(blocks)]);
		const source = provider.provider.streamSimple(provider.getModel(), context, {
			signal: cancel.signal,
			onResponse() {
				let remaining = delay;
				const advance = () => {
					if (remaining-- > 0) queueMicrotask(advance);
					else {
						cancel.abort();
						cancelled.resolve();
					}
				};
				queueMicrotask(advance);
			},
		});
		const events: string[] = [];
		for await (const event of source) events.push(event.type);
		const result = await source.result();
		await cancelled.promise;
		endings.add(result.stopReason);
		expect(
			events.filter((type) => type === "done" || type === "error"),
			`terminal at microtask ${delay}`,
		).toEqual([result.stopReason === "aborted" ? "error" : "done"]);
		expect(result.content.length).toBeLessThanOrEqual(blocks.length);
		for (const [index, block] of result.content.entries()) {
			const original = blocks[index]!;
			expect(block.type).toBe(original.type);
			if (block.type === "text" && original.type === "text") expect(original.text.startsWith(block.text)).toBe(true);
			if (block.type === "thinking" && original.type === "thinking")
				expect(original.thinking.startsWith(block.thinking)).toBe(true);
		}
		if (result.stopReason === "stop") expect(result.content).toEqual(blocks);
	}
	expect(endings).toEqual(new Set(["aborted", "stop"]));
});

test("an imported scripted response without usage or time receives fresh metadata", async () => {
	const provider = fauxProvider();
	const { usage: _usage, timestamp: _timestamp, ...scripted } = fauxAssistantMessage("Ready");
	Reflect.apply(provider.setResponses, provider, [[scripted]]);
	const before = Date.now();
	const result = await provider.provider.streamSimple(provider.getModel(), context).result();
	expect(result.timestamp).toBeGreaterThanOrEqual(before);
	expect(result.timestamp).toBeLessThanOrEqual(Date.now());
	expect(result).toMatchObject({
		stopReason: "stop",
		content: [{ type: "text", text: "Ready" }],
		usage: { input: 0, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
	});
	expect(scripted).not.toHaveProperty("usage");
	expect(scripted).not.toHaveProperty("timestamp");
});

test.each([
	{ block: { type: "text", text: "Complete" }, prefix: "text" },
	{ block: { type: "thinking", thinking: "Checked" }, prefix: "thinking" },
	{ block: { type: "toolCall", id: "call", name: "inspect", arguments: {} }, prefix: "toolcall" },
] satisfies { block: FauxContentBlock; prefix: string }[])(
	"cancelling after a completed $prefix block preserves it and stops the next block's text",
	async ({ block, prefix }) => {
		const provider = fauxProvider({ tokensPerSecond: 1000, tokenSize: { min: 100, max: 100 } }),
			cancel = new AbortController();
		provider.setResponses([fauxAssistantMessage([block, { type: "text", text: "Must not start" }])]);
		const source = provider.provider.streamSimple(provider.getModel(), context, { signal: cancel.signal });
		const seen: string[] = [];
		for await (const event of source) {
			seen.push(event.type);
			if (event.type === `${prefix}_delta`) cancel.abort();
		}
		expect(seen).toEqual(["start", `${prefix}_start`, `${prefix}_delta`, `${prefix}_end`, "text_start", "error"]);
		expect(await source.result()).toMatchObject({
			stopReason: "aborted",
			content: [block, { type: "text", text: "" }],
			errorMessage: "Request was aborted",
		});
		expect(provider.getPendingResponseCount()).toBe(0);
	},
);

test("default deferred execution resolves on the first fetch and reuses its saved response", async () => {
	const provider = fauxProvider(),
		model = provider.getModel();
	let resolutions = 0;
	provider.setResponses([
		() => {
			resolutions++;
			return fauxAssistantMessage("Ready", { responseId: "saved-response", timestamp: 0 });
		},
	]);
	const pending = await provider.provider.streamSimple(model, context, { deferred: true }).result();
	if (pending.stopReason !== "deferred" || !pending.deferred) throw new Error("Expected a deferred handle");
	expect(pending.deferred).not.toHaveProperty("pollAfterMs");
	expect(resolutions).toBe(0);
	const fetch = provider.provider.fetchDeferred;
	if (!fetch) throw new Error("The provider must support fetching deferred work");
	const first = await fetch(model, pending.deferred).result();
	const repeated = await fetch(model, pending.deferred).result();
	expect(first).toMatchObject({
		stopReason: "stop",
		content: [{ type: "text", text: "Ready" }],
		responseId: "saved-response",
		timestamp: 0,
	});
	expect(repeated).toEqual(first);
	expect(resolutions).toBe(1);
	expect(provider.state).toEqual({ callCount: 1, deferredFetchCount: 2, cancelledDeferred: [] });
});

test.each([false, true])("overlapping deferred fetches share work, first caller cancelled: %s", async (cancelFirst) => {
	const provider = fauxProvider();
	const model = provider.getModel();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let attempts = 0;
	provider.setResponses([
		async () => {
			const responseId = `reply-${++attempts}`;
			entered.resolve();
			await release.promise;
			return fauxAssistantMessage("Ready", { responseId, timestamp: 0 });
		},
	]);
	const { deferred } = await provider.provider.streamSimple(model, context, { deferred: true }).result();
	const { fetchDeferred } = provider.provider;
	if (!deferred || !fetchDeferred) throw new Error("Expected deferred execution");
	const caller = new AbortController();
	const first = fetchDeferred(model, deferred, cancelFirst ? { signal: caller.signal } : undefined);
	await entered.promise;
	const second = fetchDeferred(model, deferred);
	await new Promise<void>((resolve) => setImmediate(resolve));
	let cancellation: Awaited<ReturnType<typeof first.result>> | undefined;
	if (cancelFirst) {
		caller.abort();
		cancellation = await Promise.race([
			first.result(),
			new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined))),
		]);
	}
	release.resolve();

	const [firstResult, secondResult] = await Promise.all([first.result(), second.result()]);
	expect(attempts).toBe(1);
	expect(secondResult).toMatchObject({ stopReason: "stop", responseId: "reply-1" });
	expect(await fetchDeferred(model, deferred).result()).toEqual(secondResult);
	if (cancelFirst) expect(cancellation).toMatchObject({ stopReason: "aborted", content: [] });
	else expect(firstResult).toEqual(secondResult);
});

test("retrying a failed deferred waiter reuses the ongoing response", async () => {
	const provider = createFauxCore({});
	const model = provider.getModel();
	const release = Promise.withResolvers<void>();
	const answer = vi.fn(async () => {
		await release.promise;
		return fauxAssistantMessage("Ready");
	});
	provider.setResponses([answer]);
	const { deferred } = await provider.streamSimple(model, context, { deferred: true }).result();
	if (!deferred) throw new Error("Expected deferred execution");
	const caller = new AbortController();
	const subscribe = vi.spyOn(caller.signal, "addEventListener").mockImplementationOnce(() => {
		throw new Error("Could not register waiter");
	});
	try {
		const first = provider.fetchDeferred(model, deferred, { signal: caller.signal }).result();
		const beforeRelease = await Promise.race([
			first,
			new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined))),
		]);
		release.resolve();
		expect(beforeRelease).toMatchObject({ stopReason: "error", errorMessage: "Could not register waiter" });
		expect(await provider.fetchDeferred(model, deferred).result()).toMatchObject({
			stopReason: "stop",
			content: [{ text: "Ready" }],
		});
		expect(answer).toHaveBeenCalledOnce();
	} finally {
		subscribe.mockRestore();
	}
});

test("a scripted error keeps its output, response identity and original timestamp", async () => {
	const provider = fauxProvider();
	provider.setResponses([
		fauxAssistantMessage("Declined", {
			stopReason: "error",
			errorMessage: "Request declined",
			responseId: "refused-response",
			timestamp: 0,
		}),
	]);
	const source = provider.provider.streamSimple(provider.getModel(), context);
	const endings: string[] = [];
	for await (const event of source) if (event.type === "error" || event.type === "done") endings.push(event.type);
	expect(endings).toEqual(["error"]);
	expect(await source.result()).toMatchObject({
		stopReason: "error",
		content: [{ type: "text", text: "Declined" }],
		errorMessage: "Request declined",
		responseId: "refused-response",
		timestamp: 0,
	});
});
