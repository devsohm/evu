import { defineTool, type ToolApi, type ToolDiagnostic, type ToolResult } from "@evu/agent";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@evu/core/context";
import { characterEnd } from "@evu/core/output";
import { type BinaryReader, type ExecutionEnv, getOrThrow, rangeDecoder, startsWithBom } from "@evu/env";
import {
	base64Length,
	detectSupportedImageMimeTypeOf,
	imageDimensions,
	type ImageLimits,
	imageLimits,
	type ImageProcessor,
	INLINE_IMAGE_TYPES,
	preparedNotes,
	toBase64,
} from "@evu/images/fit";
import { type Static, Type } from "typebox";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHeadOf,
	type TruncationResult,
	utf8ByteLength,
} from "./truncate.ts";
import { normalizeToolPath, resolveReadToolPath } from "./path-utils.ts";

const parameters = Type.Object({
	path: Type.String({ description: "Path to the file to read (relative or absolute)" }),
	offset: Type.Optional(Type.Number({ description: "Line number to start reading from (1-indexed)" })),
	limit: Type.Optional(Type.Number({ description: "Maximum number of lines to read" })),
});

const structuredResult = Type.Union([
	Type.String(),
	Type.Object({ type: Type.Literal("image"), data: Type.String(), mimeType: Type.String() }),
]);

export type ReadToolInput = Static<typeof parameters>;
export interface ReadToolDetails {
	readonly truncation?: Omit<TruncationResult, "content">;
	readonly imageUnsupportedByModel?: string;
}
export interface ReadToolOptions {
	readonly images?: ImageProcessor;
}

function requireEnv(api: ToolApi): ExecutionEnv {
	if (!api.env) throw new Error("This tool requires an ExecutionEnv configured on Evu.");
	return api.env;
}

async function readPrefix(
	reader: BinaryReader,
	start: number,
	end: number,
	skipBom: boolean,
	context: Context,
): Promise<string> {
	const decoder = rangeDecoder();
	let text = "";
	let lines = 0;
	for (let cursor = skipBom && start === 0 ? 3 : start; cursor < end; ) {
		const bytes = getOrThrow(await reader.read(cursor, Math.min(65536, end - cursor), context));
		if (!bytes.length) break;
		cursor += bytes.length;
		const chunk = decoder.decode(bytes, { stream: true });
		text += chunk;
		lines += chunk.split("\n").length - 1;
		if (lines >= DEFAULT_MAX_LINES || utf8ByteLength(text) > DEFAULT_MAX_BYTES + 1) return text;
	}
	return text + decoder.decode();
}

const MAX_IMAGE_FILE_BYTES = 50 * 1024 * 1024;

async function readFully(reader: BinaryReader, size: number, context: Context): Promise<Uint8Array> {
	const out = new Uint8Array(size);
	let offset = 0;
	while (offset < size) {
		const chunk = getOrThrow(await reader.read(offset, Math.min(65536, size - offset), context));
		if (!chunk.length) break;
		const copyLen = Math.min(chunk.length, size - offset);
		out.set(chunk.subarray(0, copyLen), offset);
		offset += copyLen;
	}
	return offset === size ? out : out.subarray(0, offset);
}

