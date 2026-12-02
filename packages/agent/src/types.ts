import type {
	Api,
	AssistantMessage,
	ConstrainedSamplingConfig,
	ImageContent,
	Message,
	Model,
	Models,
	ModelThinkingLevel,
	SimpleStreamOptions,
	Static,
	TextContent,
	Tool,
	ToolCall,
	TSchema,
	Usage,
	UserMessage,
} from "@evu/ai";
import type { ClientIdentity } from "@evu/ai/utils/identity";
import type { Context } from "@evu/core/context";
import type { JsonValue } from "@evu/core/json";
import type { BoundedOutput, OutputSkip } from "@evu/core/output";
import type {
	AdmitResult,
	AnyRunHandler,
	EvuEngine,
	CancelReason,
	ChildHandle,
	ChildJoinPolicy,
	EngineMiddleware,
	EventDraft,
	EventStore,
	GateDecision,
	InboxId,
	InboxRecord,
	JournalBackend,
	JsonObject,
	PostgresClient,
	PostgresExecutor,
	PostgresPool,
	PostgresQueryResult,
	ReconcileResult,
	RecordEntry,
	RequestId,
	RunId,
	RunOutcome,
	RunSummary,
	SetTimer,
	SignalDeliverResult,
	StartedRecord,
	StepContext,
	StepOutcome,
	StreamEvent,
	StreamEventRecord,
	StreamId,
	StreamSink,
	ToolPark,
	TransactionalAdmit,
} from "@evu/engine";
import type { ExecutionEnv, ShellOutputWindow } from "@evu/env";
import type { TelemetryContext } from "@evu/telemetry";
import type { ExtensionRegistry } from "./extensions/registry.ts";
import type { ConversationTranscript } from "./history/views.ts";

export type PostgresQueryResultLike<Row = Record<string, unknown>> = PostgresQueryResult<Row>;
export type PostgresExecutorLike = PostgresExecutor;
export type PostgresClientLike = PostgresClient;
export type PostgresPoolLike = PostgresPool;

export interface ImageLimitsLike {
	readonly maxWidth: number;
	readonly maxHeight: number;
	readonly maxBytes: number;
}

export interface PreparedImageLike {
	readonly data: string;
	readonly mimeType: string;
	readonly resized?: {
		readonly from: { readonly width: number; readonly height: number };
		readonly to: { readonly width: number; readonly height: number };
	};
	readonly convertedFrom?: string;
}

export interface ImageProcessorLike {
	prepare(bytes: Uint8Array, mimeType: string, limits: ImageLimitsLike): Promise<PreparedImageLike | undefined>;
}

export interface ModelRef {
	readonly provider: string;
	readonly modelId: string;
}

export type QueueMode = "one-at-a-time" | "all";
export type SteeringMode = QueueMode;
export type FollowUpMode = QueueMode;

export interface CompactionSettings {
	readonly enabled?: boolean;
	readonly reserveTokens?: number;
	readonly keepRecentTokens?: number;
	readonly backgroundTokens?: number;
	readonly backgroundThresholdRatio?: number;
	readonly blockingThresholdRatio?: number;
	readonly modelOverrides?: Readonly<Record<string, Omit<CompactionSettings, "modelOverrides">>>;
}

export interface CompactionPolicy {
	readonly enabled: boolean;
	readonly reserveTokens: number;
	readonly keepRecentTokens: number;
	readonly backgroundTokens?: number;
	readonly backgroundThresholdRatio: number;
	readonly blockingThresholdRatio: number;
}

export type CompactionReason = "manual" | "threshold" | "overflow";

export interface CompactionResult {
	readonly compacted: boolean;
	readonly summary?: string;
	readonly firstKeptSeq?: number;
	readonly entrySeq?: number;
	readonly declined?: boolean;
}

/** Array selectors set extension order. A delta selector adjusts the registry defaults. */
export type ExtensionSelector =
	| readonly string[]
	| { readonly add?: readonly string[]; readonly remove?: readonly string[] }
	| null;

