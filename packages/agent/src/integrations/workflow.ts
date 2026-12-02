import { copyJson, type JsonValue } from "@evu/core/json";
import {
	type EvuEngine,
	asRequestId,
	asRunId,
	asStreamId,
	type CancelReason,
	type EngineMiddleware,
	type PostgresPool,
	type RunHandler,
	type RunId,
	type RunSummary,
	type SerializedError,
	type SignalDeliverResult,
	type StepContext,
	type StreamId,
} from "@evu/engine";
import type { TelemetryContext } from "@evu/telemetry";
import type { Static, TSchema } from "typebox";
import Value from "typebox/value";
import { ownHandlers } from "../extensions/owned-handlers.ts";
import { resolveStorageEngine } from "../resolve-engine.ts";
import type { StorageTarget } from "../types.ts";

export interface WorkflowValidationIssue {
	readonly path: string;
	readonly message: string;
}

export class WorkflowValidationError extends Error {
	readonly code = "workflow_validation_error" as const;
	readonly workflow: string;
	readonly stage: "input" | "output";
	readonly phase: "start" | "replay" | "complete";
	readonly issues: readonly WorkflowValidationIssue[];

	constructor(
		workflow: string,
		stage: "input" | "output",
		phase: "start" | "replay" | "complete",
		issues: readonly WorkflowValidationIssue[],
	) {
		const summary = issues.map((issue) => (issue.path ? `${issue.path}: ${issue.message}` : issue.message)).join("; ");
		super(`Workflow "${workflow}" ${stage} validation failed (${phase}): ${summary}`);
		this.name = "WorkflowValidationError";
		this.workflow = workflow;
		this.stage = stage;
		this.phase = phase;
		this.issues = issues;
	}
}

export type WorkflowOutcome<R = JsonValue> =
	| { readonly status: "completed"; readonly value: R }
	| { readonly status: "failed"; readonly error: SerializedError }
	| { readonly status: "cancelled"; readonly reason: CancelReason };

export interface WorkflowDefinition<
	Name extends string = string,
	InputSchema extends TSchema = TSchema,
	OutputSchema extends TSchema = TSchema,
> {
	readonly name: Name;
	readonly version: number;
	readonly inputSchema: InputSchema;
	readonly outputSchema: OutputSchema;
	readonly replayCompatibleWith?: readonly number[];
	readonly supportsAbortHook?: boolean;
	migrate?(fromVersion: number, input: JsonValue): Static<InputSchema>;
	run(ctx: StepContext, input: Static<InputSchema>): Promise<Static<OutputSchema>>;
}

export interface AnyWorkflowHandler {
	readonly name: string;
	readonly version: number;
	readonly inputSchema?: TSchema;
	readonly outputSchema?: TSchema;
	readonly replayCompatibleWith?: readonly number[];
	readonly supportsAbortHook?: boolean;
	migrate?(fromVersion: number, input: JsonValue): unknown;
	run(ctx: StepContext, input: never): Promise<unknown>;
}

export interface WorkflowSchemaSpecWithRun<
	Name extends string,
	InputSchema extends TSchema,
	OutputSchema extends TSchema,
> {
	readonly name: Name;
	readonly version?: number;
	readonly input: InputSchema;
	readonly output: OutputSchema;
	readonly replayCompatibleWith?: readonly number[];
	readonly supportsAbortHook?: boolean;
	migrate?(fromVersion: number, input: JsonValue): Static<InputSchema>;
	run(ctx: StepContext, input: Static<InputSchema>): Promise<Static<OutputSchema>>;
}

export interface WorkflowSchemaSpecWithHandler<
	Name extends string,
	InputSchema extends TSchema,
	OutputSchema extends TSchema,
> {
	readonly name: Name;
	readonly version?: number;
	readonly input: InputSchema;
	readonly output: OutputSchema;
	readonly replayCompatibleWith?: readonly number[];
	readonly supportsAbortHook?: boolean;
	migrate?(fromVersion: number, input: JsonValue): Static<InputSchema>;
	readonly handler: {
		readonly version: number;
		readonly replayCompatibleWith?: readonly number[];
		readonly supportsAbortHook?: boolean;
		migrate?(fromVersion: number, input: JsonValue): Static<InputSchema>;
		run(ctx: StepContext, input: Static<InputSchema>): Promise<Static<OutputSchema>>;
	};
}

export type WorkflowSchemaSpec<Name extends string, InputSchema extends TSchema, OutputSchema extends TSchema> =
	| WorkflowSchemaSpecWithRun<Name, InputSchema, OutputSchema>
	| WorkflowSchemaSpecWithHandler<Name, InputSchema, OutputSchema>;

