import { join } from "node:path";
import { IDBFactory } from "fake-indexeddb";
import { describe, expect, it } from "vitest";
import {
	asInboxId,
	asRequestId,
	asRunId,
	asStreamId,
	createDirectEngine,
	type InboxRecord,
	MemoryJournalBackend,
	type InboxId,
	type JournalBackend,
	type RunId,
} from "../src/index.ts";
import { indexedDbBackend } from "../src/stores/indexeddb.ts";
import { openNodeJsonlJournalBackend } from "../src/stores/jsonl/node.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";
import { useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

function reusePolicyForPreview(policy: { onAbort?: "withdraw" | "keep"; notify?: { name: string } }): void {
	policy.onAbort = "keep";
	if (policy.notify) policy.notify.name = "preview";
}

function reuseReceiptForPreview(receipt: { inboxId: InboxId; runId?: RunId }): void {
	receipt.inboxId = asInboxId("preview-inbox");
	receipt.runId = asRunId("preview-run");
}

for (const kind of ["memory", "jsonl", "indexeddb", "sqlite"] as const) {
	async function fixture() {
		const directory = await makeTempDir("evu-inbox-output-"),
			indexedDB = new IDBFactory();
		const open = async (): Promise<JournalBackend> => {
			switch (kind) {
				case "memory":
					return new MemoryJournalBackend();
				case "jsonl":
					return openNodeJsonlJournalBackend(directory);
				case "indexeddb":
					return indexedDbBackend("inbox-output", { indexedDB });
				case "sqlite":
					return openNodeSqliteJournalBackend(join(directory, "inbox.sqlite"));
			}
		};
		return { open, backend: await open() };
	}

	describe(`${kind} inbox output ownership`, () => {
		it("keeps returned policy changes out of cancellation and persisted replay", async () => {
			const app = await fixture();
			let backend = app.backend;
			const streamId = asStreamId("policy-stream"),
				notify = { runId: asRunId("observer"), name: "done" };
			try {
				await backend.submitInbox(
					{
						streamId,
						requestId: asRequestId("policy-request"),
						kind: "input",
						payload: "hello",
						onAbort: "withdraw",
						notify,
					},
					1000,
				);
				const displayed = (await backend.listInbox("stream", streamId))[0]!;
				reusePolicyForPreview(displayed.policy);
				expect((await backend.listInbox("stream", streamId))[0]?.policy).toEqual({ onAbort: "withdraw", notify });
				await backend.cancelStream(streamId, "conversation_aborted", 1001);
				expect((await backend.listInbox("stream", streamId))[0]?.state).toBe("withdrawn");
				if (kind !== "memory") {
					await backend.close?.();
					backend = await app.open();
					expect((await backend.listInbox("stream", streamId))[0]).toMatchObject({
						state: "withdrawn",
						policy: { onAbort: "withdraw", notify },
					});
				}
			} finally {
				await backend.close?.();
			}
		});

		it("keeps the initial admission receipt stable when the caller reuses its result", async () => {
			const app = await fixture();
			let backend = app.backend;
			const draft = {
				streamId: asStreamId("receipt-stream"),
				requestId: asRequestId("receipt-request"),
				kind: "input" as const,
				payload: "hello",
			};
			try {
				const first = await backend.submitInbox(draft, 1000);
				if (first.status !== "admitted") throw new Error("Expected an admitted input");
				const original = { ...first };
				reuseReceiptForPreview(first);
				expect(await backend.submitInbox(draft, 1001)).toEqual({ ...original, deduplicated: true });
				expect((await backend.listInbox("stream", draft.streamId)).map((item) => item.id)).toEqual([original.inboxId]);
				if (kind !== "memory") {
					await backend.close?.();
					backend = await app.open();
					expect(await backend.submitInbox(draft, 1002)).toEqual({ ...original, deduplicated: true });
				}
			} finally {
				await backend.close?.();
			}
		});
	});
}

function reuseInboxForPreview(item: { state: string; payload: unknown; policy: InboxRecord["policy"] }): void {
	item.state = "delivered";
	if (item.payload && typeof item.payload === "object" && "reason" in item.payload) item.payload.reason = "preview";
	reusePolicyForPreview(item.policy);
}

for (const kind of ["memory", "sqlite"] as const) {
	async function fixture() {
		const directory = await makeTempDir("evu-direct-inbox-output-");
		const backend: JournalBackend =
			kind === "memory"
				? new MemoryJournalBackend()
				: await openNodeSqliteJournalBackend(join(directory, "events.sqlite"));
		const engine = createDirectEngine(backend.events);
		const release = Promise.withResolvers<void>();
		engine.execution.registerHandler({
			name: "hold",
			version: 1,
			async run() {
				await release.promise;
				return null;
			},
		});
		return {
			engine,
			release: () => release.resolve(),
			async [Symbol.asyncDispose]() {
				release.resolve();
				await engine.close?.();
				await backend.close?.();
			},
		};
	}
	const streamId = asStreamId("direct-inbox"),
		runId = asRunId("held-run");
	const draft = () => ({
		streamId,
		requestId: asRequestId("direct-input"),
		kind: "input" as const,
		payload: { reason: "original" },
		onAbort: "withdraw" as const,
		notify: { runId: asRunId("observer"), name: "done" },
	});

	describe(`DirectEngine ${kind} inbox ownership`, () => {
		for (const busy of [false, true]) {
			it(`detaches the ${busy ? "busy" : "idle"} admission receipt`, async () => {
				await using app = await fixture();
				if (busy)
					await app.engine.execution.startRun({
						streamId,
						runId,
						requestId: asRequestId("held"),
						handler: "hold",
						input: null,
						pinned: null,
						startSeq: 0,
					});
				const input = draft();
				const first = await app.engine.execution.submit(input);
				if (first.status !== "admitted") throw new Error("Expected an admitted input");
				const original = { ...first };
				reuseReceiptForPreview(first);
				expect(await app.engine.execution.submit(input)).toEqual({ ...original, deduplicated: true });
			});

			it(`captures the ${busy ? "busy" : "idle"} submitted notification`, async () => {
				await using app = await fixture();
				if (busy)
					await app.engine.execution.startRun({
						streamId,
						runId,
						requestId: asRequestId("held"),
						handler: "hold",
						input: null,
						pinned: null,
						startSeq: 0,
					});
				const input = draft();
				await app.engine.execution.submit(input);
				input.notify.name = "preview";
				expect((await app.engine.execution.listInbox("stream", streamId))[0]?.policy.notify?.name).toBe("done");
			});
		}

		it("detaches stream and run inbox snapshots and retains the first cancellation reason", async () => {
			await using app = await fixture();
			await app.engine.execution.submit(draft());
			const displayed = (await app.engine.execution.listInbox("stream", streamId))[0]!;
			reuseInboxForPreview(displayed);
			expect((await app.engine.execution.listInbox("stream", streamId, "pending"))[0]).toMatchObject({
				state: "pending",
				payload: { reason: "original" },
				policy: { onAbort: "withdraw", notify: { name: "done" } },
			});
			await app.engine.execution.startRun({
				streamId,
				runId,
				requestId: asRequestId("held"),
				handler: "hold",
				input: null,
				pinned: null,
				startSeq: 0,
			});
			await app.engine.execution.signal(runId, "reason", asRequestId("signal"), { reason: "original" });
			const signal = (await app.engine.execution.listInbox("run", runId, "pending"))[0]!;
			reuseInboxForPreview(signal);
			expect((await app.engine.execution.listInbox("run", runId, "pending"))[0]).toMatchObject({
				state: "pending",
				payload: { reason: "original" },
			});
			await app.engine.execution.cancel(runId, "timeout");
			await app.engine.execution.cancelStream?.(streamId, "conversation_aborted");
			expect((await app.engine.execution.listInbox("stream", streamId))[0]?.state).toBe("withdrawn");
			app.release();
			await app.engine.close?.();
			expect(await app.engine.execution.waitForRun(runId)).toEqual({ status: "cancelled", reason: "timeout" });
		});
	});
}