export interface AgentConfig {
	readonly model?: ModelRef;
	readonly thinkingLevel?: ModelThinkingLevel;
	readonly activeTools?: readonly string[];
	readonly modelTools?: readonly string[];
	readonly unlockedTools?: readonly string[];
	readonly deferredTools?: readonly string[];
	readonly extensions?: ExtensionSelector;
	readonly defaultToolReplay?: ToolReplayPolicy;
	readonly cwd?: string;
	readonly steeringMode?: SteeringMode;
	readonly followUpMode?: FollowUpMode;
	readonly maxStepsPerTurn?: number | null;
	readonly maxDeferredPolls?: number | null;
	readonly maxRetries?: number;
	readonly retryBaseMs?: number;
	readonly retryEnabled?: boolean;
	readonly maxAgentDelayMs?: number;
	readonly toolExecution?: ToolExecutionMode;
	readonly livePartialThrottleMs?: number;
	readonly compaction?: CompactionSettings;
	readonly streamOptions?: Omit<SimpleStreamOptions, "signal" | "sessionId">;
	readonly systemPrompt?: string;
	readonly metadata?: JsonObject;
}

export type AgentConfigPatch = {
	readonly [K in keyof AgentConfig]?: AgentConfig[K] | null;
};

export type EvuReportType =
	| "section_error"
	| "hook_error"
	| "tool_cancel_error"
	| "stream_error"
	| "wake_listener_error"
	| (string & {});

export interface EvuReport {
	readonly type: EvuReportType;
	readonly error: unknown;
	readonly detail?: string;
}

export interface UsageBreakdownEntry {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
	readonly cacheWrite1h?: number;
	readonly reasoning?: number;
	readonly imageOutput?: number;
	readonly totalTokens: number;
	readonly cost: {
		readonly input: number;
		readonly output: number;
		readonly cacheRead: number;
		readonly cacheWrite: number;
		readonly total: number;
	};
	readonly requests: number;
}

export interface UsageTotals extends UsageBreakdownEntry {
	readonly byModel?: Readonly<Record<string, UsageBreakdownEntry>>;
	readonly byTool?: Readonly<Record<string, UsageBreakdownEntry>>;
}

export interface AllUsageTotals {
	readonly total: UsageTotals;
	readonly byConversation: Readonly<Record<string, UsageTotals>>;
}

export interface LiveToolProgress {
	readonly callId: string;
	readonly name: string;
	readonly arguments?: Record<string, unknown>;
	readonly status: "running" | "parked" | "completed" | "failed" | "cancelled" | "denied" | "uncertain";
	readonly output: string;
	readonly droppedBytes: number;
	readonly droppedLines: number;
	readonly details?: JsonValue;
	readonly diagnostics?: readonly ToolDiagnostic[];
	readonly parentCallId?: string;
}

export interface LiveCompactionProgress {
	readonly active: boolean;
	readonly reason: CompactionReason;
	readonly error?: string;
}

export interface LiveProgress {
	readonly active: boolean;
	readonly message?: AssistantMessage;
	readonly step?: number;
	readonly attempt?: number;
	readonly retry?: { readonly attempt: number; readonly delayMs: number; readonly error?: string };
	readonly deferred?: { readonly pollAttempt: number; readonly pollAfterMs: number };
	readonly runFailure?: string;
	readonly compaction?: LiveCompactionProgress;
	readonly tools?: readonly LiveToolProgress[];
}

export type ToolCaller = "model" | "codemode" | "tool";
export type ToolReplayPolicy = "safe" | "once" | "unsafe";
export type ToolExecutionMode = "parallel" | "sequential";

export interface ToolDiagnostic {
	readonly severity: "info" | "warning" | "error";
	readonly code: string;
	readonly message: string;
}

export interface ToolControl {
	readonly addTools?: readonly string[];
	readonly handoff?:
		| string
		| {
				readonly model?: ModelRef;
				readonly thinkingLevel?: ModelThinkingLevel;
				readonly activeTools?: readonly string[];
				readonly systemPrompt?: string;
				readonly resetHandoff?: string;
		  };
	readonly terminate?: boolean | string;
}

export interface ToolOutputLimits {
	readonly maxLines?: number;
	readonly maxBytes?: number;
	readonly keep?: "head" | "tail";
}

