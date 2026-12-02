import type { ImageContent, Models, TextContent, ToolCall, ToolResultMessage, TSchema } from "@evu/ai";
import { validateToolArguments } from "@evu/ai";
import { toToolDeclaration } from "@evu/ai/utils/transcript";
import type { JsonValue } from "@evu/core/json";
import { boundOutput, sanitizeOutput } from "@evu/core/output";
import {
	allWithContext,
	asStepKey,
	DuplicateStepKeyError,
	ExpectedHeadMismatchError,
	LeaseLostError,
	PreconditionFailedError,
	ReplayDivergenceError,
	RunSuspendedError,
	type AppendRange,
	type EvuEngine,
	type CommitEffect,
	type EventDraft,
	type StepContext,
	type StepOutcome,
	type StreamId,
	type StreamSink,
	type StreamSnapshot,
} from "@evu/engine";
import type { ExecutionEnv } from "@evu/env";
import type { TelemetryCarrier, TelemetryContext } from "@evu/telemetry";
import Value from "typebox/value";
import type { ExtensionRegistry } from "../extensions/registry.ts";
import { createResetEvent, createToolResultEvent } from "../history/entries.ts";
import {
	addUsageTotals,
	AGENT_SNAPSHOT_KIND,
	mergeAgentConfig,
	readForegroundUsageTotals,
	USAGE_SNAPSHOT_KIND,
} from "../history/snapshots.ts";
import type { AgentTelemetryInstruments } from "../telemetry.ts";
import type {
	AgentConfig,
	EvuReport,
	ConversationHandle,
	RegistryReader,
	ToolCaller,
	ToolControl,
	ToolExecutionMode,
	ToolRegistration,
	ToolResult,
} from "../types.ts";
import { COMPACTION_STATE_NAMESPACE } from "./compaction.ts";

export const CANCEL_COMPENSATION_TIMEOUT_MS = 5_000;
export const RUN_CANCELLED = Symbol("evu.run_cancelled");

export interface AgentTurnInput {
	readonly streamId: StreamId;
	readonly fromInbox?: boolean;
	readonly telemetryCarrier?: TelemetryCarrier;
}

export interface AgentTurnDeps {
	readonly engine: EvuEngine;
	readonly models: Models;
	readonly registry: ExtensionRegistry;
	readonly streamSink: StreamSink;
	readonly env?: ExecutionEnv;
	readonly resolveEnv?: (streamId: StreamId) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;
	readonly telemetry?: TelemetryContext;
	readonly telemetryMetrics?: AgentTelemetryInstruments;
	readonly onReport?: (report: EvuReport) => void;
	readonly defaultConfig: AgentConfig;
	readonly now: () => number;
	readonly trackProviderSession?: (sessionId: string) => void;
	readonly cancelTimeoutMs?: number;
	readonly onEventsAppended?: (streamId: StreamId, firstSeq: number, lastSeq: number) => void;
	readonly openConversation?: (streamId: StreamId) => ConversationHandle;
}

export interface PinnedWaveEntry {
	readonly callIndex: number;
	readonly toolName?: string;
}

export function isEngineControlError(error: unknown): boolean {
	return (
		error instanceof LeaseLostError ||
		error instanceof RunSuspendedError ||
		error instanceof ReplayDivergenceError ||
		error instanceof DuplicateStepKeyError
	);
}

