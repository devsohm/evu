import type { JsonValue } from "@evu/core/json";
import { assertValidEffectsForPolicy } from "../effects.ts";
import {
	ExpectedHeadMismatchError,
	InvalidCommitEffectError,
	LeaseLostError,
	NotAppliedError,
	PreconditionFailedError,
	ReplayDivergenceError,
	RunSuspendedError,
	serializeError,
} from "../errors.ts";
import {
	asStepKey,
	type CancelReason,
	type CommitEffect,
	type JournalRecord,
	type StepKey,
	type StepOptions,
	type StepOutcome,
	type StepPolicy,
} from "../types.ts";
import { ENGINE_STEP_SPAN, recordSpanEvent } from "../telemetry.ts";
import {
	type ActiveInvocation,
	type AllFrameToken,
	hasCancelledFrame,
	type JournalStepHost,
	toCancelReason,
} from "./invocation.ts";

export const COMMIT_PRECONDITION_CODE = "ark:commit_precondition_failed";
const COMMIT_HEAD_MISMATCH_PREFIX = "ark:commit_expected_head_mismatch:";
const MAX_NATIVE_TIMEOUT_MS = 2_147_483_647;

async function handleUncertainStep<T extends JsonValue>(
	host: JournalStepHost,
	inv: ActiveInvocation,
	scope: string,
	stepKey: StepKey,
	existing: JournalRecord,
	policy: StepPolicy<T>,
	options: StepOptions<T>,
	frame: AllFrameToken | undefined,
): Promise<StepOutcome<T>> {
	inv.assertActive(frame);
	if (policy === "safe") {
		throw new ReplayDivergenceError(
			inv.run.runId,
			`Step "${stepKey}" has an unresolved once outcome and cannot replay with the safe policy`,
			stepKey,
		);
	}
	if (policy.reconcile) {
		const reconcileKey = asStepKey(`${stepKey}:reconcile`);
		const existingRec = inv.journal.get(reconcileKey);
		if (existingRec?.status === "completed") {
			inv.checkDivergenceAndAssignOrdinal(scope, reconcileKey, "custom", frame);
			const recValue = existingRec.value as unknown as
				| { readonly status: "completed"; readonly value: T }
				| { readonly status: "not_applied" };
			if (recValue.status === "completed") {
				return {
					status: "completed",
					value: recValue.value,
					startedAt: existing.startedAt,
					completedAt: existingRec.completedAt!,
					replayed: true,
					...(existingRec.headSeq === undefined ? {} : { headSeq: existingRec.headSeq }),
					...(existingRec.appendRanges === undefined ? {} : { appendRanges: existingRec.appendRanges }),
				};
			}
			return {
				status: "failed",
				error: { name: "NotAppliedError", message: `Reconcile confirmed step "${stepKey}" was not applied` },
				attempts: existing.attempt,
				notApplied: true,
			};
		}

		const inParallelScope = frame !== undefined;
		const hasLaterStepInScope =
			existing.leaseEpoch !== inv.run.leaseEpoch &&
			[...inv.journal.values()].some(
				(row) =>
					row.scope === scope &&
					row.ordinalInScope > existing.ordinalInScope &&
					row.status !== "started" &&
					(!inParallelScope || row.leaseEpoch > existing.leaseEpoch),
			);
		if (inv.patches.has(`ark:uncertain_locked:${stepKey}`) || hasLaterStepInScope) {
			return {
				status: "uncertain",
				startedAt: existing.startedAt,
				attemptEpoch: existing.leaseEpoch,
				reason: existing.uncertainReason!,
			};
		}

		inv.beginAsync();
		let recValue:
			| { readonly status: "completed"; readonly value: T }
			| { readonly status: "not_applied" }
			| { readonly status: "still_uncertain" };
		let committed: JournalRecord | undefined;
		try {
			const startedAt = host.now();
			recValue = await policy.reconcile(
				{ startedAt: existing.startedAt, attemptEpoch: existing.leaseEpoch },
				inv.activeSignal(frame),
			);
			inv.assertActive(frame);
			if (inv.abortController.signal.reason instanceof LeaseLostError) {
				throw inv.abortController.signal.reason;
			}
			if (recValue.status !== "still_uncertain") {
				const { ordinal } = inv.checkDivergenceAndAssignOrdinal(scope, reconcileKey, "custom", frame);
				const effects = recValue.status === "completed" && options.commit ? options.commit(recValue.value) : [];
				assertValidEffectsForPolicy("once", effects);
				await host.flushPendingPatches(inv);
				inv.assertActive(frame);
				const completedAt = host.now();
				committed = await host.backend.commitStepOutcome(
					inv.run.runId,
					inv.run.leaseEpoch,
					{
						stepKey: reconcileKey,
						scope,
						ordinalInScope: ordinal,
						stepKind: "custom",
						policy: "safe",
						status: "completed",
						value: recValue as unknown as JsonValue,
						handlerVersion: inv.handler.version,
						startedAt,
						completedAt,
					},
					effects,
					completedAt,
				);
				inv.journal.set(reconcileKey, committed);
				host.afterStepCommitted(committed, effects);
				inv.assertActive(frame);
			}
		} finally {
			inv.endAsync();
		}

		if (recValue.status === "completed" && committed) {
			return {
				status: "completed",
				value: recValue.value,
				startedAt: existing.startedAt,
				completedAt: committed.completedAt!,
				replayed: false,
				...(committed.headSeq === undefined ? {} : { headSeq: committed.headSeq }),
				...(committed.appendRanges === undefined ? {} : { appendRanges: committed.appendRanges }),
			};
		}
		if (recValue.status === "not_applied") {
			return {
				status: "failed",
				error: { name: "NotAppliedError", message: `Reconcile confirmed step "${stepKey}" was not applied` },
				attempts: existing.attempt,
				notApplied: true,
			};
		}
	}
	inv.observedUncertain.add(stepKey);
	return {
		status: "uncertain",
		startedAt: existing.startedAt,
		attemptEpoch: existing.leaseEpoch,
		reason: existing.uncertainReason!,
	};
}