export interface ToolResult<D extends JsonValue = JsonValue> {
	/** Content supplied to the model when the tool result is added to the transcript. */
	readonly output?: readonly (TextContent | ImageContent)[];
	/** Program value for the host or Code Mode. */
	readonly structured?: JsonValue;
	/** Application metadata for the host. */
	readonly details?: D;
	readonly isError?: boolean;
	readonly usage?: Usage;
	readonly durationMs?: number;
	readonly diagnostics?: readonly ToolDiagnostic[];
	readonly control?: ToolControl;
	readonly park?: ToolPark;
}

export interface ToolCallContext {
	readonly callId: string;
	readonly name: string;
	readonly arguments: Record<string, unknown>;
	readonly caller: ToolCaller;
	readonly parentCallId?: string;
	readonly invocationKey?: string;
	readonly checkpoint?: JsonValue;
	readonly resumeCount: number;
}

export interface ConversationHandle {
	readonly streamId: StreamId;
	getConfig(): Promise<AgentConfig>;
	view(options?: ConversationViewOptions): Promise<ConversationView>;
	submit(content: UserMessage["content"], options?: EvuSubmissionOptions): Promise<SubmissionHandle>;
	abort(reason?: CancelReason, options?: { readonly background?: boolean }): Promise<void>;
	waitForIdle(signal?: AbortSignal): Promise<void>;
}

export interface ToolApi {
	readonly streamId: StreamId;
	readonly runId: RunId;
	readonly models: Models;
	readonly env?: ExecutionEnv;
	readonly telemetry?: TelemetryContext;
	readonly activeTools?: readonly string[];
	readonly registry: RegistryReader;
	readonly events: EventStore;
	readonly stepCtx: StepContext;
	readonly now?: () => number;
	readonly outputWindow?: ShellOutputWindow;
	getAgentConfig(): Promise<AgentConfig>;
	conversation(streamId: StreamId): ConversationHandle;
	emitOutput(stream: "stdout" | "stderr", text: string, skipped?: OutputSkip): void;
	emitDetails(details: JsonValue): void;
	retainedOutput(): BoundedOutput;
	diagnostic(diag: ToolDiagnostic): void;
	executeTool(
		name: string,
		args: Record<string, unknown>,
		options?: {
			readonly caller?: ToolCaller;
			readonly signal?: AbortSignal;
			readonly invocationKey?: string;
			readonly stepCtx?: StepContext;
			readonly durable?: boolean;
			readonly wait?: boolean;
			readonly allowParking?: boolean;
			readonly deadlineAt?: number;
		},
	): Promise<ToolResult>;
	spawnChild<I extends JsonValue, R extends JsonValue = JsonValue>(
		handler: string,
		input: I,
		options?: {
			readonly streamId?: StreamId;
			readonly pinned?: JsonValue;
			readonly startSeq?: number;
			readonly isBackground?: boolean;
			readonly abandonOnRestart?: boolean;
			readonly restartLimit?: number;
		},
	): Promise<ChildHandle<R>>;
	waitChildren(
		runIds: readonly RunId[],
		policy?: ChildJoinPolicy,
	): Promise<
		| { readonly status: "settled"; readonly ended: readonly { readonly runId: RunId; readonly outcome: RunOutcome }[] }
		| { readonly status: "cancelled"; readonly reason: CancelReason }
	>;
	readSnapshot<T extends JsonValue = JsonValue>(
		kind: string,
		upToSeq?: number,
	): Promise<{ readonly seq: number; readonly value: T } | undefined>;
	putSnapshot<T extends JsonValue = JsonValue>(kind: string, value: T, seq?: number): Promise<void>;
	getRecord<T extends JsonValue = JsonValue>(namespace: string, key: string): Promise<RecordEntry<T> | undefined>;
	compareAndSetRecord<T extends JsonValue = JsonValue>(
		namespace: string,
		key: string,
		expectedVersion: number | null,
		value: T | null,
	): Promise<
		{ readonly ok: true; readonly version: number } | { readonly ok: false; readonly currentVersion: number | null }
	>;
}

