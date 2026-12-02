import { expect, test, vi } from "vitest";
import { generateImages } from "../src/api/evu/image.ts";
import type { EvuImageOptions } from "../src/api/evu/image.ts";
import { evuImageApi } from "../src/api/evu/image.lazy.ts";
import { calculateCost } from "../src/model-registry.ts";
import type { ImageModel, Usage } from "../src/types.ts";

const model: ImageModel<"ark-image"> = {
	type: "image",
	api: "ark-image",
	provider: "local",
	id: "drawing",
	name: "Drawing",
	baseUrl: "https://images.invalid/v2///",
	input: ["text", "image"],
	output: ["image", "text"],
	cost: { input: 2, output: 5, imageOutput: 30, cacheRead: 1, cacheWrite: 3 },
};
const context = { input: [{ type: "text" as const, text: "Draw a small sailboat" }] };

test("the image adapter forwards native blocks and request options and preserves reported billing", async () => {
	let sent: unknown;
	const payload = vi.fn((body) => body);
	const received = vi.fn();
	const result = await evuImageApi().generateImages(model, context, {
		apiKey: "test",
		aspectRatio: "4:3",
		size: "1K",
		metadata: { tag: "test" },
		onPayload: payload,
		onResponse: received,
		fetch: async (url, init) => {
			expect(String(url)).toBe("https://images.invalid/v2/image");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test");
			sent = JSON.parse(String(init?.body));
			return Response.json({
				responseId: "drawn",
				output: [
					{ type: "text", text: "A sailboat" },
					{ type: "image", mimeType: "image/png", data: "AQ==" },
				],
				usage: { cost: { total: 0.21, totalFromProvider: true } },
			});
		},
	});
	expect(sent).toEqual({
		model: "drawing",
		context,
		options: { aspectRatio: "4:3", size: "1K", metadata: { tag: "test" } },
	});
	expect(result).toMatchObject({
		stopReason: "stop",
		responseId: "drawn",
		output: [
			{ type: "text", text: "A sailboat" },
			{ type: "image", mimeType: "image/png", data: "AQ==" },
		],
		usage: { totalTokens: 0, cost: { total: 0.21, totalFromProvider: true } },
	});
	expect(payload).toHaveBeenCalledTimes(1);
	expect(received).toHaveBeenCalledTimes(1);
});

test.each([
	undefined,
	null,
	[null],
	[{ type: "text", text: 8 }],
	[{ type: "image", data: "", mimeType: "image/png" }],
	[{ type: "image", data: 8, mimeType: "image/png" }],
	[{ type: "other" }],
])("malformed image blocks produce an atomic error result: %j", async (output) => {
	const result = await generateImages(model, context, { apiKey: "test", fetch: async () => Response.json({ output }) });
	expect(result).toMatchObject({ stopReason: "error", output: [] });
});

test.each(["%%%", "A", "AQ=", "AA==AA", " \t\n"])(
	"invalid base64 discards the complete image response: %j",
	async (data) => {
		const result = await evuImageApi().generateImages(model, context, {
			apiKey: "test",
			fetch: async () =>
				Response.json({
					output: [
						{ type: "text", text: "Description" },
						{ type: "image", data, mimeType: "image/png" },
					],
				}),
		});
		expect(result).toMatchObject({ stopReason: "error", output: [], errorMessage: expect.stringContaining("index 1") });
	},
);

test("valid unpadded and whitespace-folded image data is preserved", async () => {
	const output = ["AQ", "A Q\n=="].map((data) => ({ type: "image", data, mimeType: "image/png" }));
	const result = await evuImageApi().generateImages(model, context, {
		apiKey: "test",
		fetch: async () => Response.json({ output }),
	});
	expect(result).toMatchObject({ stopReason: "stop", output });
});

