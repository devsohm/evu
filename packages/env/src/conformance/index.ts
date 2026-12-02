import assert from "node:assert/strict";
import { awaitWithContext, BACKGROUND_CONTEXT, type Context, withAbortSignal, withCancel } from "@evu/core/context";
import { type ExecutionEnv, type FileInfo, getOrThrow, type Result } from "../index.ts";

export interface EnvConformanceCase {
	readonly name: string;
	run(): Promise<void>;
}

export interface EnvConformanceHarness {
	readonly env: ExecutionEnv;
	cleanup(): Promise<void>;
}

export interface EnvConformanceOptions {
	readonly windowSupported?: boolean;
	readonly symlinks?: boolean;
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

function abortedContext(): Context {
	const controller = new AbortController();
	controller.abort();
	return withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
}

function expectErrorCode(result: Result<unknown, { readonly code: string }>, expected: string): void {
	assert.equal(result.ok, false);
	assert.equal((result as { readonly ok: false; readonly error: { readonly code: string } }).error.code, expected);
}

function pause(ms: number): Promise<void> {
	return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function createEnvConformance(
	createHarness: () => Promise<EnvConformanceHarness>,
	options: EnvConformanceOptions = {},
): readonly EnvConformanceCase[] {
	const cases: EnvConformanceCase[] = [
		{
			name: "reads, writes, appends, truncates, flushes, renames, removes files, and reports error boundaries",
			async run() {
				const harness = await createHarness();
				try {
					const { env } = harness;
					const abs = getOrThrow(await env.absolutePath("sub/hello.txt", BACKGROUND_CONTEXT));
					assert.ok(abs.endsWith("hello.txt"));
					const joined = getOrThrow(await env.joinPath(["a", "b"], BACKGROUND_CONTEXT));
					assert.ok(joined.includes("a"));
					assert.ok(joined.includes("b"));

					getOrThrow(await env.writeFile("sub/hello.txt", "hello", BACKGROUND_CONTEXT));
					getOrThrow(await env.appendFile("sub/hello.txt", " world\nline2", BACKGROUND_CONTEXT));
					assert.equal(getOrThrow(await env.readTextFile("sub/hello.txt", BACKGROUND_CONTEXT)), "hello world\nline2");
					assert.deepEqual(getOrThrow(await env.readTextLines("sub/hello.txt", undefined, BACKGROUND_CONTEXT)), [
						"hello world",
						"line2",
					]);
					assert.deepEqual(getOrThrow(await env.readTextLines("sub/hello.txt", { maxLines: 1 }, BACKGROUND_CONTEXT)), [
						"hello world",
					]);
					getOrThrow(await env.truncateFile("sub/hello.txt", 5, BACKGROUND_CONTEXT));
					getOrThrow(await env.flushFile("sub/hello.txt", BACKGROUND_CONTEXT));
					assert.equal(getOrThrow(await env.readTextFile("sub/hello.txt", BACKGROUND_CONTEXT)), "hello");

					const binData = new Uint8Array([0, 1, 2, 255]);
					getOrThrow(await env.writeFile("sub/raw.bin", binData, BACKGROUND_CONTEXT));
					assert.deepEqual(
						Array.from(getOrThrow(await env.readBinaryFile("sub/raw.bin", BACKGROUND_CONTEXT))),
						[0, 1, 2, 255],
					);
					getOrThrow(await env.appendFile("sub/raw.bin", new Uint8Array([42]), BACKGROUND_CONTEXT));
					assert.deepEqual(
						Array.from(getOrThrow(await env.readBinaryFile("sub/raw.bin", BACKGROUND_CONTEXT))),
						[0, 1, 2, 255, 42],
					);

					getOrThrow(await env.renameFile("sub/hello.txt", "sub/renamed.txt", BACKGROUND_CONTEXT));
					assert.equal(getOrThrow(await env.exists("sub/hello.txt", BACKGROUND_CONTEXT)), false);
					assert.equal(getOrThrow(await env.exists("sub/renamed.txt", BACKGROUND_CONTEXT)), true);
					const info = getOrThrow(await env.fileInfo("sub/renamed.txt", BACKGROUND_CONTEXT));
					assert.equal(info.kind, "file");
					assert.equal(info.size, 5);
					const canon = getOrThrow(await env.canonicalPath("sub/renamed.txt", BACKGROUND_CONTEXT));
					assert.ok(canon.endsWith("renamed.txt"));

					const dir = getOrThrow(await env.listDir("sub", BACKGROUND_CONTEXT));
					assert.equal(dir.length, 2);

					expectErrorCode(await env.readTextFile("sub/missing.txt", BACKGROUND_CONTEXT), "not_found");
					expectErrorCode(await env.readTextFile("sub", BACKGROUND_CONTEXT), "is_directory");
					expectErrorCode(await env.listDir("sub/renamed.txt", BACKGROUND_CONTEXT), "not_directory");
					expectErrorCode(await env.readTextFile("sub/renamed.txt", abortedContext()), "aborted");

					getOrThrow(await env.remove("sub/renamed.txt", undefined, BACKGROUND_CONTEXT));
					assert.equal(getOrThrow(await env.exists("sub/renamed.txt", BACKGROUND_CONTEXT)), false);

					const tmpDir = getOrThrow(await env.createTempDir("evu-conf-", BACKGROUND_CONTEXT));
					const tmpFile = getOrThrow(await env.createTempFile({ prefix: "f-", suffix: ".txt" }, BACKGROUND_CONTEXT));
					assert.equal(getOrThrow(await env.exists(tmpDir, BACKGROUND_CONTEXT)), true);
					assert.equal(getOrThrow(await env.exists(tmpFile, BACKGROUND_CONTEXT)), true);
					getOrThrow(await env.remove(tmpDir, { recursive: true, force: true }, BACKGROUND_CONTEXT));
					getOrThrow(await env.remove(tmpFile, { force: true }, BACKGROUND_CONTEXT));
				} finally {
					await harness.cleanup();
				}
			},
		},
		{
			name: "streams text line reader with BOM, CRLF, EOF, abort-retry, and post-close bounds",
			async run() {
				const harness = await createHarness();
				try {
					const { env } = harness;
					const bomPayload = new Uint8Array([0xef, 0xbb, 0xbf, ...textEncoder.encode("first\r\nsecond\ntail")]);
					getOrThrow(await env.writeFile("bom-crlf.txt", bomPayload, BACKGROUND_CONTEXT));

					const reader = getOrThrow(await env.openTextLineReader("bom-crlf.txt", BACKGROUND_CONTEXT));
					try {
						expectErrorCode(await reader.readLine(abortedContext()), "aborted");
						assert.deepEqual(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT)), {
							text: "first\r",
							terminated: true,
						});
						assert.deepEqual(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT)), {
							text: "second",
							terminated: true,
						});
						assert.deepEqual(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT)), {
							text: "tail",
							terminated: false,
						});
						assert.equal(getOrThrow(await reader.readLine(BACKGROUND_CONTEXT)), undefined);
					} finally {
						await reader.close(BACKGROUND_CONTEXT);
					}
					await reader.close(BACKGROUND_CONTEXT);
					expectErrorCode(await reader.readLine(BACKGROUND_CONTEXT), "invalid");
				} finally {
					await harness.cleanup();
				}
			},
		},
		{
			name: "streams binary reader ranges, scanLines, rename-while-open, noFollow symlinks, and dir reader paging",
			async run() {
				const harness = await createHarness();
				try {
					const { env } = harness;
					getOrThrow(await env.createDir("dir/nested", { recursive: true }, BACKGROUND_CONTEXT));
					const bytes = Uint8Array.from([0xef, 0xbb, 0xbf, 0x61, 0x0a, 0xc3, 0xa9, 0x0a, 0x62, 0x0a, 0x63]);
					getOrThrow(await env.writeFile("dir/a.txt", bytes, BACKGROUND_CONTEXT));
					getOrThrow(await env.writeFile("dir/b.txt", "b", BACKGROUND_CONTEXT));
					getOrThrow(await env.createDir("empty", undefined, BACKGROUND_CONTEXT));

					const binReader = getOrThrow(await env.openBinaryReader("dir/a.txt", undefined, BACKGROUND_CONTEXT));
					try {
						const bInfo = getOrThrow(await binReader.info(BACKGROUND_CONTEXT));
						assert.equal(bInfo.size, bytes.byteLength);
						assert.deepEqual(
							Array.from(getOrThrow(await binReader.read(0, 5, BACKGROUND_CONTEXT))),
							Array.from(bytes.subarray(0, 5)),
						);
						assert.equal(getOrThrow(await binReader.read(50, 4, BACKGROUND_CONTEXT)).byteLength, 0);
						assert.equal(getOrThrow(await binReader.read(0, 0, BACKGROUND_CONTEXT)).byteLength, 0);
						expectErrorCode(await binReader.read(-1, 1, BACKGROUND_CONTEXT), "invalid");
						expectErrorCode(await binReader.read(0, 1, abortedContext()), "aborted");

						const scan = getOrThrow(await binReader.scanLines({ startLine: 0, endLine: 2 }, BACKGROUND_CONTEXT));
						assert.equal(scan.newlines, 3);
						assert.equal(textDecoder.decode(bytes.subarray(scan.start, scan.end)), "a\né");
						assert.deepEqual(
							getOrThrow(await binReader.scanLines({ startLine: 0, endLine: Infinity }, BACKGROUND_CONTEXT)),
							getOrThrow(await binReader.scanLines({ startLine: 0 }, BACKGROUND_CONTEXT)),
						);
						expectErrorCode(await binReader.scanLines({ startLine: 3, endLine: 2 }, BACKGROUND_CONTEXT), "invalid");
					} finally {
						await binReader.close(BACKGROUND_CONTEXT);
					}
					await binReader.close(BACKGROUND_CONTEXT);
					expectErrorCode(await binReader.read(0, 1, BACKGROUND_CONTEXT), "invalid");
					expectErrorCode(await binReader.info(BACKGROUND_CONTEXT), "invalid");

					expectErrorCode(await env.openBinaryReader("dir", undefined, BACKGROUND_CONTEXT), "is_directory");
					expectErrorCode(await env.openBinaryReader("dir/absent.txt", undefined, BACKGROUND_CONTEXT), "not_found");
					expectErrorCode(await env.openBinaryReader("dir/a.txt", undefined, abortedContext()), "aborted");

					getOrThrow(await env.writeFile("open-old.txt", "original", BACKGROUND_CONTEXT));
					const openReader = getOrThrow(await env.openBinaryReader("open-old.txt", undefined, BACKGROUND_CONTEXT));
					try {
						getOrThrow(await env.renameFile("open-old.txt", "open-moved.txt", BACKGROUND_CONTEXT));
						getOrThrow(await env.writeFile("open-old.txt", "replacement", BACKGROUND_CONTEXT));
						assert.equal(textDecoder.decode(getOrThrow(await openReader.read(0, 20, BACKGROUND_CONTEXT))), "original");
					} finally {
						await openReader.close(BACKGROUND_CONTEXT);
					}

					if (options.symlinks !== false) {
						getOrThrow(await env.writeFile("sym-target.txt", "linked-data", BACKGROUND_CONTEXT));
						getOrThrow(await env.writeFile("sym-dir/inner.txt", "inner-data", BACKGROUND_CONTEXT));
						const symExec = getOrThrow(
							await env.exec(
								[
									process.execPath,
									"-e",
									"const fs=require('node:fs'); fs.symlinkSync('sym-target.txt','sym-link.txt'); fs.symlinkSync('sym-dir','sym-dirlink');",
								],
								undefined,
								BACKGROUND_CONTEXT,
							),
						);
						assert.equal(symExec.exitCode, 0);

						const followReader = getOrThrow(await env.openBinaryReader("sym-link.txt", undefined, BACKGROUND_CONTEXT));
						try {
							assert.equal(
								textDecoder.decode(getOrThrow(await followReader.read(0, 20, BACKGROUND_CONTEXT))),
								"linked-data",
							);
						} finally {
							await followReader.close(BACKGROUND_CONTEXT);
						}
						expectErrorCode(
							await env.openBinaryReader("sym-link.txt", { noFollow: true }, BACKGROUND_CONTEXT),
							"invalid",
						);
						const innerReader = getOrThrow(
							await env.openBinaryReader("sym-dirlink/inner.txt", { noFollow: true }, BACKGROUND_CONTEXT),
						);
						try {
							assert.equal(
								textDecoder.decode(getOrThrow(await innerReader.read(0, 20, BACKGROUND_CONTEXT))),
								"inner-data",
							);
						} finally {
							await innerReader.close(BACKGROUND_CONTEXT);
						}
					}

					const dirReader = getOrThrow(await env.openDirReader("dir", BACKGROUND_CONTEXT));
					try {
						const collected: FileInfo[] = [];
						const p1 = getOrThrow(await dirReader.next(2, BACKGROUND_CONTEXT));
						assert.equal(p1.entries.length, 2);
						collected.push(...p1.entries);
						const p2 = getOrThrow(await dirReader.next(10, BACKGROUND_CONTEXT));
						collected.push(...p2.entries);
						assert.equal(p2.done, true);
						assert.deepEqual(collected.map((e) => e.name).sort(), ["a.txt", "b.txt", "nested"]);
						expectErrorCode(await dirReader.next(0, BACKGROUND_CONTEXT), "invalid");
					} finally {
						await dirReader.close(BACKGROUND_CONTEXT);
					}
					expectErrorCode(await dirReader.next(1, BACKGROUND_CONTEXT), "invalid");

					const emptyReader = getOrThrow(await env.openDirReader("empty", BACKGROUND_CONTEXT));
					try {
						assert.deepEqual(getOrThrow(await emptyReader.next(5, BACKGROUND_CONTEXT)), { entries: [], done: true });
					} finally {
						await emptyReader.close(BACKGROUND_CONTEXT);
					}
					expectErrorCode(await env.openDirReader("no-such-dir", BACKGROUND_CONTEXT), "not_found");
					expectErrorCode(await env.openDirReader("dir/b.txt", BACKGROUND_CONTEXT), "not_directory");
				} finally {
					await harness.cleanup();
				}
			},
		},
		{
			name: "watches create, modify, rename, delete, exclusions, and stops cleanly",
			async run() {
				const harness = await createHarness();
				try {
					const { env } = harness;
					const modified = "watched/modified.txt";
					const replaced = "watched/replaced.txt";
					const removed = "watched/removed.txt";
					const created = "watched/sub/b.txt";
					getOrThrow(await env.createDir("watched", undefined, BACKGROUND_CONTEXT));
					for (const path of [modified, replaced, removed]) {
						getOrThrow(await env.writeFile(path, "before", BACKGROUND_CONTEXT));
					}
					const expected = await Promise.all(
						[modified, replaced, removed, created].map(async (path) => ({
							path,
							absolute: getOrThrow(await env.absolutePath(path, BACKGROUND_CONTEXT)),
						})),
					);
					const seenPaths: string[] = [];
					let watchFailure: Error | undefined;
					let changed = Promise.withResolvers<void>();
					const watcher = getOrThrow(
						await env.watch(
							[{ path: "watched", recursive: true, exclude: { hidden: true, names: ["ignored"] } }],
							(change) => {
								if (change.kind === "paths") seenPaths.push(...change.paths);
								if (change.kind === "failed") watchFailure ??= change.error;
								changed.resolve();
								changed = Promise.withResolvers<void>();
							},
							BACKGROUND_CONTEXT,
						),
					);
					try {
						assert.ok(["native", "polling"].includes(watcher.mode));
						seenPaths.length = 0;
						getOrThrow(await env.writeFile(modified, "after with a different size", BACKGROUND_CONTEXT));
						getOrThrow(await env.writeFile("watched/.tmp", "replacement", BACKGROUND_CONTEXT));
						getOrThrow(await env.renameFile("watched/.tmp", replaced, BACKGROUND_CONTEXT));
						getOrThrow(await env.remove(removed, undefined, BACKGROUND_CONTEXT));
						getOrThrow(await env.writeFile("watched/ignored/skip.txt", "no", BACKGROUND_CONTEXT));
						getOrThrow(await env.writeFile("watched/.hidden", "no", BACKGROUND_CONTEXT));
						getOrThrow(await env.writeFile(created, "yes", BACKGROUND_CONTEXT));

						const missing = () => expected.filter(({ absolute }) => !seenPaths.includes(absolute));
						const wait = withCancel(BACKGROUND_CONTEXT);
						const timer = setTimeout(() => {
							const waitingFor = missing().map(({ path }) => path);
							wait.cancel(new Error(`Timed out waiting for watch events for ${waitingFor.join(", ")}`));
						}, 5000);
						try {
							while (watchFailure === undefined && missing().length > 0) {
								await awaitWithContext(changed.promise, wait.context);
							}
							if (watchFailure !== undefined) throw watchFailure;
						} finally {
							clearTimeout(timer);
						}

						const hiddenAbs = getOrThrow(await env.absolutePath("watched/.hidden", BACKGROUND_CONTEXT));
						const ignoredAbs = getOrThrow(await env.absolutePath("watched/ignored/skip.txt", BACKGROUND_CONTEXT));
						assert.equal(seenPaths.includes(hiddenAbs), false);
						assert.equal(seenPaths.includes(ignoredAbs), false);
					} finally {
						await watcher.stop(BACKGROUND_CONTEXT);
						await watcher.stop(BACKGROUND_CONTEXT);
					}

					const countAfterStop = seenPaths.length;
					getOrThrow(await env.writeFile("watched/after-stop.txt", "quiet", BACKGROUND_CONTEXT));
					await pause(60);
					assert.equal(seenPaths.length, countAfterStop);
					if (watchFailure !== undefined) throw watchFailure;
				} finally {
					await harness.cleanup();
				}
			},
		},
		{
			name: "lists files recursively with gitignore, hidden, exclude, and limits",
			async run() {
				const harness = await createHarness();
				try {
					const { env } = harness;
					if (!env.listFiles) return;
					getOrThrow(await env.writeFile(".git/HEAD", "ref: refs/heads/main\n", BACKGROUND_CONTEXT));
					getOrThrow(await env.writeFile(".git/info/exclude", "excluded-by-git.txt\n", BACKGROUND_CONTEXT));
					getOrThrow(
						await env.writeFile(".gitignore", "*.log\nbuild/\n!keep.log\nfile[0-9].tmp\n", BACKGROUND_CONTEXT),
					);
					getOrThrow(await env.writeFile("src/app.ts", "export {};", BACKGROUND_CONTEXT));
					getOrThrow(await env.writeFile("debug.log", "ignored", BACKGROUND_CONTEXT));
					getOrThrow(await env.writeFile("keep.log", "kept", BACKGROUND_CONTEXT));
					getOrThrow(await env.writeFile("file3.tmp", "ignored", BACKGROUND_CONTEXT));
					getOrThrow(await env.writeFile("filex.tmp", "kept", BACKGROUND_CONTEXT));
					getOrThrow(await env.writeFile("excluded-by-git.txt", "ignored", BACKGROUND_CONTEXT));
					getOrThrow(await env.writeFile("build/out.js", "ignored", BACKGROUND_CONTEXT));
					getOrThrow(await env.writeFile("vendor/lib.js", "excluded", BACKGROUND_CONTEXT));
					getOrThrow(await env.writeFile(".secret", "hidden", BACKGROUND_CONTEXT));

					const listed = getOrThrow(await env.listFiles(".", { exclude: ["vendor"] }, BACKGROUND_CONTEXT));
					const paths = listed.entries.map((e) => e.path);
					assert.ok(paths.includes("src/app.ts"));
					assert.ok(paths.includes("keep.log"));
					assert.ok(paths.includes("filex.tmp"));
					assert.ok(paths.includes(".secret"));
					assert.equal(paths.includes(".git"), false);
					assert.equal(paths.includes(".git/HEAD"), false);
					assert.equal(paths.includes("debug.log"), false);
					assert.equal(paths.includes("file3.tmp"), false);
					assert.equal(paths.includes("excluded-by-git.txt"), false);
					assert.equal(paths.includes("build/out.js"), false);
					assert.equal(paths.includes("vendor/lib.js"), false);
					assert.equal(listed.truncated, false);

					const noHidden = getOrThrow(
						await env.listFiles(".", { hidden: false, exclude: ["vendor"] }, BACKGROUND_CONTEXT),
					);
					assert.equal(
						noHidden.entries.some((e) => e.path === ".secret"),
						false,
					);

					const noGitignore = getOrThrow(await env.listFiles(".", { gitignore: false }, BACKGROUND_CONTEXT));
					assert.ok(noGitignore.entries.some((e) => e.path === "debug.log"));
					assert.equal(
						noGitignore.entries.some((e) => e.path === ".git" || e.path.startsWith(".git/")),
						false,
					);

					const limited = getOrThrow(
						await env.listFiles(".", { hidden: true, gitignore: false, maxEntries: 2 }, BACKGROUND_CONTEXT),
					);
					assert.equal(limited.entries.length, 2);
					assert.equal(limited.truncated, true);

					const byBytes = getOrThrow(await env.listFiles(".", { maxBytes: 24 }, BACKGROUND_CONTEXT));
					assert.equal(byBytes.truncated, true);

					expectErrorCode(await env.listFiles(".", { maxEntries: -1 }, BACKGROUND_CONTEXT), "invalid");
					expectErrorCode(await env.listFiles("missing-dir", undefined, BACKGROUND_CONTEXT), "not_found");
					expectErrorCode(await env.listFiles("keep.log", undefined, BACKGROUND_CONTEXT), "not_directory");
					expectErrorCode(await env.listFiles(".", undefined, abortedContext()), "aborted");
				} finally {
					await harness.cleanup();
				}
			},
		},
		{
			name: "executes commands with streams, exit codes, env isolation, timeout, abort, spill, and callback_error",
			async run() {
				const harness = await createHarness();
				try {
					const { env } = harness;
					const chunks: string[] = [];
					const res = getOrThrow(
						await env.exec(
							[process.execPath, "-e", "process.stdout.write('out1'); process.stderr.write('err1');"],
							{
								onOutput: (text, _ctx, info) => {
									chunks.push(`${info.stream}:${text}`);
								},
							},
							BACKGROUND_CONTEXT,
						),
					);
					assert.equal(res.exitCode, 0);
					assert.ok(chunks.some((c) => c.includes("stdout:out1")));
					assert.ok(chunks.some((c) => c.includes("stderr:err1")));

					const nonZero = getOrThrow(
						await env.exec([process.execPath, "-e", "process.exit(3)"], undefined, BACKGROUND_CONTEXT),
					);
					assert.equal(nonZero.exitCode, 3);

					expectErrorCode(await env.exec([], undefined, BACKGROUND_CONTEXT), "spawn_error");
					expectErrorCode(
						await env.exec(["evu-conformance-nonexistent-binary-xyz"], undefined, BACKGROUND_CONTEXT),
						"spawn_error",
					);

					let envOut = "";
					const envRes = getOrThrow(
						await env.exec(
							[
								process.execPath,
								"-e",
								// libuv restores PATH when it starts a Windows child.
								"const key = process.platform === 'win32' ? 'APPDATA' : 'PATH';" +
									"process.stdout.write(JSON.stringify([process.env.EVU_CUSTOM, process.env[key] !== undefined]));",
							],
							{
								env: { EVU_CUSTOM: "yes" },
								inheritEnv: false,
								onOutput: (text) => {
									envOut += text;
								},
							},
							BACKGROUND_CONTEXT,
						),
					);
					assert.equal(envRes.exitCode, 0);
					assert.deepEqual(JSON.parse(envOut), ["yes", false]);

					expectErrorCode(
						await env.exec(
							[process.execPath, "-e", "setTimeout(() => {}, 5000)"],
							{ timeout: 0.08 },
							BACKGROUND_CONTEXT,
						),
						"timeout",
					);

					const scope = withCancel(BACKGROUND_CONTEXT);
					const running = env.exec([process.execPath, "-e", "setTimeout(() => {}, 5000)"], undefined, scope.context);
					setTimeout(() => scope.cancel(), 40);
					expectErrorCode(await running, "aborted");

					const spillRes = getOrThrow(
						await env.exec(
							[process.execPath, "-e", "for (let i = 0; i < 20; i++) process.stdout.write('spill-' + i + '\\n');"],
							{ spill: { afterBytes: 32, afterLines: 2 } },
							BACKGROUND_CONTEXT,
						),
					);
					const spillPath = spillRes.spillPath;
					assert.ok(typeof spillPath === "string");
					try {
						assert.equal(spillRes.exitCode, 0);
						const spilled = getOrThrow(await env.readTextFile(spillPath, BACKGROUND_CONTEXT));
						assert.equal(spilled, Array.from({ length: 20 }, (_, i) => `spill-${i}\n`).join(""));
					} finally {
						getOrThrow(await env.remove(spillPath, { force: true }, BACKGROUND_CONTEXT));
					}

					expectErrorCode(
						await env.exec(
							[process.execPath, "-e", "process.stdout.write('boom')"],
							{
								onOutput: () => {
									throw new Error("callback exploded");
								},
							},
							BACKGROUND_CONTEXT,
						),
						"callback_error",
					);

					await env.cleanup(BACKGROUND_CONTEXT);
				} finally {
					await harness.cleanup();
				}
			},
		},
	];

	if (options.windowSupported) {
		cases.push({
			name: "windowed exec caps burst output, counts skipped bytes/newlines, and preserves exact tail",
			async run() {
				const harness = await createHarness();
				try {
					const { env } = harness;
					const window = { maxBytes: 120, maxLines: 5, minIntervalMs: 0, bytesPerSecond: 1_000_000_000 };
					let totalBytes = 0;
					let totalNewlines = 0;
					let tail = "";
					let sawSkipped = false;
					const script = [
						"process.stdout.write('head\\n');",
						"setTimeout(() => {",
						"  let out = '';",
						"  for (let i = 0; i < 600; i++) out += 'line-' + i + '\\n';",
						"  process.stdout.write(out);",
						"}, 15);",
					].join(" ");
					const res = getOrThrow(
						await env.exec(
							[process.execPath, "-e", script],
							{
								window,
								onOutput: (text, _ctx, info) => {
									const chunkBytes = textEncoder.encode(text).byteLength;
									const chunkNewlines = text.split("\n").length - 1;
									if (info.skipped !== undefined) {
										sawSkipped = true;
										totalBytes += info.skipped.bytes;
										totalNewlines += info.skipped.newlines;
										tail = "";
										assert.ok(Math.max(chunkBytes - window.maxBytes, chunkNewlines - window.maxLines) > 0);
									}
									totalBytes += chunkBytes;
									totalNewlines += chunkNewlines;
									tail += text;
								},
							},
							BACKGROUND_CONTEXT,
						),
					);
					assert.equal(res.exitCode, 0);
					assert.equal(sawSkipped, true);
					const expectedLines = ["head\n", ...Array.from({ length: 600 }, (_, i) => `line-${i}\n`)];
					assert.equal(totalBytes, expectedLines.join("").length);
					assert.equal(totalNewlines, 601);
					assert.ok(tail.endsWith(expectedLines.slice(-5).join("")));
				} finally {
					await harness.cleanup();
				}
			},
		});
	}

	return cases;
}