export interface ToolDefinition<P extends TSchema = TSchema, D extends JsonValue = JsonValue> {
	readonly name: string;
	readonly description: string;
	readonly parameters: P;
	readonly structuredOutputSchema?: TSchema;
	readonly structuredOutputRequired?: boolean;
	readonly callers?: readonly ToolCaller[];
	readonly deferred?: boolean;
	readonly replay?: ToolReplayPolicy;
	readonly executionMode?: ToolExecutionMode;
	readonly managesOwnSteps?: boolean;
	readonly outputLimits?: ToolOutputLimits | false;
	readonly constrainedSampling?: false | ConstrainedSamplingConfig;
	prepareArguments?(args: Record<string, unknown>): Record<string, unknown>;
	mutates?(args: Static<P>): readonly string[] | undefined;
	reads?(args: Static<P>): readonly string[] | undefined;
	reconcile?(started: StartedRecord, args: Static<P>, signal: AbortSignal): Promise<ReconcileResult<JsonValue>>;
	cancel?(call: ToolCallContext, api: ToolApi, signal: AbortSignal): Promise<void>;
	execute(args: Static<P>, api: ToolApi, call: ToolCallContext, signal: AbortSignal): Promise<ToolResult<D>>;
}

export interface ToolRegistration {
	readonly name: string;
	readonly description: string;
	readonly parameters: TSchema;
	readonly structuredOutputSchema?: TSchema;
	readonly structuredOutputRequired?: boolean;
	readonly callers: readonly ToolCaller[];
	readonly deferred: boolean;
	readonly replay: ToolReplayPolicy;
	readonly replayExplicit?: boolean;
	readonly executionMode: ToolExecutionMode;
	readonly managesOwnSteps: boolean;
	readonly outputLimits?: ToolOutputLimits | false;
	readonly constrainedSampling?: false | ConstrainedSamplingConfig;
	readonly namespace?: ToolNamespace;
	readonly extensionName?: string;
	prepareArguments?(args: Record<string, unknown>): Record<string, unknown>;
	mutates?(args: Record<string, unknown>): readonly string[] | undefined;
	reads?(args: Record<string, unknown>): readonly string[] | undefined;
	reconcile?(
		started: StartedRecord,
		args: Record<string, unknown>,
		signal: AbortSignal,
	): Promise<ReconcileResult<JsonValue>>;
	cancel?(call: ToolCallContext, api: ToolApi, signal: AbortSignal): Promise<void>;
	execute(args: Record<string, unknown>, api: ToolApi, call: ToolCallContext, signal: AbortSignal): Promise<ToolResult>;
}

export interface ToolNamespace {
	readonly name: string;
	readonly description: string;
	readonly instructions?: string;
}

export interface ContextView {
	readonly head?: StreamEventRecord & { readonly headSeq: number };
	readonly entries: readonly StreamEventRecord[];
	readonly contributions: readonly (readonly Message[])[];
	readonly messages: readonly Message[];
}

export interface PromptInput {
	readonly streamId: StreamId;
	readonly config: AgentConfig;
	readonly model?: Model<Api>;
	readonly env?: ExecutionEnv;
	readonly shown?: ReadonlyMap<string, string>;
	readonly view: ContextView;
	readonly tools: readonly ToolRegistration[];
	readonly deferredTools: readonly ToolRegistration[];
	readonly registry: RegistryReader;
}

export interface PromptSection {
	readonly key: string;
	readonly tag?: boolean;
	readonly priority?: number;
	render(input: PromptInput, context: Context): string | undefined | Promise<string | undefined>;
}

export interface HookRuntimeApi {
	readonly streamId: StreamId;
	readonly runId: RunId;
	readonly events: EventStore;
	readonly models: Models;
	readonly env?: ExecutionEnv;
	readonly registry: RegistryReader;
	readonly stepCtx: StepContext;
	getAgentConfig(): Promise<AgentConfig>;
	appendEvents(events: readonly EventDraft[]): Promise<{ readonly firstSeq: number; readonly lastSeq: number }>;
	spawnChild<I extends JsonValue, R extends JsonValue = JsonValue>(
		handler: string,
		input: I,
		options?: {
			readonly streamId?: StreamId;
			readonly pinned?: JsonValue;
			readonly startSeq?: number;
			readonly isBackground?: boolean;
		},
	): Promise<ChildHandle<R>>;
}

