import type { Message } from "../types.ts";

export function createToolCallIdAllocator(
	messages: readonly Message[],
	maxLength: number,
	getId: (id: string) => string | undefined = (id) => id,
): (original: string, proposed: string, requireUnused?: boolean) => string {
	const assigned = new Map<string, string | null>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const block of message.content ?? []) {
			if (block.type !== "toolCall") continue;
			const id = getId(block.id);
			if (id === undefined) continue;
			const owner = assigned.get(id);
			assigned.set(id, owner === undefined || owner === block.id ? block.id : null);
		}
	}
	return (original, proposed, requireUnused = false) => {
		const base = proposed || "call";
		let id = base,
			suffix = 0;
		while (assigned.has(id) && (requireUnused || assigned.get(id) !== original)) {
			const ending = `_${++suffix}`;
			id = base.slice(0, maxLength - ending.length) + ending;
		}
		assigned.set(id, original);
		return id;
	};
}
