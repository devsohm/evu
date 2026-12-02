import { setImmediate } from "node:timers/promises";
import { expect, test, vi } from "vitest";
import { stream } from "../src/api/openai/responses.ts";
import type { AssistantMessageEvent, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-responses"> = {
	id: "offline",
	name: "Offline",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://provider.invalid/v1",
	input: ["text"],
	reasoning: false,
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const context = normalizeContext({ messages: [{ role: "user", content: "Ready?", timestamp: 0 }] });

test.each([200, 429])("Responses aborts during a pending HTTP %s observer", async (status) => {
	const caller = new AbortController();
	const entered = Promise.withResolvers<number>();
	const release = Promise.withResolvers<void>();
	const cancel = vi.fn();
	const body =
		status === 200 ? new ReadableStream<Uint8Array>({ cancel }) : JSON.stringify({ error: { message: "Busy" } });
	const fetch = vi.fn(
		async () =>
			new Response(body, {
				status,
				headers: { "content-type": status === 200 ? "text/event-stream" : "application/json", "retry-after-ms": "0" },
			}),
	);
	const onProviderStreamEvent = vi.fn();
	let settled = false;
	const pending = stream(model, context, {
		apiKey: "offline",
		maxRetries: 1,
		signal: caller.signal,
		fetch,
		onProviderStreamEvent,
		async onResponse(response) {
			entered.resolve(response.status);
			await release.promise;
		},
	})
		.result()
		.then((result) => {
			settled = true;
			return result;
		});
	try {
		expect(await entered.promise).toBe(status);
		caller.abort();
		await setImmediate();
		expect(settled).toBe(true);
		if (status === 200) expect(cancel).toHaveBeenCalledOnce();
	} finally {
		release.resolve();
		if (body instanceof ReadableStream) await body.cancel();
		await pending;
	}
	expect(await pending).toMatchObject({ stopReason: "aborted", content: [] });
	expect(fetch).toHaveBeenCalledOnce();
	expect(onProviderStreamEvent).not.toHaveBeenCalled();
});

test("Responses aborts while its payload callback is pending without starting fetch", async () => {
	const caller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const fetch = vi.fn(async () => new Response());
	let settled = false;
	const pending = stream(model, context, {
		apiKey: "offline",
		signal: caller.signal,
		fetch,
		async onPayload() {
			entered.resolve();
			await release.promise;
		},
	})
		.result()
		.then((result) => {
			settled = true;
			return result;
		});
	try {
		await entered.promise;
		caller.abort();
		await setImmediate();
		expect(settled).toBe(true);
	} finally {
		release.resolve();
		await pending;
	}
	expect(await pending).toMatchObject({ stopReason: "aborted", content: [] });
	expect(fetch).not.toHaveBeenCalled();
});

test.each(["completed", "incomplete", "unfinished-tool", "cancelled"] as const)(
	"Responses settles %s and releases an open SSE body at its terminal event",
	async (scenario) => {
		const terminalSeen = Promise.withResolvers<void>(),
			cancel = new AbortController();
		let controller: ReadableStreamDefaultController<Uint8Array> | undefined,
			cancelled = 0,
			settled = false;
		const item =
			scenario === "unfinished-tool"
				? { type: "function_call", id: "fc_1", call_id: "call_1", name: "lookup", arguments: "{}" }
				: {
						type: "message",
						id: "answer",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "kept answer", annotations: [] }],
					};
		const frames = [
			{
				type: scenario === "unfinished-tool" ? "response.output_item.added" : "response.output_item.done",
				output_index: 0,
				item,
			},
			{
				type: scenario === "incomplete" ? "response.incomplete" : "response.completed",
				response: {
					id: "terminal",
					status: scenario === "incomplete" ? "incomplete" : "completed",
					...(scenario === "incomplete" ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
				},
			},
		];
		const body = new ReadableStream<Uint8Array>({
			start(value) {
				controller = value;
				value.enqueue(new TextEncoder().encode(frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join("")));
			},
			cancel() {
				cancelled++;
			},
		});
		const response = stream(model, context, {
			apiKey: "offline",
			maxRetries: 0,
			signal: cancel.signal,
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
			onProviderStreamEvent(event) {
				if (
					event &&
					typeof event === "object" &&
					"type" in event &&
					["response.completed", "response.incomplete"].includes(String(event.type))
				) {
					if (scenario === "cancelled") cancel.abort();
					terminalSeen.resolve();
				}
			},
		});
		const events: AssistantMessageEvent[] = [];
		const consumption = (async () => {
			for await (const event of response) events.push(event);
		})();
		const result = response.result().then((message) => {
			settled = true;
			return message;
		});
		try {
			await terminalSeen.promise;
			await setImmediate();
			expect({ settled, cancelled, locked: body.locked }).toEqual({ settled: true, cancelled: 1, locked: false });
		} finally {
			if (!cancelled) controller?.close();
			await consumption;
		}
		const message = await result;
		if (scenario === "cancelled") {
			expect(message).toMatchObject({ stopReason: "aborted", content: [{ type: "text", text: "kept answer" }] });
			expect(events.at(-1)?.type).toBe("error");
		} else if (scenario === "unfinished-tool") {
			expect(message).toMatchObject({
				stopReason: "error",
				errorMessage: expect.stringContaining("unfinished tool call"),
			});
			expect(events.at(-1)?.type).toBe("error");
		} else {
			expect(message).toMatchObject({
				stopReason: scenario === "incomplete" ? "length" : "stop",
				content: [{ type: "text", text: "kept answer" }],
			});
			expect(events.at(-1)?.type).toBe("done");
		}
	},
);