export interface BeforeRequestInput {
	readonly messages: readonly Message[];
	readonly tools: readonly Tool[];
	readonly model: Model<Api>;
	readonly thinkingLevel: ModelThinkingLevel;
	readonly step: number;
}

export interface BeforeRequestDecision {
	readonly messages?: readonly Message[];
	readonly tools?: readonly Tool[];
	readonly model?: ModelRef;
	readonly thinkingLevel?: ModelThinkingLevel;
	readonly extraEvents?: readonly EventDraft[];
}

export interface BeforeProviderRequestInput {
	readonly model: Model<Api>;
	readonly messages: readonly Message[];
	readonly tools: readonly Tool[];
	readonly options: SimpleStreamOptions;
}

export interface BeforeProviderRequestDecision {
	readonly options?: Partial<SimpleStreamOptions>;
	readonly messages?: readonly Message[];
	readonly tools?: readonly Tool[];
}

export interface AfterResponseInput {
	readonly message: AssistantMessage;
	readonly step: number;
}

export interface AfterResponseDecision {
	readonly extraEvents?: readonly EventDraft[];
	readonly terminate?: boolean | string;
}

export interface OnYieldInput {
	readonly message: AssistantMessage;
	readonly step: number;
}

export interface OnYieldDecision {
	readonly action?: "continue" | "stop";
	readonly continue?: boolean | UserMessage["content"];
	readonly extraEvents?: readonly EventDraft[];
	readonly tasks?: readonly {
		readonly handler: string;
		readonly input: JsonValue;
		readonly streamId?: StreamId;
		readonly isBackground?: boolean;
		readonly wait?: boolean;
	}[];
}

export interface AfterToolsInput {
	readonly calls: readonly ToolCall[];
	readonly results: readonly { readonly call: ToolCall; readonly result: ToolResult }[];
	readonly step: number;
}

export interface AfterToolsDecision {
	readonly terminate?: boolean | string;
	readonly extraEvents?: readonly EventDraft[];
	readonly tasks?: readonly {
		readonly handler: string;
		readonly input: JsonValue;
		readonly streamId?: StreamId;
		readonly isBackground?: boolean;
		readonly wait?: boolean;
	}[];
}

export interface AfterRunInput {
	readonly status: "completed" | "failed" | "cancelled";
	readonly lastAssistant?: AssistantMessage;
	readonly error?: string;
}

export interface AfterRunDecision {
	readonly tasks?: AfterToolsDecision["tasks"];
}

export interface GenerationHooks {
	beforeRequest?(
		input: BeforeRequestInput,
		api: HookRuntimeApi,
		signal: AbortSignal,
	): BeforeRequestDecision | undefined | Promise<BeforeRequestDecision | undefined>;
	beforeProviderRequest?(
		input: BeforeProviderRequestInput,
		api: HookRuntimeApi,
		signal: AbortSignal,
	): BeforeProviderRequestDecision | undefined | Promise<BeforeProviderRequestDecision | undefined>;
	afterResponse?(
		input: AfterResponseInput,
		api: HookRuntimeApi,
		signal: AbortSignal,
	): AfterResponseDecision | undefined | Promise<AfterResponseDecision | undefined>;
	onYield?(
		input: OnYieldInput,
		api: HookRuntimeApi,
		signal: AbortSignal,
	): OnYieldDecision | undefined | Promise<OnYieldDecision | undefined>;
	afterTools?(
		input: AfterToolsInput,
		api: HookRuntimeApi,
		signal: AbortSignal,
	): AfterToolsDecision | undefined | Promise<AfterToolsDecision | undefined>;
	afterRun?(
		input: AfterRunInput,
		api: HookRuntimeApi,
		signal: AbortSignal,
	): void | AfterRunDecision | Promise<void | AfterRunDecision>;
}

export type BeforeToolDecision =
	| { readonly decision: "allow"; readonly args?: Record<string, unknown> }
	| { readonly decision: "deny"; readonly reason: string }
	| { readonly decision: "park"; readonly signals: readonly string[]; readonly until?: number };

