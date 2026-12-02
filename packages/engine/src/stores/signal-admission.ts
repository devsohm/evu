import { parseAbortedAllStepKeys } from "../replay-patches.ts";
import type { JournalRecord, RunRecord, StepKey } from "../types.ts";

function findLegacyExpiredSignalStepKey(
	run: Pick<RunRecord, "state" | "waitMeta">,
	name: string,
	now: number,
): StepKey | undefined {
	if ((run.state !== "sleeping" && run.state !== "waiting") || !run.waitMeta?.signals?.length) {
		return undefined;
	}
	const matching = run.waitMeta.signals.filter((s) => s.name === name);
	if (matching.length === 0) return undefined;
	if (!matching.every((s) => s.until !== undefined && s.until <= now)) return undefined;
	const hasOpenGate =
		run.waitMeta.gates?.some((g) => g.signals.includes(name) && (g.until === undefined || g.until > now)) === true;
	return hasOpenGate ? undefined : matching[0]!.stepKey;
}

type SignalAdmission = { readonly status: "open" } | { readonly status: "closed"; readonly stepKey: StepKey };

export type SignalCommandVersion = 1 | 2;

export function decideLegacySignalAdmission(
	run: RunRecord,
	name: string,
	now: number,
	expiredStep?: StepKey,
): SignalAdmission {
	if (expiredStep !== undefined) {
		const hasNewerWaiter =
			run.waitMeta?.signals?.some((wait) => wait.name === name && wait.stepKey !== expiredStep) === true ||
			run.waitMeta?.gates?.some((gate) => gate.signals.includes(name) && gate.stepKey !== expiredStep) === true;
		if (!hasNewerWaiter) return { status: "closed", stepKey: expiredStep };
	}
	const closedStep = findLegacyExpiredSignalStepKey(run, name, now);
	return closedStep === undefined ? { status: "open" } : { status: "closed", stepKey: closedStep };
}

export function decideSignalAdmission(
	run: RunRecord,
	parkedJournal: Iterable<JournalRecord>,
	name: string,
	now: number,
	expiredStep?: StepKey,
): SignalAdmission {
	const abandoned = parseAbortedAllStepKeys(run.patches);
	const matching: { kind: "wait" | "gate"; stepKey: StepKey; until: number | undefined }[] = [];
	for (const row of parkedJournal) {
		if (row.status !== "parked" || (row.stepKind !== "wait" && row.stepKind !== "gate") || abandoned.has(row.stepKey)) {
			continue;
		}
		const park = row.park;
		if (park === null || typeof park !== "object") continue;
		if (
			(row.stepKind === "wait" && "name" in park && park.name === name) ||
			("signals" in park && Array.isArray(park.signals) && park.signals.includes(name))
		) {
			const until = "until" in park && typeof park.until === "number" ? park.until : undefined;
			matching.push({ kind: row.stepKind, stepKey: row.stepKey, until });
		}
	}
	if (matching.length === 0 && run.waitMeta) {
		for (const wait of run.waitMeta.signals ?? []) {
			if (wait.name === name && !abandoned.has(wait.stepKey)) {
				matching.push({ kind: "wait", stepKey: wait.stepKey, until: wait.until });
			}
		}
		for (const gate of run.waitMeta.gates ?? []) {
			if (gate.signals.includes(name) && !abandoned.has(gate.stepKey)) {
				matching.push({ kind: "gate", stepKey: gate.stepKey, until: gate.until });
			}
		}
	}
	if (matching.some((waiter) => waiter.stepKey !== expiredStep && (waiter.until === undefined || waiter.until > now))) {
		return { status: "open" };
	}
	const closedStep = matching.find((waiter) => waiter.kind === "wait")?.stepKey ?? expiredStep;
	return closedStep === undefined ? { status: "open" } : { status: "closed", stepKey: closedStep };
}
