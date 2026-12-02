import { fauxProvider, type ImageContent, type TextContent } from "@evu/ai";
import { PhotonImage } from "@silvia-odwyer/photon/photon_rs.js";
import { beforeAll, describe, expect, it, test } from "vitest";
import {
	DEFAULT_IMAGE_LIMITS,
	detectSupportedImageMimeType,
	detectSupportedImageMimeTypeOf,
	exifOrientation,
	fitImage,
	fitImages,
	fromBase64,
	imageDimensions,
	imageLimits,
	type ImageProcessor,
	toBase64,
} from "../src/fit.ts";
import { createNodePhotonImages } from "../src/node.ts";

const encode = (text: string) => new TextEncoder().encode(text);

function png(...chunks: { type: string; length: number }[]): Uint8Array {
	const bytes = new Uint8Array(8 + chunks.reduce((size, chunk) => size + chunk.length + 12, 0));
	bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
	let offset = 8;
	for (const chunk of chunks) {
		new DataView(bytes.buffer).setUint32(offset, chunk.length);
		bytes.set(encode(chunk.type), offset + 4);
		offset += chunk.length + 12;
	}
	return bytes;
}

function bitmap(dib: number, bits = 24, planes = 1): Uint8Array {
	const bytes = new Uint8Array(Math.max(30, dib + 14));
	const view = new DataView(bytes.buffer);
	bytes.set(encode("BM"));
	view.setUint32(2, dib + 100, true);
	view.setUint32(10, dib + 14, true);
	view.setUint32(14, dib, true);
	const offset = dib === 12 ? 22 : 26;
	view.setUint16(offset, planes, true);
	view.setUint16(offset + 2, bits, true);
	return bytes;
}

function tiff(orientation: number, little: boolean): Buffer {
	const bytes = Buffer.alloc(26);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	bytes.write(little ? "II" : "MM");
	view.setUint16(2, 42, little);
	view.setUint32(4, 8, little);
	view.setUint16(8, 1, little);
	view.setUint16(10, 0x112, little);
	view.setUint16(12, 3, little);
	view.setUint32(14, 1, little);
	view.setUint16(18, orientation, little);
	return bytes;
}

function jpegExif(metadata: Uint8Array, padding = false): Buffer {
	const body = Buffer.concat([Buffer.from("Exif\0\0"), metadata]);
	const header = Buffer.alloc(4);
	header.set([255, 225]);
	header.writeUInt16BE(body.length + 2, 2);
	return Buffer.concat([
		Buffer.from([255, 216, 255, 224, 0, 7]),
		Buffer.from("JFIF\0"),
		padding ? Buffer.from([255, 255]) : Buffer.alloc(0),
		header,
		body,
	]);
}

function webpExif(metadata: Uint8Array, prefix = false): Buffer {
	function chunk(name: string, body: Uint8Array) {
		const header = Buffer.alloc(8);
		header.write(name);
		header.writeUInt32LE(body.length, 4);
		return Buffer.concat([header, body, Buffer.alloc(body.length % 2)]);
	}
	const body = Buffer.concat([
		Buffer.from("WEBP"),
		chunk("JUNK", Buffer.from([1, 2, 3])),
		chunk("EXIF", Buffer.concat([prefix ? Buffer.from("Exif\0\0") : Buffer.alloc(0), metadata])),
	]);
	const header = Buffer.alloc(8);
	header.write("RIFF");
	header.writeUInt32LE(body.length, 4);
	return Buffer.concat([header, body]);
}

let processor: ImageProcessor;
beforeAll(async () => {
	processor = await createNodePhotonImages({ worker: false });
});

function photograph(): Uint8Array {
	const pixels = new Uint8Array(48 * 24 * 4);
	for (let at = 0; at < pixels.length; at += 4) pixels.set([60, 140, 210, 255], at);
	const image = new PhotonImage(pixels, 48, 24);
	try {
		return image.get_bytes();
	} finally {
		image.free();
	}
}