async function readText(
	reader: BinaryReader,
	size: number,
	{ offset, limit }: ReadToolInput,
	hasReaderInfo: boolean,
	context: Context,
): Promise<ToolResult> {
	if (limit !== undefined && (!Number.isFinite(limit) || limit < 0)) {
		throw new Error("Invalid limit: must be a non-negative finite number");
	}
	const start = offset ? Math.max(0, Math.trunc(offset - 1)) : 0;
	const scanStart = Number.isSafeInteger(start) ? start : 0;
	const lineLimit = limit === undefined ? undefined : Math.trunc(limit);
	const requestedEnd = lineLimit === undefined ? undefined : scanStart + Math.max(1, lineLimit);
	const scanEnd = requestedEnd !== undefined && Number.isSafeInteger(requestedEnd) ? requestedEnd : undefined;
	const scanTo = async (endLine?: number) =>
		getOrThrow(
			await reader.scanLines({ startLine: scanStart, ...(endLine === undefined ? {} : { endLine }) }, context),
		);
	const useBoundedScan = scanEnd !== undefined && hasReaderInfo;
	let scan = await scanTo(useBoundedScan ? scanEnd : undefined);
	let newlines = scan.newlines;
	let probedEnd = scan.end;
	let unboundedFallback = scanEnd !== undefined && !useBoundedScan;
	if (useBoundedScan) {
		let beforeScanSize = size;
		let postSize = getOrThrow(await reader.info(context)).size;
		for (let retry = 0; postSize !== beforeScanSize && retry < 2; retry++) {
			beforeScanSize = postSize;
			scan = await scanTo(scanEnd);
			newlines = scan.newlines;
			postSize = getOrThrow(await reader.info(context)).size;
		}
		if (postSize === beforeScanSize) {
			probedEnd = postSize;
		} else {
			scan = await scanTo(undefined);
			newlines = scan.newlines;
			probedEnd = scan.end;
			unboundedFallback = true;
		}
	}
	const lastByte = probedEnd > 0 ? getOrThrow(await reader.read(probedEnd - 1, 1, context)) : new Uint8Array(0);
	const endsWithNewline = lastByte.length === 1 && lastByte[0] === 10;
	const count = Math.max(1, newlines + (endsWithNewline ? 0 : 1));
	if (start >= count) throw new Error(`Offset ${offset} is beyond end of file (${count} lines total)`);
	const selected = Math.min(lineLimit ?? count, count - start);
	const empty = selected === 0;
	if (unboundedFallback && !empty && scanEnd! <= count) {
		scan = await scanTo(scanEnd);
	}
	const totals = {
		lines: empty || scan.selectedBytes === 0 ? 0 : selected,
		bytes: empty ? 0 : scan.selectedBytes,
	};
	const skipBom = startsWithBom(await readFully(reader, 3, context));
	const head = empty ? "" : await readPrefix(reader, scan.start, scan.end, skipBom, context);
	const fullTruncation = truncateHeadOf(head, totals);
	const { content, ...baseTruncation } = fullTruncation;
	let truncationMeta: Omit<TruncationResult, "content"> = baseTruncation;
	const diagnostics: ToolDiagnostic[] = [];
	let text = content;
	const displayStart = start + 1;
	if (truncationMeta.firstLineExceedsLimit) {
		const first = new TextEncoder().encode(head.split("\n")[0]!);
		const end = characterEnd(first, DEFAULT_MAX_BYTES);
		text = rangeDecoder().decode(first.subarray(0, end));
		truncationMeta = { ...truncationMeta, outputLines: 1, outputBytes: end, lastLinePartial: true };
		diagnostics.push({
			severity: "warning",
			code: "truncated",
			message: `Line ${displayStart} is ${formatSize(scan.firstLineBytes)}, exceeds the ${formatSize(DEFAULT_MAX_BYTES)} limit; showing its first ${formatSize(end)}. Use bash (e.g. sed -n '${displayStart}p' <file> | cut -c...) to inspect further.`,
		});
	} else if (truncationMeta.truncated) {
		const last = displayStart + truncationMeta.outputLines - 1;
		diagnostics.push({
			severity: "info",
			code: "truncated",
			message: `Showing lines ${displayStart}-${last} of ${count}. Use offset=${last + 1} to continue.`,
		});
	} else if (lineLimit !== undefined && start + selected < count) {
		diagnostics.push({
			severity: "info",
			code: "more_lines",
			message: `${count - (start + selected)} more lines in file. Use offset=${start + selected + 1} to continue.`,
		});
	}
	return {
		output: text === "" ? [] : [{ type: "text", text }],
		structured: text,
		...(truncationMeta.truncated
			? { details: { truncation: truncationMeta } as unknown as import("@evu/core/json").JsonValue }
			: {}),
		diagnostics,
	};
}

