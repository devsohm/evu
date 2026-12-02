import {
	type CodemodeJsonSchema,
	type CodemodeSandboxBase,
	renderToolSample,
	toCodemodeIdentifier,
} from "@evu/codemode";
import type { JsonValue } from "@evu/core/json";
import { readAllowedTools } from "../../extensions/builtin.ts";
import type { Extension, ModelRef, ToolApi, ToolNamespace, ToolRegistration } from "../../types.ts";

export const CODEMODE_TOOL_NAME = "codemode";
export const DEFAULT_CODEMODE_INLINE_BUDGET = 3000;
export const DEFAULT_MAX_CONCURRENT_MODELS = 4;
export const DEFAULT_MAX_OUTPUT_TOKENS = 10_000;
export const DEFAULT_MAX_OUTPUT_LINES = 2000;

export interface CodemodeCustomGlobal {
	readonly name: string;
	readonly spread?: boolean;
	execute(args: unknown, api: ToolApi, signal: AbortSignal): unknown | Promise<unknown>;
}

export interface CodemodeExtensionOptions {
	readonly sandbox: CodemodeSandboxBase;
	readonly toolName?: string;
	readonly inlineBudget?: number;
	readonly timeoutMs?: number;
	readonly maxOutputTokens?: number;
	readonly maxOutputLines?: number;
	readonly allowToolParking?: boolean;
	readonly models?:
		| boolean
		| {
				readonly defaultModel?: ModelRef;
				readonly maxConcurrent?: number;
				readonly allowedModels?: readonly ModelRef[];
		  };
	readonly globals?:
		| Readonly<Record<string, (args: unknown) => unknown | Promise<unknown>>>
		| readonly CodemodeCustomGlobal[];
}

const RESERVED_GLOBALS = new Set([
	"searchTools",
	"describeTool",
	"describeNamespace",
	"completeModel",
	"models",
	"models.getModelsOfType",
	"models.getAvailableOfType",
	"models.getModelOfType",
	"models.classify",
	"models.generateImages",
	"store",
	"load",
	"tools",
	"console",
	"output",
]);

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readStoreObject(value: JsonValue | undefined): Record<string, unknown> {
	return value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value)
		? { ...(value as Record<string, unknown>) }
		: {};
}

export function namespacesOf(extensions: readonly Extension[]): ReadonlyMap<string, ToolNamespace> {
	const claimed = new Set<string>();
	const byTool = new Map<string, ToolNamespace>();
	for (const ext of extensions) {
		for (const tool of ext.tools ?? []) {
			if (claimed.has(tool.name)) continue;
			claimed.add(tool.name);
			if (ext.namespace !== undefined) byTool.set(tool.name, ext.namespace);
		}
	}
	return byTool;
}

export function declarationOf(tool: ToolRegistration) {
	return {
		name: tool.name,
		description: tool.description,
		inputSchema: tool.parameters as CodemodeJsonSchema,
		outputSchema: (tool.structuredOutputSchema as CodemodeJsonSchema | undefined) ?? { type: "string" },
	};
}

export function renderCodemodeSection(
	tools: readonly ToolRegistration[],
	extensions: readonly Extension[],
	budget: number,
): string | undefined {
	if (!tools.length) return undefined;
	const namespaces = new Map<string, ToolNamespace>();
	for (const ext of extensions) {
		if (ext.namespace && !namespaces.has(ext.namespace.name)) {
			namespaces.set(ext.namespace.name, ext.namespace);
		}
	}

	type Entry = { readonly name: string; readonly text: string; readonly cost: number };
	type Group = { readonly namespace: ToolNamespace | undefined; readonly entries: Entry[]; hasTools: boolean };
	const ungrouped: Group = { namespace: undefined, entries: [], hasTools: false };
	const groups = new Map<string, Group>(
		[...namespaces.values()]
			.sort((a, b) => (a.name < b.name ? -1 : 1))
			.map((ns) => [ns.name, { namespace: ns, entries: [], hasTools: false }]),
	);

	for (const tool of tools) {
		const group = (tool.namespace ? groups.get(tool.namespace.name) : undefined) ?? ungrouped;
		group.hasTools = true;
		if (tool.deferred) continue;
		const id = toCodemodeIdentifier(tool.name);
		const sample = renderToolSample(declarationOf(tool)).trim();
		const text = `### \`${id}\`${id === tool.name ? "" : ` (\`${tool.name}\`)`}\n${sample}`;
		group.entries.push({ name: tool.name, text, cost: Math.ceil(text.length / 4) });
	}

	const ordered = [ungrouped, ...groups.values()];
	const selected = new Set<string>();
	let remaining = budget;
	let queues = ordered
		.map((group) => [...group.entries].sort((a, b) => a.cost - b.cost))
		.filter((queue) => queue.length > 0);

	while (queues.length > 0) {
		queues = queues.filter((queue) => {
			const next = queue[0]!;
			if (next.cost > remaining) return false;
			remaining -= next.cost;
			selected.add(next.name);
			queue.shift();
			return queue.length > 0;
		});
	}

	const parts = ["Tools scripts can call (`await tools.<name>(args)`):"];
	if (selected.size < tools.length) {
		parts.push("Some tools are not listed: find them with `searchTools()`.");
	}
	for (const { namespace, entries, hasTools } of ordered) {
		if (!hasTools && !namespace?.instructions) continue;
		const visible = entries.filter((entry) => selected.has(entry.name));
		if (namespace !== undefined) {
			const nsHeader = `## ${namespace.name}\n${namespace.description.trim()}${
				namespace.instructions ? `\n\n${namespace.instructions.trim()}` : ""
			}`;
			parts.push(nsHeader);
		}
		parts.push(...visible.map((entry) => entry.text));
	}
	return parts.join("\n\n");
}

export function filterCodemodeTools(
	tools: readonly ToolRegistration[],
	toolName: string,
	metadata: Readonly<Record<string, JsonValue>> | undefined,
): ToolRegistration[] {
	const rawCeiling = readAllowedTools(metadata);
	const allowedCeiling = rawCeiling ? new Set(rawCeiling) : undefined;
	return tools.filter((t) => t.name !== toolName && (!allowedCeiling || allowedCeiling.has(t.name)));
}

export function normalizeCustomGlobals(globals: CodemodeExtensionOptions["globals"]): readonly CodemodeCustomGlobal[] {
	if (!globals) return [];
	if (Array.isArray(globals)) {
		for (const g of globals) {
			if (RESERVED_GLOBALS.has(g.name)) {
				throw new Error(`Codemode custom global "${g.name}" conflicts with a reserved global name.`);
			}
		}
		return globals;
	}
	const list: CodemodeCustomGlobal[] = [];
	for (const [name, fn] of Object.entries(globals)) {
		if (RESERVED_GLOBALS.has(name)) {
			throw new Error(`Codemode custom global "${name}" conflicts with a reserved global name.`);
		}
		list.push({ name, execute: (args) => fn(args) });
	}
	return list;
}
