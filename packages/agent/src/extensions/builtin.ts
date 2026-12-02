import { Type } from "@evu/ai";
import type { JsonValue } from "@evu/core/json";
import { asStreamId, type StreamId } from "@evu/engine";
import { AssistantEntry, createUserEvent } from "../history/entries.ts";
import { defineExtension, defineTool } from "./registry.ts";
import { rankDocuments, resolveLocalSchemaRef, type SearchDocument } from "../history/search.ts";
import { readAgentConfigSnapshot, writeAgentConfig } from "../history/snapshots.ts";
import { AGENT_TURN_HANDLER } from "../turn/submissions.ts";
import type { Extension, ImageProcessorLike, ModelRef, ToolRegistration, TurnOutput } from "../types.ts";

export const TOOL_SEARCH_TOOL_NAME = "tool_search";
export const DEFAULT_TOOL_SEARCH_LIMIT = 8;

export interface ToolSearchDetails {
	readonly loaded: readonly string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function collectSchemaTerms(value: unknown, root: unknown, terms: string[], visited: Set<unknown>): void {
	if (!isRecord(value) || visited.has(value)) return;
	visited.add(value);
	if (typeof value.$ref === "string") {
		collectSchemaTerms(resolveLocalSchemaRef(value.$ref, root), root, terms, visited);
	}
	if (typeof value.description === "string") terms.push(value.description);
	if (isRecord(value.properties)) {
		for (const [key, child] of Object.entries(value.properties)) {
			terms.push(key);
			collectSchemaTerms(child, root, terms, visited);
		}
	}
	collectSchemaTerms(value.items, root, terms, visited);
	for (const key of ["anyOf", "oneOf", "allOf"]) {
		if (Array.isArray(value[key])) {
			for (const child of value[key]) collectSchemaTerms(child, root, terms, visited);
		}
	}
}

function toSearchDocument(tool: ToolRegistration): SearchDocument {
	const parts = [tool.description];
	collectSchemaTerms(tool.parameters, tool.parameters, parts, new Set());
	return {
		name: tool.name,
		text: parts.filter((part) => part.trim() !== "").join(" "),
		...(tool.namespace
			? {
					namespaceText: [tool.namespace.name, tool.namespace.description, tool.namespace.instructions]
						.filter(Boolean)
						.join(" "),
				}
			: {}),
	};
}

export function createToolSearchTool() {
	return defineTool({
		name: TOOL_SEARCH_TOOL_NAME,
		description: "Searches deferred tool metadata with BM25 and exposes matching tools for the next model call.",
		parameters: Type.Object({
			query: Type.String({ description: "Search query for deferred tools." }),
			limit: Type.Optional(Type.Number({ description: "Maximum number of tools to return. Defaults to 8." })),
		}),
		callers: ["model"],
		replay: "safe",
		async execute({ query, limit }, api) {
			if (query.trim() === "") throw new Error("query must not be empty");
			const count = limit ?? DEFAULT_TOOL_SEARCH_LIMIT;
			if (!Number.isInteger(count) || count <= 0) throw new Error("limit must be a positive integer");
			const config = await api.getAgentConfig();
			const offered = new Set(
				api.activeTools ?? api.registry.toolsForCaller("model", config.activeTools, false).map((t) => t.name),
			);
			const explicitDeferred = config.deferredTools ? new Set(config.deferredTools) : undefined;
			const rawCeiling = readAllowedTools(config.metadata);
			const allowedCeiling = rawCeiling ? new Set(rawCeiling) : undefined;
			const deferred = api.registry.tools.filter((t) => {
				if (!t.callers.includes("model") || offered.has(t.name)) return false;
				if (allowedCeiling && !allowedCeiling.has(t.name)) return false;
				return explicitDeferred ? explicitDeferred.has(t.name) : t.deferred;
			});
			const loaded = rankDocuments(query, deferred.map(toSearchDocument), count);
			let text = "No matching tools found.";
			if (loaded.length > 0) {
				const lines = loaded.map((name) => {
					const summary = deferred.find((t) => t.name === name)!.description;
					return `- ${name}: ${summary.trim().split(/\r?\n/)[0]}`;
				});
				text = `Loaded ${loaded.length} tool${loaded.length === 1 ? "" : "s"}. They are available from your next call:\n${lines.join("\n")}`;
			}
			const details: ToolSearchDetails = { loaded };
			return {
				output: [{ type: "text", text }],
				details: { loaded: [...details.loaded] },
				...(loaded.length > 0 ? { control: { addTools: loaded } } : {}),
			};
		},
	});
}

export function toolSearchExtension(): Extension {
	return defineExtension({
		name: "tool-search",
		tools: [createToolSearchTool()],
	});
}

export const createToolSearchExtension = toolSearchExtension;

export function fitImagesExtension(processor: ImageProcessorLike): Extension {
	return defineExtension({
		name: "fit-images",
		toolHooks: [
			{
				async afterTool(call, result, api) {
					if (call.parentCallId !== undefined || !result.output?.some((block) => block.type === "image")) {
						return undefined;
					}
					const { fitImages, imageLimits } = await import("@evu/images/fit");
					const config = await api.getAgentConfig();
					const model = config.model ? api.models.getModel(config.model.provider, config.model.modelId) : undefined;
					const fitted = await fitImages(result.output, imageLimits(model), processor);
					if (fitted.kind === "unchanged") return undefined;
					if (fitted.notes.length === 0) return { ...result, output: fitted.content };
					return {
						...result,
						output: fitted.content,
						diagnostics: [
							...(result.diagnostics ?? []),
							{ severity: "info", code: "image", message: fitted.notes.join(" ") },
						],
					};
				},
			},
		],
	});
}

export const createFitImagesExtension = fitImagesExtension;

export interface SubagentExtensionOptions {
	readonly toolName?: string;
	readonly defaultModel?: ModelRef;
	readonly defaultSystemPrompt?: string;
	readonly allowedTools?: readonly string[];
	readonly maxDepth?: number;
}

export function readAllowedTools(
	metadata: Readonly<Record<string, JsonValue>> | undefined,
): readonly string[] | undefined {
	const raw = metadata?.allowedTools;
	return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === "string") : undefined;
}

