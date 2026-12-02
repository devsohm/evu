import { asRequestId, asRunId, asStepKey, asStreamId, type EvuEngine, type StreamId } from "../types.ts";

export interface EngineBenchmarkScaleSpec {
	readonly streams: number;
	readonly eventsPerStream: number;
	readonly runs: number;
}

export const ENGINE_BENCHMARK_SCALES = {
	small: { streams: 4, eventsPerStream: 20, runs: 4 },
	medium: { streams: 16, eventsPerStream: 100, runs: 16 },
	large: { streams: 50, eventsPerStream: 500, runs: 50 },
} as const satisfies Record<string, EngineBenchmarkScaleSpec>;

export type EngineBenchmarkScale = keyof typeof ENGINE_BENCHMARK_SCALES | EngineBenchmarkScaleSpec;

export interface EngineBenchmarkMetric {
	readonly name: string;
	readonly operations: number;
	readonly elapsedMs: number;
	readonly opsPerSec: number;
	readonly avgMs: number;
}

export interface EngineBenchmarkSeed {
	readonly streamIds: readonly StreamId[];
	readonly forkStreamId: StreamId;
	readonly totalEvents: number;
	readonly appendElapsedMs: number;
}

export interface EngineBenchmarkReport {
	readonly scale: EngineBenchmarkScaleSpec;
	readonly seededStreams: number;
	readonly seededEvents: number;
	readonly metrics: readonly EngineBenchmarkMetric[];
}

export interface EngineBenchmarkOptions {
	readonly createEngine: () => Promise<EvuEngine>;
	readonly scale?: EngineBenchmarkScale;
	readonly cleanup?: (engine: EvuEngine) => Promise<void>;
}

function resolveScale(scale: EngineBenchmarkScale): EngineBenchmarkScaleSpec {
	const spec = typeof scale === "string" ? ENGINE_BENCHMARK_SCALES[scale] : scale;
	if (
		!Number.isInteger(spec.streams) ||
		spec.streams < 1 ||
		!Number.isInteger(spec.eventsPerStream) ||
		spec.eventsPerStream < 1 ||
		!Number.isInteger(spec.runs) ||
		spec.runs < 1
	) {
		throw new RangeError("Benchmark scale fields streams, eventsPerStream, and runs must be positive integers");
	}
	return spec;
}

function buildMetric(name: string, operations: number, elapsedMs: number): EngineBenchmarkMetric {
	const safeMs = Math.max(elapsedMs, 0.001);
	return {
		name,
		operations,
		elapsedMs,
		opsPerSec: (operations / safeMs) * 1000,
		avgMs: elapsedMs / operations,
	};
}

export async function seedEngineBenchmark(
	engine: EvuEngine,
	scale: EngineBenchmarkScale = "small",
): Promise<EngineBenchmarkSeed> {
	const spec = resolveScale(scale);
	const streamIds: StreamId[] = [];
	const start = performance.now();
	let totalEvents = 0;
	for (let s = 0; s < spec.streams; s++) {
		const streamId = asStreamId(`bench-stream-${s}`);
		await engine.events.createStream(streamId);
		streamIds.push(streamId);
		const batch = Array.from({ length: spec.eventsPerStream }, (_, i) => ({
			type: i % 5 === 0 ? "bench.checkpoint" : "bench.entry",
			schemaVersion: 1,
			payload: { stream: s, index: i },
		}));
		const res = await engine.events.append(streamId, batch);
		totalEvents += spec.eventsPerStream;
		await engine.events.putSnapshot(streamId, "bench", res.lastSeq, { count: spec.eventsPerStream });
	}
	const appendElapsedMs = performance.now() - start;
	const rootStream = streamIds[0]!;
	const forkSeq = Math.max(1, Math.floor(spec.eventsPerStream / 2));
	const forkStreamId = asStreamId("bench-fork-0");
	await engine.events.createStream(forkStreamId, { fork: { parentId: rootStream, forkSeq } });
	await engine.events.append(forkStreamId, [{ type: "bench.entry", schemaVersion: 1, payload: { forked: true } }]);
	return { streamIds, forkStreamId, totalEvents, appendElapsedMs };
}

export async function runEngineBenchmark(options: EngineBenchmarkOptions): Promise<EngineBenchmarkReport> {
	const spec = resolveScale(options.scale ?? "small");
	const engine = await options.createEngine();
	try {
		const seed = await seedEngineBenchmark(engine, spec);
		const metrics: EngineBenchmarkMetric[] = [buildMetric("events.append", seed.totalEvents, seed.appendElapsedMs)];

		const readStart = performance.now();
		for (const streamId of seed.streamIds) {
			await engine.events.read(streamId);
		}
		metrics.push(buildMetric("events.read", seed.streamIds.length, performance.now() - readStart));

		const lastStart = performance.now();
		for (const streamId of seed.streamIds) {
			await engine.events.findLast(streamId, { types: ["bench.checkpoint"] });
		}
		metrics.push(buildMetric("events.findLast", seed.streamIds.length, performance.now() - lastStart));

		const snapStart = performance.now();
		for (const streamId of seed.streamIds) {
			await engine.events.getSnapshot(streamId, "bench");
		}
		metrics.push(buildMetric("events.getSnapshot", seed.streamIds.length, performance.now() - snapStart));

		const forkStart = performance.now();
		for (let i = 0; i < spec.streams; i++) {
			await engine.events.read(seed.forkStreamId);
		}
		metrics.push(buildMetric("events.read.fork", spec.streams, performance.now() - forkStart));

		engine.execution.registerHandler({
			name: "bench.run",
			version: 1,
			async run(ctx, input) {
				const s1 = await ctx.step(asStepKey("s1"), "safe", async () => input, { kind: "custom" });
				const s2 = await ctx.step(asStepKey("s2"), "safe", async () => ({ done: s1.status === "completed" }), {
					kind: "custom",
				});
				return s2.status;
			},
		});
		await engine.execution.resume();
		const runStart = performance.now();
		for (let i = 0; i < spec.runs; i++) {
			const streamId = seed.streamIds[i % seed.streamIds.length]!;
			const runId = asRunId(`bench-run-${i}`);
			await engine.execution.startRun({
				streamId,
				runId,
				requestId: asRequestId(`bench-req-${i}`),
				handler: "bench.run",
				input: { i },
				pinned: {},
				startSeq: 0,
			});
			await engine.execution.waitForRun(runId);
		}
		metrics.push(buildMetric("execution.run", spec.runs, performance.now() - runStart));

		return {
			scale: spec,
			seededStreams: seed.streamIds.length,
			seededEvents: seed.totalEvents,
			metrics,
		};
	} finally {
		if (options.cleanup) {
			await options.cleanup(engine);
		} else {
			await engine.close?.();
		}
	}
}
