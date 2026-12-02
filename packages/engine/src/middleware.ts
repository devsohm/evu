import type { JsonValue } from "@evu/core/json";
import type { EngineMiddleware, RunId, RunOutcome, RunSummary, StepKind, StepPolicy, StepKey } from "./types.ts";

export function composeMiddleware(middlewares: readonly EngineMiddleware[]): EngineMiddleware {
	if (middlewares.length === 0) return {};
	return {
		wrapStep<T extends JsonValue>(
			next: (signal: AbortSignal) => Promise<T>,
			meta: { readonly runId: RunId; readonly key: StepKey; readonly kind: StepKind; readonly policy: StepPolicy<T> },
			signal: AbortSignal,
		): Promise<T> {
			let current = next;
			for (let i = middlewares.length - 1; i >= 0; i--) {
				const mw = middlewares[i]!;
				if (mw.wrapStep) {
					const wrap = mw.wrapStep.bind(mw);
					const prev = current;
					current = (sig) => wrap(prev, meta, sig);
				}
			}
			return current(signal);
		},
		onRunStart(run: RunSummary): void {
			for (const mw of middlewares) {
				try {
					mw.onRunStart?.(run);
				} catch {}
			}
		},
		onRunEnd(run: RunSummary, outcome: RunOutcome): void {
			for (const mw of middlewares) {
				try {
					mw.onRunEnd?.(run, outcome);
				} catch {}
			}
		},
	};
}
