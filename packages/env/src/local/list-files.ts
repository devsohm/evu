import { lstat, readdir, readFile, stat } from "node:fs/promises";
import { basename, dirname, join, resolve, sep } from "node:path";
import type { Context } from "@evu/core/context";
import { FileError, type FileListEntry, type FileListing, type ListFilesOptions, type Result } from "../index.ts";
import { checkFileContext, fileOperation } from "./files.ts";

interface IgnoreRule {
	readonly basePrefix: string;
	readonly negated: boolean;
	readonly dirOnly: boolean;
	readonly anchored: boolean;
	readonly pattern: string;
}

interface CharClass {
	readonly negated: boolean;
	readonly chars: string;
	readonly ranges: readonly (readonly [string, string])[];
	readonly digits: boolean;
	readonly nextIndex: number;
}

const MAX_GIT_FILE_BYTES = 1024 * 1024;
const POSIX_DIGIT_CLASS = "[:digit:]";

function parseCharClass(pattern: string, start: number): CharClass | undefined {
	let idx = start + 1;
	const negated = pattern[idx] === "!" || pattern[idx] === "^";
	if (negated) idx++;
	const first = idx;
	let chars = "";
	let digits = false;
	const ranges: [string, string][] = [];
	while (idx < pattern.length) {
		const char = pattern[idx]!;
		if (char === "]" && idx > first) return { negated, chars, ranges, digits, nextIndex: idx + 1 };
		if (pattern.startsWith(POSIX_DIGIT_CLASS, idx)) {
			digits = true;
			idx += POSIX_DIGIT_CLASS.length;
		} else if (idx + 2 < pattern.length && pattern[idx + 1] === "-" && pattern[idx + 2] !== "]") {
			ranges.push([pattern[idx]!, pattern[idx + 2]!]);
			idx += 3;
		} else {
			chars += char;
			idx += 1;
		}
	}
	return undefined;
}

function matchCharClass(cls: CharClass, ch: string): boolean {
	let matched = cls.chars.includes(ch) || (cls.digits && ch >= "0" && ch <= "9");
	if (!matched) {
		for (const [lo, hi] of cls.ranges) {
			if (ch >= lo && ch <= hi) {
				matched = true;
				break;
			}
		}
	}
	return cls.negated ? !matched : matched;
}

function matchGlob(pattern: string, target: string): boolean {
	const m = pattern.length;
	const n = target.length;
	let dp = new Uint8Array(n + 1);
	let next = new Uint8Array(n + 1);
	dp[0] = 1;
	for (let i = 0; i < m; ) {
		next.fill(0);
		const globstar =
			pattern[i] === "*" &&
			pattern[i + 1] === "*" &&
			(i === 0 || pattern[i - 1] === "/") &&
			(i + 2 === m || pattern[i + 2] === "/");
		if (globstar && pattern[i + 2] === "/") {
			next.set(dp);
			let seen = false;
			for (let j = 0; j < n; j++) {
				if (dp[j]) seen = true;
				if (seen && target[j] === "/") next[j + 1] = 1;
			}
			i += 3;
		} else if (globstar) {
			let seen = false;
			for (let j = 0; j <= n; j++) {
				if (dp[j]) seen = true;
				if (seen) next[j] = 1;
			}
			i += 2;
		} else if (pattern[i] === "*") {
			let seen = false;
			for (let j = 0; j <= n; j++) {
				if (j > 0 && target[j - 1] === "/") seen = false;
				if (dp[j]) seen = true;
				if (seen) next[j] = 1;
			}
			i += 1;
		} else if (pattern[i] === "?") {
			for (let j = 0; j < n; j++) {
				if (dp[j] && target[j] !== "/") next[j + 1] = 1;
			}
			i += 1;
		} else if (pattern[i] === "[") {
			const cls = parseCharClass(pattern, i);
			if (cls !== undefined) {
				for (let j = 0; j < n; j++) {
					if (dp[j] && target[j] !== "/" && matchCharClass(cls, target[j]!)) next[j + 1] = 1;
				}
				i = cls.nextIndex;
			} else {
				for (let j = 0; j < n; j++) {
					if (dp[j] && target[j] === "[") next[j + 1] = 1;
				}
				i += 1;
			}
		} else {
			let ch = pattern[i]!;
			if (ch === "\\") {
				if (i + 1 === m) return false;
				ch = pattern[++i]!;
			}
			for (let j = 0; j < n; j++) {
				if (dp[j] && target[j] === ch) next[j + 1] = 1;
			}
			i += 1;
		}
		const tmp = dp;
		dp = next;
		next = tmp;
	}
	return dp[n] === 1;
}

