import type { Static, TSchema } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import type {
	CompactionHooks,
	Extension,
	ExtensionSelector,
	GenerationHooks,
	PromptSection,
	RegistryReader,
	SectionWrapper,
	SectionWrapperFn,
	ToolCaller,
	ToolDefinition,
	ToolHooks,
	ToolNamespace,
	ToolRegistration,
	ToolWrapper,
	ToolWrapperFn,
} from "../types.ts";

const SECTION_KEY_RE = /^[a-z][a-z0-9_-]*$/;

export function assertValidSectionKey(key: string): void {
	if (!SECTION_KEY_RE.test(key)) {
		throw new RangeError(`Invalid prompt section key "${key}": must match /^[a-z][a-z0-9_-]*$/.`);
	}
}

export function defineTool<P extends TSchema, D extends JsonValue = JsonValue>(
	definition: ToolDefinition<P, D>,
): ToolDefinition<P, D> {
	return definition;
}

export function section(definition: PromptSection): PromptSection {
	assertValidSectionKey(definition.key);
	return definition;
}

export interface ToolWrapperOptions {
	readonly allowPark?: boolean;
	readonly transform?: (tool: ToolRegistration) => ToolRegistration;
}

export interface TargetedToolWrapperSpec extends ToolWrapperOptions {
	readonly wrap?: ToolWrapperFn;
}

const BASE_WRAP_FN = Symbol("evu.agent.baseWrapFn");

export function wrapTool(wrapper: ToolWrapperFn, options?: ToolWrapperOptions): ToolWrapper;
export function wrapTool(targetTool: string, wrapperOrSpec: ToolWrapperFn | TargetedToolWrapperSpec): ToolWrapper;
export function wrapTool(
	first: string | ToolWrapperFn,
	second?: ToolWrapperOptions | ToolWrapperFn | TargetedToolWrapperSpec,
): ToolWrapper {
	if (typeof first === "string") {
		const isFn = typeof second === "function";
		const baseFn: ToolWrapperFn = isFn ? second : ((second as TargetedToolWrapperSpec)?.wrap ?? ((next) => next));
		const opts: ToolWrapperOptions = isFn ? {} : ((second as TargetedToolWrapperSpec) ?? {});
		const wrapped: ToolWrapper = Object.assign(
			((next, tool) => (tool.name === first ? baseFn(next, tool) : next)) as ToolWrapperFn,
			{
				targetTool: first,
				...(opts.allowPark ? { allowPark: true } : {}),
				...(opts.transform ? { transform: opts.transform } : {}),
				[BASE_WRAP_FN]: baseFn,
			},
		);
		return wrapped;
	}
	const opts = (second as ToolWrapperOptions | undefined) ?? {};
	return Object.assign(((next, tool) => first(next, tool)) as ToolWrapperFn, {
		...(opts.allowPark ? { allowPark: true } : {}),
		...(opts.transform ? { transform: opts.transform } : {}),
	});
}

export function wrapSection(wrapper: SectionWrapperFn): SectionWrapper;
export function wrapSection(targetSection: string, wrapper: SectionWrapperFn): SectionWrapper;
export function wrapSection(first: string | SectionWrapperFn, second?: SectionWrapperFn): SectionWrapper {
	if (typeof first === "string") {
		const fn = second!;
		return Object.assign(((next, sec) => (sec.key === first ? fn(next, sec) : next)) as SectionWrapperFn, {
			targetSection: first,
		});
	}
	return first;
}

export function hook(hooks: GenerationHooks & ToolHooks & CompactionHooks): {
	readonly generationHooks?: readonly GenerationHooks[];
	readonly toolHooks?: readonly ToolHooks[];
	readonly compactionHooks?: readonly CompactionHooks[];
} {
	const hasGen =
		hooks.beforeRequest !== undefined ||
		hooks.beforeProviderRequest !== undefined ||
		hooks.afterResponse !== undefined ||
		hooks.onYield !== undefined ||
		hooks.afterTools !== undefined ||
		hooks.afterRun !== undefined;
	const hasTool = hooks.beforeTool !== undefined || hooks.afterTool !== undefined;
	const hasCompaction = hooks.beforeCompact !== undefined;
	return {
		...(hasGen ? { generationHooks: [hooks] } : {}),
		...(hasTool ? { toolHooks: [hooks] } : {}),
		...(hasCompaction ? { compactionHooks: [hooks] } : {}),
	};
}

export function defineExtension(extension: Extension): Extension {
	return extension;
}

export function toolNamespace(name: string, description: string, instructions?: string): ToolNamespace {
	return { name, description, ...(instructions !== undefined ? { instructions } : {}) };
}

