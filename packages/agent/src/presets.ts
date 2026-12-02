import { createEvu, type EvuInstance } from "./create-evu.ts";
import { readEnvString } from "./resolve-engine.ts";
import type { EvuOptions } from "./types.ts";

export interface CodingAgentOptions extends EvuOptions {
	readonly cwd?: string;
}

export interface BrowserAgentOptions extends EvuOptions {
	readonly db?: string;
}

export interface ServerAgentOptions extends EvuOptions {
	readonly databaseUrl?: string;
}

export async function createCodingAgent(options: CodingAgentOptions = {}): Promise<EvuInstance> {
	const pathMod = await import("node:path");
	const { cwd: rawCwd, ...evuOptions } = options;
	const cwd = rawCwd ?? process.cwd();
	let env = evuOptions.env;
	if (!env) {
		const { NodeExecutionEnv } = await import("@evu/env/node");
		env = new NodeExecutionEnv({ cwd });
	}
	return createEvu({
		...evuOptions,
		storage: evuOptions.storage ?? readEnvString("EVU_STORAGE") ?? pathMod.resolve(cwd, ".evu/sessions"),
		env,
	});
}

export async function createBrowserAgent(options: BrowserAgentOptions = {}): Promise<EvuInstance> {
	const { db, ...evuOptions } = options;
	return createEvu({
		...evuOptions,
		storage: evuOptions.storage ?? `indexeddb://${db ?? "evu"}`,
		durable: evuOptions.durable ?? false,
	});
}

export async function createServerAgent(options: ServerAgentOptions = {}): Promise<EvuInstance> {
	const { databaseUrl, ...evuOptions } = options;
	return createEvu({
		...evuOptions,
		storage: evuOptions.storage ?? databaseUrl,
		durable: evuOptions.durable ?? true,
		multiNode: evuOptions.multiNode ?? true,
	});
}
