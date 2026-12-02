import { type AssistantMessage, cleanupSessionResources, createModels, type Models, type UserMessage } from "@evu/ai";
import { EVU_ATTRIBUTION, type ClientIdentity, mergeClientIdentity, withClientIdentity } from "@evu/ai/utils/identity";
import type { JsonValue } from "@evu/core/json";
import {
	asRequestId,
	asRunId,
	asStreamId,
	ExpectedHeadMismatchError,
	type EvuEngine,
	type BroadcastStreamSink,
	createBroadcastStreamSink,
	type JsonObject,
	type RunHandler,
	type RunId,
	type StreamEvent,
	type StreamId,
	type StreamRecord,
	type StreamSink,
	type StreamSnapshot,
	type StreamSnapshotWrite,
} from "@evu/engine";
import { COMPACTION_HANDLER, COMPACTION_STATE_NAMESPACE, createCompactionHandler } from "./turn/compaction.ts";
import { fitImagesExtension, subagentExtension, toolSearchExtension } from "./extensions/builtin.ts";
import { ownHandlers } from "./extensions/owned-handlers.ts";
import { createRegistry, type ExtensionRegistry } from "./extensions/registry.ts";
import { AssistantEntry, createResetEvent, extractEnvelope, UserEntry } from "./history/entries.ts";
import {
	AGENT_SNAPSHOT_KIND,
	CODEMODE_STORE_SNAPSHOT_KIND,
	COMPACTION_USAGE_SNAPSHOT_KIND,
	DEFERRED_REQUEST_SNAPSHOT_KIND,
	emptyUsageTotals,
	LIVE_PARTIAL_SNAPSHOT_KIND,
	mergeAgentConfig,
	prepareAgentConfigSnapshot,
	PROVIDER_SESSION_SNAPSHOT_KIND,
	readActiveDeferredRequest,
	readActiveYieldAnswerSeq,
	readAgentConfig,
	readAgentConfigSnapshot,
	readAllUsageTotals,
	setOwnProperty,
	USAGE_SNAPSHOT_KIND,
	writeAgentConfig,
	YIELD_STATE_SNAPSHOT_KIND,
} from "./history/snapshots.ts";
import {
	buildConversationView,
	CommittedEventBus,
	ConversationTranscript,
	subscribeToConversation,
} from "./history/views.ts";
import { resolveStorageEngine } from "./resolve-engine.ts";
import { createAgentTelemetryMetrics } from "./telemetry.ts";
import { configureContextCache } from "./turn/context.ts";
import { createAgentTurnHandler } from "./turn/run-turn.ts";
import {
	abortSubmissionById,
	admitSubmissionInTransaction,
	AGENT_TURN_HANDLER,
	EvuReadOnlyError,
	getSubmissionHandle,
	readSubmissionRecord,
	submitToStream,
	updateSubmissionState,
} from "./turn/submissions.ts";
import { createNestedToolHandler, NESTED_TOOL_HANDLER } from "./turn/tool-runner.ts";
import type { AgentTurnDeps } from "./turn/tool-waves.ts";
import type {
	AgentConfig,
	AgentConfigPatch,
	EvuInstance,
	EvuOptions,
	EvuPresetName,
	EvuReport,
	EvuSubmissionOptions,
	Extension,
} from "./types.ts";

export { EvuReadOnlyError };

export const DEFAULT_RUNTIME_IDENTITY: ClientIdentity = { attribution: EVU_ATTRIBUTION };
const NON_RUNNING_ABORTABLE_STATES: ReadonlySet<string> = new Set(["sleeping", "waiting", "pending", "faulted"]);
const FORK_ADMISSION_NAMESPACE = "ark.fork_admission";

type ForkAdmission = { readonly state: "pending"; readonly sessionId: string } | { readonly state: "ready" };

interface ConversationConfigUpdate<T> {
	readonly create?: NonNullable<StreamSnapshotWrite["create"]>;
	readonly config?: Record<string, unknown>;
	readonly result: T;
}

export type { EvuInstance };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function applyConfigPatch(target: Record<string, unknown>, patch: Record<string, unknown>): void {
	for (const [k, v] of Object.entries(patch)) {
		if (v === undefined) continue;
		if (k === "streamOptions" && isPlainRecord(v) && isPlainRecord(target.streamOptions)) {
			setOwnProperty(target, k, { ...target.streamOptions, ...v });
		} else {
			setOwnProperty(target, k, v);
		}
	}
}

