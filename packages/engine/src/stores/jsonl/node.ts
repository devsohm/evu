import { link, readFile, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT as context, type Context } from "@evu/core/context";
import { NodeExecutionEnv } from "@evu/env/node";
import type { EventStore } from "../../types.ts";
import { JsonlJournalReader, type JournalReader } from "./reader.ts";
import {
	EXTERNAL_LOCK_SYMBOL,
	JsonlJournalBackend,
	JsonlJournalLockedError,
	type InternalJsonlOptions,
	type JsonlJournalBackendOptions,
} from "./store.ts";

export { JsonlJournalLockedError };

const LOCK_FILENAME = ".writer.lock";
const KERNEL_LOCK_FILENAME = ".writer.lock.db";
const activeProcessTokens = new Set<string>();

function isProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

async function isLockHeldByLiveProcess(lockPath: string): Promise<boolean> {
	try {
		const raw = await readFile(lockPath, "utf8");
		const parsed = JSON.parse(raw) as { readonly pid?: unknown; readonly token?: unknown };
		const pid = parsed.pid;
		if (!Number.isInteger(pid) || (pid as number) <= 0) return false;
		if (pid === process.pid) {
			return typeof parsed.token === "string" && activeProcessTokens.has(parsed.token);
		}
		return isProcessAlive(pid as number);
	} catch {
		return false;
	}
}

async function removeFileIfExists(path: string): Promise<void> {
	try {
		await unlink(path);
	} catch {}
}

async function releaseOwnedLockFile(lockPath: string, token: string): Promise<void> {
	try {
		const raw = await readFile(lockPath, "utf8");
		const parsed = JSON.parse(raw) as { readonly token?: unknown };
		if (parsed.token !== token) return;
	} catch {
		return;
	}
	await removeFileIfExists(lockPath);
}

function acquireKernelLock(resolvedDir: string): () => void {
	const dbPath = join(resolvedDir, KERNEL_LOCK_FILENAME);
	const db = new DatabaseSync(dbPath);
	try {
		db.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
	} catch (error) {
		db.close();
		if ((Number((error as { readonly errcode?: unknown }).errcode) & 0xff) === 5) {
			throw new JsonlJournalLockedError(resolvedDir);
		}
		throw error;
	}
	return () => {
		try {
			db.exec("ROLLBACK");
		} finally {
			db.close();
		}
	};
}

async function acquireNodeWriterFileLock(resolvedDir: string): Promise<() => Promise<void>> {
	const releaseKernelLock = acquireKernelLock(resolvedDir);
	const lockPath = join(resolvedDir, LOCK_FILENAME);
	const token = globalThis.crypto.randomUUID();
	const tmpPath = join(resolvedDir, `${LOCK_FILENAME}.${token}.tmp`);
	const payload = JSON.stringify({ pid: process.pid, token, createdAt: Date.now() });
	try {
		for (let retried = false; ; retried = true) {
			try {
				if (!retried) {
					await writeFile(tmpPath, payload, { flag: "wx", mode: 0o600 });
				}
				await link(tmpPath, lockPath);
				activeProcessTokens.add(token);
				return async () => {
					try {
						await releaseOwnedLockFile(lockPath, token);
					} finally {
						activeProcessTokens.delete(token);
						releaseKernelLock();
					}
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
					throw error;
				}
				if (retried || (await isLockHeldByLiveProcess(lockPath))) {
					throw new JsonlJournalLockedError(resolvedDir);
				}
				await removeFileIfExists(lockPath);
			}
		}
	} catch (error) {
		releaseKernelLock();
		throw error;
	} finally {
		await removeFileIfExists(tmpPath);
	}
}

export function openNodeJsonlJournalBackend(
	directory: string,
	options: JsonlJournalBackendOptions = {},
	ctx: Context = context,
): Promise<JsonlJournalBackend> {
	const resolved = resolve(directory);
	const fs = new NodeExecutionEnv({ cwd: process.cwd() });
	const openOptions: InternalJsonlOptions = options.readOnly
		? options
		: { ...options, [EXTERNAL_LOCK_SYMBOL]: acquireNodeWriterFileLock };
	return JsonlJournalBackend.open(resolved, fs, openOptions, ctx);
}

export async function openNodeJsonlStore(
	directory: string,
	options: JsonlJournalBackendOptions = {},
	ctx: Context = context,
): Promise<EventStore & { close(): Promise<void> }> {
	const backend = await openNodeJsonlJournalBackend(directory, options, ctx);
	return { ...backend.events, close: () => backend.close() };
}

export function openNodeJsonlReader(directory: string, ctx: Context = context): Promise<JournalReader> {
	const resolved = resolve(directory);
	const fs = new NodeExecutionEnv({ cwd: process.cwd() });
	return JsonlJournalReader.open(resolved, fs, ctx);
}