function normalizeTool(
	def: ToolDefinition<TSchema, JsonValue>,
	extensionName: string,
	namespace: ToolNamespace | undefined,
): ToolRegistration {
	return {
		name: def.name,
		description: def.description,
		parameters: def.parameters,
		structuredOutputSchema: def.structuredOutputSchema,
		...(def.structuredOutputRequired ? { structuredOutputRequired: true } : {}),
		callers: def.callers ?? ["model", "codemode", "tool"],
		deferred: def.deferred ?? false,
		replay: def.replay ?? "safe",
		...(def.replay !== undefined ? { replayExplicit: true } : {}),
		executionMode: def.executionMode ?? "parallel",
		managesOwnSteps: def.managesOwnSteps ?? false,
		outputLimits: def.outputLimits,
		...(def.constrainedSampling !== undefined ? { constrainedSampling: def.constrainedSampling } : {}),
		namespace,
		extensionName,
		prepareArguments: def.prepareArguments ? (args) => def.prepareArguments!(args) : undefined,
		mutates: def.mutates ? (args: Record<string, unknown>) => def.mutates!(args as Static<TSchema>) : undefined,
		reads: def.reads ? (args: Record<string, unknown>) => def.reads!(args as Static<TSchema>) : undefined,
		reconcile: def.reconcile
			? (started, args, signal) => def.reconcile!(started, args as Static<TSchema>, signal)
			: undefined,
		cancel: def.cancel ? (call, api, signal) => def.cancel!(call, api, signal) : undefined,
		execute: (args, api, call, signal) => def.execute(args as Static<TSchema>, api, call, signal),
	};
}

export interface CreateRegistryOptions {
	readonly strict?: boolean;
}

export class ExtensionRegistry {
	private readonly extensionsMap = new Map<string, Extension>();
	private readonly listeners = new Set<() => void>();
	private readonly strict: boolean;
	private _version = 0;
	private cachedSnapshot: RegistryReader | undefined;

	constructor(initial: readonly Extension[] = [], options: CreateRegistryOptions = {}) {
		this.strict = options.strict ?? false;
		for (const ext of initial) {
			this.validateExtension(ext);
			this.extensionsMap.set(ext.name, ext);
		}
	}

	private validateExtension(ext: Extension): void {
		const seenLocalTools = new Set<string>();
		for (const def of ext.tools ?? []) {
			if (seenLocalTools.has(def.name)) {
				throw new Error(`Duplicate tool "${def.name}" within extension "${ext.name}".`);
			}
			seenLocalTools.add(def.name);
			if (this.strict) {
				for (const [otherName, otherExt] of this.extensionsMap) {
					if (otherName === ext.name) continue;
					if (otherExt.tools?.some((t) => t.name === def.name)) {
						throw new Error(
							`Duplicate tool "${def.name}" already registered by extension "${otherName}" and also declared by extension "${ext.name}".`,
						);
					}
				}
			}
		}
		for (const sec of ext.sections ?? []) {
			assertValidSectionKey(sec.key);
		}
	}

	get version(): number {
		return this._version;
	}

	register(extension: Extension): void {
		this.validateExtension(extension);
		this.extensionsMap.set(extension.name, extension);
		this._version++;
		this.cachedSnapshot = undefined;
		this.notify();
	}

	unregister(name: string): boolean {
		const removed = this.extensionsMap.delete(name);
		if (removed) {
			this._version++;
			this.cachedSnapshot = undefined;
			this.notify();
		}
		return removed;
	}

