import { createTypedMetrics, defineTelemetrySchema, type TelemetryContext, type TelemetrySpan } from "@evu/telemetry";

export const ENGINE_STEP_SPAN = "evu.engine.step";

export const ENGINE_TELEMETRY_SCHEMA = defineTelemetrySchema({
	version: 2,
	spans: {
		"evu.engine.run": {
			description: "Durable engine run execution attempt",
			parents: { kind: "any" },
			startAttributes: {
				"evu.run_id": { type: "string", required: true, description: "Engine run identifier", cardinality: "high" },
				"evu.stream_id": {
					type: "string",
					required: true,
					description: "Target stream identifier",
					cardinality: "high",
				},
				"evu.handler": {
					type: "string",
					required: true,
					description: "Registered run handler name",
					cardinality: "low",
				},
				"evu.restart_count": { type: "number", required: false, description: "Restart count of the run" },
			},
			endAttributes: {
				"evu.outcome": { type: "string", description: "Final outcome status", cardinality: "low" },
			},
			events: {
				"run.suspend": {
					description: "Run suspended awaiting timer, signal, gate, or child runs",
					attributes: {
						"evu.next_state": {
							type: "string",
							required: true,
							description: "Next suspended run state",
							cardinality: "low",
						},
					},
				},
				"run.fault": {
					description: "Run faulted due to divergence, duplicate key, or migration failure",
					attributes: {
						"evu.error": { type: "string", required: true, description: "Fault message", cardinality: "high" },
					},
				},
				"step.commit": {
					description: "Successful step outcome committed to journal",
					attributes: {
						"evu.step_key": { type: "string", required: true, description: "Scoped step key", cardinality: "high" },
					},
				},
				"step.replay": {
					description: "Step outcome replayed from journal",
					attributes: {
						"evu.step_key": { type: "string", required: true, description: "Scoped step key", cardinality: "high" },
					},
				},
			},
			status: { default: "ok", errorWhen: "Run faults or fails unexpectedly" },
		},
		[ENGINE_STEP_SPAN]: {
			description: "Engine step callback execution",
			parents: { kind: "spans", spans: ["evu.engine.run"] },
			startAttributes: {
				"evu.run_id": { type: "string", required: true, description: "Engine run identifier", cardinality: "high" },
				"evu.step_key": { type: "string", required: true, description: "Scoped step key", cardinality: "high" },
				"evu.step_kind": { type: "string", required: true, description: "Step kind", cardinality: "low" },
			},
			endAttributes: {},
			status: { default: "ok", errorWhen: "Step fails or throws an unrecoverable error" },
		},
	},
	metrics: {
		"evu.engine.runs.active": {
			kind: "upDownCounter",
			unit: "{run}",
			description: "Currently executing engine runs",
			attributes: {
				"evu.handler": {
					type: "string",
					required: false,
					description: "Registered run handler name",
					cardinality: "low",
				},
			},
		},
		"evu.engine.step.duration": {
			kind: "histogram",
			unit: "ms",
			description: "Duration of executed engine steps",
			attributes: {
				"evu.step_kind": { type: "string", required: false, description: "Step kind", cardinality: "low" },
				"evu.step_status": { type: "string", required: false, description: "Step outcome status", cardinality: "low" },
			},
		},
		"evu.engine.faults": {
			kind: "counter",
			unit: "{fault}",
			description: "Count of engine run faults",
			attributes: {
				"evu.handler": {
					type: "string",
					required: false,
					description: "Registered run handler name",
					cardinality: "low",
				},
			},
		},
	},
});

export interface EngineTelemetryInstruments {
	readonly activeRuns: { add(value: number, attributes?: { readonly "evu.handler"?: string }): void };
	readonly stepDuration: {
		record(
			value: number,
			attributes?: { readonly "evu.step_kind"?: string; readonly "evu.step_status"?: string },
		): void;
	};
	readonly faults: { add(value: number, attributes?: { readonly "evu.handler"?: string }): void };
}

export function createEngineTelemetryMetrics(
	telemetry: TelemetryContext | undefined,
): EngineTelemetryInstruments | undefined {
	if (!telemetry?.metrics) return undefined;
	const typed = createTypedMetrics(telemetry.metrics, [ENGINE_TELEMETRY_SCHEMA]);
	return {
		activeRuns: typed.upDownCounter("evu.engine.runs.active"),
		stepDuration: typed.histogram("evu.engine.step.duration"),
		faults: typed.counter("evu.engine.faults"),
	};
}

export function recordSpanEvent(
	telemetry: TelemetryContext | undefined,
	name: string,
	attributes?: Record<string, string | number | boolean>,
): void {
	if (telemetry && "addEvent" in telemetry && typeof (telemetry as TelemetrySpan).addEvent === "function") {
		(telemetry as TelemetrySpan).addEvent(name, attributes);
	}
}
