# Telemetry specification

## Entry points

`@evu/telemetry` exports runtime contracts, schemas, disabled adapters, and the memory adapter. `@evu/telemetry/conformance` exports adapter cases and fixture types. The root runtime has no external dependencies.

## Context and span lifecycle

`TelemetryContext.startSpan(options, callback)` returns a promise and invokes the callback synchronously, exactly once. The callback receives a `TelemetrySpan`, which also starts child spans. `SpanOptions` contains `name`, optional `attributes`, and optional `links`.

A normal return or fulfilled promise produces an `ok` status unless an explicit status was set. With valid instrumentation data, a synchronous throw or asynchronous rejection preserves the callback's rejection value.

| Span method                    | Behavior                                                    |
| ------------------------------ | ----------------------------------------------------------- |
| `startSpan(options, callback)` | Starts a child while the parent is active.                  |
| `setAttributes(attributes)`    | Merges defined values. Later values replace earlier values. |
| `addEvent(name, attributes?)`  | Appends an event in call order.                             |
| `setStatus(status)`            | Sets the explicit status. The last successful call wins.    |
| `addLink(link)`                | Appends a relationship without changing the parent.         |

Recording methods are synchronous. Callers supply trusted typed inputs; behavior for malformed inputs is unspecified. After settlement, recording calls have no effect. A settled span's `startSpan()` still executes the child callback and preserves its result, but records no child.

Getter failures while reading attributes, links, status, or propagation data pass to the caller. The metric recorder retains supplied numeric values and histogram boundaries without filtering. Validate data before passing it to the adapter when it comes from an untrusted source.

`SpanStatus` is `{ status: "ok" }` or `{ status: "error", error?: { name, message } }`. Explicit status survives a later callback rejection. A returned error result is ordinary data until the caller sets an error status.

`AttributeValue` accepts strings, numbers, booleans, and readonly arrays of each scalar type. `SpanAttributes` maps names to values or `undefined`. Undefined values are ignored. The memory adapter copies arrays and returns detached snapshots.

Callers pass parent contexts explicitly. There is no global current span and no public `end()` method.

Contexts expose optional `metrics` and `propagation` capabilities. Child spans and extracted parents carry the same adapter objects. Inactive descendants keep these capabilities even though they record no spans. A completed span can therefore retain its adapter. Applications own root adapters; invocation contexts carry callback spans. A tracing-only adapter can implement `startSpan()` without metrics or propagation.

## Propagation and links

`TelemetryPropagation` is an optional adapter capability. `inject(context)` returns a detached `TelemetryCarrier` or `undefined` for an unknown context. `extract(carrier)` returns a receiver-owned parent context. Missing or unknown carriers fall back to the receiver's root. Recognized identity fields are opaque strings.

`TelemetryCarrier` is `Record<string, string>`. Its encoding belongs to the adapter. Transport code serializes carriers, not contexts or spans. Injection and extraction are synchronous. Transport owners enforce carrier size limits. Correlation data grants no identity, permissions, or ownership.

`SpanLink` contains a target `context` and optional `attributes`. Links append in order and copy their attributes. Known settled targets remain injectable and linkable. Unknown targets are ignored. A settled source accepts no additional links.

## Measurements

`TelemetryMetrics` is an optional adapter capability:

| Factory                         | Instrument method                      | Accepted values             |
| ------------------------------- | -------------------------------------- | --------------------------- |
| `counter(name, options?)`       | `add(value, attributes?)`              | Finite, nonnegative values. |
| `upDownCounter(name, options?)` | `add(value, attributes?)`              | Finite signed values.       |
| `histogram(name, options?)`     | `record(value, attributes?, context?)` | Finite signed values.       |

`InstrumentOptions` contains optional `description` and `unit` strings. `HistogramOptions` adds optional `boundaries`. Boundaries must be finite and strictly increasing. They are hints for the adapter's aggregation policy.

The optional histogram context identifies an exemplar span. An absent or unknown context produces a null exemplar in the memory adapter. Counter methods have no typed context argument.

Factories and recording methods are synchronous. Callers supply finite values, nonnegative counter increments, and valid instrument metadata. Malformed input behavior is unspecified.

Metric attributes use bounded, low-cardinality values. The low-level API does not inspect application meaning or filter sensitive values automatically.

## Disabled adapters

`NOOP_TELEMETRY_CONTEXT` uses one shared frozen span. It preserves callback timing, results, and rejection identity without reading diagnostic payloads.

`NOOP_TELEMETRY_PROPAGATION.inject()` returns `undefined`. Its `extract()` returns `NOOP_TELEMETRY_CONTEXT`. Neither method inspects its arguments.

`NOOP_TELEMETRY_METRICS` returns shared frozen instruments. Their methods inspect and retain no arguments.

## Memory adapter

`InMemoryTelemetryContext` implements `TelemetryContext`, `TelemetryPropagation`, `TelemetryMetrics`, and `TelemetryStore`. Each instance creates a UUID scope with `crypto.randomUUID()`. Span IDs start at one and increase within that scope.

The adapter's carrier uses `evu-memory-scope`, `evu-memory-span`, and `evu-memory-trace`. These keys belong to this codec. Other adapters may use another encoding. Extraction requires strings for all three fields and does not impose a UUID or numeric format on external identities.

A same-scope carrier produces a numeric local parent ID. A different scope retains the parent carrier with a null local parent ID. Extracted contexts remain valid after the original span settles. They can record continuation under the saved identity. Calling `startSpan()` on the settled span object itself remains inert for recording.

`getSpans()` returns detached `RecordedTelemetrySpan` records in start order:

- Numeric `id` and nullable local `parentId`.
- Carrier-shaped `context` and nullable `parentContext`.
- Ordered `links`, `events`, and merged `attributes`.
- Current `status` and `settled` flag.
- An `endSequence` assigned on settlement.

