import { afterEach, expect, it, vi } from "vitest";
import { fauxAssistantMessage, fauxProvider, type FauxContentBlock } from "../src/providers/faux.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

afterEach(() => vi.useRealTimers());

it.each([
	{ block: { type: "text", text: "A long reply" }, start: "text_start", end: "text_end" },
	{ block: { type: "thinking", thinking: "Check the result" }, start: "thinking_start", end: "thinking_end" },
	{
		block: { type: "toolCall", id: "read-1", name: "read", arguments: { path: "file" } },
		start: "toolcall_start",
		end: "toolcall_end",
	},
] satisfies { block: FauxContentBlock; start: string; end: string }[])(
	"cancelling after $start ends the response before $end",
	async ({ block, start, end }) => {
		const controller = new AbortController(),
			handle = fauxProvider({ tokensPerSecond: 1000, tokenSize: { min: 1, max: 1 } });
		handle.setResponses([fauxAssistantMessage(block)]);
		const run = handle.provider.streamSimple(handle.getModel(), normalizeContext({ messages: [] }), {
			signal: controller.signal,
		});
		const events = [];
		for await (const event of run) {
			events.push(event.type);
			if (event.type === start) controller.abort();
		}
		expect(events).toEqual(["start", start, "error"]);
		expect(events).not.toContain(end);
		expect(await run.result()).toMatchObject({ stopReason: "aborted", errorMessage: "Request was aborted" });
		expect(handle.getPendingResponseCount()).toBe(0);
	},
);

it("an empty text response completes and queue exhaustion reports an error", async () => {
	const handle = fauxProvider();
	handle.setResponses([fauxAssistantMessage("")]);
	const run = handle.provider.streamSimple(handle.getModel(), normalizeContext({ messages: [] }), {});
	const events = [];
	for await (const event of run) events.push(event.type);
	expect(events).toEqual(["start", "text_start", "text_delta", "text_end", "done"]);
	expect(await run.result()).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "" }] });
	expect(
		await handle.provider.streamSimple(handle.getModel(), normalizeContext({ messages: [] }), {}).result(),
	).toMatchObject({ stopReason: "error", errorMessage: "No more faux responses queued" });
	handle.setResponses([fauxAssistantMessage("", { stopReason: "pending" })]);
	expect(
		await handle.provider.streamSimple(handle.getModel(), normalizeContext({ messages: [] }), {}).result(),
	).toMatchObject({ stopReason: "error", errorMessage: "Faux response ended without a stop reason" });
});

it("deferred work refuses unknown and cancelled handles and resolves a failing factory only once", async () => {
	const handle = fauxProvider({ deferred: { pollAfterMs: 12 } }),
		model = handle.getModel(),
		transcript = normalizeContext({ messages: [] });
	const { fetchDeferred, cancelDeferred } = handle.provider;
	if (!fetchDeferred || !cancelDeferred) throw new Error("Deferred execution must be available");
	handle.setResponses([fauxAssistantMessage("unused")]);
	const submitted = await handle.provider.streamSimple(model, transcript, { deferred: true }).result();
	if (submitted.stopReason !== "deferred" || !submitted.deferred) throw new Error("The response must be deferred");
	expect(submitted.deferred.pollAfterMs).toBe(12);
	expect(await fetchDeferred(model, { ...submitted.deferred, id: "missing" }, {}).result()).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringContaining("Unknown faux deferred response"),
	});
	await cancelDeferred(model, submitted.deferred, {});
	expect(await fetchDeferred(model, submitted.deferred, {}).result()).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringContaining("was cancelled"),
	});
	let attempts = 0;
	handle.setResponses([
		() => {
			attempts++;
			throw "factory failed";
		},
	]);
	const failed = await handle.provider.streamSimple(model, transcript, { deferred: true }).result();
	if (failed.stopReason !== "deferred" || !failed.deferred)
		throw new Error("The failing factory must also be deferred");
	for (let index = 0; index < 2; index++)
		expect(await fetchDeferred(model, failed.deferred, {}).result()).toMatchObject({
			stopReason: "error",
			errorMessage: "factory failed",
		});
	expect(attempts).toBe(1);
	expect(handle.state.cancelledDeferred).toEqual([submitted.deferred]);
});

it("selects configured models and consumes appended responses after existing responses", async () => {
	const handle = fauxProvider({ models: [{ id: "fast" }, { id: "careful" }] });
	expect(handle.getModel().id).toBe("fast");
	expect(handle.getModel("careful")?.id).toBe("careful");
	expect(handle.getModel("absent")).toBeUndefined();
	const queued = [fauxAssistantMessage("first")];
	handle.setResponses(queued);
	queued.length = 0;
	handle.appendResponses([fauxAssistantMessage("second"), fauxAssistantMessage("third")]);
	expect(handle.getPendingResponseCount()).toBe(3);
	for (const answer of ["first", "second", "third"]) {
		const response = await handle.provider
			.streamSimple(handle.getModel(), normalizeContext({ messages: [] }), {})
			.result();
		expect(response.content).toEqual([{ type: "text", text: answer }]);
	}
	expect(handle.getPendingResponseCount()).toBe(0);
});

it("keeps the configured streaming rate after its options object changes", async () => {
	vi.useFakeTimers();
	vi.setSystemTime(0);
	const options = { tokensPerSecond: 1, tokenSize: { min: 1, max: 1 } };
	const handle = fauxProvider(options);
	options.tokensPerSecond = 2;
	handle.setResponses([fauxAssistantMessage("abcd")]);
	let completedAt: number | undefined;
	const result = handle.provider.streamSimple(handle.getModel(), normalizeContext({ messages: [] }), {}).result();
	void result.then(() => {
		completedAt = Date.now();
	});
	await vi.advanceTimersByTimeAsync(1000);
	expect((await result).content).toEqual([{ type: "text", text: "abcd" }]);
	expect(completedAt).toBe(1000);
});

it("accounts for cached prompt prefixes across edits and shorter histories", async () => {
	const handle = fauxProvider(),
		usage = [];
	for (const values of [["a", "b"], ["a", "bc"], ["a"]]) {
		handle.setResponses([fauxAssistantMessage([])]);
		const result = await handle.provider
			.streamSimple(
				handle.getModel(),
				normalizeContext({
					messages: values.map((content) => ({ role: "user", content, timestamp: 0 })),
				}),
				{ sessionId: "cache" },
			)
			.result();
		usage.push(result.usage);
	}
	expect(
		usage.map(({ input, cacheRead, cacheWrite, totalTokens }) => ({ input, cacheRead, cacheWrite, totalTokens })),
	).toEqual([
		{ input: 0, cacheRead: 0, cacheWrite: 4, totalTokens: 4 },
		{ input: 0, cacheRead: 4, cacheWrite: 0, totalTokens: 4 },
		{ input: 0, cacheRead: 2, cacheWrite: 0, totalTokens: 2 },
	]);
});
