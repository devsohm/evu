import type { EvuEngine, SubmissionDraft } from "../types.ts";

export interface ConformanceHarness {
	readonly engine: EvuEngine;
	advanceTime(ms: number): Promise<void>;
	now(): number;
	crashAndReopen(): Promise<EvuEngine>;
	openSecondWorker?(options?: { readonly ownerId?: string; readonly leaseMs?: number }): Promise<EvuEngine>;
	testTransactionalAdmitRollback?(engine: EvuEngine, draft: SubmissionDraft): Promise<void>;
	cleanup(): Promise<void>;
}

export interface ConformanceCaseResult {
	readonly id: number;
	readonly name: string;
	readonly status: "passed" | "skipped";
	readonly skipReason?: string;
}

export interface EngineConformanceCase {
	readonly id: number;
	readonly name: string;
	run(): Promise<ConformanceCaseResult>;
}

export interface EngineConformanceOptions {
	readonly createHarness: (options?: {
		readonly leaseMs?: number;
		readonly disableLeaseRenewal?: boolean;
	}) => Promise<ConformanceHarness>;
	readonly waitTimeoutMs?: number;
}

export type MakeConformanceCase = (
	id: number,
	name: string,
	fn: (harness: ConformanceHarness) => Promise<void | { readonly skip: string }>,
	harnessOpts?: { readonly leaseMs?: number; readonly disableLeaseRenewal?: boolean },
) => EngineConformanceCase;

export async function waitForCondition(check: () => Promise<boolean>, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (true) {
		if (await check()) return;
		if (Date.now() >= deadline) throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}
