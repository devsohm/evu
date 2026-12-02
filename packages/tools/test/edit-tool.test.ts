import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { err, type ExecutionEnv, FileError, ok } from "@evu/env";
import { NodeExecutionEnv } from "@evu/env/node";
import { applyPatch } from "diff";
import { describe, expect, it } from "vitest";
import {
	applyEditsToNormalizedContent,
	createEditTool,
	detectLineEnding,
	fuzzyFindText,
	generateDiffString,
	generateUnifiedPatch,
	normalizeToLF,
	restoreLineEndings,
	stripBom,
	withFileMutationQueue,
} from "../src/index.ts";
import { dummyCall, makeToolApi, useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/tools edit diff and edit tool", () => {
	it("rejects replacements with overlapping possible matches", () => {
		for (const [content, oldText] of [
			["aaa", "aa"],
			["\u201c\u201c\u201c", '""'],
		]) {
			expect(() => applyEditsToNormalizedContent(content, [{ oldText, newText: "X" }], "f.ts")).toThrow(
				"Found 2 occurrences",
			);
		}
	});

	it("handles line endings, BOM, fuzzy matching, batch edits, validation errors, and diff context", () => {
		expect(detectLineEnding("a\r\nb\r\n")).toBe("\r\n");
		expect(detectLineEnding("a\nb\n")).toBe("\n");
		expect(detectLineEnding("single")).toBe("\n");
		expect(normalizeToLF("a\r\nb\rc")).toBe("a\nb\nc");
		expect(restoreLineEndings("a\nb", "\n")).toBe("a\nb");
		expect(restoreLineEndings("a\nb", "\r\n")).toBe("a\r\nb");
		expect(stripBom("\ufeffhi")).toEqual({ bom: "\ufeff", text: "hi" });
		expect(stripBom("hi")).toEqual({ bom: "", text: "hi" });

		expect(fuzzyFindText("hello", "   ")).toMatchObject({ found: false });
		expect(fuzzyFindText("hello", "missing")).toMatchObject({ found: false });
		expect(fuzzyFindText("hello", "ell")).toMatchObject({ index: 1, matchLength: 3, usedFuzzyMatch: false });
		expect(fuzzyFindText("say \u201chello\u201d  \nworld", 'say "hello"')).toMatchObject({
			found: true,
			usedFuzzyMatch: true,
		});

		const curly =
			"line1 \u2018keep\u2019\nline2 \u201ctargetA\u201d\nline3 \u201ctargetB\u201d\nline4\nline5 \u201ctargetC\u201d\n";
		const fuzzyApplied = applyEditsToNormalizedContent(
			curly,
			[
				{ oldText: 'line2 "targetA"', newText: "line2 A" },
				{ oldText: 'line3 "targetB"', newText: "line3 B" },
				{ oldText: 'line5 "targetC"', newText: "line5 C" },
			],
			"f.ts",
		);
		expect(fuzzyApplied.newContent).toContain("line1 \u2018keep\u2019");
		expect(fuzzyApplied.newContent).toContain("line2 A");
		expect(fuzzyApplied.newContent).toContain("line5 C");

		const sameLine = applyEditsToNormalizedContent(
			"prefix \u201ca\u201d middle \u201cb\u201d\n",
			[
				{ oldText: '"a"', newText: "A" },
				{ oldText: '"b"', newText: "B" },
			],
			"f.ts",
		);
		expect(sameLine.newContent).toBe("prefix A middle B\n");
		expect(applyEditsToNormalizedContent("  x", [{ oldText: "  ", newText: "\t" }], "f.ts").newContent).toBe("\tx");

		expect(() => applyEditsToNormalizedContent("abc", [{ oldText: "", newText: "x" }], "f.ts")).toThrow(
			"oldText must not be empty",
		);
		expect(() =>
			applyEditsToNormalizedContent(
				"abc",
				[
					{ oldText: "a", newText: "b" },
					{ oldText: "", newText: "x" },
				],
				"f.ts",
			),
		).toThrow("edits[1].oldText must not be empty");
		expect(() => applyEditsToNormalizedContent("abc", [{ oldText: "zzz", newText: "x" }], "f.ts")).toThrow(
			"Could not find the exact text",
		);
		expect(() =>
			applyEditsToNormalizedContent(
				"abc",
				[
					{ oldText: "a", newText: "A" },
					{ oldText: "zzz", newText: "x" },
				],
				"f.ts",
			),
		).toThrow("Could not find edits[1]");
		expect(() => applyEditsToNormalizedContent("foo foo", [{ oldText: "foo", newText: "bar" }], "f.ts")).toThrow(
			"Found 2 occurrences",
		);
		expect(() =>
			applyEditsToNormalizedContent(
				"foo foo bar",
				[
					{ oldText: "bar", newText: "baz" },
					{ oldText: "foo", newText: "qux" },
				],
				"f.ts",
			),
		).toThrow("edits[1]");
		expect(() =>
			applyEditsToNormalizedContent(
				"abcdef",
				[
					{ oldText: "abcd", newText: "X" },
					{ oldText: "cdef", newText: "Y" },
				],
				"f.ts",
			),
		).toThrow("overlap");
		expect(() => applyEditsToNormalizedContent("abc", [{ oldText: "abc", newText: "abc" }], "f.ts")).toThrow(
			"The replacement produced identical content",
		);
		expect(() =>
			applyEditsToNormalizedContent(
				"abcd",
				[
					{ oldText: "ab", newText: "ab" },
					{ oldText: "cd", newText: "cd" },
				],
				"f.ts",
			),
		).toThrow("The replacements produced identical content");

		const oldLines = Array.from({ length: 30 }, (_, i) => `L${i + 1}`).join("\n");
		const newLines = oldLines.replace("L2\n", "L2_mod\n").replace("L10\n", "L10_mod\n").replace("L28\n", "L28_mod\n");
		const diff = generateDiffString(oldLines, newLines, 2);
		expect(diff.firstChangedLine).toBe(2);
		expect(diff.diff).toContain("...");
		expect(diff.diff).toContain("+ 2 L2_mod");
		expect(generateDiffString("same\nlines\n", "same\nlines\n")).toEqual({ diff: "", firstChangedLine: undefined });
		expect(generateDiffString("1\n2\n3\n4\n5\n", "1_x\n2\n3\n4\n5_x\n", 2).diff).not.toContain("...");
		expect(generateUnifiedPatch("a.txt", "a\n", "b\n")).toContain("-a");
	});

	it.each([
		{
			name: "fuzzy replacement",
			original: "keep ‘this’ and replace “old”  \n",
			edits: [{ oldText: '"old"', newText: "new" }],
			expected: "keep ‘this’ and replace new  \n",
			firstChangedLine: 1,
		},
		{
			name: "exact replacement in a mixed-line-ending file",
			original: "\ufeffkeep ‘this’ and replace “old”  \r\nuntouched local line\n",
			edits: [{ oldText: "“old”", newText: "new" }],
			expected: "\ufeffkeep ‘this’ and replace new  \r\nuntouched local line\n",
			firstChangedLine: 1,
		},
		{
			name: "multiline Unicode fuzzy replacement alongside an exact replacement",
			original: "unchanged ﬃ😀\r\nkeep ﬀ 😀 ‘same’ and Cafe\u0301 \t\r\nㄱㅏ — x  \nkeep suffix",
			edits: [
				{ oldText: "suffix", newText: "tail" },
				{ oldText: "Café\n가 - x", newText: "replacement\nlines" },
			],
			expected: "unchanged ﬃ😀\r\nkeep ﬀ 😀 ‘same’ and replacement\r\nlines  \nkeep tail",
			firstChangedLine: 2,
		},
		{
			name: "fuzzy replacement starting at a newline",
			original: "untouched \t\r\n“old”   ",
			edits: [{ oldText: '\n"old"', newText: "\nnew" }],
			expected: "untouched \t\r\nnew   ",
			firstChangedLine: 2,
		},
	])(
		"preserves file bytes and returns an applicable patch after $name",
		async ({ original, edits, expected, firstChangedLine }) => {
			const dir = await makeTempDir("evu-edit-preserve-");
			const file = path.join(dir, "edit.txt");
			await writeFile(file, original);
			const { api } = makeToolApi(new NodeExecutionEnv({ cwd: dir }));
			const result = await createEditTool().execute(
				{ path: "edit.txt", edits },
				api,
				dummyCall,
				new AbortController().signal,
			);

			expect(await readFile(file)).toEqual(Buffer.from(expected));
			expect(applyPatch(original, result.details?.patch ?? "", { autoConvertLineEndings: false })).toBe(expected);
			expect(result.details?.firstChangedLine).toBe(firstChangedLine);
		},
	);

	it.each([
		{ original: "start ﬃ end\n", oldText: "fi" },
		{ original: "start a\u0301\u0323 end\n", oldText: "ạ" },
	])("rejects a fuzzy match that has no original range for $oldText", async ({ original, oldText }) => {
		const dir = await makeTempDir("evu-edit-partial-");
		const file = path.join(dir, "edit.txt");
		await writeFile(file, original);
		const { api } = makeToolApi(new NodeExecutionEnv({ cwd: dir }));

		await expect(
			createEditTool().execute(
				{ path: "edit.txt", edits: [{ oldText, newText: "x" }] },
				api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("Could not find the exact text");
		expect(await readFile(file, "utf8")).toBe(original);
	});

	it.each([
		{
			name: "duplicate exact matches hidden by Unicode normalization",
			original: Buffer.from("e\u0301 / e\u0301\n"),
			oldText: "e",
			newText: "x",
			message: "Found 2 occurrences",
		},
		{
			name: "invalid UTF-8 outside the replacement",
			original: Buffer.concat([Buffer.from("old\n"), Buffer.from([0xff, 10])]),
			oldText: "old",
			newText: "new",
			message: "File is not valid UTF-8",
		},
		{
			name: "an unpaired surrogate in the replacement",
			original: Buffer.from("old\n"),
			oldText: "old",
			newText: "\ud800",
			message: "newText must be well-formed Unicode",
		},
		{
			name: "an unpaired surrogate matching part of a character",
			original: Buffer.from("😀\n"),
			oldText: "\ud83d",
			newText: "x",
			message: "oldText must be well-formed Unicode",
		},
	])("leaves file bytes intact when rejecting $name", async ({ original, oldText, newText, message }) => {
		const dir = await makeTempDir("evu-edit-invalid-text-");
		const file = path.join(dir, "edit.txt");
		await writeFile(file, original);
		const { api } = makeToolApi(new NodeExecutionEnv({ cwd: dir }));

		await expect(
			createEditTool().execute(
				{ path: "edit.txt", edits: [{ oldText, newText }] },
				api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow(message);
		expect(await readFile(file)).toEqual(original);
	});

	it("normalizes prepareArguments inputs and enforces abort, queue, and I/O error paths", async () => {
		const dir = await makeTempDir("evu-edit-edge-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const editTool = createEditTool();

		expect(editTool.prepareArguments!(null as unknown as Record<string, unknown>)).toBeNull();
		expect(editTool.prepareArguments!([] as unknown as Record<string, unknown>)).toEqual([]);
		expect(editTool.prepareArguments!({ path: "a", edits: '[{"oldText":"a","newText":"b"}]' })).toEqual({
			path: "a",
			edits: [{ oldText: "a", newText: "b" }],
		});
		expect(editTool.prepareArguments!({ path: "a", edits: '{"oldText":"a","newText":"b"}' })).toEqual({
			path: "a",
			edits: [{ oldText: "a", newText: "b" }],
		});
		expect(editTool.prepareArguments!({ path: "a", edits: "{invalid json" })).toEqual({
			path: "a",
			edits: "{invalid json",
		});
		expect(editTool.prepareArguments!({ path: "a", edits: "42" })).toEqual({
			path: "a",
			edits: "42",
		});
		expect(
			editTool.prepareArguments!({
				path: "a",
				edits: [{ oldText: "x", newText: "y" }],
				oldText: "a",
				newText: "b",
			}),
		).toEqual({
			path: "a",
			edits: [
				{ oldText: "x", newText: "y" },
				{ oldText: "a", newText: "b" },
			],
		});
		expect(editTool.prepareArguments!({ path: "a", edits: { oldText: "a", newText: "b" } })).toEqual({
			path: "a",
			edits: [{ oldText: "a", newText: "b" }],
		});
		expect(editTool.mutates!({ path: "a", edits: [] })).toEqual(["a"]);

		const { api } = makeToolApi(env);
		const { api: noEnvApi } = makeToolApi(undefined);

		await expect(
			editTool.execute({ path: "a.txt", edits: [] }, api, dummyCall, new AbortController().signal),
		).rejects.toThrow("at least one replacement");
		await expect(
			editTool.execute(
				{ path: "a.txt", edits: [{ oldText: "a", newText: "b" }] },
				noEnvApi,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("requires an ExecutionEnv");

		const aborted = new AbortController();
		aborted.abort();
		await expect(
			editTool.execute({ path: "a.txt", edits: [{ oldText: "a", newText: "b" }] }, api, dummyCall, aborted.signal),
		).rejects.toThrow("aborted");

		const abortLater = new AbortController();
		let holdEntered!: () => void;
		let releaseHold!: () => void;
		const entered = new Promise<void>((r) => {
			holdEntered = r;
		});
		const released = new Promise<void>((r) => {
			releaseHold = r;
		});
		const holdQueue = withFileMutationQueue(
			env,
			path.join(dir, "queued-edit.txt"),
			async () => {
				holdEntered();
				await released;
			},
			BACKGROUND_CONTEXT,
		);
		await entered;
		let waitingOnQueue!: () => void;
		const queueWaiting = new Promise<void>((r) => {
			waitingOnQueue = r;
		});
		const origAddListener = abortLater.signal.addEventListener.bind(abortLater.signal);
		abortLater.signal.addEventListener = ((
			type: string,
			listener: EventListenerOrEventListenerObject,
			opts?: boolean | AddEventListenerOptions,
		) => {
			origAddListener(type, listener, opts);
			if (type === "abort") waitingOnQueue();
		}) as AbortSignal["addEventListener"];
		const queuedEdit = editTool.execute(
			{ path: "queued-edit.txt", edits: [{ oldText: "a", newText: "b" }] },
			api,
			dummyCall,
			abortLater.signal,
		);
		await queueWaiting;
		abortLater.abort();
		releaseHold();
		await Promise.all([holdQueue, expect(queuedEdit).rejects.toThrow("Operation aborted")]);

		await expect(
			editTool.execute(
				{ path: "missing.txt", edits: [{ oldText: "a", newText: "b" }] },
				api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("Could not edit file");

		await mkdir(path.join(dir, "subdir"));
		await expect(
			editTool.execute(
				{ path: "subdir", edits: [{ oldText: "a", newText: "b" }] },
				api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("Path is not a file");

		const failReadEnv = {
			...env,
			id: "fail-read",
			absolutePath: env.absolutePath.bind(env),
			canonicalPath: env.canonicalPath.bind(env),
			joinPath: env.joinPath.bind(env),
			async fileInfo() {
				return ok({ kind: "file", size: 1, mtimeMs: 0 });
			},
			async readBinaryFile() {
				return err(new FileError("permission_denied", "cannot read", "x"));
			},
		} as unknown as ExecutionEnv;
		await expect(
			editTool.execute(
				{ path: "x", edits: [{ oldText: "a", newText: "b" }] },
				makeToolApi(failReadEnv).api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("permission_denied");

		const failWriteEnv = {
			...failReadEnv,
			id: "fail-write",
			async readBinaryFile() {
				return ok(new TextEncoder().encode("a"));
			},
			async writeFile() {
				return err(new FileError("permission_denied", "cannot write", "x"));
			},
		} as unknown as ExecutionEnv;
		await expect(
			editTool.execute(
				{ path: "x", edits: [{ oldText: "a", newText: "b" }] },
				makeToolApi(failWriteEnv).api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("permission_denied");
	});
});