Roots have null parent fields. Remote children have a null `parentId` and non-null `parentContext`. `RecordedTelemetryEvent` contains `name` and copied `attributes`. `RecordedTelemetryLink` contains a target carrier and copied `attributes`.

`getMetrics()` returns detached `RecordedTelemetryMeasurement` records in call order. Each record contains `kind`, `name`, optional instrument metadata, `value`, copied `attributes`, and a nullable exemplar `context`. The adapter keeps a measurement log, not aggregated counters or histogram buckets.

Stored snapshots include wall-clock start and end times. Event times are relative to span start and use a monotonic clock. Normalized `getSpans()` results omit these timing fields. The memory adapter has no storage bound or flush operation. Applications own the recording scope's lifetime.

`telemetryNow()` adds monotonic elapsed time to a wall-clock origin and rounds to microseconds. It keeps that origin while the result is within ten milliseconds of `Date.now()`. A larger difference resets the origin to follow the wall clock.

## Schemas

`TelemetrySchemaDefinition` contains a version, span definitions, and optional metric definitions. `defineTelemetrySchema()` returns its argument unchanged. Schemas are serializable data and perform no runtime validation.

A span definition contains its description, parent rule, start attributes, end attributes, optional events, and status description. Parent rules are `any`, `root_or_external`, or `spans` with a list of names. They describe intent and are not enforced by the adapter.

Start and event attributes declare whether they are required. End attributes are optional. Both sets occupy the same recorded attribute bag. End attributes may be written any time before settlement.

Attribute metadata contains a description and optional sensitivity, cardinality, and examples. Scalars can declare `values`; arrays can declare `elementValues`. These declarations constrain inferred TypeScript types.

`createTypedSpanStarter(context, schemas)` constrains span names, attributes, and events. Its callback receives a schema-specific span and a child starter bound to that span. It rejects duplicate literal names, unknown keys, missing required attributes, invalid closed-set values, and undeclared events at compile time. Narrow union-valued names before selecting their attributes. The helper does not inspect or retain schemas at runtime.

`TelemetryMetricDefinition` declares its description, kind, attributes, optional unit, and histogram boundaries. Only histograms declare boundaries. Metric attributes permit `cardinality: "low"` and reject `"high"`.

`createTypedMetrics(adapter, schemas)` constrains instrument names, kinds, and measurement arguments at compile time. It collects definitions at runtime and forwards the selected definition to each factory. It retains that metadata and does not validate measurement attributes at runtime.

```ts
import { createTypedMetrics, defineTelemetrySchema, InMemoryTelemetryContext } from "@evu/telemetry";

const schema = defineTelemetrySchema({
	version: 1,
	spans: {},
	metrics: {
		completed: {
			kind: "counter",
			description: "Completed operations",
			attributes: {
				result: { type: "string", values: ["ok", "error"], required: true, description: "Outcome" },
			},
		},
	},
} as const);
const adapter = new InMemoryTelemetryContext();
createTypedMetrics(adapter, [schema]).counter("completed").add(1, { result: "ok" });
console.log(adapter.getMetrics()[0].value);
```

```text
1
```

Schema type helpers include `TelemetrySchemaSpanName`, `TelemetrySchemaSpanStartAttributes`, `TelemetrySchemaSpanEndAttributes`, `TelemetrySchemaSpanEventName`, `TelemetrySchemaSpanEventAttributes`, `SchemaTelemetrySpan`, `TelemetrySchemaSpanUnion`, and `TypedSpanStarter`.

Attribute helpers are `InferStartAttributes`, `InferOptionalAttributes`, `InferEventAttributes`, `InferRequiredAndOptionalAttributes`, and `ExactTelemetryAttributes`. Metric views are `SchemaTelemetryCounter`, `SchemaTelemetryHistogram`, and `TypedTelemetryMetrics`.

## Adapter tests

`createTelemetryAdapterConformance(factory)` returns grouped cases. Each case acquires one fresh `TelemetryAdapterFixture` and disposes it asynchronously. The fixture supplies `context` and `getSpans()`.

Optional `propagation` enables JSON, fallback, and multi-hop checks. Optional `metrics` requires `getMetrics()` and enables ordered measurement, exemplar, and input-copy checks. All fixtures check links and span lifecycle behavior.

The suite checks result preservation, rejection identity, status precedence, recording order, post-settlement behavior, parent relationships, and links. `TelemetryAdapterFixtureFactory` and `TelemetryAdapterConformanceCase` describe factories and cases. Snapshot readers may flush their backend before returning.

## Stored queries

`getTrace(traceId)` returns settled spans ordered by start time, then span ID. `findTraces(query?)` groups settled spans by trace ID. Supply a positive page size; the default is 20. Traces are ordered by earliest start time descending, then trace ID ascending. IDs use ordinal string ordering. A continuation cursor preserves that order. Keep query filters unchanged across pages.

Name and inclusive start-time filters use the earliest span. `errors: true` matches an error anywhere in the trace. Attribute equalities must all match the same span and distinguish booleans from numbers. Returned data is detached from the recorder.

Queries do not wait for running spans. A finished child can appear before its parent finishes. Later queries can include that parent and use its earlier start time. Each request reads the records available at that time, so late completion or retention can change page boundaries.

`findMetrics(query)` selects a metric name, inclusive interval bounds and optional scalar attribute equalities. The memory adapter returns count-one rows, with each measurement assigned to a ten-second interval. Other adapters can aggregate count, sum, minimum and maximum.

`renderTrace(spans)` renders a chronological forest. Missing parents become roots. Duplicate global span IDs are merged. Events and cross-trace links appear beneath their span; links are printed without following them.
