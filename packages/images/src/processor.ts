import type { Api, Model } from "@evu/ai";

export type ImageLimits = { readonly maxWidth: number; readonly maxHeight: number; readonly maxBytes: number };
export const DEFAULT_IMAGE_LIMITS: ImageLimits = { maxWidth: 2000, maxHeight: 2000, maxBytes: 4.5 * 1024 * 1024 };

export function imageLimits(model: Model<Api> | undefined): ImageLimits {
	const selected = model?.inputLimits?.images?.resize;
	return {
		maxWidth: selected?.maxWidth ?? DEFAULT_IMAGE_LIMITS.maxWidth,
		maxHeight: selected?.maxHeight ?? DEFAULT_IMAGE_LIMITS.maxHeight,
		maxBytes: selected?.maxBytes ?? DEFAULT_IMAGE_LIMITS.maxBytes,
	};
}

export type PreparedImage = {
	readonly data: string;
	readonly mimeType: string;
	readonly resized?: {
		readonly from: { readonly width: number; readonly height: number };
		readonly to: { readonly width: number; readonly height: number };
	};
	readonly convertedFrom?: string;
};

export type ImageProcessor = {
	prepare(bytes: Uint8Array, mimeType: string, limits: ImageLimits): Promise<PreparedImage | undefined>;
};

export function preparedNotes(image: PreparedImage): string[] {
	const notes: string[] = [];
	if (image.convertedFrom !== undefined) notes.push(`Converted from ${image.convertedFrom} to ${image.mimeType}.`);
	if (image.resized !== undefined) {
		const { from, to } = image.resized;
		notes.push(
			`Resized from ${from.width}x${from.height} to ${to.width}x${to.height}. Multiply x by ${(from.width / to.width).toFixed(2)} and y by ${(from.height / to.height).toFixed(2)} to map coordinates to the original.`,
		);
	}
	return notes;
}

export const INLINE_IMAGE_TYPES: ReadonlySet<string> = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
export const base64Length = (size: number): number => Math.ceil(size / 3) * 4;

export function toBase64(bytes: Uint8Array): string {
	const chunks: string[] = [];
	for (let offset = 0; offset < bytes.length; offset += 8192)
		chunks.push(String.fromCharCode(...bytes.subarray(offset, offset + 8192)));
	return btoa(chunks.join(""));
}

export function fromBase64(data: string): Uint8Array {
	return Uint8Array.from(atob(data), (character) => character.charCodeAt(0));
}
