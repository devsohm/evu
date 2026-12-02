import { asStepKey, isNonEmptyString, type StepKey } from "./types.ts";

export const ABORTED_ALL_PREFIX = "ark:aborted_all_step:";
export const REPLAY_CHECKPOINT_PREFIX = "ark:replay_checkpoint:";

export function parseAbortedAllPatch(patchId: string): readonly [string, number, StepKey] | undefined {
	try {
		const parsed: unknown = JSON.parse(patchId.slice(ABORTED_ALL_PREFIX.length));
		if (
			Array.isArray(parsed) &&
			parsed.length === 3 &&
			typeof parsed[0] === "string" &&
			typeof parsed[1] === "number" &&
			typeof parsed[2] === "string"
		) {
			return [parsed[0], parsed[1], parsed[2] as StepKey];
		}
	} catch {}
	return undefined;
}

export function parseAbortedAllStepKeys(patches: readonly string[]): ReadonlySet<StepKey> {
	const out = new Set<StepKey>();
	for (const p of patches) {
		const parsed = p.startsWith(ABORTED_ALL_PREFIX) ? parseAbortedAllPatch(p) : undefined;
		if (parsed) out.add(parsed[2]);
	}
	return out;
}

export function parseReplayCheckpointStepKeys(
	patches: readonly string[],
	handlerVersion: number,
): ReadonlySet<StepKey> {
	const out = new Set<StepKey>();
	for (const patch of patches) {
		if (!patch.startsWith(REPLAY_CHECKPOINT_PREFIX)) continue;
		try {
			const parsed: unknown = JSON.parse(patch.slice(REPLAY_CHECKPOINT_PREFIX.length));
			if (
				Array.isArray(parsed) &&
				parsed.length === 2 &&
				parsed[0] === handlerVersion &&
				Array.isArray(parsed[1]) &&
				parsed[1].every(isNonEmptyString)
			) {
				for (const key of parsed[1]) out.add(asStepKey(key));
			}
		} catch {}
	}
	return out;
}