export function isSuspendOrLeaseError(error: unknown): boolean {
	return error instanceof LeaseLostError || error instanceof RunSuspendedError;
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function headSeqOf(stream: { readonly nextSeq: number } | undefined): number {
	return stream ? Math.max(0, stream.nextSeq - 1) : 0;
}

export function terminateLabel(value: boolean | string, fallback: string): string {
	return typeof value === "string" ? value : fallback;
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function mergeParkCheckpoint(prev: JsonValue | undefined, extra: Record<string, JsonValue>): JsonValue {
	if (isPlainObject(prev)) return { ...prev, ...extra };
	if (prev !== undefined) return { previous: prev, ...extra };
	return extra;
}

export function unwrapStep<T extends JsonValue>(
	outcome: Exclude<StepOutcome<T>, { readonly status: "uncertain" }>,
): { readonly value: T; readonly appendRanges?: readonly AppendRange[]; readonly headSeq?: number } {
	if (outcome.status === "cancelled") {
		throw RUN_CANCELLED;
	}
	if (outcome.status === "failed") {
		throw new Error(outcome.error.message);
	}
	return { value: outcome.value, appendRanges: outcome.appendRanges, headSeq: outcome.headSeq };
}

function normalizePathKey(rawPath: string, cwd?: string): string {
	const rawPosix = rawPath.replace(/\\/g, "/");
	const rawHasDrive = /^[a-zA-Z]:\//.test(rawPosix);
	const posix = !rawPosix.startsWith("/") && !rawHasDrive && cwd ? `${cwd.replace(/\\/g, "/")}/${rawPosix}` : rawPosix;
	const isAbs = posix.startsWith("/");
	const driveMatch = /^([a-zA-Z]:)\/(.*)$/.exec(posix);
	const drivePrefix = driveMatch ? driveMatch[1]!.toLowerCase() : undefined;
	const body = driveMatch ? driveMatch[2]! : posix;
	const stack: string[] = [];
	for (const part of body.split("/")) {
		if (!part || part === ".") continue;
		if (part === "..") {
			if (stack.length > 0 && stack.at(-1) !== "..") stack.pop();
			else if (!isAbs && !drivePrefix) stack.push("..");
		} else {
			stack.push(part);
		}
	}
	const joined = stack.join("/");
	if (drivePrefix) return `${drivePrefix}/${joined}`;
	return isAbs ? `/${joined}` : joined || ".";
}

export function planToolWaves(
	calls: readonly ToolCall[],
	registry: ReturnType<ExtensionRegistry["reader"]>,
	globalMode?: ToolExecutionMode,
	cwd?: string,
): readonly (readonly PinnedWaveEntry[])[] {
	const waves: PinnedWaveEntry[][] = [];
	const hasBeforeTool = registry.toolHooks.some((hook) => hook.beforeTool !== undefined);
	let currentWave: PinnedWaveEntry[] = [];
	let waveWrites = new Set<string>();
	let waveReads = new Set<string>();

	const flush = () => {
		if (currentWave.length > 0) {
			waves.push(currentWave);
			currentWave = [];
			waveWrites = new Set();
			waveReads = new Set();
		}
	};

	for (let index = 0; index < calls.length; index++) {
		const call = calls[index]!;
		const tool = registry.getTool(call.name);
		if (
			!tool ||
			globalMode === "sequential" ||
			tool.executionMode === "sequential" ||
			(hasBeforeTool && (tool.mutates !== undefined || tool.reads !== undefined))
		) {
			flush();
			waves.push([{ callIndex: index, ...(tool ? { toolName: tool.name } : {}) }]);
			continue;
		}
		const args = prepareAndValidateToolArgs(tool, call, call.arguments);
		let paths: { readonly writes: readonly string[]; readonly reads: readonly string[] } | undefined;
		try {
			if (args.ok) {
				paths = {
					writes: (tool.mutates?.(args.args) ?? []).map((path) => normalizePathKey(path, cwd)),
					reads: (tool.reads?.(args.args) ?? []).map((path) => normalizePathKey(path, cwd)),
				};
			}
		} catch {}
		if (!paths) {
			flush();
			waves.push([{ callIndex: index, toolName: tool.name }]);
			continue;
		}
		const hasConflict =
			paths.writes.some((path) => waveWrites.has(path) || waveReads.has(path)) ||
			paths.reads.some((path) => waveWrites.has(path));
		if (hasConflict) {
			flush();
		}
		currentWave.push({ callIndex: index, toolName: tool.name });
		for (const path of paths.writes) waveWrites.add(path);
		for (const path of paths.reads) waveReads.add(path);
	}
	flush();
	return waves;
}

export function applyOutputLimitsWithMeta(
	blocks: readonly (TextContent | ImageContent)[],
	limits: ToolRegistration["outputLimits"],
): { readonly blocks: readonly (TextContent | ImageContent)[]; readonly truncated: boolean } {
	if (limits === false) return { blocks, truncated: false };
	const maxBytes = limits?.maxBytes ?? 50 * 1024;
	const maxLines = limits?.maxLines ?? 2000;
	const retain = limits?.keep ?? (limits === undefined ? "tail" : "head");
	let truncated = false;
	const next = blocks.map((block): TextContent | ImageContent => {
		if (block.type !== "text") return block;
		const clean = sanitizeOutput(block.text);
		const bounded = boundOutput(clean, { maxBytes, maxLines, retain });
		if (bounded.droppedBytes === 0 && bounded.droppedLines === 0) {
			return clean === block.text ? block : { type: "text", text: clean };
		}
		truncated = true;
		const note = `\n[truncated ${bounded.droppedLines} lines / ${bounded.droppedBytes} bytes]`;
		return { type: "text", text: `${bounded.text}${note}` };
	});
	return { blocks: next, truncated };
}

export function toToolResultMessage(call: ToolCall, result: ToolResult, timestamp: number): ToolResultMessage {
	const content: (TextContent | ImageContent)[] = [...(result.output ?? [])];
	if (result.diagnostics?.length) {
		const diagText = result.diagnostics.map((d) => `[${d.severity}:${d.code}] ${d.message}`).join("\n");
		content.push({ type: "text", text: diagText });
	}
	return {
		role: "toolResult",
		toolCallId: call.id,
		toolName: call.name,
		content,
		isError: result.isError ?? false,
		...(result.details !== undefined ? { details: result.details } : {}),
		...(result.usage !== undefined ? { usage: result.usage } : {}),
		...(result.durationMs !== undefined ? { durationMs: result.durationMs } : {}),
		timestamp,
	};
}

export function validateStructuredOutput(
	schema: TSchema | undefined,
	result: ToolResult,
	required?: boolean,
): ToolResult {
	if (!schema || result.isError) return result;
	if (result.structured === undefined) {
		if (!required) return result;
		return {
			isError: true,
			output: [{ type: "text", text: "Tool did not return required structured output." }],
			diagnostics: [
				...(result.diagnostics ?? []),
				{ severity: "error", code: "missing_structured_output", message: "Structured output is required by schema." },
			],
		};
	}
	if (Value.Check(schema, result.structured)) return result;
	return {
		isError: true,
		output: [{ type: "text", text: "Tool returned invalid structured output." }],
		diagnostics: [
			...(result.diagnostics ?? []),
			{ severity: "error", code: "invalid_structured_output", message: "Structured output failed schema validation." },
		],
	};
}

export function prepareAndValidateToolArgs(
	tool: ToolRegistration,
	call: ToolCall,
	args: Record<string, unknown>,
): { readonly ok: true; readonly args: Record<string, unknown> } | { readonly ok: false; readonly result: ToolResult } {
	try {
		const prepared = tool.prepareArguments ? tool.prepareArguments(args) : args;
		const validated: Record<string, unknown> = validateToolArguments(
			toToolDeclaration({ name: tool.name, description: tool.description, parameters: tool.parameters }),
			{ ...call, arguments: prepared as unknown as ToolCall["arguments"] },
		);
		return { ok: true, args: validated };
	} catch (error) {
		const msg = errorMessage(error);
		return {
			ok: false,
			result: {
				isError: true,
				output: [{ type: "text", text: `Invalid tool arguments: ${msg}` }],
				diagnostics: [{ severity: "error", code: "invalid_arguments", message: msg }],
			},
		};
	}
}

export interface ExecuteToolWavesParams {
	readonly ctx: StepContext;
	readonly deps: AgentTurnDeps;
	readonly reader: RegistryReader;
	readonly streamId: StreamId;
	readonly stepIndex: number;
	readonly toolCalls: readonly ToolCall[];
	readonly toolExecution: ToolExecutionMode | undefined;
	readonly cwd: string | undefined;
	readonly executableToolNames: ReadonlySet<string>;
	readonly allowedCeiling: ReadonlySet<string> | undefined;
	readonly dynamicAddedTools: Set<string>;
	readonly executeSingleTool: (
		toolCtx: StepContext,
		call: ToolCall,
		tool: ToolRegistration,
		caller: ToolCaller,
		stepBaseKey: string,
		parentCallId: string | undefined,
	) => Promise<ToolResult>;
	readonly cancelActiveBackgroundCompaction: (stepKey: string) => Promise<void>;
}

export async function executeToolWavesAndControls(params: ExecuteToolWavesParams): Promise<{
	readonly allToolResults: readonly { readonly call: ToolCall; readonly result: ToolResult }[];
	readonly controlTerminate: string | undefined;
}> {
	const {
		ctx,
		deps,
		reader,
		streamId,
		stepIndex,
		toolCalls,
		toolExecution,
		cwd,
		executableToolNames,
		allowedCeiling,
		dynamicAddedTools,
		executeSingleTool,
		cancelActiveBackgroundCompaction,
	} = params;

	const waves = unwrapStep(
		await ctx.step<JsonValue>(
			asStepKey(`step:${stepIndex}:plan_waves`),
			"safe",
			async () => planToolWaves(toolCalls, reader, toolExecution, cwd) as unknown as JsonValue,
			{ kind: "custom" },
		),
	).value as unknown as readonly (readonly PinnedWaveEntry[])[];
	const allToolResults: { readonly call: ToolCall; readonly result: ToolResult }[] = [];
	const appliedControls: ToolControl[] = [];
	const committedCallIndices = new Set<number>();
	const resultsByCallIndex = new Map<number, ToolResult>();
	let predecessorUncertain = false;

	const commitMissingCancelledToolResults = async () => {
		const ts = deps.now();
		const drafts = toolCalls
			.map((call, index) => ({ call, index }))
			.filter(({ index }) => !committedCallIndices.has(index))
			.map(({ call, index }) => {
				const result: ToolResult = resultsByCallIndex.get(index) ?? {
					isError: true,
					output: [{ type: "text", text: "Tool cancelled." }],
					diagnostics: [{ severity: "warning", code: "tool_cancelled", message: "aborted" }],
				};
				return createToolResultEvent(toToolResultMessage(call, result, ts), {
					structured: result.structured,
					diagnostics: result.diagnostics,
				});
			});
		try {
			const res = await deps.engine.events.append(streamId, drafts, {
				idempotency: {
					runId: ctx.runId,
					stepKey: asStepKey(`step:${stepIndex}:cancel_tool_results`),
					effectIdx: 0,
				},
			});
			deps.onEventsAppended?.(streamId, res.firstSeq, res.lastSeq);
		} catch {}
	};

	try {
		for (let waveIndex = 0; waveIndex < waves.length; waveIndex++) {
			const wave = waves[waveIndex]!;
			const waveResults = await allWithContext(
				ctx,
				wave.map(({ callIndex, toolName }) => async (branch) => {
					const call = toolCalls[callIndex]!;
					if (predecessorUncertain) {
						return {
							callIndex,
							call,
							result: {
								isError: true,
								output: [
									{
										type: "text",
										text: "Cancelled because an earlier dependent tool execution had an uncertain outcome.",
									},
								],
								diagnostics: [
									{
										severity: "warning",
										code: "predecessor_uncertain",
										message: "Predecessor outcome was uncertain",
									},
								],
							} satisfies ToolResult,
						};
					}
					const tool = toolName ? reader.getTool(toolName) : undefined;
					if (
						!tool ||
						!executableToolNames.has(tool.name) ||
						!tool.callers.includes("model") ||
						(allowedCeiling && !allowedCeiling.has(tool.name))
					) {
						return {
							callIndex,
							call,
							result: {
								isError: true,
								output: [{ type: "text", text: `Tool "${call.name}" is not offered in this turn.` }],
								diagnostics: [{ severity: "error", code: "tool_unavailable", message: call.name }],
							} satisfies ToolResult,
						};
					}
					try {
						const res = await branch.scope(`tool:${stepIndex}:${callIndex}`, async (scopedCtx) =>
							executeSingleTool(scopedCtx, call, tool, "model", `s${stepIndex}:t${callIndex}`, undefined),
						);
						return { callIndex, call, result: res };
					} catch (error) {
						if (isEngineControlError(error)) throw error;
						const msg = errorMessage(error);
						return {
							callIndex,
							call,
							result: {
								isError: true,
								output: [{ type: "text", text: msg }],
								diagnostics: [{ severity: "error", code: "tool_failed", message: msg }],
							} satisfies ToolResult,
						};
					}
				}),
			);

			for (const item of waveResults) {
				allToolResults.push({ call: item.call, result: item.result });
				resultsByCallIndex.set(item.callIndex, item.result);
				if (item.result.diagnostics?.some((d) => d.code === "tool_uncertain")) {
					predecessorUncertain = true;
				}
				if (item.result.control) {
					appliedControls.push(item.result.control);
				}
			}

			if (ctx.signal.aborted) throw RUN_CANCELLED;

			const waveTimestamp = await ctx.now(asStepKey(`step:${stepIndex}:wave:${waveIndex}:now`));
			unwrapStep(
				await ctx.step<JsonValue>(
					asStepKey(`step:${stepIndex}:wave:${waveIndex}:commit`),
					"safe",
					async () => {
						const drafts = waveResults.map(({ call, result }) =>
							createToolResultEvent(toToolResultMessage(call, result, waveTimestamp), {
								structured: result.structured,
								diagnostics: result.diagnostics,
							}),
						);
						const toolUsages = waveResults
							.filter(({ result }) => result.usage !== undefined)
							.map(({ call, result }) => ({ toolName: call.name, usage: result.usage! }));
						let nextUsage: JsonValue | undefined;
						if (toolUsages.length > 0) {
							let acc = await readForegroundUsageTotals(deps.engine.events, streamId);
							for (const item of toolUsages) {
								acc = addUsageTotals(acc, item.usage, { toolName: item.toolName });
							}
							nextUsage = acc as unknown as JsonValue;
						}
						return {
							drafts: drafts as unknown as JsonValue,
							...(nextUsage !== undefined ? { usage: nextUsage } : {}),
						} as unknown as JsonValue;
					},
					{
						kind: "custom",
						commit: (val) => {
							const data = val as unknown as { readonly drafts: EventDraft[]; readonly usage?: JsonValue };
							const effects: CommitEffect[] = [{ kind: "append", streamId, events: data.drafts }];
							if (data.usage !== undefined) {
								effects.push({
									kind: "snapshot",
									streamId,
									snapshotKind: USAGE_SNAPSHOT_KIND,
									value: data.usage,
								});
							}
							return effects;
						},
					},
				),
			);
			for (const item of waveResults) {
				committedCallIndices.add(item.callIndex);
			}
		}
	} catch (error) {
		if (error === RUN_CANCELLED || (!isEngineControlError(error) && ctx.signal.aborted)) {
			await commitMissingCancelledToolResults();
		}
		throw error;
	}

	let controlTerminate: string | undefined;
	let hasHandoffConfigPatch = false;
	let clearUnlockedTools = false;
	let handoffResetText: string | undefined;
	const newlyAddedTools: string[] = [];
	const handoffPatches: Exclude<NonNullable<ToolControl["handoff"]>, string>[] = [];
	for (const ctrl of appliedControls) {
		if (ctrl.handoff !== undefined) {
			if (typeof ctrl.handoff === "string") {
				handoffResetText = ctrl.handoff;
				dynamicAddedTools.clear();
				newlyAddedTools.length = 0;
				clearUnlockedTools = true;
			} else {
				if (ctrl.handoff.activeTools) {
					dynamicAddedTools.clear();
					newlyAddedTools.length = 0;
					clearUnlockedTools = true;
				}
				if (ctrl.handoff.resetHandoff !== undefined) {
					handoffResetText = ctrl.handoff.resetHandoff;
					dynamicAddedTools.clear();
					newlyAddedTools.length = 0;
					clearUnlockedTools = true;
				}
				if (
					ctrl.handoff.model !== undefined ||
					ctrl.handoff.thinkingLevel !== undefined ||
					ctrl.handoff.activeTools !== undefined ||
					ctrl.handoff.systemPrompt !== undefined
				) {
					hasHandoffConfigPatch = true;
					handoffPatches.push(ctrl.handoff);
				}
			}
		}
		if (ctrl.addTools?.length) {
			for (const name of ctrl.addTools) {
				if (!allowedCeiling || allowedCeiling.has(name)) {
					dynamicAddedTools.add(name);
					newlyAddedTools.push(name);
				}
			}
		}
		if (ctrl.terminate) {
			controlTerminate = terminateLabel(ctrl.terminate, "tool_control");
		}
	}

	if (hasHandoffConfigPatch || handoffResetText !== undefined || newlyAddedTools.length > 0) {
		const canGuardSnapshot = deps.engine.capabilities.supportsConditionalSnapshots === true;
		if (handoffResetText !== undefined) {
			await cancelActiveBackgroundCompaction(`step:${stepIndex}:cancel_bg_compact:handoff`);
		}
		type HandoffCommit = {
			config?: JsonValue;
			expectedSnapshot?: StreamSnapshot | null;
			resetDraft?: EventDraft;
			resetSeq?: number;
			expectedCompactionVersion?: number | null;
		};
		const applyHandoff = async (key: string, writeConfig: boolean, resetText?: string): Promise<void> => {
			const maxHandoffAttempts = 5;
			for (let handoffAttempt = 0; ; handoffAttempt++) {
				try {
					unwrapStep(
						await ctx.step<JsonValue>(
							asStepKey(handoffAttempt === 0 ? key : `${key}:retry:${handoffAttempt}`),
							"safe",
							async () => {
								const prepared: HandoffCommit = {};
								if (writeConfig) {
									const snapshot = await deps.engine.events.getSnapshot(streamId, AGENT_SNAPSHOT_KIND);
									const rawSnap = isPlainObject(snapshot?.value) ? snapshot.value : {};
									const effective = mergeAgentConfig(deps.defaultConfig, rawSnap);
									const nextSnap: Record<string, unknown> = { ...rawSnap };
									for (const patch of handoffPatches) {
										const nextActive =
											patch.activeTools && allowedCeiling
												? patch.activeTools.filter((name) => allowedCeiling.has(name))
												: patch.activeTools;
										if (patch.model) nextSnap.model = patch.model;
										if (patch.thinkingLevel) nextSnap.thinkingLevel = patch.thinkingLevel;
										if (nextActive) {
											nextSnap.activeTools = nextActive;
											nextSnap.modelTools = null;
										}
										if (patch.systemPrompt !== undefined) nextSnap.systemPrompt = patch.systemPrompt;
									}
									const nextUnlocked = [
										...new Set([...(clearUnlockedTools ? [] : (effective.unlockedTools ?? [])), ...newlyAddedTools]),
									];
									if (nextUnlocked.length > 0) {
										nextSnap.unlockedTools = nextUnlocked;
									} else if (clearUnlockedTools || effective.unlockedTools !== undefined) {
										nextSnap.unlockedTools = null;
									}
									prepared.config = nextSnap as JsonValue;
									if (canGuardSnapshot) prepared.expectedSnapshot = snapshot ?? null;
								}
								if (resetText !== undefined) {
									const stream = await deps.engine.events.getStream(streamId);
									const nextSeq = stream?.nextSeq ?? 1;
									const lockRecord = await deps.engine.events.getRecord<JsonValue>(
										COMPACTION_STATE_NAMESPACE,
										streamId,
									);
									prepared.resetSeq = nextSeq;
									prepared.expectedCompactionVersion = lockRecord?.version ?? null;
									prepared.resetDraft = createResetEvent(nextSeq, "handoff", resetText, deps.now());
								}
								return prepared as unknown as JsonValue;
							},
							{
								kind: "custom",
								commit: (val) => {
									const data = val as unknown as HandoffCommit;
									const effects: CommitEffect[] = [];
									if (data.resetDraft && data.resetSeq !== undefined) {
										effects.push({
											kind: "record.cas",
											namespace: COMPACTION_STATE_NAMESPACE,
											key: streamId,
											expectedVersion: data.expectedCompactionVersion ?? null,
											value: { resetSeq: data.resetSeq },
										});
										effects.push({
											kind: "append",
											streamId,
											events: [data.resetDraft],
											expectedHeadSeq: Math.max(0, data.resetSeq - 1),
										});
									}
									if (data.config !== undefined) {
										effects.push({
											kind: "snapshot",
											streamId,
											snapshotKind: AGENT_SNAPSHOT_KIND,
											value: data.config,
											...(data.expectedSnapshot !== undefined ? { expectedSnapshot: data.expectedSnapshot } : {}),
										});
									}
									return effects;
								},
							},
						),
					);
					return;
				} catch (error) {
					const isContention = error instanceof PreconditionFailedError || error instanceof ExpectedHeadMismatchError;
					if (!isContention || handoffAttempt + 1 >= maxHandoffAttempts) {
						throw error;
					}
				}
			}
		};
		const handoffKey = `step:${stepIndex}:handoff`;
		if (handoffResetText !== undefined && canGuardSnapshot && !deps.engine.capabilities.atomicEffects) {
			await applyHandoff(`${handoffKey}:reset`, false, handoffResetText);
			await applyHandoff(handoffKey, true);
		} else {
			await applyHandoff(handoffKey, true, handoffResetText);
		}
	}

	return { allToolResults, controlTerminate };
}
