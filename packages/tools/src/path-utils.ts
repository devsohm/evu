import type { Context } from "@evu/core/context";
import { type ExecutionEnv, getOrThrow } from "@evu/env";

export function normalizeToolPath(path: string): string {
	const normalized = path.replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, " ");
	return normalized.startsWith("@") ? normalized.slice(1) : normalized;
}

export async function resolveToolPath(env: ExecutionEnv, path: string, context: Context): Promise<string> {
	return getOrThrow(await env.absolutePath(normalizeToolPath(path), context));
}

export async function resolveReadToolPath(env: ExecutionEnv, path: string, context: Context): Promise<string> {
	const exact = await env.fileInfo(path.startsWith("@") ? path.slice(1) : path, context);
	if (exact.ok) return exact.value.path;
	if (exact.error.code !== "not_found") throw exact.error;
	const absolute = await resolveToolPath(env, path, context);
	const candidates = new Set([
		absolute,
		absolute.replace(/ (AM|PM)\./gi, "\u202f$1."),
		absolute.normalize("NFD"),
		absolute.replace(/'/g, "\u2019"),
		absolute.normalize("NFD").replace(/'/g, "\u2019"),
	]);
	for (const candidate of candidates) {
		if (getOrThrow(await env.exists(candidate, context))) return candidate;
	}
	return absolute;
}
