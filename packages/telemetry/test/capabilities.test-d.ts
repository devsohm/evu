import type { InMemoryTelemetryContext, TelemetryMetrics, TelemetryPropagation } from "../src/index.ts";

type Check<T extends true> = T;
export type MetricsContract = Check<InMemoryTelemetryContext["metrics"] extends TelemetryMetrics ? true : false>;
export type PropagationContract = Check<
	InMemoryTelemetryContext["propagation"] extends TelemetryPropagation ? true : false
>;
