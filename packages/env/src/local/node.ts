import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	appendFile,
	chmod,
	copyFile,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	readlink,
	realpath,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Context } from "@evu/core/context";
import {
	type BinaryReader,
	type DirReader,
	type ExecutionEnv,
	type ExecutionError,
	err,
	FileError,
	getOrThrow,
	type FileInfo,
	type FileWatcher,
	ok,
	type Result,
	type ShellExecOptions,
	type ShellExecResult,
	type TextLineReader,
	type FileChange,
	type FileListing,
	type ListFilesOptions,
	type WatchTarget,
	wrapEnvWithOutputWindow,
} from "../index.ts";
import {
	checkFileContext,
	describeFile,
	directoryEntryPrefix,
	fileError,
	fileOperation,
	openBytes,
	openDirectory,
	openLines,
} from "./files.ts";
import { listNodeFiles } from "./list-files.ts";
import { runCommand, terminate } from "./shell.ts";
import { NodeFileWatcher, type NodeWatchOptions } from "./watch.ts";

export type { NodeWatchOptions } from "./watch.ts";

async function resolveDestination(
	path: string,
	allowMissingParents: boolean,
	pending = new Set<string>(),
): Promise<string> {
	const suffix: string[] = [];
	while (dirname(path) !== path) {
		try {
			return join(await realpath(path), ...suffix);
		} catch (error) {
			if (fileError(error, path).code !== "not_found") throw error;
			const name = basename(path);
			if (name === "." || name === ".." || (!allowMissingParents && !path.endsWith(name))) throw error;
			const key = resolve(path);
			if (pending.has(key)) throw new FileError("invalid", "Symbolic link destination contains a cycle", path);
			pending.add(key);
			const entry = await lstat(path).catch((error: unknown) => {
				if (fileError(error, path).code === "not_found") return undefined;
				throw error;
			});
			if (entry?.isSymbolicLink()) {
				const link = await readlink(path);
				const target = isAbsolute(link) ? link : `${dirname(path)}${sep}${link}`;
				return join(await resolveDestination(target, allowMissingParents, pending), ...suffix);
			}
			if (!allowMissingParents) return join(await realpath(dirname(path)), name, ...suffix);
			suffix.unshift(name);
			path = dirname(path);
		}
	}
	return join(await realpath(path), ...suffix);
}