export interface ToolHooks {
	beforeTool?(
		call: ToolCallContext,
		tool: ToolRegistration,
		api: HookRuntimeApi,
		signal: AbortSignal,
	): BeforeToolDecision | undefined | Promise<BeforeToolDecision | undefined>;
	afterTool?(
		call: ToolCallContext,
		result: ToolResult,
		api: HookRuntimeApi,
		signal: AbortSignal,
	): ToolResult | undefined | Promise<ToolResult | undefined>;
}

export interface BeforeCompactInput {
	readonly reason: CompactionReason;
	readonly entries: readonly StreamEventRecord[];
	readonly messages: readonly Message[];
	readonly firstKeptSeq: number;
	readonly instructions?: string;
}

export type BeforeCompactDecision =
	| { readonly kind: "decline" }
	| { readonly kind: "summary"; readonly summary: string };

export interface CompactionHooks {
	beforeCompact?(
		input: BeforeCompactInput,
		api: HookRuntimeApi,
		signal: AbortSignal,
	): BeforeCompactDecision | undefined | Promise<BeforeCompactDecision | undefined>;
}

export type ToolWrapperFn = (
	next: (
		args: Record<string, unknown>,
		api: ToolApi,
		call: ToolCallContext,
		signal: AbortSignal,
	) => Promise<ToolResult>,
	tool: ToolRegistration,
) => (args: Record<string, unknown>, api: ToolApi, call: ToolCallContext, signal: AbortSignal) => Promise<ToolResult>;

export type ToolWrapper = ToolWrapperFn & {
	readonly targetTool?: string;
	readonly allowPark?: boolean;
	readonly transform?: (tool: ToolRegistration) => ToolRegistration;
};

export type SectionWrapperFn = (
	next: (input: PromptInput, context: Context) => Promise<string | undefined>,
	section: PromptSection,
) => (input: PromptInput, context: Context) => Promise<string | undefined>;

export type SectionWrapper = SectionWrapperFn & {
	readonly targetSection?: string;
};

export interface ConversationCreatedInfo {
	readonly streamId: StreamId;
	readonly forkedFrom?: { readonly parentId: StreamId; readonly forkSeq: number };
	readonly ownerRunId?: RunId;
	readonly metadata?: JsonObject;
}

export interface Extension {
	readonly name: string;
	readonly optional?: boolean;
	readonly namespace?: ToolNamespace;
	readonly tools?: readonly ToolDefinition<TSchema, JsonValue>[];
	readonly sections?: readonly PromptSection[];
	readonly generationHooks?: readonly GenerationHooks[];
	readonly toolHooks?: readonly ToolHooks[];
	readonly compactionHooks?: readonly CompactionHooks[];
	readonly toolWrappers?: readonly ToolWrapper[];
	readonly sectionWrappers?: readonly SectionWrapper[];
	readonly handlers?: readonly AnyRunHandler[];
	init?(runtime: EvuInstance): void | Promise<void>;
	conversationCreated?(info: ConversationCreatedInfo): void | Promise<void>;
}

export interface RegistryReader {
	readonly version: number;
	readonly extensions: readonly Extension[];
	readonly tools: readonly ToolRegistration[];
	readonly sections: readonly PromptSection[];
	readonly generationHooks: readonly GenerationHooks[];
	readonly toolHooks: readonly ToolHooks[];
	readonly compactionHooks: readonly CompactionHooks[];
	readonly toolWrappers: readonly ToolWrapper[];
	readonly sectionWrappers: readonly SectionWrapper[];
	getTool(name: string): ToolRegistration | undefined;
	toolsForCaller(
		caller: ToolCaller,
		activeNames?: readonly string[],
		includeDeferred?: boolean,
	): readonly ToolRegistration[];
}

export type SubmissionState = "queued" | "placed" | "done" | "unanswered";

