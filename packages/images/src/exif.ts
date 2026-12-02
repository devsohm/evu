const textAt = (bytes: Uint8Array, offset: number, text: string): boolean =>
	[...text].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
const exif = (bytes: Uint8Array, at: number) => textAt(bytes, at, "Exif\0\0");

function tiffData(bytes: Uint8Array): Uint8Array | undefined {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (bytes[0] === 255 && bytes[1] === 216) {
		for (let offset = 2; offset + 4 <= bytes.length; ) {
			if (bytes[offset] !== 255) break;
			const marker = bytes[offset + 1]!;
			if (marker === 255) {
				offset++;
				continue;
			}
			if (marker === 1 || (marker >= 208 && marker <= 217)) {
				offset += 2;
				continue;
			}
			if (marker === 218) break;
			if (marker === 225 && exif(bytes, offset + 4)) return bytes.subarray(offset + 10);
			const len = view.getUint16(offset + 2);
			if (len < 2) break;
			offset += 2 + len;
		}
	} else if (textAt(bytes, 0, "RIFF") && textAt(bytes, 8, "WEBP")) {
		for (let offset = 12; offset + 8 <= bytes.length; ) {
			if (textAt(bytes, offset, "EXIF")) return bytes.subarray(offset + (exif(bytes, offset + 8) ? 14 : 8));
			const size = view.getUint32(offset + 4, true);
			offset += 8 + size + (size % 2);
		}
	} else if (textAt(bytes, 0, "\x89PNG\r\n\x1a\n")) {
		for (let offset = 8; offset + 12 <= bytes.length; ) {
			if (textAt(bytes, offset + 4, "IDAT") || textAt(bytes, offset + 4, "IEND")) break;
			const start = offset + 8;
			const end = start + view.getUint32(offset);
			if (end + 4 > bytes.length) break;
			if (textAt(bytes, offset + 4, "eXIf")) return bytes.subarray(start, end);
			offset = end + 4;
		}
	}
	return undefined;
}

export function exifOrientation(bytes: Uint8Array): number {
	const tiff = tiffData(bytes);
	if (tiff === undefined || tiff.length < 8) return 1;
	const view = new DataView(tiff.buffer, tiff.byteOffset, tiff.byteLength);
	const isLittle = tiff[0] === 73 && tiff[1] === 73;
	const isBig = tiff[0] === 77 && tiff[1] === 77;
	if ((!isLittle && !isBig) || view.getUint16(2, isLittle) !== 42) return 1;
	const little = isLittle;
	const directory = view.getUint32(4, little);
	if (directory + 2 > tiff.length) return 1;
	const count = view.getUint16(directory, little);
	for (let index = 0; index < count; index++) {
		const entry = directory + 2 + index * 12;
		if (entry + 12 > tiff.length) return 1;
		if (view.getUint16(entry, little) === 0x112) {
			const orientation = view.getUint16(entry + 8, little);
			return orientation >= 1 && orientation <= 8 ? orientation : 1;
		}
	}
	return 1;
}