async function resolvePresetExtensions(
	presets: readonly EvuPresetName[] | undefined,
): Promise<{ readonly extensions: readonly Extension[]; readonly close: () => Promise<void> }> {
	if (!presets || presets.length === 0) return { extensions: [], close: async () => {} };
	const extensions: Extension[] = [];
	const closers: (() => Promise<void> | void)[] = [];
	try {
		for (const preset of new Set(presets)) {
			if (preset === "subagents") {
				extensions.push(subagentExtension());
			} else if (preset === "toolSearch") {
				extensions.push(toolSearchExtension());
			} else if (preset === "fitImages") {
				const { createNodePhotonImages } = await import("@evu/images/node");
				const processor = await createNodePhotonImages({ worker: false });
				extensions.push(fitImagesExtension(processor));
			} else if (preset === "codemode") {
				const [{ InlineCodemodeSandbox, loadQuickJSWasm }, { createCodemodeExtension }] = await Promise.all([
					import("@evu/codemode"),
					import("./integrations/codemode.ts"),
				]);
				const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
				closers.push(() => sandbox.close());
				extensions.push(createCodemodeExtension({ sandbox }));
			} else {
				throw new RangeError(`Unknown preset "${String(preset)}"`);
			}
		}
	} catch (error) {
		await Promise.allSettled(closers.map((fn) => fn()));
		throw error;
	}
	return {
		extensions,
		async close() {
			await Promise.allSettled(closers.map((fn) => fn()));
		},
	};
}

