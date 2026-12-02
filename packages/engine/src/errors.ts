import type { JsonValue } from "@evu/core/json";

export interface SerializedError {
	readonly name: string;
	readonly message: string;
	readonly code?: string;
	readonly stack?: string;
	readonly cause?: SerializedError;
}

export function serializeError(error: unknown, seen = new Set<object>()): SerializedError {
	if (typeof error === "string") return { name: "Error", message: error };
	try {
		if (error instanceof Error) {
			if (seen.has(error)) {
				return { name: error.name || "Error", message: `${error.message} [Circular]` };
			}
			seen.add(error);
			const code =
				"code" in error && typeof (error as { code?: unknown }).code === "string"
					? (error as { code: string }).code
					: undefined;
			const cause = error.cause === undefined ? undefined : serializeError(error.cause, seen);
			return {
				name: error.name || "Error",
				message: error.message,
				...(code === undefined ? {} : { code }),
				...(error.stack === undefined ? {} : { stack: error.stack }),
				...(cause === undefined ? {} : { cause }),
			};
		}
		const json = JSON.stringify(error);
		if (json !== undefined) return { name: "Error", message: json };
	} catch {}
	try {
		return { name: "Error", message: String(error) };
	} catch {
		return { name: "Error", message: "Unprintable thrown value" };
	}
}

export function serializedErrorToJson(error: SerializedError): Record<string, JsonValue> {
	const result: Record<string, JsonValue> = {
		name: error.name,
		message: error.message,
	};
	if (error.code !== undefined) result.code = error.code;
	if (error.stack !== undefined) result.stack = error.stack;
	if (error.cause !== undefined) result.cause = serializedErrorToJson(error.cause);
	return result;
}

export class NotAppliedError extends Error {
	readonly code: string;
	readonly notApplied = true as const;
	constructor(message: string, code = "not_applied", cause?: unknown) {
		super(message, cause === undefined ? undefined : { cause });
		this.name = "NotAppliedError";
		this.code = code;
	}
}

export class ReplayDivergenceError extends Error {
	readonly code = "replay_divergence" as const;
	readonly runId: string;
	readonly stepKey?: string;
	constructor(runId: string, message: string, stepKey?: string) {
		super(message);
		this.name = "ReplayDivergenceError";
		this.runId = runId;
		this.stepKey = stepKey;
	}
}

export class LeaseLostError extends Error {
	readonly code = "lease_lost" as const;
	readonly runId: string;
	readonly expectedEpoch: number;
	constructor(runId: string, expectedEpoch: number, message?: string) {
		super(message ?? `Lease lost for run ${runId} at epoch ${expectedEpoch}`);
		this.name = "LeaseLostError";
		this.runId = runId;
		this.expectedEpoch = expectedEpoch;
	}
}

export class RunSuspendedError extends Error {
	readonly code = "run_suspended" as const;
	readonly runId: string;
	constructor(runId: string, message?: string) {
		super(message ?? `Run ${runId} is suspended; further context operations are invalid`);
		this.name = "RunSuspendedError";
		this.runId = runId;
	}
}

export class ExpectedHeadMismatchError extends Error {
	readonly code = "expected_head_mismatch" as const;
	readonly streamId: string;
	readonly expected: number;
	readonly actual: number;
	constructor(streamId: string, expected: number, actual: number) {
		super(`Stream ${streamId} head mismatch: expected ${expected}, actual ${actual}`);
		this.name = "ExpectedHeadMismatchError";
		this.streamId = streamId;
		this.expected = expected;
		this.actual = actual;
	}
}

export class InvalidCommitEffectError extends Error {
	readonly code = "invalid_commit_effect" as const;
	constructor(message: string) {
		super(message);
		this.name = "InvalidCommitEffectError";
	}
}

export class PreconditionFailedError extends Error {
	readonly code = "precondition_failed" as const;
	constructor(message: string) {
		super(message);
		this.name = "PreconditionFailedError";
	}
}

export class DuplicateStepKeyError extends Error {
	readonly code = "duplicate_step_key" as const;
	readonly runId: string;
	readonly stepKey: string;
	constructor(runId: string, stepKey: string) {
		super(`Duplicate step key "${stepKey}" in run ${runId}`);
		this.name = "DuplicateStepKeyError";
		this.runId = runId;
		this.stepKey = stepKey;
	}
}

export class WaitCycleError extends Error {
	readonly code = "wait_cycle" as const;
	readonly runId: string;
	readonly cycle: readonly string[];
	constructor(runId: string, cycle: readonly string[]) {
		super(`Cyclic wait detected for run ${runId}: ${cycle.join(" -> ")}`);
		this.name = "WaitCycleError";
		this.runId = runId;
		this.cycle = cycle;
	}
}