function stripUnescapedTrailingSpaces(line: string): string {
	let end = line.length;
	while (end > 0 && line[end - 1] === " ") {
		let slashes = 0;
		for (let i = end - 2; i >= 0 && line[i] === "\\"; i--) slashes++;
		if (slashes % 2 === 1) break;
		end--;
	}
	return line.slice(0, end);
}

function parseGitignore(content: string, baseDir: string): IgnoreRule[] {
	if (content.startsWith("\uFEFF")) content = content.slice(1);
	const basePrefix = join(baseDir, "x").slice(0, -1);
	const rules: IgnoreRule[] = [];
	for (const raw of content.split(/\r?\n/)) {
		const line = stripUnescapedTrailingSpaces(raw);
		if (!line || line.startsWith("#")) continue;
		let pattern = line;
		const negated = pattern.startsWith("!");
		if (negated) pattern = pattern.slice(1);
		const dirOnly = pattern.endsWith("/");
		if (dirOnly) pattern = pattern.slice(0, -1);
		const anchored = pattern.includes("/");
		if (pattern.startsWith("/")) pattern = pattern.slice(1);
		if (!pattern) continue;
		rules.push({ basePrefix, negated, dirOnly, anchored, pattern });
	}
	return rules;
}

function isIgnored(fullPath: string, name: string, isDir: boolean, rules: readonly IgnoreRule[]): boolean {
	let ignored = false;
	for (const rule of rules) {
		if (rule.dirOnly && !isDir) continue;
		const target = rule.anchored ? fullPath.slice(rule.basePrefix.length).replaceAll(sep, "/") : name;
		if (matchGlob(rule.pattern, target)) {
			ignored = !rule.negated;
		}
	}
	return ignored;
}

async function readGitText(filePath: string): Promise<string | undefined> {
	try {
		const info = await lstat(filePath);
		if (info.isFile() && info.size <= MAX_GIT_FILE_BYTES) {
			return await readFile(filePath, "utf8");
		}
	} catch {}
	return undefined;
}

async function readIgnoreFile(filePath: string, baseDir: string): Promise<IgnoreRule[]> {
	const content = await readGitText(filePath);
	return content === undefined ? [] : parseGitignore(content, baseDir);
}

async function readRepositoryExcludes(gitRoot: string): Promise<IgnoreRule[]> {
	let gitDir = join(gitRoot, ".git");
	const marker = await readGitText(gitDir);
	if (marker !== undefined) {
		const prefix = "gitdir: ";
		if (!marker.startsWith(prefix)) return [];
		gitDir = resolve(gitRoot, marker.slice(prefix.length).replace(/[\r\n]+$/, ""));
	}
	const shared = await readGitText(join(gitDir, "commondir"));
	if (shared !== undefined) gitDir = resolve(gitDir, shared.replace(/[\r\n]+$/, ""));
	return readIgnoreFile(join(gitDir, "info", "exclude"), gitRoot);
}

async function findGitRoot(
	startDir: string,
): Promise<{ readonly gitRoot: string; readonly ancestors: string[] } | undefined> {
	const chain: string[] = [];
	let current = startDir;
	while (true) {
		try {
			await lstat(join(current, ".git"));
			return { gitRoot: current, ancestors: chain.reverse() };
		} catch {}
		const parent = dirname(current);
		if (parent === current) return undefined;
		chain.push(parent);
		current = parent;
	}
}

