import { describe, expect, it } from "vitest";
import { createEngineConformance } from "../src/conformance/index.ts";
import {
	createEngine,
	hasTransactionalAdmit,
	type EvuEngine,
	type JournalEngineImpl,
	type SubmissionDraft,
	type TransactionalAdmit,
} from "../src/index.ts";
import { postgresBackend, type PostgresExecutor } from "../src/stores/postgres/store.ts";
import { createPgTestPool } from "./helpers/fakes.ts";

describe("@evu/engine/postgres full 17/17 conformance suite", () => {
	const cases = createEngineConformance({
		createHarness: async (opts) => {
			let clock = 7_000_000;
			const { pool, closeRaw } = createPgTestPool({ now: () => clock });
			const opened: (JournalEngineImpl & TransactionalAdmit<PostgresExecutor>)[] = [];

			const openOne = async (ownerId: string, leaseMs?: number, skipReopen = false) => {
				const backend = await postgresBackend(pool, { now: () => clock });
				const engine = await createEngine(backend, {
					ownerId,
					leaseMs: leaseMs ?? opts?.leaseMs ?? 30_000,
					...(opts?.disableLeaseRenewal ? { leaseRenewMs: Number.POSITIVE_INFINITY } : {}),
					now: () => clock,
					skipReopen,
				});
				opened.push(engine);
				return engine;
			};

			let current = await openOne("pg-worker-1", opts?.leaseMs);
			return {
				get engine() {
					return current;
				},
				now: () => clock,
				advanceTime: async (ms: number) => {
					clock += ms;
					await current.execution.resume();
				},
				crashAndReopen: async () => {
					current.abortForCrashTest();
					await current.close();
					current = await openOne(`pg-reopen-${opened.length}`, opts?.leaseMs);
					return current;
				},
				openSecondWorker: async (wOpts) =>
					openOne(wOpts?.ownerId ?? "pg-worker-2", wOpts?.leaseMs ?? opts?.leaseMs, true),
				testTransactionalAdmitRollback: async (engine: EvuEngine, draft: SubmissionDraft) => {
					expect(hasTransactionalAdmit<PostgresExecutor>(engine)).toBe(true);
					if (!hasTransactionalAdmit<PostgresExecutor>(engine)) return;
					const client = await pool.connect();
					try {
						await client.query("BEGIN");
						const admitted = await engine.admitInTransaction(client, draft);
						expect(admitted.status).toBe("admitted");
						await client.query("ROLLBACK");
					} finally {
						await client.release();
					}
				},
				cleanup: async () => {
					for (const eng of opened) {
						try {
							await eng.close();
						} catch {}
					}
					closeRaw();
				},
			};
		},
	});

	for (const testCase of cases) {
		it(`case ${testCase.id}: ${testCase.name}`, async () => {
			const res = await testCase.run();
			expect(res.status).toBe("passed");
		});
	}
});
