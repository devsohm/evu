import { InvalidCommitEffectError, PreconditionFailedError } from "./errors.ts";
import type { CommitEffect, EventDraft, StreamSnapshot } from "./types.ts";

export function compareCodeUnit(a: string, b: string): number {
	return a < b ? -1 : a > b ? 1 : 0;
}

export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((v) => (v === undefined ? "null" : canonicalJson(v))).join(",")}]`;
	const keys = Object.keys(value as Record<string, unknown>)
		.filter((k) => (value as Record<string, unknown>)[k] !== undefined)
		.sort();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k])}`).join(",")}}`;
}

export function digestEvents(events: readonly EventDraft[]): string {
	return canonicalJson(
		events.map((e) => ({
			type: e.type,
			payload: e.payload,
			schemaVersion: e.schemaVersion,
			...(e.meta === undefined ? {} : { meta: e.meta }),
		})),
	);
}

export function assertSnapshotPrecondition(
	effect: Extract<CommitEffect, { kind: "snapshot" }>,
	current: StreamSnapshot | undefined,
): void {
	if (canonicalJson(effect.expectedSnapshot) !== canonicalJson(current ?? null)) {
		throw new PreconditionFailedError(`Snapshot changed for ${effect.streamId}/${effect.snapshotKind}`);
	}
}

export function assertValidEffectsForPolicy(policy: "safe" | "once", effects: readonly CommitEffect[]): void {
	if (policy !== "once") return;
	for (const effect of effects) {
		if (effect.kind === "inbox.deliver") {
			throw new InvalidCommitEffectError(
				'A "once" step cannot attach conditional inbox.deliver effects; run inbox delivery in a "safe" step',
			);
		}
		if (effect.kind === "append" && effect.expectedHeadSeq !== undefined) {
			throw new InvalidCommitEffectError('A "once" step cannot attach expectedHeadSeq preconditions to append effects');
		}
		if (effect.kind === "record.cas") {
			throw new InvalidCommitEffectError(
				'A "once" step cannot attach record.cas preconditions; run CAS updates in a "safe" step',
			);
		}
		if (effect.kind === "snapshot" && effect.expectedSnapshot !== undefined) {
			throw new InvalidCommitEffectError('A "once" step cannot attach snapshot preconditions; use a "safe" step');
		}
	}
}