export class NodeExecutionEnv implements ExecutionEnv {
	readonly id: string = "node:local";
	cwd: string;
	private readonly shellPath: string | undefined;
	private readonly shellEnv: NodeJS.ProcessEnv | undefined;
	private readonly watchOptions: NodeWatchOptions;
	private readonly processes = new Set<ChildProcess>();
	constructor(options: { cwd: string; shellPath?: string; shellEnv?: NodeJS.ProcessEnv; watch?: NodeWatchOptions }) {
		this.cwd = options.cwd;
		this.shellPath = options.shellPath;
		this.shellEnv = options.shellEnv;
		this.watchOptions = options.watch ?? {};
	}
	private resolvePath(path: string): string {
		return resolve(this.filePath(path));
	}
	private filePath(path: string): string {
		if (path.startsWith("file://")) {
			try {
				path = fileURLToPath(path);
			} catch {}
		}
		if (path === "~") path = homedir();
		else if (path.startsWith("~/") || (process.platform === "win32" && path.startsWith("~\\")))
			path = `${homedir()}${sep}${path.slice(2)}`;
		if (process.platform === "win32") return resolve(this.cwd, path);
		if (isAbsolute(path)) return path;
		const cwd = isAbsolute(this.cwd) ? this.cwd : `${process.cwd()}${sep}${this.cwd}`;
		return `${cwd}${path === "" || cwd.endsWith(sep) ? "" : sep}${path}`;
	}
	absolutePath(path: string, _context: Context): Promise<Result<string, FileError>> {
		return Promise.resolve(ok(this.resolvePath(path)));
	}
	joinPath(parts: string[], _context: Context): Promise<Result<string, FileError>> {
		return Promise.resolve(ok(join(...parts)));
	}
	readTextFile(path: string, context: Context): Promise<Result<string, FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, () => readFile(target, { encoding: "utf8", signal: context.abortSignal }));
	}
	readBinaryFile(path: string, context: Context): Promise<Result<Uint8Array, FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, () => readFile(target, { signal: context.abortSignal }));
	}
	openTextLineReader(path: string, context: Context): Promise<Result<TextLineReader, FileError>> {
		return openLines(this.filePath(path), context);
	}
	async readTextLines(
		path: string,
		options: { maxLines?: number } | undefined,
		context: Context,
	): Promise<Result<string[], FileError>> {
		if (options?.maxLines !== undefined && options.maxLines <= 0) return ok([]);
		const result = await this.openTextLineReader(path, context);
		if (!result.ok) return result;
		const reader = result.value;
		const lines: string[] = [];
		try {
			while (options?.maxLines === undefined || lines.length < options.maxLines) {
				const line = await reader.readLine(context);
				if (!line.ok) return line;
				if (line.value === undefined) break;
				lines.push(line.value.text);
			}
			return ok(lines);
		} finally {
			await reader.close(context);
		}
	}
	openBinaryReader(
		path: string,
		options: { noFollow?: boolean } | undefined,
		context: Context,
	): Promise<Result<BinaryReader, FileError>> {
		return openBytes(this.filePath(path), options?.noFollow === true, context);
	}
	writeFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, async () => {
			await mkdir(dirname(target), { recursive: true });
			checkFileContext(context, target);
			await writeFile(target, content, { signal: context.abortSignal });
		});
	}
	appendFile(path: string, content: string | Uint8Array, context: Context): Promise<Result<void, FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, async () => {
			await mkdir(dirname(target), { recursive: true });
			checkFileContext(context, target);
			await appendFile(target, content);
			checkFileContext(context, target);
		});
	}
	truncateFile(path: string, size: number, context: Context): Promise<Result<void, FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, async () => {
			if (!Number.isSafeInteger(size) || size < 0)
				throw new FileError("invalid", "File size must be a non-negative safe integer", target);
			const handle = await open(target, "r+");
			try {
				await handle.truncate(size);
				checkFileContext(context, target);
			} finally {
				await handle.close().catch(() => {});
			}
		});
	}
	flushFile(path: string, context: Context): Promise<Result<void, FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, async () => {
			const handle = await open(target, "r+");
			try {
				if ((await handle.stat()).isDirectory()) throw new FileError("is_directory", "Is a directory", target);
				await handle.sync();
				checkFileContext(context, target);
			} finally {
				await handle.close().catch(() => {});
			}
		});
	}
	renameFile(sourcePath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
		const source = this.filePath(sourcePath),
			destination = this.filePath(destinationPath);
		if (context.abortSignal?.aborted) return Promise.resolve(err(new FileError("aborted", "aborted", destination)));
		return fileOperation(source, context, () => rename(source, destination));
	}
	commitStagedFile(stagedPath: string, destinationPath: string, context: Context): Promise<Result<void, FileError>> {
		const source = this.filePath(stagedPath);
		const destination = this.filePath(destinationPath);
		return fileOperation(destination, context, async () => {
			const target = await resolveDestination(destination, false);
			if ((await realpath(source)) === target)
				throw new FileError("invalid", "Staged file must differ from destination", destination);
			const existing = await stat(target).catch((error: unknown) => {
				if (fileError(error, target).code === "not_found") return undefined;
				throw error;
			});
			if (existing) {
				if (existing.isDirectory()) throw new FileError("is_directory", "Is a directory", destination);
				if (!existing.isFile()) throw new FileError("invalid", "Not a regular file", destination);
				await access(target, constants.W_OK);
			}
			checkFileContext(context, destination);
			const temporaryDir = await mkdtemp(join(dirname(target), ".evu-upload-"));
			try {
				const temporary = join(temporaryDir, "contents");
				await copyFile(source, temporary, constants.COPYFILE_EXCL);
				checkFileContext(context, destination);
				getOrThrow(await this.flushFile(temporary, context));
				if (existing) await chmod(temporary, existing.mode & 0o777);
				getOrThrow(await this.renameFile(temporary, target, context));
				await rm(source, { force: true });
			} finally {
				await rm(temporaryDir, { recursive: true, force: true });
			}
		});
	}
	fileInfo(path: string, context: Context): Promise<Result<FileInfo, FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, async () => {
			const info = describeFile(target, await lstat(target));
			if (!info) throw new FileError("invalid", "Unsupported file type", target);
			return info;
		});
	}
	listDir(path: string, context: Context): Promise<Result<FileInfo[], FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, async () => {
			const files: FileInfo[] = [];
			const prefix = directoryEntryPrefix(target);
			for (const name of await readdir(target)) {
				checkFileContext(context, target);
				const entryPath = prefix + name;
				try {
					const info = describeFile(entryPath, await lstat(entryPath));
					if (info) files.push(info);
				} catch (error) {
					// A concurrent rename or removal can invalidate a name returned by readdir.
					if (error instanceof Error && "code" in error && error.code === "ENOENT") continue;
					throw error;
				}
			}
			return files;
		});
	}
	openDirReader(path: string, context: Context): Promise<Result<DirReader, FileError>> {
		return openDirectory(this.filePath(path), context);
	}
	watch(
		targets: readonly WatchTarget[],
		onChange: (change: FileChange) => void,
		context: Context,
	): Promise<Result<FileWatcher, FileError>> {
		return fileOperation(undefined, context, async () => {
			const watcher = await NodeFileWatcher.open(
				targets,
				(path) => this.resolvePath(path),
				onChange,
				this.watchOptions,
			);
			if (context.abortSignal?.aborted) {
				await watcher.stop(context);
				checkFileContext(context, undefined);
			}
			return watcher;
		});
	}
	canonicalPath(
		path: string,
		context: Context,
		options?: { allowMissing?: boolean },
	): Promise<Result<string, FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, () =>
			options?.allowMissing === true ? resolveDestination(target, true) : realpath(target),
		);
	}
	async exists(path: string, context: Context): Promise<Result<boolean, FileError>> {
		const result = await this.fileInfo(path, context);
		if (result.ok) return ok(true);
		return result.error.code === "not_found" ? ok(false) : result;
	}
	createDir(
		path: string,
		options: { recursive?: boolean } | undefined,
		context: Context,
	): Promise<Result<void, FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, async () => {
			await mkdir(target, { recursive: options?.recursive ?? true });
		});
	}
	remove(
		path: string,
		options: { recursive?: boolean; force?: boolean } | undefined,
		context: Context,
	): Promise<Result<void, FileError>> {
		const target = this.filePath(path);
		return fileOperation(target, context, () =>
			rm(target, { recursive: options?.recursive ?? false, force: options?.force ?? false }),
		);
	}
	createTempDir(prefix: string | undefined, context: Context): Promise<Result<string, FileError>> {
		return fileOperation(undefined, context, () => mkdtemp(join(tmpdir(), prefix ?? "tmp-")));
	}
	async createTempFile(
		options: { prefix?: string; suffix?: string } | undefined,
		context: Context,
	): Promise<Result<string, FileError>> {
		const directory = await this.createTempDir("tmp-", context);
		if (!directory.ok) return directory;
		const target = join(directory.value, `${options?.prefix ?? ""}${randomUUID()}${options?.suffix ?? ""}`);
		return fileOperation(target, context, async () => {
			await writeFile(target, "");
			return target;
		});
	}
	exec(
		command: string | readonly string[],
		options: ShellExecOptions | undefined,
		context: Context,
	): Promise<Result<ShellExecResult, ExecutionError>> {
		if (options?.window && options.onOutput) return wrapEnvWithOutputWindow(this).exec(command, options, context);
		return runCommand(
			{
				cwd: () => this.cwd,
				shellPath: this.shellPath,
				shellEnv: this.shellEnv,
				resolve: (path) => this.resolvePath(path),
				createTempFile: (options, context) => this.createTempFile(options, context),
				processes: this.processes,
			},
			command,
			options,
			context,
		);
	}
	async cleanup(_context: Context): Promise<void> {
		for (const child of this.processes) terminate(child);
		this.processes.clear();
	}
	listFiles(
		path: string,
		options: ListFilesOptions | undefined,
		context: Context,
	): Promise<Result<FileListing, FileError>> {
		return listNodeFiles(this.resolvePath(path), options, context);
	}
}

export function createLocalEnv(options: {
	cwd: string;
	shellPath?: string;
	shellEnv?: NodeJS.ProcessEnv;
	watch?: NodeWatchOptions;
}): NodeExecutionEnv {
	return new NodeExecutionEnv(options);
}