export interface SubmissionRecord {
	readonly id: string;
	readonly streamId: StreamId;
	readonly requestId: RequestId;
	readonly kind: "input" | "write" | "continue";
	readonly state: SubmissionState;
	readonly inboxId?: InboxId;
	readonly runId?: RunId;
	readonly placedSeq?: number;
	readonly answerSeq?: number;
	readonly reason?: string;
	readonly payloadDigest?: string;
	readonly onAbort: "withdraw" | "keep";
	readonly afterFailedRun: "keep" | "continue" | "withdraw";
	readonly notify?: { readonly runId: RunId; readonly name: string };
	readonly createdAt: number;
	readonly updatedAt: number;
}

export interface EvuSubmissionOptions {
	readonly requestId?: string;
	readonly kind?: "input" | "write" | "continue";
	readonly whenBusy?: "steer" | "followUp" | "reject";
	readonly whenIdle?: "start" | "reject";
	readonly onAbort?: "withdraw" | "keep";
	readonly afterFailedRun?: "keep" | "continue" | "withdraw";
	readonly notify?: { readonly runId: RunId; readonly name: string };
	readonly expectedHeadSeq?: number;
	readonly metadata?: JsonObject;
	readonly data?: JsonValue;
	readonly entry?: EventDraft;
}

export interface SubmissionHandle {
	readonly id: string;
	readonly requestId: RequestId;
	readonly streamId: StreamId;
	readonly runId?: RunId;
	readonly deduplicated: boolean;
	status(): Promise<SubmissionRecord | undefined>;
	wait(signal?: AbortSignal): Promise<SubmissionRecord>;
	abort(): Promise<"aborted" | "already_placed" | "settled">;
}

export interface ConversationViewOptions {
	readonly from?: number;
	readonly min?: number;
	readonly max?: number;
	readonly upToSeq?: number;
}

export interface ConversationViewWindow {
	readonly fromSeq: number;
	readonly toSeq: number;
	readonly hasEarlier: boolean;
	readonly hasLater: boolean;
}

export interface ConversationView {
	readonly streamId: StreamId;
	readonly atSeq: number;
	readonly events: readonly StreamEventRecord[];
	readonly messages: readonly Message[];
	readonly agent: AgentConfig;
	readonly usage: UsageTotals;
	readonly livePartial?: AssistantMessage;
	readonly liveProgress?: LiveProgress;
	readonly window?: ConversationViewWindow;
	readonly pendingInbox: readonly InboxRecord[];
	readonly activeRuns: readonly RunSummary[];
}

export type TranscriptItem =
	| { readonly kind: "entry"; readonly entry: StreamEventRecord }
	| { readonly kind: "gap"; readonly after: number; readonly upTo: number }
	| { readonly kind: "earlier"; readonly upTo: number };

export interface EvuSubscribeOptions {
	readonly afterSeq?: number;
	readonly pollIntervalMs?: number;
	readonly onEvent?: (event: StreamEventRecord) => void;
	readonly onStreamEvent?: (event: StreamEvent) => void;
	readonly onLiveUpdate?: (progress: LiveProgress) => void;
	readonly onError?: (error: unknown) => void;
}

export interface EvuSubscription {
	readonly unsubscribe: () => void;
}

export interface TurnOutput {
	readonly lastAssistantSeq?: number;
	readonly stopReason?: AssistantMessage["stopReason"];
	readonly terminatedBy?: string;
	readonly steps: number;
}

export type StorageTarget = string | EventStore | JournalBackend;

export type EvuPresetName = "subagents" | "toolSearch" | "fitImages" | "codemode";

export interface EvuOptions {
	readonly storage?: StorageTarget;
	readonly pool?: PostgresPool;
	readonly durable?: boolean;
	readonly readOnly?: boolean;
	readonly engine?: EvuEngine;
	readonly models?: Models | (() => Models);
	readonly model?: ModelRef;
	readonly identity?: ClientIdentity;
	readonly env?:
		| ExecutionEnv
		| ((target: {
				readonly streamId: StreamId;
				readonly cwd?: string;
		  }) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>);
	readonly presets?: readonly EvuPresetName[];
	readonly extensions?: readonly Extension[];
	readonly stream?: StreamSink;
	readonly middleware?: readonly EngineMiddleware[];
	readonly telemetry?: TelemetryContext;
	readonly onReport?: (report: EvuReport) => void;
	readonly onWake?: (info: { readonly active: number; readonly nextWakeAt?: number }) => void;
	readonly setTimer?: SetTimer;
	readonly config?: AgentConfig | (() => AgentConfig);
	readonly contextRetentionMs?: number;
	readonly multiNode?: boolean;
	readonly ownerId?: string;
	readonly leaseMs?: number;
	readonly leaseRenewMs?: number;
	readonly pollIntervalMs?: number;
	readonly now?: () => number;
}

