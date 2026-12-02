import wasm from "@silvia-odwyer/photon/photon_rs_bg.wasm";
import { createPhotonImages } from "./photon.ts";
import type { ImageProcessor } from "./processor.ts";

export function createCloudflarePhotonImages(): ImageProcessor {
	return createPhotonImages(wasm);
}