export interface WorkflowStartOptions {
	readonly streamId?: string;
	readonly runId?: string;
	readonly requestId?: string;
	readonly pinned?: JsonValue;
}

export interface WorkflowHandle<R = JsonValue> {
	readonly runId: RunId;
	readonly streamId: StreamId;
	readonly deduplicated: boolean;
	join(signal?: AbortSignal): Promise<WorkflowOutcome<R>>;
	cancel(reason?: CancelReason): Promise<void>;
}

export type WorkflowEntryShape = {
	readonly input: unknown;
	readonly output: unknown;
};

export type WorkflowMap = Record<string, WorkflowEntryShape>;

type HandlerInput<H> =
	H extends WorkflowDefinition<string, infer InputSchema, TSchema>
		? Static<InputSchema>
		: H extends { run(ctx: StepContext, input: infer I): Promise<unknown> }
			? [I] extends [never]
				? JsonValue
				: unknown extends I
					? JsonValue
					: I
			: JsonValue;

type HandlerOutput<H> =
	H extends WorkflowDefinition<string, TSchema, infer OutputSchema>
		? Static<OutputSchema>
		: H extends { run(ctx: StepContext, input: never): Promise<infer R> }
			? R
			: JsonValue;

type WorkflowEntryUnion<W, H> =
	| (W extends readonly (infer E extends AnyWorkflowHandler)[] ? E : never)
	| (H extends readonly (infer E extends AnyWorkflowHandler)[] ? E : never);

export type WorkflowMapFrom<
	W extends readonly AnyWorkflowHandler[] = readonly [],
	H extends readonly AnyWorkflowHandler[] = readonly [],
> = [WorkflowEntryUnion<W, H>] extends [never]
	? Record<string, { readonly input: JsonValue; readonly output: JsonValue }>
	: {
			[Entry in WorkflowEntryUnion<W, H> as Entry["name"]]: {
				readonly input: HandlerInput<Entry>;
				readonly output: HandlerOutput<Entry>;
			};
		};

type MergeWorkflowMap<W extends WorkflowMap, Name extends string, Input, Output> = string extends keyof W
	? Record<Name, { readonly input: Input; readonly output: Output }>
	: Omit<W, Name> & Record<Name, { readonly input: Input; readonly output: Output }>;

export interface WorkflowAppOptions<
	W extends readonly AnyWorkflowHandler[] = readonly AnyWorkflowHandler[],
	H extends readonly AnyWorkflowHandler[] = readonly AnyWorkflowHandler[],
> {
	readonly engine?: EvuEngine;
	readonly storage?: StorageTarget;
	readonly pool?: PostgresPool;
	readonly durable?: boolean;
	readonly multiNode?: boolean;
	readonly ownerId?: string;
	readonly leaseMs?: number;
	readonly leaseRenewMs?: number;
	readonly pollIntervalMs?: number;
	readonly workflows?: W;
	readonly handlers?: H;
	readonly middleware?: readonly EngineMiddleware[];
	readonly telemetry?: TelemetryContext;
	readonly now?: () => number;
}

export interface WorkflowApp<
	W extends WorkflowMap = Record<string, { readonly input: JsonValue; readonly output: JsonValue }>,
> {
	readonly engine: EvuEngine;
	readonly durable: boolean;
	registerWorkflow<const Name extends string, InputSchema extends TSchema, OutputSchema extends TSchema>(
		workflow: WorkflowDefinition<Name, InputSchema, OutputSchema>,
	): WorkflowApp<MergeWorkflowMap<W, Name, Static<InputSchema>, Static<OutputSchema>>>;
	registerHandler<I extends JsonValue = JsonValue, R extends JsonValue = JsonValue, Name extends string = string>(
		handler: RunHandler<I, R, Name>,
	): void;
	start<K extends keyof W & string>(
		handler: K,
		input: W[K]["input"],
		options?: WorkflowStartOptions,
	): Promise<WorkflowHandle<W[K]["output"]>>;
	signal(runId: RunId, name: string, payload: JsonValue, requestId?: string): Promise<SignalDeliverResult>;
	inspect(): Promise<readonly RunSummary[]>;
	resume(): Promise<void>;
	wake(): Promise<{ readonly active: number; readonly nextWakeAt?: number }>;
	close(): Promise<void>;
}

