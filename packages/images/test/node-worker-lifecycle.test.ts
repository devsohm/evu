import { EventEmitter } from "node:events";
import { PhotonImage } from "@silvia-odwyer/photon/photon_rs.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createNodePhotonImages } from "../src/node.ts";
import type { PrepareReply } from "../src/node-worker.ts";

const backend = vi.hoisted(
	(): {
		startError?: Error;
		postError?: Error;
		reply: boolean;
		workers: EventEmitter[];
		readError?: Error;
		lastTransferLength?: number;
	} => ({
		reply: true,
		workers: [],
	}),
);

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		readFile: (...args: Parameters<typeof actual.readFile>) => {
			if (backend.readError) {
				const err = backend.readError;
				delete backend.readError;
				return Promise.reject(err);
			}
			return actual.readFile(...args);
		},
	};
});

vi.mock("node:worker_threads", () => ({
	Worker: class extends EventEmitter {
		constructor() {
			super();
			if (backend.startError) throw backend.startError;
			backend.workers.push(this);
		}
		unref() {}
		ref() {}
		postMessage({ id }: { id: number }, transfer?: readonly ArrayBuffer[]) {
			if (backend.postError) throw backend.postError;
			backend.lastTransferLength = transfer?.[0]?.byteLength;
			if (backend.reply) {
				queueMicrotask(() => this.emit("message", { kind: "prepared", id, result: undefined } satisfies PrepareReply));
			}
		}
		async terminate() {
			this.emit("exit", 0);
			return 0;
		}
	},
}));

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
	vi.restoreAllMocks();
	vi.clearAllTimers();
	vi.useRealTimers();
	delete backend.startError;
	delete backend.postError;
	delete backend.lastTransferLength;
	backend.reply = true;
	backend.workers.length = 0;
});

const limits = { maxWidth: 8, maxHeight: 8, maxBytes: 10_000 };

it("captures idle timeout and falls back inline on worker startup failures", async () => {
	const options = { idleMs: 17 };
	const images = await createNodePhotonImages(options);
	options.idleMs = 99;
	const timer = vi.spyOn(globalThis, "setTimeout");
	try {
		await images.prepare(new Uint8Array(), "image/png", limits);
		expect(timer).toHaveBeenCalledWith(expect.any(Function), 17);
	} finally {
		for (const result of timer.mock.results) if (result.type === "return") clearTimeout(result.value);
		timer.mockRestore();
	}

	await createNodePhotonImages({ worker: false });
	const pixel = new PhotonImage(new Uint8Array([40, 80, 120, 255]), 1, 1);
	try {
		const bytes = pixel.get_bytes();
		const expected = { data: Buffer.from(bytes).toString("base64"), mimeType: "image/png" };
		for (const mode of ["constructor", "startup-event"] as const) {
			if (mode === "constructor") backend.startError = new Error("Workers unavailable");
			else backend.reply = false;
			const proc = await createNodePhotonImages();
			const first = proc.prepare(bytes, "image/png", limits);
			if (mode === "startup-event") backend.workers.at(-1)!.emit("error", new Error("Worker entry unavailable"));
			expect(await first).toEqual(expected);
			delete backend.startError;
			backend.reply = true;
			expect(await proc.prepare(bytes, "image/png", limits)).toEqual(expected);
		}
	} finally {
		pixel.free();
	}
});

it.each(["error", "exit"])("rejects all pending images after an established worker %s", async (event) => {
	const images = await createNodePhotonImages();
	await images.prepare(new Uint8Array(), "image/png", limits);
	backend.reply = false;
	const first = images.prepare(new Uint8Array(), "image/png", limits);
	const second = images.prepare(new Uint8Array(), "image/png", limits);
	const rejected = Promise.allSettled([first, second]);
	const error = new Error("Worker lost");
	backend.workers[0]!.emit(event, event === "error" ? error : 7);
	const results = await rejected;
	for (const result of results) {
		expect(result.status).toBe("rejected");
	}
	backend.reply = true;
	expect(await images.prepare(new Uint8Array(), "image/png", limits)).toBeUndefined();
});