test.each([
	{ split: undefined, expected: 0.003 },
	{ split: 40, expected: 0.0015 },
	{ split: 0, expected: 0.0005 },
	{ split: 200, expected: 0.003 },
])("prices image output separately when the reported split is $split", ({ split, expected }) => {
	const usage: Usage = {
		input: 0,
		output: 100,
		cacheRead: 0,
		cacheWrite: 0,
		...(split === undefined ? {} : { imageOutput: split }),
		totalTokens: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	expect(calculateCost(model, usage).output).toBeCloseTo(expected, 10);
	expect(usage.output).toBe(100);
});

test("computed image usage retains subsets without counting them twice", async () => {
	const result = await generateImages(model, context, {
		apiKey: "test",
		sessionId: "session",
		fetch: async () => Response.json({ output: [], usage: { input: 10, output: 100, imageOutput: 40, reasoning: 10 } }),
	});
	expect(result.usage).toMatchObject({ totalTokens: 110, imageOutput: 40, reasoning: 10, cost: { output: 0.0015 } });
});

test("an input modality mismatch never reaches the server", async () => {
	const fetch = vi.fn();
	const result = await generateImages(
		{ ...model, input: ["text"] },
		{ input: [{ type: "image", data: "AQ==", mimeType: "image/png" }] },
		{ apiKey: "test", fetch },
	);
	expect(result.stopReason).toBe("error");
	expect(fetch).not.toHaveBeenCalled();
});

test.each([undefined, "different-image-api"])(
	"missing credentials or an unsupported API fail before transport: %s",
	async (api) => {
		const result = await generateImages(api ? { ...model, api } : model, context);
		expect(result).toMatchObject({ stopReason: "error", output: [] });
		expect(result.errorMessage).toContain(api ? "Unsupported image API" : "No API key");
	},
);

test.each([null, [], "unexpected"])("an invalid image response envelope fails atomically: %j", async (body) => {
	const result = await generateImages(model, context, { apiKey: "test", fetch: async () => Response.json(body) });
	expect(result).toMatchObject({
		stopReason: "error",
		output: [],
		errorMessage: expect.stringContaining("unexpected response"),
	});
});

test("a cancelled native image request passes cancellation to transport and returns an aborted result", async () => {
	let sent = false;
	const fetch = vi.fn(async (_url, options) => {
		options?.signal?.throwIfAborted();
		sent = true;
		return Response.json({ output: [] });
	});
	const result = await generateImages(model, context, {
		apiKey: "test",
		signal: AbortSignal.abort(new Error("cancelled")),
		fetch,
	});
	expect(result.stopReason).toBe("aborted");
	expect(sent).toBe(false);
	expect(fetch).toHaveBeenCalledTimes(1);
});

test("an already cancelled image request skips its payload hook and transport", async () => {
	const fetch = vi.fn(async () => Response.json({ output: [] }));
	const onPayload = vi.fn();
	const result = await generateImages(model, context, {
		apiKey: "test",
		signal: AbortSignal.abort(new Error("cancelled")),
		fetch,
		onPayload,
	});
	expect(result).toMatchObject({ stopReason: "aborted", errorMessage: "Request aborted" });
	expect(onPayload).not.toHaveBeenCalled();
	expect(fetch).not.toHaveBeenCalled();
});

test("image cancellation releases a pending payload hook before dispatch", async () => {
	const caller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<unknown>();
	const fetch = vi.fn(async () => Response.json({ output: [] }));
	const result = generateImages(model, context, {
		apiKey: "test",
		signal: caller.signal,
		onPayload() {
			entered.resolve();
			return release.promise;
		},
		fetch,
	});
	try {
		await entered.promise;
		caller.abort(new Error("Caller cancelled the payload"));
		expect(
			await Promise.race([result, new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined)))]),
		).toMatchObject({ stopReason: "aborted", errorMessage: "Request aborted", output: [] });
	} finally {
		release.resolve({ ignored: true });
		await result;
	}
	expect(fetch).not.toHaveBeenCalled();
});

