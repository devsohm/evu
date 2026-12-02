import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ToolApi } from "@evu/agent";
import { createModels, fauxProvider } from "@evu/ai";
import { err, type ExecutionEnv, FileError, type FileInfo, ok } from "@evu/env";
import { NodeExecutionEnv } from "@evu/env/node";
import { createNodePhotonImages } from "@evu/images/node";
import { PhotonImage } from "@silvia-odwyer/photon/photon_rs.js";
import { describe, expect, it } from "vitest";
import { createReadTool, DEFAULT_MAX_BYTES } from "../src/index.ts";
import { dummyCall, makeToolApi, useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

function fixtureFileInfo(filePath: string, metadata: Pick<FileInfo, "kind" | "size" | "mtimeMs">) {
	return ok({ ...metadata, name: path.basename(filePath), path: filePath });
}

describe("@evu/tools read tool", () => {
	it("handles text boundaries, truncation, empty files, BOM, and image fallback modes", async () => {
		const dir = await makeTempDir("evu-read-edge-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const readTool = createReadTool();
		const { api } = makeToolApi(env);

		await expect(
			readTool.execute({ path: "a.txt" }, makeToolApi(undefined).api, dummyCall, new AbortController().signal),
		).rejects.toThrow("requires an ExecutionEnv");

		await mkdir(path.join(dir, "folder"));
		await expect(readTool.execute({ path: "folder" }, api, dummyCall, new AbortController().signal)).rejects.toThrow(
			"not a file",
		);

		await writeFile(path.join(dir, "empty.txt"), "");
		const emptyRes = await readTool.execute({ path: "empty.txt" }, api, dummyCall, new AbortController().signal);
		expect(emptyRes.output).toEqual([]);

		await writeFile(path.join(dir, "bom.txt"), "\ufeffone\ntwo\nthree\n");
		const bomRes = await readTool.execute(
			{ path: "bom.txt", offset: 1, limit: 1 },
			api,
			dummyCall,
			new AbortController().signal,
		);
		expect(bomRes.structured).toBe("one");
		expect(bomRes.diagnostics?.[0]?.code).toBe("more_lines");

		await expect(
			readTool.execute({ path: "bom.txt", offset: 99 }, api, dummyCall, new AbortController().signal),
		).rejects.toThrow("beyond end of file");

		const zeroLim = await readTool.execute(
			{ path: "bom.txt", offset: 1, limit: 0 },
			api,
			dummyCall,
			new AbortController().signal,
		);
		expect(zeroLim.structured).toBe("");

		await expect(
			readTool.execute({ path: "bom.txt", offset: 1, limit: -1 }, api, dummyCall, new AbortController().signal),
		).rejects.toThrow("Invalid limit");

		await writeFile(path.join(dir, "longline.txt"), "x".repeat(DEFAULT_MAX_BYTES + 200) + "\nnext\n");
		const longRes = await readTool.execute({ path: "longline.txt" }, api, dummyCall, new AbortController().signal);
		expect(longRes.diagnostics?.[0]?.severity).toBe("warning");
		expect(longRes.diagnostics?.[0]?.code).toBe("truncated");
		await expect(
			readTool.execute({ path: "bom.txt", offset: 1, limit: Number.NaN }, api, dummyCall, new AbortController().signal),
		).rejects.toThrow("Invalid limit");
		await expect(
			readTool.execute(
				{ path: "bom.txt", offset: Number.POSITIVE_INFINITY, limit: 1 },
				api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("beyond end of file");

		const earlyEofEnv = {
			...env,
			absolutePath: env.absolutePath.bind(env),
			exists: async () => ok(true),
			fileInfo: async (p: string) => fixtureFileInfo(p, { kind: "file", size: 10, mtimeMs: 0 }),
			openBinaryReader: async () =>
				ok({
					async read(offset: number) {
						return ok(offset === 0 ? new Uint8Array([97, 98, 99]) : new Uint8Array(0));
					},
					async scanLines() {
						return ok({ start: 1, end: 10, lastLineStart: 1, newlines: 0, selectedBytes: 9, firstLineBytes: 9 });
					},
					async close() {},
				}),
		} as unknown as ExecutionEnv;
		const earlyRes = await readTool.execute(
			{ path: "short.txt" },
			makeToolApi(earlyEofEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(earlyRes.structured).toBe("");

		const manyLines = Array.from({ length: 2050 }, (_, i) => `line ${i}`).join("\n") + "\n";
		await writeFile(path.join(dir, "many.txt"), manyLines);
		const manyRes = await readTool.execute({ path: "many.txt" }, api, dummyCall, new AbortController().signal);
		expect(manyRes.diagnostics?.[0]?.code).toBe("truncated");

		await createNodePhotonImages({ worker: false });
		const smallPx = new PhotonImage(new Uint8Array(4 * 4 * 4).fill(90), 4, 4);
		await writeFile(path.join(dir, "small.png"), smallPx.get_bytes());
		smallPx.free();

		const smallOk = await readTool.execute({ path: "small.png" }, api, dummyCall, new AbortController().signal);
		expect(smallOk.isError).toBeUndefined();
		expect(smallOk.output?.[0]?.type).toBe("image");

		const noModelApi = {
			...api,
			async getAgentConfig() {
				return {};
			},
		} as unknown as ToolApi;
		const smallNoModel = await readTool.execute(
			{ path: "small.png" },
			noModelApi,
			dummyCall,
			new AbortController().signal,
		);
		expect(smallNoModel.output?.[0]?.type).toBe("image");

		const smallTight = await readTool.execute(
			{ path: "small.png" },
			makeToolApi(env, { maxWidth: 2, maxHeight: 2 }).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(smallTight.isError).toBe(true);
		expect(smallTight.diagnostics?.[0]?.code).toBe("unsupported_image");

		const failProcRead = createReadTool({
			images: {
				async prepare() {
					return undefined;
				},
			},
		});
		const failProcRes = await failProcRead.execute({ path: "small.png" }, api, dummyCall, new AbortController().signal);
		expect(failProcRes.isError).toBe(true);
	});

	it("removes a leading BOM split across short reads and preserves a BOM inside the text", async () => {
		const dir = await makeTempDir("evu-read-short-bom-");
		await writeFile(path.join(dir, "bom.txt"), "\ufeffone\n\ufefftwo\n");
		const env = new NodeExecutionEnv({ cwd: dir });
		const open = env.openBinaryReader.bind(env);
		env.openBinaryReader = async (...args) => {
			const opened = await open(...args);
			if (!opened.ok) return opened;
			const reader = opened.value;
			return ok({
				info: reader.info.bind(reader),
				read: (offset, length, context) => reader.read(offset, Math.min(length, 2), context),
				scanLines: reader.scanLines.bind(reader),
				close: reader.close.bind(reader),
			});
		};
		const { api } = makeToolApi(env);
		const result = await createReadTool().execute({ path: "bom.txt" }, api, dummyCall, new AbortController().signal);
		expect(result.structured).toBe("one\n\ufefftwo\n");
	});

	it("rounds fractional line positions consistently and reports a partial line", async () => {
		const dir = await makeTempDir("evu-read-offset-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const { api } = makeToolApi(env);
		const readTool = createReadTool();
		const signal = new AbortController().signal;
		const longLine = "x".repeat(DEFAULT_MAX_BYTES + 200);
		await writeFile(path.join(dir, "longline.txt"), `${longLine}\nnext\n`);

		const wholeOffset = await readTool.execute({ path: "longline.txt", offset: 1 }, api, dummyCall, signal);
		const fractional = await readTool.execute({ path: "longline.txt", offset: 1.5 }, api, dummyCall, signal);
		expect(fractional.structured).toHaveLength(DEFAULT_MAX_BYTES);
		expect(fractional).toEqual(wholeOffset);
		expect(fractional.diagnostics?.[0]?.message).toContain("Line 1 is 50.2KB");
		expect(fractional.details).toMatchObject({
			truncation: { outputBytes: DEFAULT_MAX_BYTES, outputLines: 1, lastLinePartial: true },
		});

		await writeFile(path.join(dir, "lines.txt"), "one\ntwo\nthree\n");
		const selected = await readTool.execute({ path: "lines.txt", offset: 1.5, limit: 1.5 }, api, dummyCall, signal);
		expect(selected.structured).toBe("one");
		expect(selected.diagnostics?.[0]?.message).toContain("2 more lines in file. Use offset=2 to continue.");
	});

	it("handles trailing newlines, symlink resolution, huge image caps, short-read loops, and close errors", async () => {
		const dir = await makeTempDir("evu-read-symlinks-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const readTool = createReadTool();
		const { api } = makeToolApi(env);

		await writeFile(path.join(dir, "two.txt"), "a\nb\n");
		await expect(
			readTool.execute({ path: "two.txt", offset: 3 }, api, dummyCall, new AbortController().signal),
		).rejects.toThrow("2 lines total");
		const oneOfTwo = await readTool.execute(
			{ path: "two.txt", offset: 1, limit: 1 },
			api,
			dummyCall,
			new AbortController().signal,
		);
		expect(oneOfTwo.diagnostics?.[0]?.message).toContain("1 more lines");

		const smallPx = new PhotonImage(new Uint8Array(2 * 2 * 4).fill(80), 2, 2);
		const pngBytes = smallPx.get_bytes();
		smallPx.free();
		const hugeImageEnv = {
			...env,
			absolutePath: env.absolutePath.bind(env),
			exists: async () => ok(true),
			fileInfo: async (p: string) => fixtureFileInfo(p, { kind: "file", size: 60 * 1024 * 1024, mtimeMs: 0 }),
			openBinaryReader: async () =>
				ok({
					async read(offset: number, length: number) {
						return ok(pngBytes.subarray(offset, offset + length));
					},
					async scanLines() {
						return ok({ start: 0, end: 0, lastLineStart: 0, newlines: 0, selectedBytes: 0, firstLineBytes: 0 });
					},
					async close() {
						throw new Error("close ignored");
					},
				}),
		} as unknown as ExecutionEnv;
		const hugeRes = await readTool.execute(
			{ path: "huge.png" },
			makeToolApi(hugeImageEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(hugeRes.isError).toBe(true);
		expect(hugeRes.output?.[0]?.type === "text" && hugeRes.output[0].text).toContain(
			"exceeds maximum readable image size",
		);

		let shortCalls = 0;
		const shortImageEnv = {
			...env,
			absolutePath: env.absolutePath.bind(env),
			exists: async () => ok(true),
			canonicalPath: async (p: string) => ok(p.replace("link.png", "real.png")),
			fileInfo: async (p: string) =>
				fixtureFileInfo(
					p,
					p.endsWith("link.png")
						? { kind: "symlink", size: 8, mtimeMs: 0 }
						: { kind: "file", size: pngBytes.length + 4, mtimeMs: 0 },
				),
			openBinaryReader: async () =>
				ok({
					async read(offset: number, length: number) {
						shortCalls++;
						if (offset >= pngBytes.length) return ok(new Uint8Array(0));
						return ok(pngBytes.subarray(offset, offset + Math.min(length, 2)));
					},
					async scanLines() {
						return ok({ start: 0, end: 0, lastLineStart: 0, newlines: 0, selectedBytes: 0, firstLineBytes: 0 });
					},
					async close() {},
				}),
		} as unknown as ExecutionEnv;
		const shortRes = await readTool.execute(
			{ path: "link.png" },
			makeToolApi(shortImageEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(shortRes.output).toEqual([
			{ type: "image", data: Buffer.from(pngBytes).toString("base64"), mimeType: "image/png" },
		]);
		expect(shortCalls).toBeGreaterThan(2);

		const unresolvableSymlinkEnv = {
			...env,
			absolutePath: env.absolutePath.bind(env),
			exists: async () => ok(true),
			canonicalPath: async () => err(new FileError("not_supported", "unsupported", "/s")),
			fileInfo: async (p: string) => fixtureFileInfo(p, { kind: "symlink", size: 3, mtimeMs: 0 }),
			openBinaryReader: async () =>
				ok({
					async read() {
						return ok(new Uint8Array([97, 98, 99]));
					},
					async scanLines() {
						return ok({ start: 0, end: 3, lastLineStart: 0, newlines: 0, selectedBytes: 3, firstLineBytes: 3 });
					},
					async close() {},
				}),
		} as unknown as ExecutionEnv;
		const symRes = await readTool.execute(
			{ path: "sym.txt" },
			makeToolApi(unresolvableSymlinkEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(symRes.structured).toBe("abc");
	});

	it("fast-rejects unsupported BMPs, annotates text-only models, and retries once when a file mutates mid-read", async () => {
		const dir = await makeTempDir("evu-read-change-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const { api } = makeToolApi(env);
		const readTool = createReadTool();

		const bmp = new Uint8Array(58);
		bmp.set([0x42, 0x4d]);
		const bv = new DataView(bmp.buffer);
		bv.setUint32(2, 58, true);
		bv.setUint32(10, 54, true);
		bv.setUint32(14, 40, true);
		bv.setInt32(18, 1, true);
		bv.setInt32(22, 1, true);
		bv.setUint16(26, 1, true);
		bv.setUint16(28, 24, true);
		await writeFile(path.join(dir, "tiny.bmp"), bmp);
		const bmpErr = await readTool.execute({ path: "tiny.bmp" }, api, dummyCall, new AbortController().signal);
		expect(bmpErr.isError).toBe(true);
		expect(bmpErr.diagnostics?.[0]?.code).toBe("unsupported_image");

		await createNodePhotonImages({ worker: false });
		const px = new PhotonImage(new Uint8Array(2 * 2 * 4).fill(80), 2, 2);
		await writeFile(path.join(dir, "tiny.png"), px.get_bytes());
		px.free();
		const textOnlyProvider = fauxProvider({ models: [{ id: "text-only", input: ["text"] }] });
		const textModels = createModels();
		textModels.setProvider(textOnlyProvider.provider);
		const textApi = {
			...api,
			models: textModels,
			async getAgentConfig() {
				return { model: { provider: textOnlyProvider.provider.id, modelId: "text-only" } };
			},
		} as unknown as ToolApi;
		const imgTextModel = await readTool.execute({ path: "tiny.png" }, textApi, dummyCall, new AbortController().signal);
		expect(imgTextModel.details).toEqual({ imageUnsupportedByModel: "text-only" });

		let retryCalls = 0;
		const retryOnceEnv = {
			...env,
			absolutePath: env.absolutePath.bind(env),
			exists: async () => ok(true),
			fileInfo: async (p: string) => fixtureFileInfo(p, { kind: "file", size: 5, mtimeMs: 100 }),
			openBinaryReader: async () => {
				const attempt = retryCalls++;
				let infoCalls = 0;
				return ok({
					async info() {
						infoCalls++;
						return ok({ kind: "file", size: 5, mtimeMs: attempt === 0 && infoCalls === 2 ? 200 : 100 });
					},
					async read(offset: number, length: number) {
						return ok(new TextEncoder().encode("hello").subarray(offset, offset + length));
					},
					async scanLines() {
						return ok({ start: 0, end: 5, lastLineStart: 0, newlines: 0, selectedBytes: 5, firstLineBytes: 5 });
					},
					async close() {},
				});
			},
		} as unknown as ExecutionEnv;
		const retried = await readTool.execute(
			{ path: "mut.txt" },
			makeToolApi(retryOnceEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(retried.structured).toBe("hello");
		expect(retryCalls).toBe(2);

		let alwaysTick = 0;
		const alwaysMutatingEnv = {
			...retryOnceEnv,
			openBinaryReader: async () =>
				ok({
					async info() {
						return ok({ kind: "file", size: 5, mtimeMs: ++alwaysTick });
					},
					async read(offset: number, length: number) {
						return ok(new TextEncoder().encode("hello").subarray(offset, offset + length));
					},
					async scanLines() {
						return ok({ start: 0, end: 5, lastLineStart: 0, newlines: 0, selectedBytes: 5, firstLineBytes: 5 });
					},
					async close() {},
				}),
		} as unknown as ExecutionEnv;
		await expect(
			readTool.execute(
				{ path: "mut.txt" },
				makeToolApi(alwaysMutatingEnv).api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("changed while it was read");

		// R3-TOOL-1: growing text file read with offset + limit probes post-scan EOF size instead of stale before.size
		const growingEnv = {
			...env,
			absolutePath: env.absolutePath.bind(env),
			exists: async () => ok(true),
			fileInfo: async (p: string) => fixtureFileInfo(p, { kind: "file", size: 6, mtimeMs: 100 }),
			openBinaryReader: async () => {
				let content = new TextEncoder().encode("line1\n");
				let scanned = false;
				return ok({
					async info() {
						return ok({ kind: "file", size: content.byteLength, mtimeMs: scanned ? 200 : 100 });
					},
					async read(offset: number, length: number) {
						return ok(content.subarray(offset, offset + length));
					},
					async scanLines(opts: { startLine: number; endLine?: number }) {
						content = new TextEncoder().encode("line1\nline2");
						scanned = true;
						if (opts.startLine === 1) {
							return ok({ start: 6, end: 11, lastLineStart: 6, newlines: 1, selectedBytes: 5, firstLineBytes: 5 });
						}
						return ok({ start: 0, end: 5, lastLineStart: 6, newlines: 1, selectedBytes: 5, firstLineBytes: 5 });
					},
					async close() {},
				});
			},
		} as unknown as ExecutionEnv;
		const growLine2 = await readTool.execute(
			{ path: "grow.log", offset: 2, limit: 1 },
			makeToolApi(growingEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(growLine2.structured).toBe("line2");
		const growLine1 = await readTool.execute(
			{ path: "grow.log", offset: 1, limit: 1 },
			makeToolApi(growingEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(growLine1.structured).toBe("line1");
		expect(growLine1.diagnostics?.some((d) => d.code === "more_lines")).toBe(true);

		// Also cover reader without info() when limit is specified
		const noInfoEnv = {
			...growingEnv,
			fileInfo: async (p: string) => fixtureFileInfo(p, { kind: "file", size: 11, mtimeMs: 100 }),
			openBinaryReader: async () =>
				ok({
					async read(offset: number, length: number) {
						return ok(new TextEncoder().encode("line1\nline2").subarray(offset, offset + length));
					},
					async scanLines() {
						return ok({ start: 0, end: 5, lastLineStart: 6, newlines: 1, selectedBytes: 5, firstLineBytes: 5 });
					},
					async close() {},
				}),
		} as unknown as ExecutionEnv;
		const noInfoRes = await readTool.execute(
			{ path: "no-info.txt", offset: 1, limit: 1 },
			makeToolApi(noInfoEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(noInfoRes.structured).toBe("line1");
		expect(noInfoRes.diagnostics?.some((d) => d.code === "more_lines")).toBe(true);

		// R4-TOOL-1: post-scan file mutation (trailing newline append, new line append, or truncation)
		// re-scans EOF atomically so line counts and slice offsets stay consistent.
		const makeMutatingTextEnv = (initial: string, mutated: string) => {
			const enc = new TextEncoder();
			const dec = new TextDecoder();
			const scanBytes = (buf: Uint8Array, startLine: number, endLine?: number) => {
				const text = dec.decode(buf);
				const lines = text.split("\n");
				const newlines = lines.length - 1;
				const lineStarts: number[] = [0];
				for (let i = 0; i < buf.length; i++) {
					if (buf[i] === 10) lineStarts.push(i + 1);
				}
				const start = startLine < lineStarts.length ? lineStarts[startLine]! : buf.length;
				const end = endLine !== undefined && endLine < lineStarts.length ? lineStarts[endLine]! - 1 : buf.length;
				const slice = buf.subarray(start, Math.max(start, end));
				const firstNl = slice.indexOf(10);
				return {
					start,
					end: Math.max(start, end),
					lastLineStart: lineStarts[lineStarts.length - 1]!,
					newlines,
					selectedBytes: slice.byteLength,
					firstLineBytes: firstNl === -1 ? slice.byteLength : firstNl,
				};
			};
			const initialBytes = enc.encode(initial);
			return {
				...env,
				absolutePath: env.absolutePath.bind(env),
				exists: async () => ok(true),
				fileInfo: async (p: string) =>
					fixtureFileInfo(p, { kind: "file", size: initialBytes.byteLength, mtimeMs: 100 }),
				openBinaryReader: async () => {
					let current = initialBytes;
					let firstScanDone = false;
					return ok({
						async info() {
							return ok({ kind: "file", size: current.byteLength, mtimeMs: firstScanDone ? 200 : 100 });
						},
						async read(offset: number, length: number) {
							return ok(current.subarray(offset, offset + length));
						},
						async scanLines(opts: { startLine: number; endLine?: number }) {
							const res = scanBytes(current, opts.startLine, opts.endLine);
							if (!firstScanDone) {
								firstScanDone = true;
								current = enc.encode(mutated);
							}
							return ok(res);
						},
						async close() {},
					});
				},
			} as unknown as ExecutionEnv;
		};

		// Trace A: "line1\nline2" grows trailing "\n" between scanTo(2) and reader.info()
		const traceA = await readTool.execute(
			{ path: "trace-a.log", offset: 2, limit: 1 },
			makeToolApi(makeMutatingTextEnv("line1\nline2", "line1\nline2\n")).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(traceA.structured).toBe("line2");

		// Trace B: "line1\nline2\n" appends "line3" between scanTo(3) and reader.info()
		const traceB = await readTool.execute(
			{ path: "trace-b.log", offset: 3, limit: 1 },
			makeToolApi(makeMutatingTextEnv("line1\nline2\n", "line1\nline2\nline3")).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(traceB.structured).toBe("line3");

		// Trace C: "line1\nli" grows in-place on line 2 to "line1\nline2\n" between scanTo(2) and reader.info()
		const traceC = await readTool.execute(
			{ path: "trace-c.log", offset: 2, limit: 1 },
			makeToolApi(makeMutatingTextEnv("line1\nli", "line1\nline2\n")).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(traceC.structured).toBe("line2");

		// R5-TOOL-1: multi-step growth stabilizes on retry, continuously growing files fall back to one atomic scanTo(undefined),
		// and readers without info() use an atomic scanTo(undefined) instead of stale fileInfo.size.
		const makeMultiStageTextEnv = (stages: readonly string[], includeInfo: boolean) => {
			const enc = new TextEncoder();
			const dec = new TextDecoder();
			const scanBytes = (buf: Uint8Array, startLine: number, endLine?: number) => {
				const text = dec.decode(buf);
				const lines = text.split("\n");
				const newlines = lines.length - 1;
				const lineStarts: number[] = [0];
				for (let i = 0; i < buf.length; i++) {
					if (buf[i] === 10) lineStarts.push(i + 1);
				}
				const start = startLine < lineStarts.length ? lineStarts[startLine]! : buf.length;
				const end = endLine !== undefined && endLine < lineStarts.length ? lineStarts[endLine]! - 1 : buf.length;
				const slice = buf.subarray(start, Math.max(start, end));
				const firstNl = slice.indexOf(10);
				return {
					start,
					end: Math.max(start, end),
					lastLineStart: lineStarts[lineStarts.length - 1]!,
					newlines,
					selectedBytes: slice.byteLength,
					firstLineBytes: firstNl === -1 ? slice.byteLength : firstNl,
				};
			};
			const firstBytes = enc.encode(stages[0]!);
			return {
				...env,
				absolutePath: env.absolutePath.bind(env),
				exists: async () => ok(true),
				fileInfo: async (p: string) => fixtureFileInfo(p, { kind: "file", size: firstBytes.byteLength, mtimeMs: 100 }),
				openBinaryReader: async () => {
					let idx = 0;
					const readerObj: Record<string, unknown> = {
						async read(offset: number, length: number) {
							const buf = enc.encode(stages[idx]!);
							return ok(buf.subarray(offset, offset + length));
						},
						async scanLines(opts: { startLine: number; endLine?: number }) {
							const buf = enc.encode(stages[idx]!);
							const res = scanBytes(buf, opts.startLine, opts.endLine);
							if (idx < stages.length - 1) idx++;
							return ok(res);
						},
						async close() {},
					};
					if (includeInfo) {
						readerObj.info = async () =>
							ok({ kind: "file", size: enc.encode(stages[idx]!).byteLength, mtimeMs: 100 + idx });
					}
					return ok(readerObj);
				},
			} as unknown as ExecutionEnv;
		};

		// Two consecutive appends between scans -> stabilizes on retry 1 and returns line 3
		const twoGrowth = await readTool.execute(
			{ path: "grow2.log", offset: 3, limit: 1 },
			makeToolApi(makeMultiStageTextEnv(["line1\nline2", "line1\nline2\n", "line1\nline2\nline3\n"], true)).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(twoGrowth.structured).toBe("line3");

		// Continuous growth across all bounded retries -> falls back to atomic unbounded scan and slices to limit: 1
		const continuousGrowth = await readTool.execute(
			{ path: "grow-forever.log", offset: 1, limit: 1 },
			makeToolApi(
				makeMultiStageTextEnv(
					[
						"line1\nline2\n",
						"line1\nline2\nline3\n",
						"line1\nline2\nline3\nline4\n",
						"line1\nline2\nline3\nline4\nline5\n",
					],
					true,
				),
			).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(continuousGrowth.structured).toBe("line1");
		expect(continuousGrowth.diagnostics?.some((d) => d.code === "more_lines")).toBe(true);

		// hasReaderInfo === false where file grew from 11 bytes ("line1\nline2") to 18 bytes ("line1\nline2\nline3\n") before scan
		const noInfoGrownEnv = {
			...makeMultiStageTextEnv(["line1\nline2\nline3\n"], false),
			fileInfo: async (p: string) => fixtureFileInfo(p, { kind: "file", size: 11, mtimeMs: 100 }),
		} as unknown as ExecutionEnv;
		const noInfoLine1 = await readTool.execute(
			{ path: "no-info-grow.log", offset: 1, limit: 1 },
			makeToolApi(noInfoGrownEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(noInfoLine1.structured).toBe("line1");
		expect(noInfoLine1.diagnostics?.find((d) => d.code === "more_lines")?.message).toContain("2 more lines");
		await expect(
			readTool.execute(
				{ path: "no-info-grow.log", offset: 4, limit: 1 },
				makeToolApi(noInfoGrownEnv).api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("3 lines total");

		// R6-TOOL-1: unboundedFallback computes exact range totalBytes (not capped prefix size) and preserves trailing newline when limit > count
		const lines200 = `${Array.from({ length: 200 }, (_, i) => `${String(i).padStart(4, "0")}-${"a".repeat(994)}`).join("\n")}\n`;
		const bigNoInfo = makeMultiStageTextEnv([lines200], false);
		const bigRes = await readTool.execute(
			{ path: "big-no-info.log", offset: 1, limit: 200 },
			makeToolApi(bigNoInfo).api,
			dummyCall,
			new AbortController().signal,
		);
		expect((bigRes.details as { truncation?: { totalBytes: number } })?.truncation?.totalBytes).toBe(
			lines200.length - 1,
		);

		const oneHugeLine = "x".repeat(100_000);
		const hugeNoInfo = makeMultiStageTextEnv([oneHugeLine], false);
		const hugeRes = await readTool.execute(
			{ path: "huge-line.log", offset: 1, limit: 1 },
			makeToolApi(hugeNoInfo).api,
			dummyCall,
			new AbortController().signal,
		);
		expect((hugeRes.details as { truncation?: { totalBytes: number } })?.truncation?.totalBytes).toBe(100_000);

		const trailingNlNoInfo = makeMultiStageTextEnv(["a\nb\n"], false);
		const trailingNlRes = await readTool.execute(
			{ path: "trailing-nl.log", offset: 1, limit: 5 },
			makeToolApi(trailingNlNoInfo).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(trailingNlRes.structured).toBe("a\nb\n");
	});
});