async function readImage(
	reader: BinaryReader,
	size: number,
	path: string,
	mimeType: string,
	processor: ImageProcessor | undefined,
	api: ToolApi,
	context: Context,
): Promise<ToolResult> {
	if (size > MAX_IMAGE_FILE_BYTES) {
		return {
			isError: true,
			output: [
				{
					type: "text",
					text: `Image ${path} (${formatSize(size)}) exceeds maximum readable image size (${formatSize(MAX_IMAGE_FILE_BYTES)}).`,
				},
			],
			diagnostics: [{ severity: "error", code: "unsupported_image", message: path }],
		};
	}
	const config = await api.getAgentConfig();
	const model = config.model ? api.models.getModel(config.model.provider, config.model.modelId) : undefined;
	const limits: ImageLimits = imageLimits(model);
	if (!processor && (!INLINE_IMAGE_TYPES.has(mimeType) || base64Length(size) > limits.maxBytes)) {
		return {
			isError: true,
			output: [
				{
					type: "text",
					text: `Image ${path} (${mimeType}) exceeds limits and no ImageProcessor is configured.`,
				},
			],
			diagnostics: [{ severity: "error", code: "unsupported_image", message: path }],
		};
	}
	const bytes = await readFully(reader, size, context);
	const notes: string[] = [];
	let image: { readonly data: string; readonly mimeType: string };
	if (processor) {
		const prepared = await processor.prepare(bytes, mimeType, limits);
		if (!prepared) {
			return {
				isError: true,
				output: [{ type: "text", text: `Image ${path} (${mimeType}) could not be prepared within limits.` }],
				diagnostics: [{ severity: "error", code: "unsupported_image", message: path }],
			};
		}
		image = { data: prepared.data, mimeType: prepared.mimeType };
		notes.push(...preparedNotes(prepared));
	} else {
		const dims = imageDimensions(bytes, mimeType);
		if (!dims || dims.width > limits.maxWidth || dims.height > limits.maxHeight) {
			return {
				isError: true,
				output: [
					{ type: "text", text: `Image ${path} (${mimeType}) exceeds limits and no ImageProcessor is configured.` },
				],
				diagnostics: [{ severity: "error", code: "unsupported_image", message: path }],
			};
		}
		image = { data: toBase64(bytes), mimeType };
	}
	const diagnostics: ToolDiagnostic[] = [
		{ severity: "info", code: "image", message: [`Read image file [${image.mimeType}].`, ...notes].join(" ") },
	];
	const imageUnsupportedByModel = model !== undefined && !model.input.includes("image") ? model.id : undefined;
	return {
		output: [{ type: "image", data: image.data, mimeType: image.mimeType }],
		structured: { type: "image", data: image.data, mimeType: image.mimeType },
		...(imageUnsupportedByModel === undefined ? {} : { details: { imageUnsupportedByModel } }),
		diagnostics,
	};
}

export function createReadTool(options?: ReadToolOptions) {
	const imageFormats = options?.images ? "PNG, JPEG, GIF, WebP, or BMP" : "PNG, JPEG, GIF, or WebP";
	return defineTool({
		name: "read",
		description: `Read a text or image (${imageFormats}) file. Supports 1-indexed line offset and limit. Truncates large files cleanly with continuation offsets.`,
		parameters,
		structuredOutputSchema: structuredResult,
		replay: "safe",
		reads: (args) => [normalizeToolPath(args.path)],
		async execute(args, api, _call, signal) {
			const env = requireEnv(api);
			const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
			const absolute = await resolveReadToolPath(env, args.path, context);
			let targetPath = absolute;
			let info = getOrThrow(await env.fileInfo(targetPath, context));
			if (info.kind === "symlink") {
				const resolved = await env.canonicalPath(targetPath, context);
				if (resolved.ok) {
					targetPath = resolved.value;
					info = getOrThrow(await env.fileInfo(targetPath, context));
				}
			}
			if (info.kind !== "file" && info.kind !== "symlink") {
				throw new Error(`Could not read ${args.path}: path is not a file.`);
			}
			for (let attempt = 0; ; attempt++) {
				const reader = getOrThrow(await env.openBinaryReader(targetPath, undefined, context));
				try {
					const hasReaderInfo = typeof reader.info === "function";
					const before = hasReaderInfo ? getOrThrow(await reader.info(context)) : info;
					const mimeType = await detectSupportedImageMimeTypeOf({
						size: before.size,
						async read(offset, length) {
							return getOrThrow(await reader.read(offset, length, context));
						},
					});
					const result = mimeType
						? await readImage(reader, before.size, args.path, mimeType, options?.images, api, context)
						: await readText(reader, before.size, args, hasReaderInfo, context);
					if (hasReaderInfo) {
						const after = getOrThrow(await reader.info(context));
						const changed = after.size !== before.size || after.mtimeMs !== before.mtimeMs;
						const grewText = mimeType === undefined && after.size > before.size;
						if (changed && !grewText) {
							if (attempt === 0) continue;
							throw new Error(`${args.path} changed while it was read`);
						}
					}
					return result;
				} finally {
					try {
						await reader.close(BACKGROUND_CONTEXT);
					} catch {}
				}
			}
		},
	});
}
