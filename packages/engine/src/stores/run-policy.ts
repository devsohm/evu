import type { CancelReason, ChildJoinPolicy, RunOutcome, RunRecord } from "../types.ts";

export const ABORT_HOOK_PATCH = "ark:abort_hook";

export type InterruptedRunDecision =
	| {
			readonly action: "terminate";
			readonly outcome: RunOutcome;
			readonly cancelRequested?: boolean;
			readonly cancelReason?: CancelReason;
			readonly restartCount?: number;
	  }
	| {
			readonly action: "requeue";
			readonly nextRestartCount: number;
	  };

export function decideInterruptedRunRecovery(
	run: Pick<
		RunRecord,
		"runId" | "cancelRequested" | "cancelReason" | "abandonOnRestart" | "restartCount" | "restartLimit" | "patches"
	>,
): InterruptedRunDecision {
	if (run.cancelRequested && !run.patches.includes(ABORT_HOOK_PATCH)) {
		return {
			action: "terminate",
			outcome: { status: "cancelled", reason: run.cancelReason ?? "run_cancelled" },
		};
	}
	if (run.abandonOnRestart) {
		return {
			action: "terminate",
			outcome: { status: "cancelled", reason: "restart_abandoned" },
			cancelRequested: true,
			cancelReason: "restart_abandoned",
		};
	}
	const nextRestartCount = run.restartCount + 1;
	if (nextRestartCount > run.restartLimit) {
		return {
			action: "terminate",
			outcome: {
				status: "failed",
				error: {
					name: "RestartLimitError",
					message: `Run ${run.runId} exceeded restart limit (${run.restartLimit})`,
					code: "restart_limit",
				},
			},
			restartCount: nextRestartCount,
		};
	}
	return { action: "requeue", nextRestartCount };
}

export function isChildWaitConditionSatisfied(
	policy: ChildJoinPolicy,
	total: number,
	terminalCount: number,
	hasFailure: boolean,
): boolean {
	if (policy === "any") return terminalCount > 0;
	if (policy === "allSettled") return terminalCount === total;
	return hasFailure || terminalCount === total;
}