function intersectToolLists(...lists: readonly (readonly string[] | undefined)[]): readonly string[] | undefined {
	let allowed: Set<string> | undefined;
	for (const list of lists) {
		if (list === undefined) continue;
		allowed = allowed === undefined ? new Set(list) : new Set(list.filter((name) => allowed!.has(name)));
	}
	return allowed ? [...allowed] : undefined;
}

const DEFAULT_SUBAGENT_MAX_DEPTH = 8;

export function subagentExtension(options: SubagentExtensionOptions = {}): Extension {
	const toolName = options.toolName ?? "subagent";
	const maxDepth = options.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH;
	if (!Number.isSafeInteger(maxDepth) || maxDepth < 0) {
		throw new RangeError(`subagentExtension maxDepth must be a non-negative safe integer; got ${maxDepth}`);
	}
	return defineExtension({
		name: "subagent",
		tools: [
			defineTool({
				name: toolName,
				description:
					"Spawns an isolated child agent conversation to complete a focused task and returns its final response.",
				parameters: Type.Object({
					task: Type.String({ description: "Clear task instructions for the subagent." }),
					systemPrompt: Type.Optional(Type.String({ description: "Optional system prompt override." })),
					tools: Type.Optional(Type.Array(Type.String(), { description: "Optional subset of tool names." })),
					background: Type.Optional(Type.Boolean({ description: "Run asynchronously without waiting." })),
				}),
				callers: ["model"],
				replay: "safe",
				async execute({ task, systemPrompt, tools, background }, api, call): Promise<import("../types.ts").ToolResult> {
					if (call.checkpoint && typeof call.checkpoint === "object" && !Array.isArray(call.checkpoint)) {
						const cp = call.checkpoint as unknown as {
							readonly childStreamId: StreamId;
							readonly runId: import("@evu/engine").RunId;
							readonly children?: readonly {
								readonly runId: import("@evu/engine").RunId;
								readonly outcome: import("@evu/engine").RunOutcome<Pick<TurnOutput, "lastAssistantSeq">>;
							}[];
						};
						const ended = cp.children?.find((c) => c.runId === cp.runId)?.outcome;
						if (ended?.status === "failed") {
							return {
								isError: true,
								output: [{ type: "text", text: `Subagent failed: ${ended.error.message}` }],
								details: { childStreamId: cp.childStreamId, runId: cp.runId, background: false, status: "failed" },
							};
						}
						if (ended?.status === "cancelled") {
							return {
								isError: true,
								output: [{ type: "text", text: `Subagent cancelled: ${ended.reason}` }],
								details: { childStreamId: cp.childStreamId, runId: cp.runId, background: false, status: "cancelled" },
							};
						}
						const lastAssistantSeq = ended?.value?.lastAssistantSeq;
						const [entry] =
							typeof lastAssistantSeq === "number"
								? await api.events.read(cp.childStreamId, {
										afterSeq: lastAssistantSeq - 1,
										upToSeq: lastAssistantSeq,
										types: [AssistantEntry.type],
									})
								: [];
						const lastAssistant =
							entry && AssistantEntry.decode(entry).model?.find((message) => message.role === "assistant");
						const text = lastAssistant?.content
							.filter((block) => block.type === "text")
							.map((block) => block.text)
							.join("\n")
							.trim();
						return {
							output: [{ type: "text", text: text || "(subagent completed with empty response)" }],
							details: { childStreamId: cp.childStreamId, runId: cp.runId, background: false, status: "completed" },
						};
					}

					const parentStream = await api.events.getStream(api.streamId);
					const currentDepth =
						typeof parentStream?.metadata?.depth === "number" && Number.isInteger(parentStream.metadata.depth)
							? parentStream.metadata.depth
							: 0;
					if (currentDepth >= maxDepth) {
						return {
							isError: true,
							output: [{ type: "text", text: `Subagent max depth (${maxDepth}) exceeded.` }],
							diagnostics: [{ severity: "error", code: "max_depth_exceeded", message: String(maxDepth) }],
						};
					}

					const parentConfig = await api.getAgentConfig();
					const parentRawSnap = await readAgentConfigSnapshot(api.events, api.streamId);
					const childStreamId: StreamId = asStreamId(
						call.invocationKey
							? `${api.streamId}:sub:${api.runId}:${call.invocationKey}:${call.callId}`
							: `${api.streamId}:sub:${api.runId}:${call.callId}`,
					);
					let childStream = await api.events.getStream(childStreamId);
					if (!childStream) {
						childStream = await api.events.createStream(childStreamId, {
							ownerRunId: api.runId,
							metadata: {
								parentStreamId: api.streamId,
								parentRunId: api.runId,
								role: "subagent",
								depth: currentDepth + 1,
							},
						});
					}
					if (childStream.nextSeq === 1) {
						const parentScope = parentConfig.modelTools ?? parentConfig.activeTools;
						const parentDelegatable = parentScope
							? [...new Set([...parentScope, ...(parentConfig.unlockedTools ?? [])])]
							: undefined;
						const parentEffectiveTools =
							parentDelegatable ??
							api.activeTools ??
							api.registry.toolsForCaller("model", undefined, false).map((t) => t.name);
						const childCeiling = intersectToolLists(
							options.allowedTools,
							readAllowedTools(parentConfig.metadata),
							parentDelegatable ?? (tools !== undefined ? parentEffectiveTools : undefined),
							tools,
						);
						const childActiveTools = parentDelegatable !== undefined || tools !== undefined ? childCeiling : undefined;
						const childDeferredTools =
							parentConfig.deferredTools !== undefined
								? intersectToolLists(parentConfig.deferredTools, childCeiling)
								: null;
						const {
							modelTools: _parentModelTools,
							unlockedTools: _parentUnlockedTools,
							deferredTools: _parentDeferredTools,
							...inheritedConfig
						} = parentConfig;
						const childConfig: Record<string, unknown> = {
							...inheritedConfig,
							...Object.fromEntries(Object.entries(parentRawSnap).filter(([, v]) => v === null)),
							modelTools: null,
							unlockedTools: null,
							deferredTools: childDeferredTools,
							...(options.defaultModel ? { model: options.defaultModel } : {}),
							...(systemPrompt !== undefined
								? { systemPrompt }
								: options.defaultSystemPrompt !== undefined
									? { systemPrompt: options.defaultSystemPrompt }
									: {}),
							...(childActiveTools !== undefined ? { activeTools: childActiveTools } : {}),
							...(childCeiling !== undefined
								? { metadata: { ...(parentConfig.metadata ?? {}), allowedTools: [...childCeiling] } }
								: {}),
						};
						await writeAgentConfig(api.events, childStreamId, childConfig, 0);
						await api.events.append(childStreamId, [createUserEvent(task, childStream.createdAt)]);
					}

					const handle = await api.spawnChild(
						AGENT_TURN_HANDLER,
						{ streamId: childStreamId },
						{
							streamId: childStreamId,
							isBackground: background ?? false,
						},
					);

					if (background) {
						return {
							output: [{ type: "text", text: `Started background subagent run ${handle.runId} on ${childStreamId}.` }],
							details: { childStreamId, runId: handle.runId, background: true, status: "running" },
						};
					}

					return {
						park: {
							kind: "wait",
							on: [handle.runId],
							policy: "allSettled",
							checkpoint: { childStreamId, runId: handle.runId },
						},
					};
				},
			}),
		],
	});
}

export const createSubagentExtension = subagentExtension;
