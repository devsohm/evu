import type { StepContext, StepKey } from "./types.ts";

export const CLEANUP_STEP_CONTEXT = Symbol.for("evu.engine.cleanupStepContext");
export const HAS_JOURNAL_STEP = Symbol.for("evu.engine.hasJournalStep");
export const ACKNOWLEDGE_CACHED_SCOPE = Symbol.for("evu.engine.acknowledgeCachedScope");
export const ALL_WITH_CONTEXT = Symbol.for("evu.engine.allWithContext");

export interface StepContextWithCapabilities extends StepContext {
	readonly [CLEANUP_STEP_CONTEXT]?: () => StepContext;
	readonly [HAS_JOURNAL_STEP]?: (key: StepKey) => boolean;
	readonly [ACKNOWLEDGE_CACHED_SCOPE]?: (scopeName: string) => void;
	readonly [ALL_WITH_CONTEXT]?: <T>(
		branches: readonly ((branch: StepContext) => Promise<T>)[],
	) => Promise<readonly T[]>;
}

export function allWithContext<T>(
	ctx: StepContext,
	branches: readonly ((branch: StepContext) => Promise<T>)[],
): Promise<readonly T[]> {
	const capable: StepContextWithCapabilities = ctx;
	return capable[ALL_WITH_CONTEXT]?.(branches) ?? ctx.all(branches.map((branch) => () => branch(ctx)));
}

export function acknowledgeCachedScope(ctx: StepContext, scopeName: string): void {
	if (scopeName.length === 0) throw new RangeError("Cached scope name must not be empty");
	const capable: StepContextWithCapabilities = ctx;
	capable[ACKNOWLEDGE_CACHED_SCOPE]?.(scopeName);
}