	onChange(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private notify(): void {
		for (const listener of [...this.listeners]) {
			try {
				listener();
			} catch {}
		}
	}

	allExtensions(): readonly Extension[] {
		return [...this.extensionsMap.values()];
	}

	private selectExtensions(selection?: ExtensionSelector): readonly Extension[] {
		const all = [...this.extensionsMap.values()];
		if (selection === undefined || selection === null) {
			return all.filter((ext) => !ext.optional);
		}
		if (Array.isArray(selection)) {
			const selected: Extension[] = [];
			for (const name of new Set(selection)) {
				const ext = this.extensionsMap.get(name);
				if (ext) selected.push(ext);
			}
			return selected;
		}
		const add = new Set((selection as { readonly add?: readonly string[] }).add ?? []);
		const remove = new Set((selection as { readonly remove?: readonly string[] }).remove ?? []);
		return all.filter((ext) => (!ext.optional || add.has(ext.name)) && !remove.has(ext.name));
	}

	reader(selection?: ExtensionSelector): RegistryReader {
		const isDefault = selection === undefined || selection === null;
		if (isDefault && this.cachedSnapshot !== undefined) return this.cachedSnapshot;
		const extensions = this.selectExtensions(selection);
		const toolMap = new Map<string, ToolRegistration>();
		const sections: PromptSection[] = [];
		const generationHooks: GenerationHooks[] = [];
		const toolHooks: ToolHooks[] = [];
		const compactionHooks: CompactionHooks[] = [];
		const toolWrappers: (ToolWrapper & { readonly [BASE_WRAP_FN]?: ToolWrapperFn })[] = [];
		const sectionWrappers: SectionWrapper[] = [];

		for (const ext of extensions) {
			for (const def of ext.tools ?? []) {
				const existing = toolMap.get(def.name);
				if (existing) {
					throw new Error(`Duplicate tool "${def.name}" in extensions "${existing.extensionName}" and "${ext.name}".`);
				}
				toolMap.set(def.name, normalizeTool(def, ext.name, ext.namespace));
			}
			if (ext.sections) sections.push(...ext.sections);
			if (ext.generationHooks) generationHooks.push(...ext.generationHooks);
			if (ext.toolHooks) toolHooks.push(...ext.toolHooks);
			if (ext.compactionHooks) compactionHooks.push(...ext.compactionHooks);
			if (ext.toolWrappers) toolWrappers.push(...ext.toolWrappers);
			if (ext.sectionWrappers) sectionWrappers.push(...ext.sectionWrappers);
		}

		const boundWrappers = new Map<string, number[]>();
		for (let i = 0; i < toolWrappers.length; i++) {
			const wrapper = toolWrappers[i]!;
			const target = wrapper.targetTool;
			if (target !== undefined && toolMap.has(target)) {
				const bound = boundWrappers.get(target) ?? [];
				bound.push(i);
				boundWrappers.set(target, bound);
			}
			if (!wrapper.transform) continue;
			const updates: { readonly oldName: string; readonly next: ToolRegistration; readonly wrappers: number[] }[] = [];
			for (const [name, reg] of toolMap) {
				if (target !== undefined && target !== name) continue;
				const rawNext = wrapper.transform(reg);
				const next: ToolRegistration =
					rawNext.replay !== reg.replay && !rawNext.replayExplicit ? { ...rawNext, replayExplicit: true } : rawNext;
				updates.push({ oldName: name, next, wrappers: boundWrappers.get(name) ?? [] });
			}
			for (const { oldName, next } of updates) {
				if (next.name !== oldName) {
					toolMap.delete(oldName);
					boundWrappers.delete(oldName);
				}
			}
			for (const { oldName, next, wrappers } of updates) {
				const existing = toolMap.get(next.name);
				if (existing && next.name !== oldName) {
					throw new Error(
						`Duplicate tool "${next.name}" in extensions "${existing.extensionName}" and "${next.extensionName}".`,
					);
				}
				toolMap.set(next.name, next);
				if (wrappers.length > 0) boundWrappers.set(next.name, wrappers);
			}
		}
		for (const [name, wrappers] of boundWrappers) {
			for (const i of wrappers) {
				const wrapper = toolWrappers[i]!;
				if (wrapper.targetTool === name) continue;
				toolWrappers[i] = wrapTool(name, {
					wrap: wrapper[BASE_WRAP_FN] ?? wrapper,
					transform: wrapper.transform,
					allowPark: wrapper.allowPark,
				});
			}
		}

		sections.sort((a, b) => (a.priority ?? 0) - (b.priority ?? 0));
		const tools = [...toolMap.values()];
		const version = this._version;

		const snapshot: RegistryReader = {
			version,
			extensions,
			tools,
			sections,
			generationHooks,
			toolHooks,
			compactionHooks,
			toolWrappers,
			sectionWrappers,
			getTool(name: string): ToolRegistration | undefined {
				return toolMap.get(name);
			},
			toolsForCaller(
				caller: ToolCaller,
				activeNames?: readonly string[],
				includeDeferred = false,
			): readonly ToolRegistration[] {
				const allow = activeNames ? new Set(activeNames) : undefined;
				return tools.filter((tool) => {
					if (!tool.callers.includes(caller)) return false;
					if (allow) {
						return allow.has(tool.name);
					}
					return includeDeferred || !tool.deferred;
				});
			},
		};
		if (isDefault) this.cachedSnapshot = snapshot;
		return snapshot;
	}
}

export function createRegistry(initial: readonly Extension[] = [], options?: CreateRegistryOptions): ExtensionRegistry {
	return new ExtensionRegistry(initial, options);
}

export function registryReader(
	source: ExtensionRegistry | RegistryReader | readonly Extension[],
	selection?: ExtensionSelector,
): RegistryReader {
	if (source instanceof ExtensionRegistry) {
		return source.reader(selection);
	}
	if (Array.isArray(source)) {
		return new ExtensionRegistry(source).reader(selection);
	}
	return source as RegistryReader;
}
