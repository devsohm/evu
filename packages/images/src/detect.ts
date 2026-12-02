export type ByteSource = { readonly size: number; read(offset: number, length: number): Promise<Uint8Array> };
const PNG = [137, 80, 78, 71, 13, 10, 26, 10];
const starts = (bytes: Uint8Array, values: readonly number[], at = 0) =>
	values.every((value, index) => bytes[at + index] === value);
const ascii = (bytes: Uint8Array, text: string, at = 0) =>
	[...text].every((char, index) => bytes[at + index] === char.charCodeAt(0));
const u16 = (bytes: Uint8Array, offset: number, little = true): number =>
	little ? bytes[offset]! + bytes[offset + 1]! * 256 : bytes[offset]! * 256 + bytes[offset + 1]!;
const u32 = (bytes: Uint8Array, offset: number, little = true): number =>
	little
		? u16(bytes, offset) + u16(bytes, offset + 2) * 65536
		: u16(bytes, offset, false) * 65536 + u16(bytes, offset + 2, false);
const pngHeader = (bytes: Uint8Array) => bytes.length >= 16 && u32(bytes, 8, false) === 13 && ascii(bytes, "IHDR", 12);

export function detectSupportedImageMimeType(bytes: Uint8Array): string | undefined {
	if (starts(bytes, [255, 216, 255])) return bytes[3] === 247 ? undefined : "image/jpeg";
	if (starts(bytes, PNG)) {
		if (!pngHeader(bytes)) return undefined;
		for (let at = 8; at + 8 <= bytes.length; ) {
			if (ascii(bytes, "acTL", at + 4)) return undefined;
			if (ascii(bytes, "IDAT", at + 4)) break;
			const next = at + 12 + u32(bytes, at, false);
			if (next > bytes.length) break;
			at = next;
		}
		return "image/png";
	}
	if (ascii(bytes, "GIF87a") || ascii(bytes, "GIF89a")) return "image/gif";
	if (ascii(bytes, "RIFF") && ascii(bytes, "WEBP", 8)) return "image/webp";
	if (!ascii(bytes, "BM") || bytes.length < 26) return undefined;
	const size = u32(bytes, 2);
	const pixels = u32(bytes, 10);
	const dib = u32(bytes, 14);
	if ((size !== 0 && size < 26) || pixels < 14 + dib || (size !== 0 && pixels >= size)) return undefined;
	const offset = dib === 12 ? 22 : dib >= 40 && dib <= 124 && bytes.length >= 30 ? 26 : -1;
	return offset >= 0 && u16(bytes, offset) === 1 && [1, 4, 8, 16, 24, 32].includes(u16(bytes, offset + 2))
		? "image/bmp"
		: undefined;
}

async function readHeader(source: ByteSource, offset: number, length: number, minimum = length): Promise<Uint8Array> {
	const first = await source.read(offset, length);
	const needed = Math.min(minimum, source.size - offset);
	if (!first.length || first.length >= needed) return first;
	const header = new Uint8Array(needed);
	header.set(first);
	let filled = first.length;
	while (filled < needed) {
		const remaining = needed - filled;
		const chunk = (await source.read(offset + filled, remaining)).subarray(0, remaining);
		if (!chunk.length) break;
		header.set(chunk, filled);
		filled += chunk.length;
	}
	return header.subarray(0, filled);
}

export async function detectSupportedImageMimeTypeOf(source: ByteSource): Promise<string | undefined> {
	const header = await readHeader(source, 0, 32);
	if (!starts(header, PNG)) return detectSupportedImageMimeType(header);
	if (!pngHeader(header)) return undefined;
	let cache: Uint8Array = new Uint8Array(0);
	let cacheStart = 0;
	for (let at = 8; at + 8 <= source.size; ) {
		if (at < cacheStart || at + 8 > cacheStart + cache.length) {
			cacheStart = at;
			cache = await readHeader(source, at, 65536, 8);
		}
		const chunk = cache.subarray(at - cacheStart, at - cacheStart + 8);
		if (chunk.length < 8) return undefined;
		if (ascii(chunk, "acTL", 4)) return undefined;
		if (ascii(chunk, "IDAT", 4)) break;
		const next = at + 12 + u32(chunk, 0, false);
		if (next > source.size) break;
		at = next;
	}
	return "image/png";
}

export function imageDimensions(
	bytes: Uint8Array,
	mimeType: string,
): { readonly width: number; readonly height: number } | undefined {
	switch (mimeType) {
		case "image/png": {
			if (bytes.length < 24) return undefined;
			const width = u32(bytes, 16, false);
			const height = u32(bytes, 20, false);
			return width > 0 && height > 0 ? { width, height } : undefined;
		}
		case "image/gif": {
			if (bytes.length < 10) return undefined;
			const width = u16(bytes, 6);
			const height = u16(bytes, 8);
			return width > 0 && height > 0 ? { width, height } : undefined;
		}
		case "image/bmp": {
			if (bytes.length < 26) return undefined;
			const dib = u32(bytes, 14);
			if (dib === 12) {
				const width = u16(bytes, 18);
				const height = u16(bytes, 20);
				return width > 0 && height > 0 ? { width, height } : undefined;
			}
			if (dib >= 40 && dib <= 124) {
				const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
				const width = view.getInt32(18, true);
				const height = Math.abs(view.getInt32(22, true));
				return width > 0 && height > 0 ? { width, height } : undefined;
			}
			return undefined;
		}
		case "image/webp": {
			if (bytes.length < 30) return undefined;
			if (ascii(bytes, "VP8 ", 12)) {
				const width = u16(bytes, 26) & 0x3fff;
				const height = u16(bytes, 28) & 0x3fff;
				return width > 0 && height > 0 ? { width, height } : undefined;
			}
			if (ascii(bytes, "VP8L", 12)) {
				const packed = u32(bytes, 21);
				return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
			}
			if (ascii(bytes, "VP8X", 12))
				return {
					width: u16(bytes, 24) + bytes[26]! * 65536 + 1,
					height: u16(bytes, 27) + bytes[29]! * 65536 + 1,
				};
			return undefined;
		}
		case "image/jpeg":
			for (let at = 2; at + 9 <= bytes.length; ) {
				if (bytes[at] !== 255) return undefined;
				const marker = bytes[at + 1]!;
				if (marker === 255) {
					at++;
					continue;
				}
				if (marker === 1 || (marker >= 208 && marker <= 217)) {
					at += 2;
					continue;
				}
				if (marker >= 192 && marker <= 207 && ![196, 200, 204].includes(marker)) {
					const width = u16(bytes, at + 7, false);
					const height = u16(bytes, at + 5, false);
					return width > 0 && height > 0 ? { width, height } : undefined;
				}
				const len = u16(bytes, at + 2, false);
				if (len < 2) return undefined;
				at += 2 + len;
			}
			return undefined;
		default:
			return undefined;
	}
}
