import type { Message, SystemMessage, Tool, ToolReference } from "@evu/ai";
import { declarationsEqual, getCurrentTools, toToolDeclaration } from "@evu/ai/utils/transcript";
import type { Context } from "@evu/core/context";
import type { EventDraft } from "@evu/engine";
import { type ContextEdit, createSystemEvent, SystemEntry } from "../history/entries.ts";
import type { ContextView, PromptInput, PromptSection, SectionWrapper } from "../types.ts";

export function replaySections(messages: readonly Message[]): Map<string, string> {
	const sections = new Map<string, string>();
	for (const message of messages) {
		if (message.role === "system") {
			for (const [key, text] of Object.entries(message.sections ?? {})) {
				if (text === null) sections.delete(key);
				else sections.set(key, text);
			}
		}
	}
	return sections;
}

export async function renderSections(
	sections: readonly PromptSection[],
	wrappers: readonly SectionWrapper[],
	input: PromptInput,
	shown: ReadonlyMap<string, string>,
	report: (error: unknown, section: PromptSection) => void,
	context: Context,
): Promise<Map<string, string>> {
	const result = new Map<string, string>();
	for (const section of sections) {
		let text: string | undefined;
		try {
			let renderFn: (inp: PromptInput, ctx: Context) => Promise<string | undefined> = async (inp, ctx) =>
				section.render(inp, ctx);
			for (let i = wrappers.length - 1; i >= 0; i--) {
				const wrapper = wrappers[i]!;
				if (wrapper.targetSection !== undefined && wrapper.targetSection !== section.key) continue;
				renderFn = wrapper(renderFn, section);
			}
			text = await renderFn(input, context);
		} catch (error) {
			if (context.abortSignal?.aborted) throw error;
			report(error, section);
			const previous = shown.get(section.key);
			if (previous !== undefined) result.set(section.key, previous);
			continue;
		}
		if (text !== undefined) {
			if (section.tag === false) {
				result.set(section.key, text);
			} else {
				const closing = `</${section.key}>`;
				const safeText = text.replaceAll(closing, `<\\/${section.key}>`);
				result.set(section.key, `<${section.key}>\n${safeText}\n</${section.key}>`);
			}
		}
	}
	return result;
}

type ToolPatch = { readonly toolsRemoved: ToolReference[]; readonly toolsAdded: Tool[] };

function makeSystemDraft(
	sections: Record<string, string | null> | undefined,
	tools: ToolPatch | undefined,
	timestamp: number,
	edits?: readonly ContextEdit[],
): EventDraft {
	const message: SystemMessage = {
		role: "system",
		content: "",
		...(sections === undefined ? {} : { sections }),
		...(tools?.toolsRemoved.length ? { toolsRemoved: tools.toolsRemoved } : {}),
		...(tools?.toolsAdded.length ? { toolsAdded: tools.toolsAdded } : {}),
		timestamp,
	};
	return createSystemEvent(message, edits);
}

export function planSystemEntries(
	view: ContextView,
	desired: ReadonlyMap<string, string>,
	tools: readonly Tool[],
	timestamp: number,
): EventDraft[] {
	const dedupedTools: Tool[] = [];
	const seenTools = new Set<string>();
	for (const tool of tools) {
		if (seenTools.has(tool.name)) continue;
		seenTools.add(tool.name);
		dedupedTools.push(toToolDeclaration(tool));
	}
	const head = view.head;
	if (head !== undefined && !view.entries.some((item) => SystemEntry.is(item) && item.seq > head.seq)) {
		const edits: ContextEdit[] = view.entries
			.filter((item) => SystemEntry.is(item))
			.map((item) => ({ targetSeq: item.seq, action: "omit" }));
		return [
			makeSystemDraft(Object.fromEntries(desired), { toolsRemoved: [], toolsAdded: dedupedTools }, timestamp, edits),
		];
	}
	const shown = replaySections(view.messages);
	const oldKeys = [...shown.keys()];
	const replayedKeys = [
		...oldKeys.filter((key) => desired.has(key)),
		...[...desired.keys()].filter((key) => !shown.has(key)),
	];
	const keys = [...desired.keys()];
	const patches: Record<string, string | null>[] = [];
	if (replayedKeys.some((key, index) => key !== keys[index])) {
		patches.push(Object.fromEntries(oldKeys.map((key) => [key, null])), Object.fromEntries(desired));
	} else {
		const patch: Record<string, string | null> = {};
		const setKey = (key: string, val: string | null) => {
			Object.defineProperty(patch, key, { value: val, enumerable: true, writable: true, configurable: true });
		};
		for (const [key, text] of shown) if (desired.get(key) !== text) setKey(key, desired.get(key) ?? null);
		for (const [key, text] of desired) if (!shown.has(key)) setKey(key, text);
		if (Object.keys(patch).length) patches.push(patch);
	}
	const offered = getCurrentTools(view.messages);
	const desiredTools = new Map(dedupedTools.map((tool) => [tool.name, tool]));
	const retained = offered.filter((before) => {
		const after = desiredTools.get(before.name);
		return after !== undefined && declarationsEqual(before, after);
	});
	const retainedNames = new Set(retained.map((tool) => tool.name));
	const added = dedupedTools.filter((tool) => !retainedNames.has(tool.name));
	const reordered = [...retained, ...added].some((tool, index) => tool.name !== dedupedTools[index]?.name);
	const delta: ToolPatch = reordered
		? {
				toolsRemoved: offered.map((tool) => ({ name: tool.name })),
				toolsAdded: dedupedTools,
			}
		: {
				toolsRemoved: offered.filter((tool) => !retainedNames.has(tool.name)).map((tool) => ({ name: tool.name })),
				toolsAdded: added,
			};
	const changed = delta.toolsRemoved.length > 0 || delta.toolsAdded.length > 0;
	if (changed && !patches.length) return [makeSystemDraft(undefined, delta, timestamp)];
	return patches.map((patch, index) =>
		makeSystemDraft(patch, changed && index === patches.length - 1 ? delta : undefined, timestamp),
	);
}