async function loadAncestorRules(
	rootPath: string,
): Promise<{ readonly ignored: boolean; readonly rules: IgnoreRule[] }> {
	const found = await findGitRoot(rootPath);
	if (found === undefined) return { ignored: false, rules: [] };
	const rules = await readRepositoryExcludes(found.gitRoot);
	const chain = [...found.ancestors, rootPath];
	for (let i = 0; i < chain.length; i++) {
		const dir = chain[i]!;
		if (i > 0) {
			const name = basename(dir);
			if (name === ".git" || isIgnored(dir, name, true, rules)) {
				return { ignored: true, rules };
			}
		}
		if (i < chain.length - 1) {
			rules.push(...(await readIgnoreFile(join(dir, ".gitignore"), dir)));
		}
	}
	return { ignored: false, rules };
}

export function listNodeFiles(
	rootPath: string,
	options: ListFilesOptions | undefined,
	context: Context,
): Promise<Result<FileListing, FileError>> {
	const includeHidden = options?.hidden !== false;
	const useGitignore = options?.gitignore !== false;
	const excludeSet = new Set(options?.exclude ?? []);
	const maxEntries = options?.maxEntries ?? 50_000;
	const maxBytes = options?.maxBytes ?? 4 * 1024 * 1024;
	const timeoutMs = options?.timeoutMs;

	return fileOperation(rootPath, context, async () => {
		if (!Number.isSafeInteger(maxEntries) || maxEntries < 0) {
			throw new FileError("invalid", "maxEntries must be a non-negative integer", rootPath);
		}
		if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
			throw new FileError("invalid", "maxBytes must be a non-negative integer", rootPath);
		}
		if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) {
			throw new FileError("invalid", "timeoutMs must be a non-negative integer", rootPath);
		}
		const deadline = timeoutMs !== undefined ? Date.now() + timeoutMs : undefined;
		const rootStat = await stat(rootPath);
		if (!rootStat.isDirectory()) {
			throw new FileError("not_directory", "Not a directory", rootPath);
		}
		const ancestorState = useGitignore ? await loadAncestorRules(rootPath) : { ignored: false, rules: [] };
		if (ancestorState.ignored) {
			return { entries: [], truncated: false };
		}
		const initialRules = ancestorState.rules;
		const entries: FileListEntry[] = [];
		let byteCount = 0;
		let truncated = false;

		async function walk(dirPath: string, dirRelPath: string, inheritedRules: readonly IgnoreRule[]): Promise<void> {
			checkFileContext(context, dirPath);
			if (deadline !== undefined && Date.now() > deadline) {
				truncated = true;
				return;
			}
			let rules = inheritedRules;
			if (useGitignore) {
				const localRules = await readIgnoreFile(join(dirPath, ".gitignore"), dirPath);
				if (localRules.length > 0) {
					rules = [...inheritedRules, ...localRules];
				}
			}

			let names: string[];
			try {
				names = (await readdir(dirPath)).sort();
			} catch (error) {
				if (dirPath === rootPath) throw error;
				return;
			}
			for (const name of names) {
				checkFileContext(context, dirPath);
				if (deadline !== undefined && Date.now() > deadline) {
					truncated = true;
					return;
				}
				if (name === ".git") continue;
				if (!includeHidden && name.startsWith(".")) continue;
				if (excludeSet.has(name)) continue;

				const fullPath = join(dirPath, name);
				const relPath = dirRelPath ? `${dirRelPath}/${name}` : name;
				let entryStat;
				try {
					entryStat = await lstat(fullPath);
				} catch {
					continue;
				}
				const kind = entryStat.isDirectory()
					? "directory"
					: entryStat.isSymbolicLink()
						? "symlink"
						: entryStat.isFile()
							? "file"
							: undefined;
				if (kind === undefined) continue;
				if (useGitignore && isIgnored(fullPath, name, kind === "directory", rules)) continue;

				const entryBytes = Buffer.byteLength(relPath, "utf8") + 2;
				if (entries.length >= maxEntries || byteCount + entryBytes > maxBytes) {
					truncated = true;
					return;
				}
				entries.push({ path: relPath, kind });
				byteCount += entryBytes;

				if (kind === "directory") {
					await walk(fullPath, relPath, rules);
					if (truncated) return;
				}
			}
		}

		await walk(rootPath, "", initialRules);
		return { entries, truncated };
	});
}