describe("@evu/images format detection and dimensions", () => {
	test("distinguishes supported formats and rejects malformed headers", () => {
		for (const [bytes, expected] of [
			[new Uint8Array(), undefined],
			[new Uint8Array([255, 216, 255, 224]), "image/jpeg"],
			[new Uint8Array([255, 216, 255, 247]), undefined],
			[encode("GIF87a"), "image/gif"],
			[encode("GIF89a"), "image/gif"],
			[encode("RIFF0000WEBP"), "image/webp"],
			[encode("RIFF0000WAVE"), undefined],
			[png({ type: "IHDR", length: 13 }, { type: "IDAT", length: 0 }), "image/png"],
			[png({ type: "IHDR", length: 12 }), undefined],
			[png({ type: "IHDR", length: 13 }, { type: "acTL", length: 8 }), undefined],
		] as const) {
			expect(detectSupportedImageMimeType(bytes)).toBe(expected);
		}
	});

	test.each([12, 40, 108, 124])("BMP DIB=%i accepts supported bit depths and rejects bad headers", (dib) => {
		for (const bits of [1, 4, 8, 16, 24, 32]) expect(detectSupportedImageMimeType(bitmap(dib, bits))).toBe("image/bmp");
		expect(detectSupportedImageMimeType(bitmap(dib, 7))).toBeUndefined();
		expect(detectSupportedImageMimeType(bitmap(dib, 24, 2))).toBeUndefined();
	});

	test("BMP rejects invalid DIB sizes, offsets, and short files", () => {
		for (const dib of [13, 39, 125]) expect(detectSupportedImageMimeType(bitmap(dib))).toBeUndefined();
		for (const [offset, value] of [
			[2, 25],
			[10, 20],
			[10, 140],
		] as const) {
			const bytes = bitmap(40);
			new DataView(bytes.buffer).setUint32(offset, value, true);
			expect(detectSupportedImageMimeType(bytes)).toBeUndefined();
		}
		const bytes = bitmap(40);
		new DataView(bytes.buffer).setUint32(2, 0, true);
		expect(detectSupportedImageMimeType(bytes)).toBe("image/bmp");
		expect(detectSupportedImageMimeType(bytes.subarray(0, 25))).toBeUndefined();
	});

	test("streamed PNG skips large metadata chunks, detects acTL, and handles oversized chunks", async () => {
		for (const animated of [false, true]) {
			const bytes = png(
				{ type: "IHDR", length: 13 },
				{ type: "tEXt", length: 70_000 },
				{ type: animated ? "acTL" : "IDAT", length: 0 },
			);
			const detected = await detectSupportedImageMimeTypeOf({
				size: bytes.length,
				async read(offset, length) {
					return bytes.slice(offset, offset + length);
				},
			});
			expect(detected).toBe(animated ? undefined : "image/png");
		}
		for (const bytes of [encode("GIF89a"), png({ type: "IHDR", length: 12 })]) {
			expect(
				await detectSupportedImageMimeTypeOf({
					size: bytes.length,
					read: async (offset, length) => bytes.slice(offset, offset + length),
				}),
			).toBe(detectSupportedImageMimeType(bytes));
		}
		const oversized = png({ type: "IHDR", length: 13 }, { type: "tEXt", length: 0 });
		new DataView(oversized.buffer).setUint32(33, 0xffffffff);
		expect(detectSupportedImageMimeType(oversized)).toBe("image/png");
		expect(
			await detectSupportedImageMimeTypeOf({
				size: oversized.length,
				read: async (offset, length) => oversized.slice(offset, offset + length),
			}),
		).toBe("image/png");
	});

	test("streamed PNG detection assembles signatures and chunk headers across short reads", async () => {
		for (const type of ["IDAT", "acTL"]) {
			const bytes = png({ type: "IHDR", length: 13 }, { type, length: 0 });
			const detected = await detectSupportedImageMimeTypeOf({
				size: bytes.length,
				read: async (offset, length) => bytes.subarray(offset, offset + Math.min(length, 2)),
			});
			expect(detected).toBe(type === "IDAT" ? "image/png" : undefined);
		}
	});

	test("decodes PNG, GIF, WebP (VP8/VP8L/VP8X), and JPEG dimensions and handles truncation", () => {
		const p = png({ type: "IHDR", length: 13 });
		const pv = new DataView(p.buffer);
		pv.setUint32(16, 513);
		pv.setUint32(20, 1027);
		expect(imageDimensions(p, "image/png")).toEqual({ width: 513, height: 1027 });

		const gif = new Uint8Array(10);
		gif.set(encode("GIF89a"));
		const gv = new DataView(gif.buffer);
		gv.setUint16(6, 513, true);
		gv.setUint16(8, 1027, true);
		expect(imageDimensions(gif, "image/gif")).toEqual({ width: 513, height: 1027 });

		for (const mime of ["image/png", "image/gif", "image/webp", "image/jpeg", "image/bmp", "unknown"]) {
			expect(imageDimensions(new Uint8Array(), mime)).toBeUndefined();
		}

		for (const kind of ["VP8 ", "VP8L", "VP8X"] as const) {
			const bytes = new Uint8Array(30);
			const view = new DataView(bytes.buffer);
			bytes.set(encode("RIFF"));
			bytes.set(encode("WEBP"), 8);
			bytes.set(encode(kind), 12);
			if (kind === "VP8 ") {
				view.setUint16(26, 0xc201, true);
				view.setUint16(28, 0x4403, true);
			} else if (kind === "VP8L") {
				view.setUint32(21, 512 | (1026 << 14), true);
			} else {
				bytes.set([0, 2, 0], 24);
				bytes.set([2, 4, 0], 27);
			}
			expect(imageDimensions(bytes, "image/webp")).toEqual({ width: 513, height: 1027 });
			bytes.set(encode("NONE"), 12);
			expect(imageDimensions(bytes, "image/webp")).toBeUndefined();
		}

		for (const padding of [false, true]) {
			const bytes = new Uint8Array(padding ? 18 : 17);
			bytes.set([255, 216, 255, 224, 0, 4, 0, 0], 0);
			let at = 8;
			if (padding) bytes[at++] = 255;
			bytes.set([255, 192, 0, 7, 8, 4, 3, 2, 1], at);
			expect(imageDimensions(bytes, "image/jpeg")).toEqual({ width: 513, height: 1027 });
			bytes[8] = 0;
			expect(imageDimensions(bytes, "image/jpeg")).toBeUndefined();
		}
	});
});

