import { createTypedMetrics, defineTelemetrySchema, type TelemetryContext, type TelemetrySpan } from "@evu/telemetry";

export const AGENT_TELEMETRY_SCHEMA = defineTelemetrySchema({
	version: 1,
	spans: {
		"evu.agent.submit": {
			description: "Agent conversation submission admission",
			parents: { kind: "any" },
			startAttributes: {
				"evu.stream_id": {
					type: "string",
					required: true,
					description: "Conversation stream identifier",
					cardinality: "high",
				},
				"evu.submission_kind": { type: "string", required: true, description: "Submission kind", cardinality: "low" },
			},
			endAttributes: {
				"evu.run_id": { type: "string", description: "Target run identifier", cardinality: "high" },
			},
			status: { default: "ok", errorWhen: "Submission is rejected or fails" },
		},
		"evu.agent.run": {
			description: "Durable agent turn execution run",
			parents: { kind: "any" },
			startAttributes: {
				"evu.stream_id": {
					type: "string",
					required: true,
					description: "Conversation stream identifier",
					cardinality: "high",
				},
				"evu.run_id": { type: "string", required: true, description: "Engine run identifier", cardinality: "high" },
			},
			endAttributes: {
				"evu.status": { type: "string", description: "Terminal run status", cardinality: "low" },
			},
			events: {
				submission: {
					description: "Inbox submissions placed into conversation history",
					attributes: {
						"evu.count": { type: "number", required: true, description: "Number of placed submissions" },
					},
				},
				report: {
					description: "Non-fatal agent runtime report emitted",
					attributes: {
						"evu.report_type": { type: "string", required: true, description: "Report category", cardinality: "low" },
					},
				},
				checkpoint: {
					description: "Parked tool checkpoint recorded",
					attributes: {
						"tool.name": { type: "string", required: true, description: "Tool name", cardinality: "low" },
					},
				},
			},
			status: { default: "ok", errorWhen: "Agent turn fails or throws" },
		},
		"evu.agent.turn": {
			description: "Single model-and-tools step within an agent turn",
			parents: { kind: "spans", spans: ["evu.agent.run"] },
			startAttributes: {
				"evu.stream_id": {
					type: "string",
					required: true,
					description: "Conversation stream identifier",
					cardinality: "high",
				},
				"evu.step": { type: "number", required: true, description: "Zero-based step index" },
			},
			endAttributes: {},
			status: { default: "ok", errorWhen: "Turn step fails" },
		},
		"evu.agent.model": {
			description: "Provider model streaming request",
			parents: { kind: "spans", spans: ["evu.agent.turn", "evu.agent.run"] },
			startAttributes: {
				"evu.stream_id": {
					type: "string",
					required: true,
					description: "Conversation stream identifier",
					cardinality: "high",
				},
				"evu.step": { type: "number", required: true, description: "Zero-based step index" },
				"evu.provider": { type: "string", required: true, description: "Model provider", cardinality: "low" },
				"evu.model": { type: "string", required: true, description: "Model identifier", cardinality: "low" },
			},
			endAttributes: {},
			status: { default: "ok", errorWhen: "Model request fails" },
		},
		"evu.agent.tool": {
			description: "Agent tool invocation",
			parents: { kind: "spans", spans: ["evu.agent.turn", "evu.agent.run", "evu.agent.tool"] },
			startAttributes: {
				"evu.stream_id": {
					type: "string",
					required: true,
					description: "Conversation stream identifier",
					cardinality: "high",
				},
				"tool.name": { type: "string", required: true, description: "Tool name", cardinality: "low" },
				"tool.call_id": { type: "string", required: true, description: "Tool call identifier", cardinality: "high" },
				"tool.caller": { type: "string", required: true, description: "Tool caller kind", cardinality: "low" },
			},
			endAttributes: {
				"tool.is_error": { type: "boolean", description: "Whether tool returned an error result" },
			},
			status: { default: "ok", errorWhen: "Tool execution throws" },
		},
		"evu.agent.compaction": {
			description: "Conversation context compaction run",
			parents: { kind: "any" },
			startAttributes: {
				"evu.stream_id": {
					type: "string",
					required: true,
					description: "Conversation stream identifier",
					cardinality: "high",
				},
				"evu.reason": { type: "string", required: true, description: "Compaction reason", cardinality: "low" },
			},
			endAttributes: {
				"evu.compacted": { type: "boolean", description: "Whether compaction committed a summary" },
			},
			status: { default: "ok", errorWhen: "Compaction fails" },
		},
	},
	metrics: {
		"evu.agent.runs.active": {
			kind: "upDownCounter",
			unit: "{run}",
			description: "Currently executing agent turn runs",
			attributes: {},
		},
		"evu.agent.phase.duration": {
			kind: "histogram",
			unit: "ms",
			description: "Duration of agent execution phases",
			attributes: {
				"evu.phase": {
					type: "string",
					required: true,
					values: ["turn", "model", "tool", "compaction"],
					description: "Execution phase name",
					cardinality: "low",
				},
			},
		},
		"evu.agent.reports": {
			kind: "counter",
			unit: "{report}",
			description: "Count of non-fatal agent reports",
			attributes: {
				"evu.report_type": { type: "string", required: true, description: "Report category", cardinality: "low" },
			},
		},
	},
});

export interface AgentTelemetryInstruments {
	readonly activeRuns: { add(value: number): void };
	readonly phaseDuration: {
		record(value: number, attributes: { readonly "evu.phase": "turn" | "model" | "tool" | "compaction" }): void;
	};
	readonly reports: { add(value: number, attributes: { readonly "evu.report_type": string }): void };
}

export function createAgentTelemetryMetrics(
	telemetry: TelemetryContext | undefined,
): AgentTelemetryInstruments | undefined {
	if (!telemetry?.metrics) return undefined;
	const typed = createTypedMetrics(telemetry.metrics, [AGENT_TELEMETRY_SCHEMA]);
	return {
		activeRuns: typed.upDownCounter("evu.agent.runs.active"),
		phaseDuration: typed.histogram("evu.agent.phase.duration"),
		reports: typed.counter("evu.agent.reports"),
	};
}

export function recordAgentSpanEvent(
	telemetry: TelemetryContext | undefined,
	name: string,
	attributes?: Record<string, string | number | boolean>,
): void {
	if (telemetry && "addEvent" in telemetry && typeof (telemetry as TelemetrySpan).addEvent === "function") {
		(telemetry as TelemetrySpan).addEvent(name, attributes);
	}
}