export async function createEvu(options: EvuOptions = {}): Promise<EvuInstance> {
	const clock = options.now ?? (() => Date.now());
	const readOnly = options.readOnly === true;
	let closed = false;
	let closePromise: Promise<void> | undefined;
	const assertOpen = (operation: string) => {
		if (closed) throw new Error(`Evu instance is closed; "${operation}" is not permitted.`);
	};
	const assertWritable = (operation: string) => {
		assertOpen(operation);
		if (readOnly) throw new EvuReadOnlyError(operation);
	};
	const resolvedIdentity = mergeClientIdentity(DEFAULT_RUNTIME_IDENTITY, options.identity)!;
	const wrapModels = (raw: Models): Models =>
		typeof (raw as { readonly getAuth?: unknown }).getAuth === "function"
			? withClientIdentity(raw, resolvedIdentity)
			: raw;
	let cachedRawModels: Models | undefined;
	let cachedWrappedModels: Models | undefined;
	const getModels = (): Models => {
		if (typeof options.models === "function") {
			const raw = options.models();
			if (raw !== cachedRawModels || cachedWrappedModels === undefined) {
				cachedRawModels = raw;
				cachedWrappedModels = wrapModels(raw);
			}
			return cachedWrappedModels;
		}
		if (cachedWrappedModels === undefined) {
			cachedRawModels = options.models ?? createModels();
			cachedWrappedModels = wrapModels(cachedRawModels);
		}
		return cachedWrappedModels;
	};
	const staticEnv = typeof options.env === "function" ? undefined : options.env;
	const envFactory = typeof options.env === "function" ? options.env : undefined;
	const getDefaultConfig = (): AgentConfig => {
		const rawConfig = typeof options.config === "function" ? options.config() : (options.config ?? {});
		return {
			...rawConfig,
			...(options.model ? { model: options.model } : {}),
		};
	};
	const resolveEnv = envFactory
		? async (streamId: StreamId) => {
				const cfg = await readAgentConfig(engineRef.events, streamId, getDefaultConfig());
				return envFactory({ streamId, ...(cfg.cwd !== undefined ? { cwd: cfg.cwd } : {}) });
			}
		: undefined;
	const telemetryMetrics = createAgentTelemetryMetrics(options.telemetry);
	const safeReport = (report: EvuReport) => {
		if (!options.onReport) return;
		try {
			options.onReport(report);
		} catch {}
	};
	const eventBus = new CommittedEventBus();
	const broadcastSink: BroadcastStreamSink = createBroadcastStreamSink();
	const combinedSink: StreamSink = {
		emit(streamId: StreamId, event: StreamEvent) {
			broadcastSink.emit(streamId, event);
			if (options.stream) {
				try {
					options.stream.emit(streamId, event);
				} catch (error) {
					telemetryMetrics?.reports.add(1, { "evu.report_type": "stream_error" });
					safeReport({ type: "stream_error", error, detail: streamId });
				}
			}
		},
	};

	let engineRef!: EvuEngine;
	const publishAppendedRange = async (streamId: StreamId, afterSeq: number, upToSeq?: number) => {
		try {
			const added = await engineRef.events.read(streamId, {
				afterSeq,
				...(upToSeq !== undefined ? { upToSeq } : {}),
				direction: "asc",
			});
			if (added.length > 0) eventBus.publish(streamId, added);
		} catch {}
	};
	const publishWhenRunDone = async (streamId: StreamId, runId: RunId, afterSeq: number) => {
		try {
			await engineRef.execution.waitForRun(runId);
			await publishAppendedRange(streamId, afterSeq);
		} catch {}
	};

	const resolved = await resolveStorageEngine({
		engine: options.engine,
		storage: options.storage,
		pool: options.pool,
		durable: options.durable,
		readOnly,
		defaultDurable: false,
		defaultIndexedDbName: "ark",
		multiNode: options.multiNode,
		ownerId: options.ownerId,
		leaseMs: options.leaseMs,
		leaseRenewMs: options.leaseRenewMs,
		pollIntervalMs: options.pollIntervalMs,
		middleware: options.middleware,
		telemetry: options.telemetry,
		setTimer: options.setTimer,
		now: options.now,
		onDirectEventsAppended(streamId, committed) {
			eventBus.publish(streamId, committed);
		},
		onJournalEventsAppended(streamId, range) {
			void publishAppendedRange(streamId, range.firstSeq - 1, range.lastSeq);
		},
	});
	const { engine, durable, externalEngine } = resolved;
	engineRef = engine;
	const wakeListeners = new Set<(info: { readonly active: number; readonly nextWakeAt?: number }) => void>();
	if (options.onWake) wakeListeners.add(options.onWake);
	const notifyWake = (info: { readonly active: number; readonly nextWakeAt?: number }) => {
		for (const listener of [...wakeListeners]) {
			try {
				listener(info);
			} catch (error) {
				telemetryMetrics?.reports.add(1, { "evu.report_type": "wake_listener_error" });
				safeReport({ type: "wake_listener_error", error });
			}
		}
	};
	const unsubEngineWake =
		engine.execution.onWake?.((nextWakeAt) => {
			notifyWake({ active: 0, ...(nextWakeAt !== undefined ? { nextWakeAt } : {}) });
		}) ?? (() => {});

	let presetResult: { readonly extensions: readonly Extension[]; readonly close: () => Promise<void> } = {
		extensions: [],
		close: async () => {},
	};
	let registry: ExtensionRegistry;
	const providerSessions = new Set<string>();
	const conversationQueues = new Map<StreamId, Promise<unknown>>();
	let turnHandler: ReturnType<typeof createAgentTurnHandler>;
	let compactHandler: ReturnType<typeof createCompactionHandler>;
	let nestedToolHandler: ReturnType<typeof createNestedToolHandler>;
	let unsubRegistry: () => void = () => {};
	const handlers = ownHandlers(engine.execution);
	const registerExtensionHandlers = (extensionHandlers: Extension["handlers"]): string[] => {
		if (readOnly) return [];
		const added: string[] = [];
		try {
			for (const handler of extensionHandlers ?? []) {
				if (
					handler.name === AGENT_TURN_HANDLER ||
					handler.name === COMPACTION_HANDLER ||
					handler.name === NESTED_TOOL_HANDLER ||
					handlers.has(handler.name)
				) {
					throw new Error(`Extension handler "${handler.name}" conflicts with an existing handler`);
				}
				handlers.register(handler as unknown as RunHandler<JsonValue, JsonValue>);
				added.push(handler.name);
			}
		} catch (error) {
			for (const name of added) {
				handlers.unregister(name);
			}
			throw error;
		}
		return added;
	};
	let instanceRef!: EvuInstance;
	try {
		presetResult = await resolvePresetExtensions(options.presets);
		const allExtensions = [...presetResult.extensions, ...(options.extensions ?? [])];
		registry = createRegistry(allExtensions);

		const notifyAppended = (streamId: StreamId, firstSeq: number, lastSeq: number) => {
			void publishAppendedRange(streamId, firstSeq - 1, lastSeq);
		};
		const trackProviderSession = (sessionId: string) => {
			providerSessions.add(sessionId);
		};
		const turnDeps: AgentTurnDeps = {
			engine,
			get models() {
				return getModels();
			},
			registry,
			streamSink: combinedSink,
			env: staticEnv,
			...(resolveEnv ? { resolveEnv } : {}),
			...(options.telemetry ? { telemetry: options.telemetry } : {}),
			...(telemetryMetrics ? { telemetryMetrics } : {}),
			...(options.onReport ? { onReport: safeReport } : {}),
			get defaultConfig() {
				return getDefaultConfig();
			},
			now: clock,
			onEventsAppended: notifyAppended,
			trackProviderSession,
			openConversation: (targetStreamId) => ({
				streamId: targetStreamId,
				getConfig: () => instanceRef.getConfig(targetStreamId),
				view: (viewOpts) => instanceRef.view(targetStreamId, viewOpts),
				submit: (content, submitOpts) => instanceRef.submit(targetStreamId, content, submitOpts),
				abort: (reason, abortOpts) => instanceRef.abort(targetStreamId, reason, abortOpts),
				waitForIdle: (sig) => instanceRef.waitForIdle(targetStreamId, sig),
			}),
		};
		turnHandler = createAgentTurnHandler(turnDeps);
		nestedToolHandler = createNestedToolHandler(turnDeps);
		compactHandler = createCompactionHandler({
			engine,
			get models() {
				return getModels();
			},
			registry,
			env: staticEnv,
			...(resolveEnv ? { resolveEnv } : {}),
			...(options.telemetry ? { telemetry: options.telemetry } : {}),
			...(telemetryMetrics ? { telemetryMetrics } : {}),
			trackProviderSession,
			get defaultConfig() {
				return getDefaultConfig();
			},
			now: clock,
			onEventsAppended: notifyAppended,
		});

		if (!readOnly) {
			handlers.register(turnHandler);
			handlers.register(nestedToolHandler);
			handlers.register(compactHandler);

			for (const ext of registry.allExtensions()) {
				registerExtensionHandlers(ext.handlers);
			}

			unsubRegistry = registry.onChange(() => {
				void Promise.resolve(engine.execution.notifyRegistryChanged?.()).catch(() => {});
			});
		}
		configureContextCache(engine.events, {
			retentionMs: options.contextRetentionMs ?? 60_000,
			now: clock,
		});
	} catch (error) {
		unsubEngineWake();
		unsubRegistry();
		handlers.release();
		try {
			await resolved.close();
		} finally {
			await presetResult.close();
		}
		throw error;
	}

	const serializeConversation = <T>(streamId: StreamId, fn: () => Promise<T>): Promise<T> => {
		const prev = conversationQueues.get(streamId) ?? Promise.resolve();
		const next = prev.then(fn, fn);
		const tracked = next.then(
			() => undefined,
			() => undefined,
		);
		conversationQueues.set(streamId, tracked);
		void tracked.then(() => {
			if (conversationQueues.get(streamId) === tracked) conversationQueues.delete(streamId);
		});
		return next;
	};

	const captureConfigPatch = (
		patch: AgentConfigPatch,
		atomic = engine.events.tryWriteStreamSnapshot !== undefined,
	): Record<string, unknown> => {
		const raw = { ...patch };
		if (!atomic) return raw;
		const captured = JSON.parse(JSON.stringify(prepareAgentConfigSnapshot(raw))) as Record<string, unknown>;
		if (isPlainRecord(raw.streamOptions)) {
			const streamOptions = captured.streamOptions as Record<string, unknown>;
			// A provided option that cannot be stored still replaces its previous value.
			for (const key of Object.keys(raw.streamOptions)) {
				if (!Object.hasOwn(streamOptions, key)) setOwnProperty(streamOptions, key, undefined);
			}
		}
		return captured;
	};

	const updateConversationConfig = <T>(
		streamId: StreamId,
		prepare: (stream: StreamRecord | undefined, snapshot: StreamSnapshot | undefined) => ConversationConfigUpdate<T>,
	): Promise<T> =>
		serializeConversation(streamId, async () => {
			const events = engine.events;
			for (;;) {
				const stream = await events.getStream(streamId);
				const snapshot = stream ? await events.getSnapshot(streamId, AGENT_SNAPSHOT_KIND) : undefined;
				const { create, config, result } = prepare(stream, snapshot);
				if (!events.tryWriteStreamSnapshot) {
					const created = create === undefined ? undefined : await events.createStream(streamId, create);
					if (config !== undefined) {
						await writeAgentConfig(events, streamId, config, created ? Math.max(0, created.nextSeq - 1) : undefined);
					}
					return result;
				}
				const committed = await events.tryWriteStreamSnapshot(streamId, {
					kind: AGENT_SNAPSHOT_KIND,
					expectedStream: stream !== undefined,
					...(snapshot !== undefined ? { expectedSnapshot: snapshot } : {}),
					...(create !== undefined ? { create } : {}),
					...(config !== undefined ? { value: prepareAgentConfigSnapshot(config) as JsonValue } : {}),
				});
				if (committed) return result;
			}
		});

	const instance: EvuInstance = {
		engine,
		events: engine.events,
		get models() {
			return getModels();
		},
		env: staticEnv,
		registry,
		durable,
		readOnly,

		async createConversation(createOpts = {}): Promise<StreamId> {
			assertWritable("createConversation");
			const streamId = asStreamId(createOpts.id ?? `conv:${globalThis.crypto.randomUUID()}`);
			const callerPatch = createOpts.config;
			const mergedMetadata: JsonObject | undefined =
				createOpts.metadata !== undefined || createOpts.ownerRunId !== undefined
					? {
							...(createOpts.metadata ?? {}),
							...(createOpts.ownerRunId !== undefined ? { ownerRunId: createOpts.ownerRunId } : {}),
						}
					: undefined;
			let defaults: AgentConfig | undefined;
			let patch: Record<string, unknown> | undefined;
			const createdExtensions = await updateConversationConfig(streamId, (stream, snapshot) => {
				defaults ??= getDefaultConfig();
				const base = snapshot ? (isPlainRecord(snapshot.value) ? snapshot.value : {}) : { ...defaults };
				const config: Record<string, unknown> = {};
				applyConfigPatch(config, base);
				if (callerPatch !== undefined) {
					applyConfigPatch(config, (patch ??= captureConfigPatch(callerPatch)));
				}
				const reader = registry.reader(mergeAgentConfig(defaults, config).extensions);
				const legacyOwnerMatches =
					createOpts.ownerRunId !== undefined &&
					stream?.ownerRunId === undefined &&
					stream?.metadata.ownerRunId === createOpts.ownerRunId;
				return {
					create: {
						...(createOpts.ownerRunId !== undefined && !legacyOwnerMatches
							? { ownerRunId: createOpts.ownerRunId }
							: {}),
						...(mergedMetadata ? { metadata: mergedMetadata } : {}),
					},
					...(!snapshot || callerPatch !== undefined ? { config } : {}),
					result: stream ? [] : reader.extensions,
				};
			});
			for (const ext of createdExtensions) {
				if (ext.conversationCreated) {
					await ext.conversationCreated({
						streamId,
						...(createOpts.ownerRunId !== undefined ? { ownerRunId: createOpts.ownerRunId } : {}),
						...(mergedMetadata ? { metadata: mergedMetadata } : {}),
					});
				}
			}
			return streamId;
		},

		async forkConversation(parentId: StreamId, forkSeq: number, forkOpts = {}): Promise<StreamId> {
			assertWritable("forkConversation");
			if (!Number.isSafeInteger(forkSeq) || forkSeq < 0) {
				throw new RangeError(`forkSeq must be a non-negative safe integer, got ${forkSeq}`);
			}
			const streamId = asStreamId(forkOpts.id ?? `fork:${globalThis.crypto.randomUUID()}`);
			const create = { fork: { parentId, forkSeq }, ...(forkOpts.metadata ? { metadata: forkOpts.metadata } : {}) };
			const callerPatch = forkOpts.config;
			const createdExtensions = await serializeConversation(streamId, async () => {
				const events = engine.events;
				const tryWriteFork = events.tryWriteStreamFork;
				const defaults = getDefaultConfig();
				let patch: Record<string, unknown> | undefined;
				for (;;) {
					const existing = await events.getStream(streamId);
					const admission = await events.getRecord<ForkAdmission>(FORK_ADMISSION_NAMESPACE, streamId);
					const initialized = admission?.value.state === "ready" || (admission === undefined && existing !== undefined);
					const persisted = await readAgentConfigSnapshot(
						events,
						initialized ? streamId : parentId,
						initialized ? undefined : forkSeq,
					);
					if (initialized && callerPatch !== undefined) {
						registry.reader(mergeAgentConfig(defaults, persisted).extensions);
					}
					if (callerPatch !== undefined) {
						applyConfigPatch(persisted, (patch ??= captureConfigPatch(callerPatch, tryWriteFork !== undefined)));
					}
					const reader = registry.reader(mergeAgentConfig(defaults, persisted).extensions);
					if (initialized) {
						await events.createStream(streamId, create);
						return [];
					}
					const sessionId =
						admission?.value.state === "pending" ? admission.value.sessionId : globalThis.crypto.randomUUID();
					const parentCodemodeStore = await events.getSnapshot(parentId, CODEMODE_STORE_SNAPSHOT_KIND, forkSeq);
					const snapshots: JsonObject = {
						[PROVIDER_SESSION_SNAPSHOT_KIND]: sessionId,
						[USAGE_SNAPSHOT_KIND]: emptyUsageTotals() as unknown as JsonValue,
						[COMPACTION_USAGE_SNAPSHOT_KIND]: emptyUsageTotals() as unknown as JsonValue,
						[LIVE_PARTIAL_SNAPSHOT_KIND]: { active: false },
						[YIELD_STATE_SNAPSHOT_KIND]: { active: false },
						[DEFERRED_REQUEST_SNAPSHOT_KIND]: { active: false },
						[AGENT_SNAPSHOT_KIND]: prepareAgentConfigSnapshot(persisted) as JsonValue,
						[CODEMODE_STORE_SNAPSHOT_KIND]: parentCodemodeStore?.value ?? {},
					};
					const ready: ForkAdmission = { state: "ready" };
					if (tryWriteFork) {
						const committed = await tryWriteFork.call(events, streamId, {
							...create,
							snapshots,
							admission: {
								namespace: FORK_ADMISSION_NAMESPACE,
								expectedVersion: admission?.version ?? null,
								value: ready,
							},
						});
						if (committed) return reader.extensions;
						continue;
					}
					let admissionVersion = admission?.version;
					if (admissionVersion === undefined) {
						const started = await events.compareAndSetRecord<ForkAdmission>(FORK_ADMISSION_NAMESPACE, streamId, null, {
							state: "pending",
							sessionId,
						});
						if (!started.ok) throw new Error(`Retry fork "${streamId}" because its admission changed concurrently.`);
						admissionVersion = started.version;
					}
					await events.createStream(streamId, create);
					for (const [kind, value] of Object.entries(snapshots)) {
						await events.putSnapshot(streamId, kind, forkSeq, value);
					}
					const completed = await events.compareAndSetRecord(
						FORK_ADMISSION_NAMESPACE,
						streamId,
						admissionVersion,
						ready,
					);
					return completed.ok ? reader.extensions : [];
				}
			});
			for (const ext of createdExtensions) {
				if (ext.conversationCreated) {
					await ext.conversationCreated({
						streamId,
						forkedFrom: { parentId, forkSeq },
						...(forkOpts.metadata ? { metadata: forkOpts.metadata } : {}),
					});
				}
			}
			return streamId;
		},

		async configure(streamId: StreamId, patch: AgentConfigPatch): Promise<AgentConfig> {
			assertWritable("configure");
			let captured: Record<string, unknown> | undefined;
			const saved = await updateConversationConfig(streamId, (stream, snapshot) => {
				if (!stream) throw new Error(`Conversation "${streamId}" does not exist`);
				const persisted = isPlainRecord(snapshot?.value) ? { ...snapshot.value } : {};
				applyConfigPatch(persisted, (captured ??= captureConfigPatch(patch)));
				const config = prepareAgentConfigSnapshot(persisted);
				return { config, result: config };
			});
			return mergeAgentConfig(getDefaultConfig(), saved);
		},

		getConfig(streamId: StreamId): Promise<AgentConfig> {
			return readAgentConfig(engine.events, streamId, getDefaultConfig());
		},

		async submit(streamId, content, submitOpts = {}) {
			assertWritable("submit");
			const stream = await engine.events.getStream(streamId);
			const prevSeq = Math.max(0, (stream?.nextSeq ?? 1) - 1);
			const runSubmit = (carrier?: Record<string, string>) =>
				submitToStream(
					engine,
					streamId,
					content,
					submitOpts,
					clock,
					() => {
						void publishAppendedRange(streamId, prevSeq);
					},
					carrier,
				);
			const handle = options.telemetry
				? await options.telemetry.startSpan(
						{
							name: "evu.agent.submit",
							attributes: { "evu.stream_id": streamId, "evu.submission_kind": submitOpts.kind ?? "input" },
						},
						(span) => runSubmit(options.telemetry!.propagation?.inject(span)),
					)
				: await runSubmit(undefined);
			if (externalEngine && handle.runId) {
				void publishWhenRunDone(streamId, handle.runId, prevSeq);
			}
			return handle;
		},

		async continue(streamId, submitOpts = {}) {
			assertWritable("continue");
			const stream = await engine.events.getStream(streamId);
			const prevSeq = Math.max(0, (stream?.nextSeq ?? 1) - 1);
			const runContinue = (carrier?: Record<string, string>) =>
				submitToStream(engine, streamId, undefined, { ...submitOpts, kind: "continue" }, clock, undefined, carrier);
			const handle = options.telemetry
				? await options.telemetry.startSpan(
						{
							name: "evu.agent.submit",
							attributes: { "evu.stream_id": streamId, "evu.submission_kind": "continue" },
						},
						(span) => runContinue(options.telemetry!.propagation?.inject(span)),
					)
				: await runContinue(undefined);
			if (externalEngine && handle.runId) {
				void publishWhenRunDone(streamId, handle.runId, prevSeq);
			}
			return handle;
		},

		submission(id: string) {
			return getSubmissionHandle(engine, id, clock, readOnly);
		},

		async abortSubmission(id: string) {
			assertWritable("abortSubmission");
			return abortSubmissionById(engine, id, clock);
		},

		async admitInTransaction<Tx>(
			tx: Tx,
			streamId: StreamId,
			content: UserMessage["content"] | undefined,
			submitOpts: EvuSubmissionOptions = {},
		) {
			assertWritable("admitInTransaction");
			return admitSubmissionInTransaction(engine, tx, streamId, content, submitOpts, undefined, clock);
		},

		async prompt(streamId, content, submitOpts = {}) {
			assertWritable("prompt");
			const beforeStream = await engine.events.getStream(streamId);
			const beforeSeq = Math.max(0, (beforeStream?.nextSeq ?? 1) - 1);
			const submission = await instance.submit(streamId, content, submitOpts);
			const settled = await submission.wait();
			const view = await instance.view(streamId);
			let text = "";
			if (settled.state === "done" && settled.kind !== "write") {
				const minSeq = settled.placedSeq ?? beforeSeq;
				const answerSeq = settled.answerSeq;
				let assistantMsg: AssistantMessage | undefined;
				let sawFinalAssistant = false;
				for (const ev of view.events) {
					if (answerSeq === undefined ? ev.seq <= minSeq : ev.seq !== answerSeq) continue;
					if (sawFinalAssistant && UserEntry.is(ev)) {
						const userData = UserEntry.decode(ev).data;
						if (!userData.displayOnly && userData.submissionId !== undefined) break;
					}
					if (!AssistantEntry.is(ev)) continue;
					const decoded = AssistantEntry.decode(ev);
					if (settled.runId !== undefined && decoded.data.runId !== undefined && decoded.data.runId !== settled.runId) {
						continue;
					}
					const msg = extractEnvelope(ev)?.model?.find((m): m is AssistantMessage => m.role === "assistant");
					if (!msg || msg.stopReason === "error" || msg.stopReason === "aborted" || msg.stopReason === "deferred") {
						continue;
					}
					assistantMsg = msg;
					if (msg.stopReason !== "toolUse") sawFinalAssistant = true;
				}
				if (assistantMsg) {
					text = assistantMsg.content
						.filter((b): b is { type: "text"; text: string } => b.type === "text")
						.map((b) => b.text)
						.join("\n");
				}
			}
			return { submission, view, text };
		},

		async compact(streamId, compactOpts = {}) {
			assertWritable("compact");
			const stream = await engine.events.getStream(streamId);
			if (!stream) throw new Error(`Conversation "${streamId}" does not exist`);
			const startSeq = Math.max(0, stream.nextSeq - 1);
			const runId = asRunId(`compact:${streamId}:${globalThis.crypto.randomUUID().slice(0, 8)}`);
			const started = await engine.execution.startRun({
				streamId,
				runId,
				requestId: asRequestId(`req:${runId}`),
				handler: COMPACTION_HANDLER,
				input: {
					streamId,
					reason: "manual",
					...(compactOpts.instructions !== undefined ? { instructions: compactOpts.instructions } : {}),
				},
				pinned: { streamId },
				startSeq,
				isBackground: compactOpts.background ?? false,
			});
			if (externalEngine) {
				void publishWhenRunDone(streamId, started.runId, startSeq);
			}
			return {
				runId: started.runId,
				join: (signal?: AbortSignal) => engine.execution.waitForRun<JsonValue>(started.runId, signal),
			};
		},

		async abort(streamId, reason = "conversation_aborted", abortOpts) {
			assertWritable("abort");
			let hadActiveForeground = false;
			let hadNonRunningForeground = false;
			const abortedTurnRunIds = new Set<string>();
			try {
				const beforeRuns = await engine.execution.inspect();
				for (const r of beforeRuns) {
					if (r.streamId !== streamId || r.isBackground || r.state === "terminal") continue;
					hadActiveForeground = true;
					if (r.handlerName === AGENT_TURN_HANDLER) abortedTurnRunIds.add(r.runId);
					if (NON_RUNNING_ABORTABLE_STATES.has(r.state)) {
						hadNonRunningForeground = true;
					}
				}
			} catch {}
			if (engine.execution.cancelStream) {
				await engine.execution.cancelStream(streamId, reason, abortOpts);
			} else {
				try {
					const pending = await engine.execution.listInbox("stream", streamId, "pending");
					const withdrawIds = pending
						.filter((item) => item.kind !== "write" && item.policy.onAbort !== "keep")
						.map((item) => item.id);
					if (withdrawIds.length > 0) {
						await engine.execution.withdrawInbox?.(withdrawIds, reason);
					}
				} catch {}
				const runs = await engine.execution.inspect();
				for (const run of runs) {
					if (run.streamId === streamId && run.state !== "terminal") {
						if (!run.isBackground || abortOpts?.background) {
							try {
								await engine.execution.cancel(
									run.runId,
									reason,
									abortOpts?.background !== undefined ? { cascadeBackground: abortOpts.background } : undefined,
								);
							} catch {}
						}
					}
				}
			}
			let streamHeadSeq = 0;
			try {
				const stream = await engine.events.getStream(streamId);
				if (stream) {
					streamHeadSeq = Math.max(0, stream.nextSeq - 1);
					await engine.events.putSnapshot(streamId, LIVE_PARTIAL_SNAPSHOT_KIND, streamHeadSeq, {
						active: false,
					});
				}
			} catch {}
			try {
				const settledAt = clock();
				const settleInboxSubmissions = async (
					items: readonly { readonly payload: unknown }[],
					expectedState: "queued" | "placed",
					checkYield: boolean,
				): Promise<number> => {
					let settledCount = 0;
					for (const item of items) {
						const subId = (item.payload as { readonly submissionId?: string } | null)?.submissionId;
						if (!subId) continue;
						const snap = await readSubmissionRecord(engine, subId);
						if (snap && snap.record.state === expectedState) {
							const preservedAnswerSeq = checkYield
								? await readActiveYieldAnswerSeq(engine.events, streamId, snap.record.runId)
								: undefined;
							await updateSubmissionState(engine, subId, {
								state: preservedAnswerSeq !== undefined ? "done" : "unanswered",
								...(preservedAnswerSeq !== undefined ? { answerSeq: preservedAnswerSeq } : { reason: "aborted" }),
								updatedAt: settledAt,
							});
							settledCount++;
						}
					}
					return settledCount;
				};
				await settleInboxSubmissions(
					await engine.execution.listInbox("stream", streamId, "withdrawn"),
					"queued",
					false,
				);
				if (hadActiveForeground) {
					const afterRuns = await engine.execution.inspect();
					const hasRunningForeground = afterRuns.some(
						(r) =>
							r.streamId === streamId &&
							!r.isBackground &&
							r.handlerName === AGENT_TURN_HANDLER &&
							r.state === "running",
					);
					if (!hasRunningForeground) {
						const activeDeferred = await readActiveDeferredRequest(engine.events, streamId);
						if (activeDeferred && abortedTurnRunIds.has(activeDeferred.runId)) {
							await engine.events.putSnapshot(streamId, DEFERRED_REQUEST_SNAPSHOT_KIND, streamHeadSeq, {
								active: false,
							});
							const activeModels = getModels();
							const deferredModel = activeModels.getModel(activeDeferred.provider, activeDeferred.modelId);
							if (deferredModel) {
								try {
									await activeModels.cancelDeferred(deferredModel, activeDeferred.handle);
								} catch {}
							}
						}
						const settledPlaced = await settleInboxSubmissions(
							await engine.execution.listInbox("stream", streamId, "delivered"),
							"placed",
							true,
						);
						if (settledPlaced > 0) {
							await engine.events.putSnapshot(streamId, YIELD_STATE_SNAPSHOT_KIND, streamHeadSeq, {
								active: false,
							});
						}
						if (hadNonRunningForeground || settledPlaced > 0) {
							combinedSink.emit(streamId, { type: "turn_done" });
						}
					}
				}
			} catch {}
		},

		async reset(streamId, handoff, reason = "reset"): Promise<number> {
			assertWritable("reset");
			const existing = await engine.events.getStream(streamId);
			if (!existing) throw new Error(`Conversation "${streamId}" does not exist`);
			await instance.abort(streamId, "conversation_aborted", { background: true });
			await instance.waitForIdle(streamId);
			let appended!: { readonly firstSeq: number; readonly lastSeq: number; readonly headSeq: number };
			for (let attempt = 0; ; attempt++) {
				const stream = (await engine.events.getStream(streamId))!;
				const nextSeq = stream.nextSeq;
				try {
					appended = await engine.events.append(streamId, [createResetEvent(nextSeq, reason, handoff, clock())], {
						expectedHeadSeq: Math.max(0, nextSeq - 1),
					});
					break;
				} catch (error) {
					if (error instanceof ExpectedHeadMismatchError && attempt < 8) continue;
					throw error;
				}
			}
			for (let attempt = 0; attempt < 8; attempt++) {
				const lock = await engine.events.getRecord<JsonValue>(COMPACTION_STATE_NAMESPACE, streamId);
				const cas = await engine.events.compareAndSetRecord(
					COMPACTION_STATE_NAMESPACE,
					streamId,
					lock?.version ?? null,
					{ resetSeq: appended.lastSeq },
				);
				if (cas.ok) break;
			}
			void publishAppendedRange(streamId, appended.firstSeq - 1, appended.lastSeq);
			return appended.lastSeq;
		},

		async waitForIdle(streamIdOrSignal?: StreamId | AbortSignal, maybeSignal?: AbortSignal): Promise<void> {
			const streamId = typeof streamIdOrSignal === "string" ? streamIdOrSignal : undefined;
			const signal = typeof streamIdOrSignal === "string" ? maybeSignal : streamIdOrSignal;
			for (;;) {
				if (signal?.aborted) throw signal.reason ?? new Error("Aborted");
				const active = (await engine.execution.inspect()).filter(
					(run) => (streamId === undefined || run.streamId === streamId) && run.state !== "terminal",
				);
				if (active.length === 0) return;
				await Promise.all(active.map((run) => engine.execution.waitForRun(run.runId, signal)));
			}
		},

		async closeConversation(streamId): Promise<void> {
			assertWritable("closeConversation");
			await instance.abort(streamId, "conversation_aborted", { background: true });
			const snap = await engine.events.getSnapshot<JsonValue>(streamId, PROVIDER_SESSION_SNAPSHOT_KIND);
			if (snap && typeof snap.value === "string") {
				providerSessions.delete(snap.value);
				try {
					cleanupSessionResources(snap.value);
				} catch {}
			}
		},

		async signal(runId, name, payload, requestId) {
			assertWritable("signal");
			return engine.execution.signal(
				runId,
				name,
				asRequestId(requestId ?? `sig:${globalThis.crypto.randomUUID()}`),
				payload,
			);
		},

		view(streamId, viewOpts) {
			return buildConversationView(engine, streamId, getDefaultConfig(), viewOpts);
		},

		usage(usageOpts) {
			return readAllUsageTotals(engine.events, usageOpts);
		},

		subscribe(streamId, subOpts) {
			return subscribeToConversation(engine, streamId, broadcastSink, eventBus, subOpts);
		},

		transcript(streamId, transcriptOpts) {
			return new ConversationTranscript(engine, streamId, transcriptOpts);
		},

		registerExtension(extension: Extension) {
			assertOpen("registerExtension");
			const previous = registry.allExtensions().find((ext) => ext.name === extension.name);
			const previousHandlers = (previous?.handlers ?? []).filter((h) => handlers.has(h.name));
			for (const h of previousHandlers) {
				handlers.unregister(h.name);
			}
			let added: string[] = [];
			try {
				added = registerExtensionHandlers(extension.handlers);
				registry.register(extension);
			} catch (error) {
				for (const name of added) {
					handlers.unregister(name);
				}
				for (const h of previousHandlers) {
					try {
						handlers.register(h as unknown as RunHandler<JsonValue, JsonValue>);
					} catch {}
				}
				throw error;
			}
		},

		unregisterExtension(name: string) {
			assertOpen("unregisterExtension");
			const existing = registry.allExtensions().find((ext) => ext.name === name);
			for (const handler of existing?.handlers ?? []) {
				handlers.unregister(handler.name);
			}
			return registry.unregister(name);
		},

		inspect: () => engine.execution.inspect(),
		async resume() {
			assertWritable("resume");
			return engine.execution.resume();
		},
		async wake() {
			assertWritable("wake");
			const res = await engine.execution.wake();
			notifyWake(res);
			return res;
		},
		onWake(listener) {
			wakeListeners.add(listener);
			return () => {
				wakeListeners.delete(listener);
			};
		},

		close() {
			if (closePromise) return closePromise;
			closed = true;
			unsubEngineWake();
			unsubRegistry();
			wakeListeners.clear();
			if (externalEngine) {
				handlers.release();
			}
			closePromise = (async () => {
				try {
					await resolved.close();
				} finally {
					await presetResult.close();
					for (const sessionId of providerSessions) {
						try {
							cleanupSessionResources(sessionId);
						} catch {}
					}
					providerSessions.clear();
				}
			})();
			return closePromise;
		},
	};

	instanceRef = instance;
	try {
		for (const ext of registry.allExtensions()) {
			if (ext.init) await ext.init(instance);
		}
		if (!readOnly && durable) await engine.execution.resume();
	} catch (error) {
		await instance.close();
		throw error;
	}

	return instance;
}
