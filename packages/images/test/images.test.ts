import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { PhotonImage } from "@silvia-odwyer/photon/photon_rs.js";
import { describe, expect, it } from "vitest";
import {
	DEFAULT_IMAGE_LIMITS,
	detectSupportedImageMimeType,
	detectSupportedImageMimeTypeOf,
	exifOrientation,
	fitImage,
	fitImages,
	imageDimensions,
	imageLimits,
	preparedNotes,
	toBase64,
} from "../src/fit.ts";
import { createPhotonImages } from "../src/index.ts";
import { createNodePhotonImages } from "../src/node.ts";

function makePng4x4(): Uint8Array {
	const pixels = new Uint8Array(4 * 4 * 4);
	for (let i = 0; i < 16; i++) {
		pixels[i * 4] = (i * 15) % 256;
		pixels[i * 4 + 1] = 100;
		pixels[i * 4 + 2] = 200;
		pixels[i * 4 + 3] = 255;
	}
	const image = new PhotonImage(pixels, 4, 4);
	try {
		return image.get_bytes();
	} finally {
		image.free();
	}
}

function makeBmp2x2(): Uint8Array {
	const rowSize = 8;
	const pixelBytes = rowSize * 2;
	const fileSize = 54 + pixelBytes;
	const bytes = new Uint8Array(fileSize);
	const view = new DataView(bytes.buffer);
	bytes[0] = 0x42;
	bytes[1] = 0x4d;
	view.setUint32(2, fileSize, true);
	view.setUint32(10, 54, true);
	view.setUint32(14, 40, true);
	view.setInt32(18, 2, true);
	view.setInt32(22, 2, true);
	view.setUint16(26, 1, true);
	view.setUint16(28, 24, true);
	return bytes;
}