function validateWorkflowValue<T extends TSchema>(
	workflow: string,
	schema: T,
	value: unknown,
	stage: "input" | "output",
	phase: "start" | "replay" | "complete",
): JsonValue {
	let normalized: JsonValue;
	try {
		normalized = copyJson(value, { omitUndefinedProperties: true });
	} catch (error) {
		throw new WorkflowValidationError(workflow, stage, phase, [{ path: "", message: (error as Error).message }]);
	}
	if (!Value.Check(schema, normalized)) {
		const issues: WorkflowValidationIssue[] = [...Value.Errors(schema, normalized)].map((err) => ({
			path: err.instancePath,
			message: err.message,
		}));
		throw new WorkflowValidationError(workflow, stage, phase, issues);
	}
	return normalized;
}

const WORKFLOW_SCHEMA_TAG = Symbol("evu.workflow.schema");

interface TaggedWorkflowDefinition {
	readonly [WORKFLOW_SCHEMA_TAG]: true;
	readonly inputSchema: TSchema;
	readonly outputSchema: TSchema;
}

function hasWorkflowSchemas(handler: AnyWorkflowHandler): handler is AnyWorkflowHandler & TaggedWorkflowDefinition {
	return WORKFLOW_SCHEMA_TAG in handler;
}

export function defineWorkflow<const Name extends string, InputSchema extends TSchema, OutputSchema extends TSchema>(
	spec: WorkflowSchemaSpec<Name, InputSchema, OutputSchema>,
): WorkflowDefinition<Name, InputSchema, OutputSchema> {
	if (spec.name.trim().length === 0) {
		throw new RangeError("Workflow name must be a non-empty string");
	}
	const baseHandler = "handler" in spec ? spec.handler : undefined;
	const version = spec.version ?? baseHandler?.version ?? 1;
	if (!Number.isSafeInteger(version) || version < 1) {
		throw new RangeError("Workflow version must be a positive integer");
	}
	const replayCompatibleWith = spec.replayCompatibleWith ?? baseHandler?.replayCompatibleWith;
	const supportsAbortHook = spec.supportsAbortHook ?? baseHandler?.supportsAbortHook;
	const migrate = spec.migrate ?? baseHandler?.migrate?.bind(baseHandler);
	const execute = "handler" in spec ? spec.handler.run.bind(spec.handler) : spec.run.bind(spec);

	const definition: WorkflowDefinition<Name, InputSchema, OutputSchema> & TaggedWorkflowDefinition = {
		[WORKFLOW_SCHEMA_TAG]: true,
		name: spec.name,
		version,
		inputSchema: spec.input,
		outputSchema: spec.output,
		...(replayCompatibleWith !== undefined ? { replayCompatibleWith } : {}),
		...(supportsAbortHook !== undefined ? { supportsAbortHook } : {}),
		...(migrate !== undefined ? { migrate } : {}),
		async run(ctx: StepContext, rawInput: Static<InputSchema>): Promise<Static<OutputSchema>> {
			const validatedInput = validateWorkflowValue(
				spec.name,
				spec.input,
				rawInput,
				"input",
				"replay",
			) as Static<InputSchema>;
			const rawOutput = await execute(ctx, validatedInput);
			return validateWorkflowValue(spec.name, spec.output, rawOutput, "output", "complete") as Static<OutputSchema>;
		},
	};
	return definition;
}

export function createWorkflowApp<
	const W extends readonly AnyWorkflowHandler[],
	const H extends readonly AnyWorkflowHandler[],