describe("@evu/images EXIF metadata and fitting", () => {
	test.each([false, true])("reads all 8 EXIF orientations from JPEG and WebP (little=%s)", (little) => {
		for (let orientation = 1; orientation <= 8; orientation++) {
			for (const bytes of [
				jpegExif(tiff(orientation, little)),
				jpegExif(tiff(orientation, little), true),
				webpExif(tiff(orientation, little)),
				webpExif(tiff(orientation, little), true),
			]) {
				const backing = Buffer.concat([Buffer.from("prefix"), bytes, Buffer.from("suffix")]);
				expect(exifOrientation(backing.subarray(6, 6 + bytes.length))).toBe(orientation);
			}
		}
	});

	test("normalizes PNG orientation from a valid eXIf chunk", async () => {
		const bytes = fromBase64(
			"iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAGmVYSWZNTQAqAAAACAABARIAAwAAAAEABgAAAAAAANZnS2kAAAAUSURBVHicY/jPwMAAwf//g+n/DABJygf58MqDewAAAABJRU5ErkJggg==",
		);
		expect(exifOrientation(bytes)).toBe(6);
		const fitted = await fitImage(bytes, "image/png", DEFAULT_IMAGE_LIMITS, processor);
		if (fitted.kind !== "fitted") throw new Error(fitted.note);
		const encoded = fromBase64(fitted.image.data);
		expect(fitted.image.mimeType).toBe("image/png");
		expect(imageDimensions(encoded, "image/png")).toEqual({ width: 2, height: 3 });
		expect(exifOrientation(encoded)).toBe(1);
		const rotated = PhotonImage.new_from_byteslice(encoded);
		try {
			expect([...rotated.get_raw_pixels()]).toEqual([
				255, 255, 255, 255, 255, 0, 0, 255, 0, 0, 0, 255, 0, 255, 0, 255, 255, 255, 0, 255, 0, 0, 255, 255,
			]);
		} finally {
			rotated.free();
		}
		expect(exifOrientation(bytes.subarray(0, 62))).toBe(1);
		expect(exifOrientation(png({ type: "IHDR", length: 13 }, { type: "IEND", length: 0 }))).toBe(1);
	});

	test("ignores missing, truncated, unrelated, and invalid EXIF data", () => {
		for (const bytes of [
			Buffer.alloc(0),
			Buffer.from("RIFF0000WAVE"),
			Buffer.from("RIFF0000WEBP"),
			Buffer.from([255, 216, 0, 0, 0, 0]),
			Buffer.from([255, 216, 255, 224, 0, 50]),
			Buffer.from([255, 216, 255, 225, 0, 8, 78, 111, 116, 69, 120, 105, 102]),
		]) {
			expect(exifOrientation(bytes)).toBe(1);
		}
		for (const little of [false, true]) {
			const missingDirectory = tiff(6, little);
			new DataView(missingDirectory.buffer, missingDirectory.byteOffset, missingDirectory.byteLength).setUint32(
				4,
				1000,
				little,
			);
			const unrelated = tiff(6, little);
			new DataView(unrelated.buffer, unrelated.byteOffset, unrelated.byteLength).setUint16(10, 0x113, little);
			for (const metadata of [
				tiff(6, little).subarray(0, 6),
				missingDirectory,
				tiff(6, little).subarray(0, 16),
				unrelated,
				tiff(0, little),
				tiff(9, little),
			]) {
				for (const bytes of [jpegExif(metadata), webpExif(metadata)]) expect(exifOrientation(bytes)).toBe(1);
			}
		}
	});

	it("handles model imageLimits overrides, base64 round-trips, and fitImage/fitImages failure modes", async () => {
		const model = fauxProvider({
			models: [{ id: "photo", inputLimits: { images: { resize: { maxWidth: 12 } } } }],
		}).getModel();
		expect(imageLimits(model)).toEqual({ maxWidth: 12, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024 });
		model.inputLimits = { images: { resize: { maxHeight: 80, maxBytes: 4096 } } };
		expect(imageLimits(model)).toEqual({ maxWidth: 2000, maxHeight: 80, maxBytes: 4096 });

		for (const length of [0, 1, 8192, 10000]) {
			const bytes = Uint8Array.from({ length }, (_, i) => (i * 71) % 256);
			expect(fromBase64(toBase64(bytes))).toEqual(bytes);
		}

		for (const reason of [new Error("disconnected"), "decoder refused"]) {
			const out = await fitImage(Uint8Array.of(1), "image/custom", DEFAULT_IMAGE_LIMITS, {
				async prepare() {
					throw reason;
				},
			});
			expect(out.kind).toBe("omitted");
		}

		const good: ImageContent = { type: "image", data: toBase64(photograph()), mimeType: "image/png" };
		const badBase64: ImageContent = { type: "image", data: "%%%", mimeType: "image/png" };
		const corrupt: ImageContent = { type: "image", data: toBase64(Uint8Array.of(1, 2)), mimeType: "image/png" };
		const caption: TextContent = { type: "text", text: "caption" };

		const mixed = await fitImages([caption, good, corrupt, badBase64], DEFAULT_IMAGE_LIMITS, processor);
		expect(mixed.kind).toBe("fitted");
		if (mixed.kind === "fitted") {
			expect(mixed.content).toEqual([caption, good]);
			expect(mixed.notes).toHaveLength(2);
		}

		const resized = await fitImages([good], { maxWidth: 12, maxHeight: 12, maxBytes: 4096 }, processor);
		expect(resized.kind).toBe("fitted");
		if (resized.kind === "fitted") {
			expect(resized.notes[0]).toContain("Resized from 48x24 to 12x6");
		}
	});

	test("covers BMP dimensions, zero-dimension rejections, corrupt JPEG/EXIF markers, and format conversion notes", async () => {
		const zeroPng = png({ type: "IHDR", length: 13 });
		expect(imageDimensions(zeroPng, "image/png")).toBeUndefined();

		const zeroGif = new Uint8Array(10);
		zeroGif.set(encode("GIF89a"));
		expect(imageDimensions(zeroGif, "image/gif")).toBeUndefined();

		const bmp12 = bitmap(12);
		new DataView(bmp12.buffer).setUint16(18, 2, true);
		new DataView(bmp12.buffer).setUint16(20, 3, true);
		expect(imageDimensions(bmp12, "image/bmp")).toEqual({ width: 2, height: 3 });
		const bmp12Zero = bitmap(12);
		new DataView(bmp12Zero.buffer).setUint16(18, 0, true);
		expect(imageDimensions(bmp12Zero, "image/bmp")).toBeUndefined();

		const bmp40 = bitmap(40);
		new DataView(bmp40.buffer).setInt32(18, 5, true);
		new DataView(bmp40.buffer).setInt32(22, 6, true);
		expect(imageDimensions(bmp40, "image/bmp")).toEqual({ width: 5, height: 6 });
		const bmp40TopDown = bitmap(40);
		new DataView(bmp40TopDown.buffer).setInt32(18, 3, true);
		new DataView(bmp40TopDown.buffer).setInt32(22, -4, true);
		expect(imageDimensions(bmp40TopDown, "image/bmp")).toEqual({ width: 3, height: 4 });
		const bmp40Zero = bitmap(40);
		new DataView(bmp40Zero.buffer).setInt32(18, 0, true);
		expect(imageDimensions(bmp40Zero, "image/bmp")).toBeUndefined();
		expect(imageDimensions(bitmap(200), "image/bmp")).toBeUndefined();

		const vp8Zero = new Uint8Array(30);
		vp8Zero.set(encode("RIFF"), 0);
		vp8Zero.set(encode("WEBP"), 8);
		vp8Zero.set(encode("VP8 "), 12);
		expect(imageDimensions(vp8Zero, "image/webp")).toBeUndefined();

		const badJpegLen = new Uint8Array([255, 216, 255, 224, 0, 1, 0, 0, 0, 0, 0, 0]);
		expect(imageDimensions(badJpegLen, "image/jpeg")).toBeUndefined();

		const jpegWithStandalone = Buffer.concat([Buffer.from([255, 216, 255, 208]), jpegExif(tiff(6, true)).subarray(2)]);
		expect(exifOrientation(jpegWithStandalone)).toBe(6);
		expect(exifOrientation(Buffer.from([255, 216, 255, 218, 0, 8]))).toBe(1);
		expect(exifOrientation(Buffer.from([255, 216, 255, 224, 0, 1]))).toBe(1);
		const badEndian = Buffer.from([88, 88, 0, 42, 0, 0, 0, 8]);
		expect(exifOrientation(jpegExif(badEndian))).toBe(1);

		const bmpReal = new Uint8Array(58);
		bmpReal.set([0x42, 0x4d]);
		const bv = new DataView(bmpReal.buffer);
		bv.setUint32(2, 58, true);
		bv.setUint32(10, 54, true);
		bv.setUint32(14, 40, true);
		bv.setInt32(18, 1, true);
		bv.setInt32(22, 1, true);
		bv.setUint16(26, 1, true);
		bv.setUint16(28, 24, true);
		bv.setUint32(34, 4, true);
		const converted = await processor.prepare(bmpReal, "image/bmp", DEFAULT_IMAGE_LIMITS);
		expect(converted?.mimeType).toBe("image/png");
		expect(converted?.convertedFrom).toBe("image/bmp");
	});
});