it("handles unknown reply ids, failed replies, and idle timer termination", async () => {
	backend.reply = false;
	const images = await createNodePhotonImages({ idleMs: 10 });
	const first = images.prepare(new Uint8Array(), "image/png", limits);
	const second = images.prepare(new Uint8Array(), "image/png", limits);
	const rejected = expect(first).rejects.toThrow("Image could not be decoded");
	const worker = backend.workers[0]!;
	worker.emit("message", { kind: "prepared", id: 999, result: undefined } satisfies PrepareReply);
	worker.emit("message", { kind: "failed", id: 0, error: "Image could not be decoded" } satisfies PrepareReply);
	worker.emit("message", {
		kind: "prepared",
		id: 1,
		result: { data: "AQ==", mimeType: "image/png" },
	} satisfies PrepareReply);
	await rejected;
	expect(await second).toEqual({ data: "AQ==", mimeType: "image/png" });
	await vi.advanceTimersByTimeAsync(10);
	backend.reply = true;
	expect(await images.prepare(new Uint8Array(), "image/png", limits)).toBeUndefined();
});

it("idles after rejecting a transferred input buffer", async () => {
	const images = await createNodePhotonImages({ idleMs: 10 });
	const bytes = new Uint8Array([1]);
	structuredClone(bytes, { transfer: [bytes.buffer] });
	await expect(images.prepare(bytes, "image/png", limits)).rejects.toBeInstanceOf(TypeError);
	await vi.advanceTimersByTimeAsync(10);
	expect(await images.prepare(new Uint8Array(), "image/png", limits)).toBeUndefined();
	expect(backend.workers).toHaveLength(2);
});

it("enforces per-request timeout, guards worker identity on stale exit, and retries failed inline fallback", async () => {
	backend.reply = false;
	const images = await createNodePhotonImages({ idleMs: 10, timeoutMs: 25 });
	const timedOut = images.prepare(new Uint8Array(), "image/png", limits);
	const timedOutCheck = expect(timedOut).rejects.toThrow("timed out after 25ms");
	const firstWorker = backend.workers[0]!;
	firstWorker.emit("message", { kind: "ready" } satisfies PrepareReply);
	await vi.advanceTimersByTimeAsync(25);
	await timedOutCheck;

	// Spawning a newer worker before a late error/exit on the old worker must not clear the newer worker.
	backend.reply = true;
	const secondCall = images.prepare(new Uint8Array(), "image/png", limits);
	firstWorker.emit("exit", 1);
	expect(await secondCall).toBeUndefined();
	expect(backend.workers).toHaveLength(2);

	// Post-ready crash on first image rejects as a per-request error instead of falling back inline.
	backend.reply = false;
	const crashAfterOnline = await createNodePhotonImages();
	const p = crashAfterOnline.prepare(new Uint8Array(), "image/png", limits);
	const w = backend.workers.at(-1)!;
	w.emit("message", { kind: "ready" } satisfies PrepareReply);
	w.emit("exit", 137);
	await expect(p).rejects.toThrow("exited with code 137");

	// Inline fallback error is cleared so a subsequent call retries inline initialization cleanly.
	backend.startError = new Error("Workers disabled");
	backend.readError = new Error("Transient WASM read failure");
	const retrying = await createNodePhotonImages();
	await expect(retrying.prepare(new Uint8Array(), "image/png", limits)).rejects.toThrow("Transient WASM read failure");
	expect(await retrying.prepare(new Uint8Array(), "image/png", limits)).toBeUndefined();

	// Transferring a Buffer subarray copies only its selected slice and cleans up if postMessage throws.
	delete backend.startError;
	backend.reply = true;
	const pooled = Buffer.from([1, 2, 3, 4, 5, 6]).subarray(1, 4);
	const clean = await createNodePhotonImages();
	expect(await clean.prepare(pooled, "image/png", limits)).toBeUndefined();
	expect(backend.lastTransferLength).toBe(3);

	backend.postError = new Error("DataCloneError");
	await expect(clean.prepare(new Uint8Array([1]), "image/png", limits)).rejects.toThrow("DataCloneError");
	delete backend.postError;
	// Also test postMessage throwing while another request is already pending (pending.size > 0 branch).
	backend.reply = false;
	const pendingOne = clean.prepare(new Uint8Array([1]), "image/png", limits);
	backend.postError = new Error("SecondPostError");
	await expect(clean.prepare(new Uint8Array([2]), "image/png", limits)).rejects.toThrow("SecondPostError");
	delete backend.postError;
	backend.workers.at(-1)!.emit("message", { kind: "prepared", id: 2, result: undefined } satisfies PrepareReply);
	expect(await pendingOne).toBeUndefined();
});
