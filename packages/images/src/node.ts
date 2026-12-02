import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";
import type { PrepareReply, PrepareRequest } from "./node-worker.ts";
import { createPhotonImages } from "./photon.ts";
import type { ImageLimits, ImageProcessor, PreparedImage } from "./processor.ts";

export type NodePhotonImagesOptions = {
	readonly worker?: boolean;
	readonly idleMs?: number;
	readonly timeoutMs?: number;
};
class WorkerUnavailable extends Error {}

async function inline(): Promise<ImageProcessor> {
	return createPhotonImages(
		await readFile(createRequire(import.meta.url).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm")),
	);
}

class ImageWorker {
	readonly worker: Worker;
	readonly pending = new Map<
		number,
		{
			readonly deferred: PromiseWithResolvers<PreparedImage | undefined>;
			readonly timer?: ReturnType<typeof setTimeout>;
		}
	>();
	readonly idleMs: number;
	readonly timeoutMs: number | undefined;
	readonly onExit: () => void;
	private next = 0;
	private started = false;
	private terminatedByTimeout = false;
	private exited = false;
	private timer: ReturnType<typeof setTimeout> | undefined;
	constructor(idleMs: number, timeoutMs: number | undefined, onExit: () => void) {
		this.idleMs = idleMs;
		this.timeoutMs = timeoutMs;
		this.onExit = onExit;
		try {
			this.worker = new Worker(
				new URL(import.meta.url.endsWith(".ts") ? "./node-worker.ts" : "./node-worker.js", import.meta.url),
			);
		} catch (error) {
			throw new WorkerUnavailable("The Photon image worker cannot start", { cause: error });
		}
		this.worker.unref();
		this.worker.on("message", (reply: PrepareReply) => {
			this.started = true;
			if (reply.kind === "ready") return;
			const entry = this.pending.get(reply.id);
			if (!entry) return;
			this.pending.delete(reply.id);
			clearTimeout(entry.timer);
			if (reply.kind === "failed") entry.deferred.reject(new Error(reply.error));
			else entry.deferred.resolve(reply.result);
			if (this.pending.size === 0) this.scheduleIdle();
		});
		const failed = (error: unknown) => {
			const reason =
				this.started || this.terminatedByTimeout
					? error
					: new WorkerUnavailable("The Photon image worker cannot start", { cause: error });
			for (const entry of this.pending.values()) {
				clearTimeout(entry.timer);
				entry.deferred.reject(reason);
			}
			this.pending.clear();
			this.exit();
		};
		this.worker.on("error", failed);
		this.worker.on("exit", (code) => failed(new Error(`The Photon image worker exited with code ${code}`)));
	}
	private scheduleIdle(): void {
		this.worker.unref();
		this.timer = setTimeout(() => {
			this.exit();
			void Promise.allSettled([this.worker.terminate()]);
		}, this.idleMs);
		this.timer.unref();
	}
	private exit(): void {
		if (this.exited) return;
		this.exited = true;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.onExit();
	}
	prepare(bytes: Uint8Array, mimeType: string, limits: ImageLimits): Promise<PreparedImage | undefined> {
		const id = this.next++;
		const deferred = Promise.withResolvers<PreparedImage | undefined>();
		const timer =
			this.timeoutMs !== undefined
				? setTimeout(() => {
						const entry = this.pending.get(id)!;
						this.pending.delete(id);
						this.terminatedByTimeout = true;
						entry.deferred.reject(new Error(`The Photon image worker timed out after ${this.timeoutMs}ms`));
						this.exit();
						void Promise.allSettled([this.worker.terminate()]);
					}, this.timeoutMs)
				: undefined;
		timer?.unref();
		this.pending.set(id, { deferred, ...(timer === undefined ? {} : { timer }) });
		clearTimeout(this.timer);
		this.timer = undefined;
		this.worker.ref();
		try {
			const copy = new Uint8Array(bytes);
			this.worker.postMessage({ id, bytes: copy, mimeType, limits } satisfies PrepareRequest, [copy.buffer]);
		} catch (error) {
			this.pending.delete(id);
			clearTimeout(timer);
			if (this.pending.size === 0) this.scheduleIdle();
			throw error;
		}
		return deferred.promise;
	}
}

export async function createNodePhotonImages(options: NodePhotonImagesOptions = {}): Promise<ImageProcessor> {
	if (options.worker === false) return inline();
	const idleMs = options.idleMs ?? 30_000;
	const timeoutMs = options.timeoutMs;
	let worker: ImageWorker | undefined;
	let fallback: Promise<ImageProcessor> | undefined;
	const getInline = async (): Promise<ImageProcessor> => {
		if (fallback === undefined) {
			fallback = inline().catch((err) => {
				fallback = undefined;
				throw err;
			});
		}
		return fallback;
	};
	return {
		async prepare(bytes, mimeType, limits) {
			if (fallback !== undefined) return (await getInline()).prepare(bytes, mimeType, limits);
			try {
				if (worker === undefined) {
					worker = new ImageWorker(idleMs, timeoutMs, () => {
						worker = undefined;
					});
				}
				return await worker.prepare(bytes, mimeType, limits);
			} catch (error) {
				if (!(error instanceof WorkerUnavailable)) throw error;
				return (await getInline()).prepare(bytes, mimeType, limits);
			}
		},
	};
}
