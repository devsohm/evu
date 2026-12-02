import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { asRequestId, asRunId, asStepKey, asStreamId, type RunHandler } from "../src/index.ts";
import { createEngine } from "../src/index.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";

describe("@evu/engine SQLite real SIGKILL recovery and benchmark", () => {
	it("recovers cleanly after a real OS SIGKILL without repeating a once side effect or duplicating transcript events", async () => {
		const dir = await mkdtemp(join(tmpdir(), "evu-sigkill-"));
		const dbPath = join(dir, "crash.sqlite");
		const sideEffectLog = join(dir, "side-effects.log");
		const workerScript = join(dir, "worker.mjs");
		const enginePkg = new URL("../dist/index.js", import.meta.url).href;
		const sqliteNodePkg = new URL("../dist/stores/sqlite/node.js", import.meta.url).href;

		await writeFile(
			workerScript,
			`
import { appendFileSync } from "node:fs";
import { asRequestId, asRunId, asStepKey, asStreamId, createEngine } from ${JSON.stringify(enginePkg)};
import { openNodeSqliteJournalBackend } from ${JSON.stringify(sqliteNodePkg)};

const dbPath = process.argv[2];
const sideEffectLog = process.argv[3];
const backend = await openNodeSqliteJournalBackend(dbPath, { synchronous: "FULL" });
const engine = await createEngine(backend, { ownerId: "child-proc" });
const streamId = asStreamId("sigkill-stream");
await engine.events.createStream(streamId);

engine.execution.registerHandler({
	name: "agent-turn",
	version: 1,
	async run(ctx) {
		await ctx.step(
			asStepKey("model-1"),
			"safe",
			async () => ({ text: "running shell command" }),
			{
				kind: "model",
				commit: (v) => [{ kind: "append", streamId, events: [{ type: "assistant", payload: v, schemaVersion: 1 }] }],
			},
		);
		await ctx.step(
			asStepKey("shell-once"),
			{ kind: "once" },
			async () => {
				appendFileSync(sideEffectLog, "EXECUTED\\n");
				setInterval(() => {}, 10_000);
				process.stdout.write("READY_FOR_SIGKILL\\n");
				await new Promise(() => {});
				return "never";
			},
			{ kind: "tool" },
		);
		return "done";
	},
});

await engine.execution.startRun({
	streamId,
	runId: asRunId("turn-1"),
	requestId: asRequestId("req-1"),
	handler: "agent-turn",
	input: {},
	pinned: {},
	startSeq: 0,
});
await engine.execution.resume();
`,
		);

		try {
			const child = spawn(process.execPath, [workerScript, dbPath, sideEffectLog], {
				stdio: ["ignore", "pipe", "pipe"],
			});
			let childStderr = "";
			child.stderr.on("data", (chunk) => {
				childStderr += String(chunk);
			});
			const childClosed = new Promise<void>((resolve) => {
				child.once("close", () => resolve());
				child.once("error", () => resolve());
			});
			const readyForSigkill = new Promise<void>((resolve, reject) => {
				let stdout = "";
				const cleanup = () => {
					child.stdout.off("data", onStdout);
					child.off("exit", onExit);
					child.off("error", onError);
				};
				const onStdout = (chunk: Buffer | string) => {
					stdout += String(chunk);
					if (stdout.includes("READY_FOR_SIGKILL\n")) {
						cleanup();
						resolve();
					}
				};
				const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
					cleanup();
					reject(new Error(`Child exited early with code ${code ?? signal}: ${childStderr}`));
				};
				const onError = (err: Error) => {
					cleanup();
					reject(err);
				};
				child.stdout.on("data", onStdout);
				child.once("exit", onExit);
				child.once("error", onError);
			});

			try {
				await readyForSigkill;
				expect(child.exitCode).toBeNull();
				expect(child.signalCode).toBeNull();

				// Hard OS SIGKILL mid-"once" step!
				child.kill("SIGKILL");
				await childClosed;
			} finally {
				if (child.exitCode === null && child.signalCode === null) {
					child.kill("SIGKILL");
				}
				await childClosed;
			}

			// Side effect ran exactly once before SIGKILL.
			const logBefore = (await readFile(sideEffectLog, "utf8")).trim().split("\n");
			expect(logBefore).toEqual(["EXECUTED"]);

			// Reopen in parent process and complete recovery + parked approval gate!
			const backend = await openNodeSqliteJournalBackend(dbPath, { synchronous: "FULL" });
			const recovered = await createEngine(backend, { ownerId: "parent-recovery" });
			const streamId = asStreamId("sigkill-stream");
			const runId = asRunId("turn-1");
			let modelCalls = 0;
			let shellCalls = 0;

			const recoveryHandler: RunHandler = {
				name: "agent-turn",
				version: 1,
				async run(ctx) {
					const m = await ctx.step(
						asStepKey("model-1"),
						"safe",
						async () => {
							modelCalls++;
							return { text: "should-not-rerun" };
						},
						{
							kind: "model",
							commit: (v) => [
								{ kind: "append", streamId, events: [{ type: "assistant", payload: v, schemaVersion: 1 }] },
							],
						},
					);
					const shell = await ctx.step(
						asStepKey("shell-once"),
						{ kind: "once" },
						async () => {
							shellCalls++;
							return "should-not-rerun";
						},
						{ kind: "tool" },
					);
					const approval = await ctx.waitForSignal(asStepKey("approve-continue"), "approve");
					const finalStep = await ctx.step(
						asStepKey("finish"),
						"safe",
						async () => ({
							modelReplayed: m.status === "completed" ? m.replayed : false,
							shellStatus: shell.status,
							approvalStatus: approval.status,
						}),
						{
							kind: "custom",
							commit: (v) => [
								{ kind: "append", streamId, events: [{ type: "tool_result", payload: v, schemaVersion: 1 }] },
							],
						},
					);
					expect(finalStep.status).toBe("completed");
					return finalStep.status === "completed" ? finalStep.value : null;
				},
			};

			recovered.execution.registerHandler(recoveryHandler);
			await recovered.execution.resume();
			// Wait for run to park on approval signal
			let runState = (await recovered.execution.getRun(runId))?.state;
			for (let i = 0; i < 100 && runState !== "sleeping"; i++) {
				await new Promise((r) => setTimeout(r, 10));
				runState = (await recovered.execution.getRun(runId))?.state;
			}
			expect(runState).toBe("sleeping");

			// Deliver approval signal -> finishes cleanly!
			expect(await recovered.execution.signal(runId, "approve", asRequestId("appr-1"), { ok: true })).toBe("delivered");
			const outcome = await recovered.execution.waitForRun(runId);
			expect(outcome).toEqual({
				status: "completed",
				value: {
					modelReplayed: true,
					shellStatus: "uncertain",
					approvalStatus: "signaled",
				},
			});
			expect(modelCalls).toBe(0);
			expect(shellCalls).toBe(0);

			// Exactly 2 transcript events: 1 assistant (not duplicated) + 1 tool_result!
			const events = await recovered.events.read(streamId);
			expect(events.map((e) => [e.seq, e.type])).toEqual([
				[1, "assistant"],
				[2, "tool_result"],
			]);
			const logAfter = (await readFile(sideEffectLog, "utf8")).trim().split("\n");
			expect(logAfter).toEqual(["EXECUTED"]);
			await recovered.close();
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("measures real SQLite WAL step commit latency (NORMAL vs FULL)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "evu-bench-"));
		try {
			for (const synchronous of ["NORMAL", "FULL"] as const) {
				const backend = await openNodeSqliteJournalBackend(join(dir, `bench-${synchronous}.sqlite`), { synchronous });
				const engine = await createEngine(backend);
				const streamId = asStreamId("bench-stream");
				await engine.events.createStream(streamId);
				const STEPS = 50;
				engine.execution.registerHandler({
					name: "bench",
					version: 1,
					async run(ctx) {
						for (let i = 0; i < STEPS; i++) {
							await ctx.step(asStepKey(`s${i}`), "safe", async () => i, {
								kind: "custom",
								commit: (v) => [{ kind: "append", streamId, events: [{ type: "tick", payload: v, schemaVersion: 1 }] }],
							});
						}
						return STEPS;
					},
				});
				const t0 = performance.now();
				const runId = asRunId(`bench-${synchronous}`);
				await engine.execution.startRun({
					streamId,
					runId,
					requestId: asRequestId(`req-${synchronous}`),
					handler: "bench",
					input: {},
					pinned: {},
					startSeq: 0,
				});
				await engine.execution.resume();
				const out = await engine.execution.waitForRun(runId);
				const elapsedMs = performance.now() - t0;
				expect(out).toEqual({ status: "completed", value: STEPS });
				expect(elapsedMs).toBeGreaterThan(0);
				// Sanity upper bound so regressions fail visibly
				expect(elapsedMs / STEPS).toBeLessThan(200);
				await engine.close();
			}
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
