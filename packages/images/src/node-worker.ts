import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";
import { createPhotonImages } from "./photon.ts";
import type { ImageLimits, PreparedImage } from "./processor.ts";

export type PrepareRequest = {
	readonly id: number;
	readonly bytes: Uint8Array;
	readonly mimeType: string;
	readonly limits: ImageLimits;
};

export type PrepareReply =
	| { readonly kind: "ready" }
	| { readonly kind: "prepared"; readonly id: number; readonly result: PreparedImage | undefined }
	| { readonly kind: "failed"; readonly id: number; readonly error: string };

const port = parentPort;
if (port === null) throw new Error("The Photon image worker needs a parent thread");
const processor = createPhotonImages(
	readFileSync(createRequire(import.meta.url).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm")),
);
port.postMessage({ kind: "ready" } satisfies PrepareReply);
port.on("message", ({ id, bytes, mimeType, limits }: PrepareRequest) => {
	void processor.prepare(bytes, mimeType, limits).then(
		(result) => port.postMessage({ kind: "prepared", id, result } satisfies PrepareReply),
		(error: unknown) =>
			port.postMessage({
				kind: "failed",
				id,
				error: error instanceof Error ? error.message : String(error),
			} satisfies PrepareReply),
	);
});