describe("@evu/images", () => {
	it("detects supported image mime types and dimensions without loading Photon", async () => {
		const wasm = await readFile(createRequire(import.meta.url).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm"));
		createPhotonImages(wasm);
		const png = makePng4x4();
		expect(detectSupportedImageMimeType(png)).toBe("image/png");
		expect(imageDimensions(png, "image/png")).toEqual({ width: 4, height: 4 });

		const detectedAsync = await detectSupportedImageMimeTypeOf({
			size: png.length,
			async read(offset, length) {
				return png.subarray(offset, offset + length);
			},
		});
		expect(detectedAsync).toBe("image/png");

		const bmp = makeBmp2x2();
		expect(detectSupportedImageMimeType(bmp)).toBe("image/bmp");
		expect(detectSupportedImageMimeType(new Uint8Array([1, 2, 3, 4]))).toBeUndefined();
		expect(exifOrientation(png)).toBe(1);
		expect(imageLimits(undefined)).toEqual(DEFAULT_IMAGE_LIMITS);
	});

	it("fits, resizes, and omits images through ImageProcessor", async () => {
		const wasm = await readFile(createRequire(import.meta.url).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm"));
		const processor = createPhotonImages(wasm);
		const png = makePng4x4();

		const fitted = await fitImage(png, "image/png", DEFAULT_IMAGE_LIMITS, processor);
		expect(fitted.kind).toBe("fitted");
		if (fitted.kind === "fitted") {
			expect(fitted.image.mimeType).toBe("image/png");
			expect(fitted.notes).toEqual([]);
		}

		const shrunk = await fitImage(png, "image/png", { maxWidth: 2, maxHeight: 2, maxBytes: 100_000 }, processor);
		expect(shrunk.kind).toBe("fitted");
		if (shrunk.kind === "fitted") {
			expect(shrunk.notes.some((note) => note.includes("Resized from 4x4 to 2x2"))).toBe(true);
		}

		const unchanged = await fitImages(
			[
				{ type: "text", text: "caption" },
				{ type: "image", data: toBase64(png), mimeType: "image/png" },
			],
			DEFAULT_IMAGE_LIMITS,
			processor,
		);
		expect(unchanged.kind).toBe("unchanged");

		const failingProcessor = {
			async prepare() {
				throw new Error("corrupt");
			},
		};
		const omitted = await fitImages(
			[{ type: "image", data: toBase64(png), mimeType: "image/png" }],
			DEFAULT_IMAGE_LIMITS,
			failingProcessor,
		);
		expect(omitted.kind).toBe("fitted");
		if (omitted.kind === "fitted") {
			expect(omitted.content).toEqual([]);
			expect(omitted.notes[0]).toContain("corrupt");
		}
		expect(
			preparedNotes({
				data: "",
				mimeType: "image/png",
				convertedFrom: "image/bmp",
				resized: { from: { width: 4, height: 2 }, to: { width: 2, height: 1 } },
			}),
		).toHaveLength(2);
	});

	it("supports Node inline and worker Photon processors", async () => {
		const inline = await createNodePhotonImages({ worker: false });
		const png = makePng4x4();
		const preparedInline = await inline.prepare(png, "image/png", { maxWidth: 2, maxHeight: 2, maxBytes: 100_000 });
		expect(preparedInline?.resized?.to).toEqual({ width: 2, height: 2 });

		const worker = await createNodePhotonImages({ worker: true, idleMs: 50 });
		const preparedWorker = await worker.prepare(png, "image/png", DEFAULT_IMAGE_LIMITS);
		expect(preparedWorker?.mimeType).toBe("image/png");
	});

	it("reports separate coordinate scales when resize rounds an axis", async () => {
		const processor = await createNodePhotonImages({ worker: false });
		const source = new PhotonImage(new Uint8Array(5 * 3 * 4).fill(255), 5, 3);
		try {
			expect(
				await fitImage(source.get_bytes(), "image/png", { maxWidth: 3, maxHeight: 3, maxBytes: 100_000 }, processor),
			).toMatchObject({
				kind: "fitted",
				notes: ["Resized from 5x3 to 3x2. Multiply x by 1.67 and y by 1.50 to map coordinates to the original."],
			});
		} finally {
			source.free();
		}
	});

	it("rejects decompression bombs, truncated PNG reads, zero-height JPEG SOF, and standalone JPEG markers", async () => {
		const wasm = await readFile(createRequire(import.meta.url).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm"));
		const processor = createPhotonImages(wasm);

		// Decompression bomb header: 20000x20000 PNG (>100MP) rejected before WASM decode.
		const bombPng = new Uint8Array(32);
		bombPng.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
		new DataView(bombPng.buffer).setUint32(16, 20_000, false);
		new DataView(bombPng.buffer).setUint32(20, 20_000, false);
		expect(await processor.prepare(bombPng, "image/png", DEFAULT_IMAGE_LIMITS)).toBeUndefined();

		// Truncated ByteSource read inside PNG chunk scanning returns undefined instead of image/png.
		const shortPng = await detectSupportedImageMimeTypeOf({
			size: 64,
			async read(offset) {
				return offset === 0 ? bombPng : bombPng.subarray(offset, 12);
			},
		});
		expect(shortPng).toBeUndefined();

		// JPEG with standalone RST0 (0xFF 0xD0) marker before valid SOF0 (width=8, height=6), and zero-height SOF0.
		const jpegWithStandalone = Uint8Array.from([
			0xff, 0xd8, 0xff, 0xd0, 0xff, 0x01, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x06, 0x00, 0x08, 0x01, 0x00,
		]);
		expect(imageDimensions(jpegWithStandalone, "image/jpeg")).toEqual({ width: 8, height: 6 });
		const jpegZeroHeight = Uint8Array.from([
			0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x00, 0x00, 0x08, 0x01, 0x00,
		]);
		expect(imageDimensions(jpegZeroHeight, "image/jpeg")).toBeUndefined();

		// APNG rejected by detection is not passed through untouched by fitImage.
		const apng = new Uint8Array(48);
		apng.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
		apng.set([0, 0, 0, 8, 97, 99, 84, 76], 33);
		const seenMime: string[] = [];
		const probe = await fitImage(apng, "image/png", DEFAULT_IMAGE_LIMITS, {
			async prepare(_b, mime) {
				seenMime.push(mime);
				return undefined;
			},
		});
		expect(probe.kind).toBe("omitted");
		expect(seenMime).toEqual(["image/png"]);
	});
});
