import assert from "node:assert/strict";
import { createWorkflowApp } from "@evu/agent/workflow";
import { asStepKey, defineStateMachine, getRunGraph, memoryEngine } from "@evu/engine";

const approvalMachine = defineStateMachine({
	name: "release.approval",
	version: 1,
	initial: (input) => ({ phase: "prepare", state: { release: input.release, approvedBy: "" } }),
	phases: {
		async prepare({ state, ctx }) {
			await ctx.step(asStepKey("build"), "safe", async () => ({ artifact: `${state.release}.tgz` }), {
				kind: "custom",
			});
			return { kind: "sleep", ms: 10, phase: "await_approval", state };
		},
		async await_approval({ state }) {
			return {
				kind: "signal",
				name: "approve",
				timeoutMs: 5_000,
				onSignal(outcome) {
					if (
						outcome.status === "signaled" &&
						outcome.value !== null &&
						typeof outcome.value === "object" &&
						!Array.isArray(outcome.value) &&
						typeof outcome.value.approver === "string" &&
						outcome.value.approver.trim().length > 0
					) {
						return { phase: "publish", state: { ...state, approvedBy: outcome.value.approver.trim() } };
					}
					if (outcome.status === "timed_out") {
						return { phase: "rejected", state: { ...state, status: "timed_out" } };
					}
					return { phase: "rejected", state: { ...state, status: "rejected" } };
				},
			};
		},
		async publish({ state, ctx }) {
			await ctx.step(asStepKey("deploy"), "safe", async () => true, { kind: "custom" });
			return { kind: "done", output: { status: "published", ...state } };
		},
		async rejected({ state }) {
			return { kind: "done", output: state };
		},
	},
});

const engine = await memoryEngine();
const app = await createWorkflowApp({ engine, handlers: [approvalMachine] });

try {
	const handle = await app.start("release.approval", { release: "v1.0.0" });
	let graphWhileWaiting;
	const deadline = Date.now() + 2_000;
	while (Date.now() < deadline) {
		const graph = await getRunGraph(engine, { streamId: handle.streamId });
		if (graph.roots[0]?.run.state === "sleeping") {
			graphWhileWaiting = graph;
			break;
		}
		await new Promise((r) => setTimeout(r, 10));
	}
	assert.ok(graphWhileWaiting, "Expected workflow run to enter waiting state");
	assert.equal(graphWhileWaiting.roots.length, 1);

	const delivery = await app.signal(handle.runId, "approve", { approver: "lead-engineer" });
	assert.equal(delivery, "delivered");
	const outcome = await handle.join();
	assert.equal(outcome.status, "completed");
	assert.deepEqual(outcome.value, {
		status: "published",
		release: "v1.0.0",
		approvedBy: "lead-engineer",
	});

	console.log(
		JSON.stringify({
			example: "04-workflows-and-fsm",
			runId: handle.runId,
			outcome: outcome.value,
		}),
	);
} finally {
	await app.close();
	await engine.close();
}