export interface EvuInstance {
	readonly engine: EvuEngine;
	readonly events: EventStore;
	readonly models: Models;
	readonly env?: ExecutionEnv;
	readonly registry: ExtensionRegistry;
	readonly durable: boolean;
	readonly readOnly: boolean;

	createConversation(options?: {
		readonly id?: string;
		readonly config?: AgentConfig;
		readonly metadata?: JsonObject;
		readonly ownerRunId?: RunId;
	}): Promise<StreamId>;

	forkConversation(
		parentId: StreamId,
		forkSeq: number,
		options?: { readonly id?: string; readonly metadata?: JsonObject; readonly config?: AgentConfigPatch },
	): Promise<StreamId>;

	configure(streamId: StreamId, patch: AgentConfigPatch): Promise<AgentConfig>;
	getConfig(streamId: StreamId): Promise<AgentConfig>;

	submit(
		streamId: StreamId,
		content: UserMessage["content"],
		options?: EvuSubmissionOptions,
	): Promise<SubmissionHandle>;

	continue(streamId: StreamId, options?: Omit<EvuSubmissionOptions, "kind">): Promise<SubmissionHandle>;

	submission(id: string): Promise<SubmissionHandle | undefined>;
	abortSubmission(id: string): Promise<"aborted" | "already_placed" | "settled">;
	admitInTransaction<Tx>(
		tx: Tx,
		streamId: StreamId,
		content: UserMessage["content"] | undefined,
		options?: EvuSubmissionOptions,
	): Promise<{ readonly admit: AdmitResult; readonly submissionId: string; readonly requestId: RequestId }>;

	prompt(
		streamId: StreamId,
		content: UserMessage["content"],
		options?: EvuSubmissionOptions,
	): Promise<{ readonly submission: SubmissionHandle; readonly view: ConversationView; readonly text: string }>;

	compact(
		streamId: StreamId,
		options?: { readonly instructions?: string; readonly background?: boolean },
	): Promise<{ readonly runId: RunId; join(signal?: AbortSignal): Promise<RunOutcome<JsonValue>> }>;

	abort(streamId: StreamId, reason?: CancelReason, options?: { readonly background?: boolean }): Promise<void>;
	reset(streamId: StreamId, handoff?: string, reason?: string): Promise<number>;
	waitForIdle(signal?: AbortSignal): Promise<void>;
	waitForIdle(streamId: StreamId, signal?: AbortSignal): Promise<void>;
	closeConversation(streamId: StreamId): Promise<void>;
	signal(runId: RunId, name: string, payload: JsonValue, requestId?: string): Promise<SignalDeliverResult>;
	view(streamId: StreamId, options?: ConversationViewOptions): Promise<ConversationView>;
	usage(options?: { readonly prefix?: string }): Promise<AllUsageTotals>;
	subscribe(streamId: StreamId, options: EvuSubscribeOptions): EvuSubscription;
	transcript(streamId: StreamId, options?: { readonly pageSize?: number }): ConversationTranscript;

	registerExtension(extension: Extension): void;
	unregisterExtension(name: string): boolean;

	inspect(): Promise<readonly RunSummary[]>;
	resume(): Promise<void>;
	wake(): Promise<{ readonly active: number; readonly nextWakeAt?: number }>;
	onWake(listener: (info: { readonly active: number; readonly nextWakeAt?: number }) => void): () => void;
	close(): Promise<void>;
}

export type GateDecisionOutcome = GateDecision;
export type StepOutcomeResult<T extends JsonValue = JsonValue> = StepOutcome<T>;
export type UsageDelta = Usage;
export type { TransactionalAdmit };