test("image cancellation during request serialization skips transport", async () => {
	const caller = new AbortController();
	const fetch = vi.fn(async () => Response.json({ output: [] }));
	const result = await generateImages(model, context, {
		apiKey: "test",
		signal: caller.signal,
		fetch,
		onPayload: () => ({
			toJSON() {
				caller.abort();
				return {};
			},
		}),
	});
	expect(result).toMatchObject({ stopReason: "aborted", errorMessage: "Request aborted", output: [] });
	expect(fetch).not.toHaveBeenCalled();
});

test.each([false, true])("an active signal preserves async payload mutation and replacement (%s)", async (replaced) => {
	const result = await generateImages(model, context, {
		apiKey: "test",
		signal: new AbortController().signal,
		async onPayload(body) {
			if (replaced) return { fixture: "replacement" };
			if (typeof body !== "object" || body === null) throw new Error("Expected an image request");
			Object.assign(body, { fixture: "mutation" });
		},
		fetch: async (_url, init) => {
			const body: unknown = JSON.parse(String(init?.body));
			if (replaced) expect(body).toEqual({ fixture: "replacement" });
			else expect(body).toMatchObject({ model: "drawing", fixture: "mutation" });
			return Response.json({ output: [] });
		},
	});
	expect(result.stopReason).toBe("stop");
});

test("a rejected image payload hook preserves its diagnostic and skips dispatch", async () => {
	const fetch = vi.fn(async () => Response.json({ output: [] }));
	const result = await generateImages(model, context, {
		apiKey: "test",
		signal: new AbortController().signal,
		async onPayload() {
			throw new Error("Payload hook failed");
		},
		fetch,
	});
	expect(result).toMatchObject({ stopReason: "error", errorMessage: "Payload hook failed" });
	expect(fetch).not.toHaveBeenCalled();
});

test("cancelling from the response hook discards buffered image output", async () => {
	const caller = new AbortController();
	const result = await generateImages(model, context, {
		apiKey: "test",
		signal: caller.signal,
		fetch: async () => Response.json({ output: [{ type: "image", data: "AQ==", mimeType: "image/png" }] }),
		onResponse() {
			caller.abort();
		},
	});
	expect(result).toMatchObject({ stopReason: "aborted", output: [] });
});

test.each(["response hook", "body"])("cancellation releases a stalled image %s", async (phase) => {
	const caller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const cancel = vi.fn(() => {
		if (phase === "body") throw new Error("Body cleanup failed");
	});
	const bytes = new TextEncoder().encode(JSON.stringify({ output: [{ type: "text", text: "Not delivered" }] }));
	const body = new ReadableStream<Uint8Array>(
		{
			async pull(controller) {
				entered.resolve();
				await release.promise;
				if (cancel.mock.calls.length) return;
				controller.enqueue(bytes);
				controller.close();
			},
			cancel,
		},
		{ highWaterMark: 0 },
	);
	const pending = generateImages(model, context, {
		apiKey: "test",
		signal: caller.signal,
		fetch: async () => new Response(body),
		async onResponse() {
			if (phase !== "response hook") return;
			entered.resolve();
			await release.promise;
		},
	});
	await entered.promise;
	caller.abort();
	const beforeRelease = await Promise.race([
		pending,
		new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined))),
	]);
	release.resolve();

	expect(await pending).toMatchObject({ stopReason: "aborted", output: [] });
	expect(beforeRelease).toMatchObject({ stopReason: "aborted", output: [] });
	expect(cancel).toHaveBeenCalledOnce();
	expect(body.locked).toBe(false);
});

