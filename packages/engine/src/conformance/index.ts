import { createEvolutionConformanceCases } from "./cases-evolution.ts";
import { createLifecycleConformanceCases } from "./cases-lifecycle.ts";
import { createStepConformanceCases } from "./cases-steps.ts";
import type {
	ConformanceCaseResult,
	ConformanceHarness,
	EngineConformanceCase,
	EngineConformanceOptions,
	MakeConformanceCase,
} from "./types.ts";

export {
	ENGINE_BENCHMARK_SCALES,
	runEngineBenchmark,
	seedEngineBenchmark,
	type EngineBenchmarkMetric,
	type EngineBenchmarkOptions,
	type EngineBenchmarkReport,
	type EngineBenchmarkScale,
	type EngineBenchmarkScaleSpec,
	type EngineBenchmarkSeed,
} from "./benchmark.ts";
export type { ConformanceCaseResult, ConformanceHarness, EngineConformanceCase, EngineConformanceOptions };

export function createEngineConformance(options: EngineConformanceOptions): readonly EngineConformanceCase[] {
	const waitTimeout = options.waitTimeoutMs ?? 5_000;
	const makeCase: MakeConformanceCase = (id, name, fn, harnessOpts) => ({
		id,
		name,
		async run(): Promise<ConformanceCaseResult> {
			const harness = await options.createHarness(harnessOpts);
			try {
				const res = await fn(harness);
				if (res && "skip" in res) {
					return { id, name, status: "skipped", skipReason: res.skip };
				}
				return { id, name, status: "passed" };
			} finally {
				await harness.cleanup();
			}
		},
	});

	return [
		...createStepConformanceCases(makeCase, waitTimeout),
		...createLifecycleConformanceCases(makeCase, waitTimeout),
		...createEvolutionConformanceCases(makeCase, waitTimeout),
	];
}

export async function runEngineConformance(
	options: EngineConformanceOptions,
): Promise<readonly ConformanceCaseResult[]> {
	const cases = createEngineConformance(options);
	const results: ConformanceCaseResult[] = [];
	for (const testCase of cases) {
		results.push(await testCase.run());
	}
	return results;
}