export async function executeJournalStep<T extends JsonValue>(
	host: JournalStepHost,
	inv: ActiveInvocation,
	scope: string,
	key: StepKey,
	policy: StepPolicy<T>,
	fn: (signal: AbortSignal) => Promise<T>,
	options: StepOptions<T>,
	frame: AllFrameToken | undefined,
): Promise<StepOutcome<T>> {
	inv.assertActive(frame);
	if (options.timeoutMs !== undefined && (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 0)) {
		throw new RangeError(`step timeoutMs must be a non-negative finite number; got ${options.timeoutMs}`);
	}
	const run = inv.run;
	const stepKey = asStepKey(scope === "" ? key : `${scope}/${key}`);
	const policyKind: "safe" | "once" = policy === "safe" ? "safe" : "once";
	const { existing, ordinal } = inv.checkDivergenceAndAssignOrdinal(scope, stepKey, options.kind, frame);

	const replaySettled = (record: JournalRecord): Promise<StepOutcome<T>> | StepOutcome<T> | undefined => {
		if (record.status === "completed") {
			return {
				status: "completed",
				value: record.value as T,
				startedAt: record.startedAt,
				completedAt: record.completedAt!,
				replayed: true,
				...(record.headSeq === undefined ? {} : { headSeq: record.headSeq }),
				...(record.appendRanges === undefined ? {} : { appendRanges: record.appendRanges }),
			};
		}
		if (record.status === "failed") {
			const err = record.error!;
			if (err.code === COMMIT_PRECONDITION_CODE) {
				throw new PreconditionFailedError(err.message);
			}
			if (err.code?.startsWith(COMMIT_HEAD_MISMATCH_PREFIX)) {
				const [streamId, expected, actual] = JSON.parse(err.code.slice(COMMIT_HEAD_MISMATCH_PREFIX.length)) as [
					string,
					number,
					number,
				];
				throw new ExpectedHeadMismatchError(streamId, expected, actual);
			}
			return {
				status: "failed",
				error: err,
				attempts: record.attempt,
				notApplied: true,
			};
		}
		if (record.status === "cancelled") {
			return {
				status: "cancelled",
				reason: record.cancelReason!,
				acknowledged: true,
			};
		}
		if (record.status === "uncertain") {
			return handleUncertainStep(host, inv, scope, stepKey, record, policy, options, frame);
		}
		return undefined;
	};

	if (existing !== undefined) {
		const settled = replaySettled(existing);
		if (settled !== undefined) {
			recordSpanEvent(inv.telemetry, "step.replay", { "evu.step_key": stepKey });
			return settled;
		}
		if (existing.policy !== "safe" || policyKind !== "safe") {
			inv.beginAsync();
			try {
				await host.flushPendingPatches(inv);
				inv.assertActive(frame);
				const committed = await host.backend.commitStepOutcome(
					run.runId,
					run.leaseEpoch,
					{
						stepKey,
						scope,
						ordinalInScope: ordinal,
						stepKind: options.kind,
						policy: existing.policy,
						status: "uncertain",
						uncertainReason: "crash",
						handlerVersion: inv.handler.version,
						startedAt: existing.startedAt,
					},
					[],
					host.now(),
				);
				inv.journal.set(stepKey, committed);
				inv.assertActive(frame);
				return handleUncertainStep(host, inv, scope, stepKey, committed, policy, options, frame);
			} finally {
				inv.endAsync();
			}
		}
	}

	if (inv.abortController.signal.aborted) {
		if (inv.abortController.signal.reason instanceof LeaseLostError) {
			throw inv.abortController.signal.reason;
		}
		if (!options.allowWhenCancelled) {
			const reason = toCancelReason(inv.abortController.signal.reason);
			inv.beginAsync();
			try {
				await host.flushPendingPatches(inv);
				inv.assertActive(frame);
				const startedAt = host.now();
				const committed = await host.backend.commitStepOutcome(
					run.runId,
					run.leaseEpoch,
					{
						stepKey,
						scope,
						ordinalInScope: ordinal,
						stepKind: options.kind,
						policy: policyKind,
						status: "cancelled",
						cancelReason: reason,
						handlerVersion: inv.handler.version,
						startedAt,
						completedAt: startedAt,
					},
					[],
					startedAt,
				);
				inv.journal.set(stepKey, committed);
				inv.assertActive(frame);
				return { status: "cancelled", reason, acknowledged: true };
			} finally {
				inv.endAsync();
			}
		}
	}

	inv.beginAsync();
	const startedAt = host.now();
	try {
		await host.flushPendingPatches(inv, policyKind === "once");
		inv.assertActive(frame);
		const startedRow = await host.backend.recordStepStarted(run.runId, run.leaseEpoch, {
			...inv.rootRevisitMetadata(stepKey, frame),
			stepKey,
			scope,
			ordinalInScope: ordinal,
			stepKind: options.kind,
			policy: policyKind,
			handlerVersion: inv.handler.version,
			startedAt,
		});
		inv.journal.set(stepKey, startedRow);
		inv.assertActive(frame);
		if (startedRow.status !== "started") {
			return replaySettled(startedRow)!;
		}

		const parentSignal = inv.activeSignal(frame);
		const stepAbort = new AbortController();
		const onParentAbort = () => stepAbort.abort(parentSignal.reason);
		if (!options.allowWhenCancelled) {
			parentSignal.addEventListener("abort", onParentAbort, { once: true });
			if (parentSignal.aborted) {
				stepAbort.abort(parentSignal.reason);
			}
		}
		let clearTimeoutHandle: (() => void) | undefined;
		let timedOut = false;
		if (options.timeoutMs !== undefined) {
			let remainingMs = options.timeoutMs;
			const armTimeout = (): void => {
				const delayMs = Math.min(remainingMs, MAX_NATIVE_TIMEOUT_MS);
				remainingMs -= delayMs;
				const clearTimer = host.trackStepTimer(
					setTimeout(() => {
						if (remainingMs > 0) {
							clearTimer();
							armTimeout();
							return;
						}
						timedOut = true;
						stepAbort.abort("timeout");
					}, delayMs),
				);
				clearTimeoutHandle = clearTimer;
			};
			armTimeout();
		}

		const wrappedRunner = host.middleware.wrapStep
			? (sig: AbortSignal) =>
					host.middleware.wrapStep!(fn, { runId: run.runId, key: stepKey, kind: options.kind, policy }, sig)
			: fn;
		const parentTelemetry = inv.telemetry ?? host.telemetry;
		const runnerFn = parentTelemetry
			? (sig: AbortSignal) =>
					parentTelemetry.startSpan(
						{
							name: ENGINE_STEP_SPAN,
							attributes: { "evu.run_id": run.runId, "evu.step_key": stepKey, "evu.step_kind": options.kind },
						},
						async () => {
							const t0 = host.now();
							try {
								const out = await wrappedRunner(sig);
								host.telemetryMetrics?.stepDuration.record(Math.max(0, host.now() - t0), {
									"evu.step_kind": options.kind,
									"evu.step_status": "completed",
								});
								return out;
							} catch (err) {
								host.telemetryMetrics?.stepDuration.record(Math.max(0, host.now() - t0), {
									"evu.step_kind": options.kind,
									"evu.step_status": "failed",
								});
								throw err;
							}
						},
					)
			: wrappedRunner;

		let value: T;
		try {
			value = await runnerFn(stepAbort.signal);
		} catch (error) {
			parentSignal.removeEventListener("abort", onParentAbort);
			clearTimeoutHandle?.();
			inv.assertActive(frame);
			if (error instanceof LeaseLostError) throw error;
			if (inv.abortController.signal.reason instanceof LeaseLostError) {
				throw inv.abortController.signal.reason;
			}
			await host.flushPendingPatches(inv);
			inv.assertActive(frame);

			if (policyKind === "once") {
				if (error instanceof NotAppliedError) {
					const committed = await host.backend.commitStepOutcome(
						run.runId,
						run.leaseEpoch,
						{
							stepKey,
							scope,
							ordinalInScope: ordinal,
							stepKind: options.kind,
							policy: policyKind,
							status: "failed",
							error: serializeError(error),
							handlerVersion: inv.handler.version,
							startedAt,
							completedAt: host.now(),
						},
						[],
						host.now(),
					);
					inv.journal.set(stepKey, committed);
					inv.assertActive(frame);
					return {
						status: "failed",
						error: committed.error!,
						attempts: committed.attempt,
						notApplied: true,
					};
				}
				const uncertainReason = timedOut
					? "timeout"
					: !options.allowWhenCancelled && inv.abortController.signal.aborted
						? "cancel_unacknowledged"
						: "crash";
				const committed = await host.backend.commitStepOutcome(
					run.runId,
					run.leaseEpoch,
					{
						stepKey,
						scope,
						ordinalInScope: ordinal,
						stepKind: options.kind,
						policy: policyKind,
						status: "uncertain",
						uncertainReason,
						handlerVersion: inv.handler.version,
						startedAt,
					},
					[],
					host.now(),
				);
				inv.journal.set(stepKey, committed);
				inv.assertActive(frame);
				return handleUncertainStep(host, inv, scope, stepKey, committed, policy, options, frame);
			}

			if ((!options.allowWhenCancelled && inv.abortController.signal.aborted) || timedOut) {
				const reason: CancelReason = timedOut ? "timeout" : toCancelReason(inv.abortController.signal.reason);
				const committed = await host.backend.commitStepOutcome(
					run.runId,
					run.leaseEpoch,
					{
						stepKey,
						scope,
						ordinalInScope: ordinal,
						stepKind: options.kind,
						policy: policyKind,
						status: "cancelled",
						cancelReason: reason,
						handlerVersion: inv.handler.version,
						startedAt,
						completedAt: host.now(),
					},
					[],
					host.now(),
				);
				inv.journal.set(stepKey, committed);
				inv.assertActive(frame);
				return { status: "cancelled", reason, acknowledged: true };
			}
			const committed = await host.backend.commitStepOutcome(
				run.runId,
				run.leaseEpoch,
				{
					stepKey,
					scope,
					ordinalInScope: ordinal,
					stepKind: options.kind,
					policy: policyKind,
					status: "failed",
					error: serializeError(error),
					handlerVersion: inv.handler.version,
					startedAt,
					completedAt: host.now(),
				},
				[],
				host.now(),
			);
			inv.journal.set(stepKey, committed);
			inv.assertActive(frame);
			return {
				status: "failed",
				error: committed.error!,
				attempts: committed.attempt,
				notApplied: true,
			};
		}

		parentSignal.removeEventListener("abort", onParentAbort);
		clearTimeoutHandle?.();
		const canCommit = (): boolean =>
			!host.isCrashed() && !inv.suspended && !inv.finished && !hasCancelledFrame(frame ?? inv.currentAllFrame());
		if (!canCommit()) {
			throw new RunSuspendedError(run.runId);
		}

		let effects: readonly CommitEffect[];
		let committed: JournalRecord;
		const completedAt = host.now();
		try {
			effects = options.commit ? options.commit(value) : [];
			await host.flushPendingPatches(inv);
			if (!canCommit()) {
				throw new RunSuspendedError(run.runId);
			}
			committed = await host.backend.commitStepOutcome(
				run.runId,
				run.leaseEpoch,
				{
					stepKey,
					scope,
					ordinalInScope: ordinal,
					stepKind: options.kind,
					policy: policyKind,
					status: "completed",
					value,
					handlerVersion: inv.handler.version,
					...(startedRow.rootRevisitVersion === undefined ? {} : { rootRevisitVersion: startedRow.rootRevisitVersion }),
					startedAt,
					completedAt,
				},
				effects,
				completedAt,
			);
		} catch (commitError) {
			if (
				canCommit() &&
				policyKind === "safe" &&
				(commitError instanceof PreconditionFailedError || commitError instanceof ExpectedHeadMismatchError)
			) {
				const baseErr = serializeError(commitError);
				const commitErrRecord =
					commitError instanceof ExpectedHeadMismatchError
						? {
								...baseErr,
								code: `${COMMIT_HEAD_MISMATCH_PREFIX}${JSON.stringify([
									commitError.streamId,
									commitError.expected,
									commitError.actual,
								])}`,
							}
						: { ...baseErr, code: COMMIT_PRECONDITION_CODE };
				try {
					const failed = await host.backend.commitStepOutcome(
						run.runId,
						run.leaseEpoch,
						{
							stepKey,
							scope,
							ordinalInScope: ordinal,
							stepKind: options.kind,
							policy: policyKind,
							status: "failed",
							error: commitErrRecord,
							handlerVersion: inv.handler.version,
							startedAt,
							completedAt: host.now(),
						},
						[],
						host.now(),
					);
					inv.journal.set(stepKey, failed);
				} catch {}
			} else if (
				canCommit() &&
				policyKind === "once" &&
				!(commitError instanceof LeaseLostError) &&
				!(commitError instanceof InvalidCommitEffectError)
			) {
				try {
					const uncertain = await host.backend.commitStepOutcome(
						run.runId,
						run.leaseEpoch,
						{
							stepKey,
							scope,
							ordinalInScope: ordinal,
							stepKind: options.kind,
							policy: policyKind,
							status: "uncertain",
							uncertainReason: "crash",
							handlerVersion: inv.handler.version,
							startedAt,
						},
						[],
						host.now(),
					);
					inv.journal.set(stepKey, uncertain);
				} catch {}
			}
			if (!canCommit()) {
				throw new RunSuspendedError(run.runId);
			}
			throw commitError;
		}
		inv.journal.set(stepKey, committed);
		recordSpanEvent(inv.telemetry, "step.commit", { "evu.step_key": stepKey });
		host.afterStepCommitted(committed, effects);
		inv.assertActive(frame);
		return {
			status: "completed",
			value: committed.value as T,
			startedAt: committed.startedAt,
			completedAt: committed.completedAt!,
			replayed: false,
			...(committed.headSeq === undefined ? {} : { headSeq: committed.headSeq }),
			...(committed.appendRanges === undefined ? {} : { appendRanges: committed.appendRanges }),
		};
	} finally {
		inv.endAsync();
	}
}