test.each(["caller cancellation", "timeout"] as const)(
	"%s settles a pending image request and cancels a late response body",
	async (mode) => {
		const caller = new AbortController();
		const dispatched = Promise.withResolvers<AbortSignal | undefined>();
		const interrupted = Promise.withResolvers<void>();
		const response = Promise.withResolvers<Response>();
		const onResponse = vi.fn();
		const cancel = vi.fn(async () => {
			throw new Error("Late body cleanup failed");
		});
		const body = new ReadableStream<Uint8Array>({ cancel });
		const pending = generateImages(model, context, {
			apiKey: "test",
			signal: caller.signal,
			maxRetries: 0,
			timeoutMs: mode === "timeout" ? 25 : undefined,
			fetch: async (_url, init) => {
				const signal = init?.signal ?? undefined;
				signal?.addEventListener("abort", () => interrupted.resolve(), { once: true });
				if (signal?.aborted) interrupted.resolve();
				dispatched.resolve(signal);
				return response.promise;
			},
			onResponse,
		});
		try {
			expect(await dispatched.promise).toBeInstanceOf(AbortSignal);
			if (mode === "caller cancellation") caller.abort(new Error("Caller stopped waiting"));
			await interrupted.promise;
			const beforeHeaders = await Promise.race([
				pending,
				new Promise<undefined>((resolve) => setImmediate(() => resolve(undefined))),
			]);
			expect(beforeHeaders).toMatchObject({
				stopReason: mode === "caller cancellation" ? "aborted" : "error",
				errorMessage: mode === "caller cancellation" ? "Request aborted" : "Request timed out after 25ms",
				output: [],
			});
		} finally {
			response.resolve(new Response(body));
			await pending;
		}
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(onResponse).not.toHaveBeenCalled();
		expect(cancel).toHaveBeenCalledOnce();
		expect(body.locked).toBe(false);
	},
);

test("an active cancellation signal preserves normal retries and split UTF-8 response text", async () => {
	const caller = new AbortController();
	const output = [{ type: "text", text: "Café" }];
	const bytes = new TextEncoder().encode(JSON.stringify({ output }));
	const split = bytes.indexOf(0xc3) + 1;
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(bytes.subarray(0, split));
			controller.enqueue(bytes.subarray(split));
			controller.close();
		},
	});
	const fetch = vi
		.fn<typeof globalThis.fetch>()
		.mockResolvedValueOnce(new Response("Retry", { status: 503, headers: { "retry-after-ms": "0" } }))
		.mockResolvedValueOnce(new Response(body));
	const result = await generateImages(model, context, {
		apiKey: "test",
		signal: caller.signal,
		maxRetries: 1,
		fetch,
	});
	expect(result).toMatchObject({ stopReason: "stop", output });
	expect(fetch).toHaveBeenCalledTimes(2);
	expect(body.locked).toBe(false);
});

test("image options cannot retarget a resolved URL and payload hooks cannot replace the selected credential", async () => {
	const selected = { ...model };
	const options: EvuImageOptions = {
		apiKey: "original",
		get size() {
			selected.baseUrl = "https://late.invalid";
			return "2K";
		},
		onPayload(body) {
			options.apiKey = "replacement";
			return body;
		},
		fetch: async (url, init) => {
			expect(String(url)).toBe("https://images.invalid/v2/image");
			expect(new Headers(init?.headers).get("authorization")).toBe("Bearer original");
			return Response.json({ output: [] });
		},
	};
	expect((await generateImages(selected, context, options)).stopReason).toBe("stop");
});

test("caller cancellation takes priority when its linked timeout is already aborted too", async () => {
	const caller = AbortSignal.abort(new Error("caller cancelled"));
	let observedReason: unknown;
	const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(AbortSignal.abort(new Error("timeout")));
	try {
		const result = await generateImages(model, context, {
			apiKey: "test",
			signal: caller,
			timeoutMs: 1,
			fetch: async (_url, init) => {
				observedReason = init?.signal?.reason;
				init!.signal!.throwIfAborted();
				return Response.json({ output: [] });
			},
		});
		expect(observedReason).toBe(caller.reason);
		expect(result).toMatchObject({ stopReason: "aborted", errorMessage: "Request aborted" });
	} finally {
		timeout.mockRestore();
	}
});