>(
	options: WorkflowAppOptions<W, H> & { readonly workflows: W; readonly handlers: H },
): Promise<WorkflowApp<WorkflowMapFrom<W, H>>>;
export function createWorkflowApp<const W extends readonly AnyWorkflowHandler[]>(
	options: WorkflowAppOptions<W, readonly []> & { readonly workflows: W },
): Promise<WorkflowApp<WorkflowMapFrom<W, readonly []>>>;
export function createWorkflowApp<const H extends readonly AnyWorkflowHandler[]>(
	options: WorkflowAppOptions<readonly [], H> & { readonly handlers: H },
): Promise<WorkflowApp<WorkflowMapFrom<readonly [], H>>>;
export function createWorkflowApp(options?: WorkflowAppOptions<readonly [], readonly []>): Promise<WorkflowApp>;
export async function createWorkflowApp(options: WorkflowAppOptions = {}): Promise<WorkflowApp> {
	const resolved = await resolveStorageEngine({
		engine: options.engine,
		storage: options.storage,
		pool: options.pool,
		durable: options.durable,
		defaultDurable: true,
		defaultIndexedDbName: "ark-workflow",
		multiNode: options.multiNode,
		ownerId: options.ownerId,
		leaseMs: options.leaseMs,
		leaseRenewMs: options.leaseRenewMs,
		pollIntervalMs: options.pollIntervalMs,
		middleware: options.middleware,
		telemetry: options.telemetry,
		now: options.now,
	});
	const { engine, durable, externalEngine } = resolved;
	const handlers = ownHandlers(engine.execution);
	const schemasByName = new Map<string, { readonly inputSchema: TSchema; readonly outputSchema: TSchema }>();
	let closed = false;
	let closePromise: Promise<void> | undefined;

	const registerEntry = (entry: AnyWorkflowHandler) => {
		handlers.register(entry as unknown as RunHandler<JsonValue, JsonValue>);
		if (hasWorkflowSchemas(entry)) {
			schemasByName.set(entry.name, { inputSchema: entry.inputSchema, outputSchema: entry.outputSchema });
		} else {
			schemasByName.delete(entry.name);
		}
	};

	try {
		for (const workflow of options.workflows ?? []) {
			registerEntry(workflow);
		}
		for (const handler of options.handlers ?? []) {
			registerEntry(handler);
		}
		if (durable) {
			await engine.execution.resume();
		}
	} catch (error) {
		if (externalEngine) {
			handlers.release();
		}
		await resolved.close();
		throw error;
	}

	const assertOpen = () => {
		if (closed) throw new Error("WorkflowApp is closed");
	};

	const notifyRegistryChanged = () => {
		void Promise.resolve(engine.execution.notifyRegistryChanged?.()).catch(() => {});
	};

	const app: WorkflowApp = {
		engine,
		durable,
		registerWorkflow<const Name extends string, InputSchema extends TSchema, OutputSchema extends TSchema>(
			workflow: WorkflowDefinition<Name, InputSchema, OutputSchema>,
		) {
			assertOpen();
			registerEntry(workflow);
			notifyRegistryChanged();
			return app as unknown as WorkflowApp<
				Record<Name, { readonly input: Static<InputSchema>; readonly output: Static<OutputSchema> }>
			>;
		},
		registerHandler<I extends JsonValue = JsonValue, R extends JsonValue = JsonValue, Name extends string = string>(
			handler: RunHandler<I, R, Name>,
		) {
			assertOpen();
			registerEntry(handler as unknown as AnyWorkflowHandler);
			notifyRegistryChanged();
		},
		async start(handler: string, input: JsonValue, startOpts: WorkflowStartOptions = {}): Promise<WorkflowHandle> {
			assertOpen();
			const schemaEntry = schemasByName.get(handler);
			const validatedInput: JsonValue =
				schemaEntry !== undefined
					? validateWorkflowValue(handler, schemaEntry.inputSchema, input, "input", "start")
					: input;
			const streamId = asStreamId(
				startOpts.streamId ??
					(startOpts.requestId ? `wf:${startOpts.requestId}` : `wf:${globalThis.crypto.randomUUID()}`),
			);
			let stream = await engine.events.getStream(streamId);
			if (!stream) {
				try {
					stream = await engine.events.createStream(streamId);
				} catch (error) {
					stream = await engine.events.getStream(streamId);
					if (!stream) throw error;
				}
			}
			const startSeq = Math.max(0, stream.nextSeq - 1);
			const runId = asRunId(startOpts.runId ?? `run:${globalThis.crypto.randomUUID()}`);
			const requestId = asRequestId(startOpts.requestId ?? `req:${runId}`);
			const started = await engine.execution.startRun({
				streamId,
				runId,
				requestId,
				handler,
				input: validatedInput,
				pinned: startOpts.pinned ?? {},
				startSeq,
			});
			return {
				runId: started.runId,
				streamId,
				deduplicated: started.deduplicated,
				join: async (signal?: AbortSignal) => {
					const outcome = await engine.execution.waitForRun(started.runId, signal);
					if (outcome.status === "completed" && schemaEntry !== undefined) {
						const validated = validateWorkflowValue(
							handler,
							schemaEntry.outputSchema,
							outcome.value,
							"output",
							"replay",
						);
						return { status: "completed" as const, value: validated };
					}
					return outcome;
				},
				cancel: (reason?: CancelReason) => engine.execution.cancel(started.runId, reason),
			};
		},
		signal(runId, name, payload, requestId) {
			assertOpen();
			return engine.execution.signal(
				runId,
				name,
				asRequestId(requestId ?? `sig:${globalThis.crypto.randomUUID()}`),
				payload,
			);
		},
		inspect: () => engine.execution.inspect(),
		resume: () => {
			assertOpen();
			return engine.execution.resume();
		},
		wake: () => {
			assertOpen();
			return engine.execution.wake();
		},
		close() {
			if (closePromise) return closePromise;
			closed = true;
			if (externalEngine) {
				handlers.release();
			}
			schemasByName.clear();
			closePromise = resolved.close();
			return closePromise;
		},
	};

	return app;
}
