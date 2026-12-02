import type { ImageContent, TextContent } from "@evu/ai";
import { detectSupportedImageMimeType } from "./detect.ts";
import { fromBase64, type ImageLimits, type ImageProcessor, type PreparedImage, preparedNotes } from "./processor.ts";

export {
	type ByteSource,
	detectSupportedImageMimeType,
	detectSupportedImageMimeTypeOf,
	imageDimensions,
} from "./detect.ts";
export { exifOrientation } from "./exif.ts";
export {
	base64Length,
	DEFAULT_IMAGE_LIMITS,
	fromBase64,
	INLINE_IMAGE_TYPES,
	type ImageLimits,
	type ImageProcessor,
	imageLimits,
	type PreparedImage,
	preparedNotes,
	toBase64,
} from "./processor.ts";

export type FittedImage =
	| { readonly kind: "fitted"; readonly image: ImageContent; readonly notes: readonly string[] }
	| { readonly kind: "omitted"; readonly note: string };

export type FittedImages =
	| { readonly kind: "unchanged" }
	| {
			readonly kind: "fitted";
			readonly content: (TextContent | ImageContent)[];
			readonly notes: readonly string[];
	  };

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function omittedImage(mimeType: string, failure?: string): FittedImage {
	const detail = failure === undefined ? "" : `: ${failure}`;
	return {
		kind: "omitted",
		note: `An image (${mimeType}) cannot be prepared for the model and was left out${detail}.`,
	};
}

export async function fitImage(
	bytes: Uint8Array,
	mimeType: string,
	limits: ImageLimits,
	processor: ImageProcessor,
): Promise<FittedImage> {
	let prepared: PreparedImage | undefined;
	try {
		const detected = detectSupportedImageMimeType(bytes);
		prepared = await processor.prepare(bytes, detected ?? mimeType, limits);
	} catch (failure) {
		return omittedImage(mimeType, errorMessage(failure));
	}
	if (prepared === undefined) return omittedImage(mimeType);
	return {
		kind: "fitted",
		image: { type: "image", data: prepared.data, mimeType: prepared.mimeType },
		notes: preparedNotes(prepared),
	};
}

async function fitBlock(image: ImageContent, limits: ImageLimits, processor: ImageProcessor): Promise<FittedImage> {
	let decoded: Uint8Array;
	try {
		decoded = fromBase64(image.data);
	} catch (failure) {
		return omittedImage(image.mimeType, errorMessage(failure));
	}
	return fitImage(decoded, image.mimeType, limits, processor);
}

export async function fitImages(
	content: readonly (TextContent | ImageContent)[],
	limits: ImageLimits,
	processor: ImageProcessor,
): Promise<FittedImages> {
	const output: (TextContent | ImageContent)[] = [];
	const notes: string[] = [];
	let changed = false;
	for (const block of content) {
		if (block.type !== "image") {
			output.push(block);
			continue;
		}
		const result = await fitBlock(block, limits, processor);
		switch (result.kind) {
			case "omitted":
				changed = true;
				notes.push(result.note);
				break;
			case "fitted":
				if (result.image.data === block.data && result.image.mimeType === block.mimeType) {
					output.push(block);
				} else {
					output.push(result.image);
					notes.push(...result.notes);
					changed = true;
				}
				break;
		}
	}
	return changed ? { kind: "fitted", content: output, notes } : { kind: "unchanged" };
}
