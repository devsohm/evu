import { describe, expect, it } from "vitest";
import { createEngineConformance, runEngineConformance } from "../src/conformance/index.ts";
import {
	MemoryJournalBackend,
	asInboxId,
	createEmptyMemoryState,
	createDirectEngine,
	createEngine,
	memoryEngine,
	memoryStore,
	type EvuEngine,
} from "../src/index.ts";

describe("@evu/engine conformance harness and capability skips", () => {
	it("releases controlled runs and reports a foreground overlap when cleanup awaits them", async () => {
		const engine = createDirectEngine(memoryStore());
		let cleaned = false;
		const [serialization] = createEngineConformance({
			waitTimeoutMs: 500,
			createHarness: async () => ({
				engine,
				now: Date.now,
				advanceTime: async () => {},
				crashAndReopen: async () => {
					throw new Error("This case does not reopen the engine");
				},
				cleanup: async () => {
					await engine.close?.();
					cleaned = true;
				},
			}),
		});
		await expect(serialization!.run()).rejects.toThrow("two foreground runs on streamA overlapped");
		expect(cleaned).toBe(true);
	});

	it("exercises conformance skip paths and runEngineConformance helper", async () => {
		const results = await runEngineConformance({
			createHarness: async () => {
				let clock = 1_000_000;
				const shared = createEmptyMemoryState();
				const opened: EvuEngine[] = [];
				const openWrapped = async () => {
					const eng = await createEngine(new MemoryJournalBackend({ now: () => clock }, shared), {
						now: () => clock,
					});
					opened.push(eng);
					const wrapped: EvuEngine & { _raw: typeof eng } = {
						_raw: eng,
						capabilities: { ...eng.capabilities, supportsForks: false, supportsReplayDivergence: false },
						events: eng.events,
						execution: eng.execution,
						inspect: eng.inspect,
						close: () => eng.close(),
					};
					return wrapped;
				};
				let current = await openWrapped();
				return {
					get engine() {
						return current;
					},
					now: () => clock,
					advanceTime: async (ms) => {
						clock += ms;
						await current.execution.resume();
					},
					crashAndReopen: async () => {
						current._raw.abortForCrashTest();
						current = await openWrapped();
						return current;
					},
					cleanup: async () => {
						for (const eng of opened) await eng.close?.();
					},
				};
			},
		});
		const byId = new Map(results.map((r) => [r.id, r.status]));
		expect(byId.get(7)).toBe("skipped");
		expect(byId.get(11)).toBe("skipped");
		expect(byId.get(14)).toBe("skipped");
		expect(byId.get(16)).toBe("skipped");
		expect(byId.get(1)).toBe("passed");
		expect(createEngineConformance({ createHarness: async () => ({}) as never })).toHaveLength(17);

		// Cover conformance Case 7 (TransactionalAdmit rollback) and waitForCondition timeout
		const case7 = createEngineConformance({
			createHarness: async () => {
				const eng = await memoryEngine();
				const txEng = Object.assign(eng, {
					admitInTransaction: async () => ({
						status: "admitted" as const,
						inboxId: asInboxId("x"),
						deduplicated: false,
					}),
					notifyCommitted: () => {},
				});
				return {
					engine: txEng,
					now: () => Date.now(),
					advanceTime: async () => {},
					crashAndReopen: async () => txEng,
					testTransactionalAdmitRollback: async () => {},
					cleanup: async () => {
						await eng.close();
					},
				};
			},
		}).find((c) => c.id === 7)!;
		expect((await case7.run()).status).toBe("passed");

		const case9Timeout = createEngineConformance({
			waitTimeoutMs: 15,
			createHarness: async () => {
				const eng = await memoryEngine();
				const stuck: EvuEngine = {
					...eng,
					execution: {
						...eng.execution,
						getRun: async () => undefined,
					},
				};
				return {
					engine: stuck,
					now: () => Date.now(),
					advanceTime: async () => {},
					crashAndReopen: async () => stuck,
					cleanup: async () => {
						await eng.close();
					},
				};
			},
		}).find((c) => c.id === 9)!;
		await expect(case9Timeout.run()).rejects.toThrow(/Timed out/);
	});
});
