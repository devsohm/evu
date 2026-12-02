import { Type } from "@evu/ai";
import { asRequestId, asRunId, asStepKey, asStreamId, type StreamId } from "@evu/engine";
import { describe, expect, it } from "vitest";
import {
	AGENT_SNAPSHOT_KIND,
	CODEMODE_STORE_SNAPSHOT_KIND,
	PROVIDER_SESSION_SNAPSHOT_KIND,
	USAGE_SNAPSHOT_KIND,
	createEvu,
	createUserEvent,
	createWorkflowApp,
	defineExtension,
	defineTool,
	defineWorkflow,
	type ConversationCreatedInfo,
} from "../src/index.ts";
import { useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();

describe("agent API ownership, fork validation, and workflow receivers", () => {
	it.each(["memory", "sqlite"] as const)(
		"cancels work on an owned conversation with its durable parent (%s)",
		async (kind) => {
			const dir = kind === "sqlite" ? await makeTempDir("evu-owner-") : undefined;
			const created: ConversationCreatedInfo[] = [];
			const evu = await createEvu({
				durable: true,
				...(dir ? { storage: `${dir}/sessions.sqlite` } : {}),
				extensions: [
					defineExtension({
						name: "holders",
						conversationCreated(info) {
							created.push(info);
						},
						handlers: [
							{
								name: "holder",
								version: 1,
								async run(ctx) {
									return ctx.waitForSignal(asStepKey("finish"), "finish");
								},
							},
						],
					}),
				],
			});
			try {
				const root = await evu.createConversation({ id: "owner:root" });
				const start = (streamId: StreamId, id: string) =>
					evu.engine.execution.startRun({
						streamId,
						runId: asRunId(id),
						requestId: asRequestId(`req:${id}`),
						handler: "holder",
						input: {},
						pinned: {},
						startSeq: 0,
					});
				const parent = await start(root, "owner:parent");
				const owned = await evu.createConversation({
					id: "owner:conversation",
					ownerRunId: parent.runId,
					metadata: { label: "kept" },
				});
				const control = asStreamId("owner:control");
				await evu.events.createStream(control, { ownerRunId: parent.runId });
				const ownedRun = await start(owned, "owner:owned-run");
				const controlRun = await start(control, "owner:control-run");
				await expect
					.poll(async () => {
						const runs = await evu.inspect();
						return [parent.runId, ownedRun.runId, controlRun.runId].every((id) =>
							runs.some((run) => run.runId === id && run.state === "sleeping"),
						);
					})
					.toBe(true);
				await evu.engine.execution.cancel(parent.runId, "run_cancelled");
				expect(await evu.engine.execution.waitForRun(controlRun.runId)).toMatchObject({ status: "cancelled" });
				await expect
					.poll(async () => (await evu.engine.execution.getRun(ownedRun.runId))?.state, { timeout: 1000 })
					.toBe("terminal");
				expect(await evu.engine.execution.waitForRun(ownedRun.runId)).toMatchObject({ status: "cancelled" });
				expect(await evu.events.getStream(owned)).toMatchObject({
					ownerRunId: parent.runId,
					metadata: { label: "kept", ownerRunId: parent.runId },
				});
				expect(created.find((info) => info.streamId === owned)).toMatchObject({
					ownerRunId: parent.runId,
					metadata: { label: "kept", ownerRunId: parent.runId },
				});
				expect(await evu.createConversation({ id: owned, ownerRunId: parent.runId })).toBe(owned);
				await expect(evu.createConversation({ id: owned, ownerRunId: asRunId("other-owner") })).rejects.toThrow(
					"different ownerRunId",
				);
				expect(created.filter((info) => info.streamId === owned)).toHaveLength(1);
			} finally {
				await evu.close();
			}
		},
	);

	it.each(["memory", "sqlite"] as const)(
		"reopens historical metadata-only ownership without adopting it (%s)",
		async (kind) => {
			const dir = kind === "sqlite" ? await makeTempDir("evu-legacy-owner-") : undefined;
			const created: ConversationCreatedInfo[] = [];
			const options = {
				durable: true,
				...(dir ? { storage: `${dir}/sessions.sqlite` } : {}),
				extensions: [
					defineExtension({
						name: "legacy-watch",
						conversationCreated(info) {
							created.push(info);
						},
					}),
				],
			};
			let evu = await createEvu(options);
			try {
				const id = asStreamId("owner:legacy");
				const owner = asRunId("owner:historical");
				await evu.engine.events.createStream(id, { metadata: { ownerRunId: owner, label: "saved" } });
				await evu.engine.events.putSnapshot(id, AGENT_SNAPSHOT_KIND, 0, { systemPrompt: "saved config" });
				await evu.engine.events.putSnapshot(id, PROVIDER_SESSION_SNAPSHOT_KIND, 0, "saved session");
				await evu.engine.events.append(id, [createUserEvent("saved input", 1)]);
				const stream = await evu.engine.events.getStream(id);
				const config = await evu.engine.events.getSnapshot(id, AGENT_SNAPSHOT_KIND);
				const session = await evu.engine.events.getSnapshot(id, PROVIDER_SESSION_SNAPSHOT_KIND);
				const events = await evu.engine.events.read(id);
				if (kind === "sqlite") {
					await evu.close();
					evu = await createEvu(options);
				}
				expect(await evu.createConversation({ id, ownerRunId: owner })).toBe(id);
				expect(await evu.engine.events.getStream(id)).toEqual(stream);
				expect((await evu.engine.events.getStream(id))?.ownerRunId).toBeUndefined();
				expect(await evu.engine.events.getSnapshot(id, AGENT_SNAPSHOT_KIND)).toEqual(config);
				expect(await evu.engine.events.getSnapshot(id, PROVIDER_SESSION_SNAPSHOT_KIND)).toEqual(session);
				expect(await evu.engine.events.read(id)).toEqual(events);
				expect(created).toEqual([]);
				await expect(evu.createConversation({ id, ownerRunId: asRunId("different-owner") })).rejects.toThrow(
					"different ownerRunId",
				);
				expect(await evu.engine.events.getStream(id)).toEqual(stream);
				expect(await evu.engine.events.getSnapshot(id, AGENT_SNAPSHOT_KIND)).toEqual(config);
				const unowned = asStreamId("owner:unowned");
				await evu.engine.events.createStream(unowned);
				await expect(evu.createConversation({ id: unowned, ownerRunId: owner })).rejects.toThrow(
					"different ownerRunId",
				);
			} finally {
				await evu.close();
			}
		},
	);

	it("validates a SQLite fork before writing and preserves corrected retries, snapshots, and creation hooks", async () => {
		const dir = await makeTempDir("evu-fork-validation-");
		const created: ConversationCreatedInfo[] = [];
		const extensions = ["alpha", "beta"].map((name) =>
			defineExtension({
				name,
				optional: name === "beta",
				tools: [
					defineTool({
						name: "shared",
						description: name,
						parameters: Type.Object({}),
						async execute() {
							return {};
						},
					}),
				],
				conversationCreated(info) {
					created.push(info);
				},
			}),
		);
		let evu = await createEvu({ storage: `${dir}/sessions.sqlite`, durable: true, extensions });
		try {
			const parent = await evu.createConversation({ id: "fork:parent", config: { maxRetries: 7 } });
			await evu.events.append(parent, [createUserEvent("inherited", 1)]);
			await evu.events.putSnapshot(parent, CODEMODE_STORE_SNAPSHOT_KIND, 1, { label: "historical" });
			await evu.events.append(parent, [createUserEvent("later parent", 2)]);
			await evu.configure(parent, { maxRetries: 99 });
			await evu.events.putSnapshot(parent, CODEMODE_STORE_SNAPSHOT_KIND, 2, { label: "latest" });
			const id = asStreamId("fork:retry");
			await expect(
				evu.forkConversation(parent, 1, {
					id,
					metadata: { label: "rejected" },
					config: { extensions: ["alpha", "beta"] },
				}),
			).rejects.toThrow(/Duplicate tool "shared".*"alpha".*"beta"/);
			expect(await evu.events.getStream(id)).toBeUndefined();
			for (const kind of [
				AGENT_SNAPSHOT_KIND,
				PROVIDER_SESSION_SNAPSHOT_KIND,
				USAGE_SNAPSHOT_KIND,
				CODEMODE_STORE_SNAPSHOT_KIND,
			]) {
				expect(await evu.events.getSnapshot(id, kind)).toBeUndefined();
			}
			expect(created.map((info) => info.streamId)).toEqual([parent]);
			await evu.close();
			evu = await createEvu({ storage: `${dir}/sessions.sqlite`, durable: true, extensions });
			expect(await evu.events.getStream(id)).toBeUndefined();
			expect(
				await evu.forkConversation(parent, 1, {
					id,
					metadata: { label: "accepted" },
					config: { extensions: ["beta"] },
				}),
			).toBe(id);
			expect(await evu.getConfig(id)).toMatchObject({ extensions: ["beta"], maxRetries: 7 });
			expect((await evu.events.getSnapshot(id, CODEMODE_STORE_SNAPSHOT_KIND))?.value).toEqual({ label: "historical" });
			expect(created[1]).toEqual({
				streamId: id,
				forkedFrom: { parentId: parent, forkSeq: 1 },
				metadata: { label: "accepted" },
			});
			const session = await evu.events.getSnapshot(id, PROVIDER_SESSION_SNAPSHOT_KIND);
			await evu.events.append(id, [createUserEvent("fork only", 3)]);
			await evu.configure(id, { maxRetries: 23 });
			const saved = await evu.events.getSnapshot(id, AGENT_SNAPSHOT_KIND);
			expect(await evu.forkConversation(parent, 1, { id })).toBe(id);
			expect(await evu.forkConversation(parent, 1, { id, config: { extensions: ["alpha"] } })).toBe(id);
			expect(await evu.events.getSnapshot(id, AGENT_SNAPSHOT_KIND)).toEqual(saved);
			expect(await evu.events.getSnapshot(id, PROVIDER_SESSION_SNAPSHOT_KIND)).toEqual(session);
			expect(await evu.getConfig(id)).toMatchObject({ extensions: ["beta"], maxRetries: 23 });
			await expect(evu.forkConversation(parent, 1, { id, config: { extensions: ["alpha", "beta"] } })).rejects.toThrow(
				/Duplicate tool "shared"/,
			);
			expect(await evu.events.getSnapshot(id, AGENT_SNAPSHOT_KIND)).toEqual(saved);
			await expect(evu.forkConversation(parent, 0, { id })).rejects.toThrow("different fork configuration");
			expect(created.map((info) => info.streamId)).toEqual([parent, id]);
			await evu.configure(id, { extensions: ["alpha", "beta"] });
			const invalidSaved = await evu.events.getSnapshot(id, AGENT_SNAPSHOT_KIND);
			await expect(evu.forkConversation(parent, 1, { id })).rejects.toThrow(/Duplicate tool "shared"/);
			expect(await evu.events.getSnapshot(id, AGENT_SNAPSHOT_KIND)).toEqual(invalidSaved);
			await evu.configure(parent, { extensions: ["alpha", "beta"] });
			const corrected = await evu.forkConversation(parent, 2, { config: { extensions: ["beta"] } });
			expect(await evu.getConfig(corrected)).toMatchObject({ extensions: ["beta"], maxRetries: 99 });
		} finally {
			await evu.close();
		}
	});

	it.each([false, true])("preserves direct workflow method receivers (durable=%s)", async (durable) => {
		const workflow = defineWorkflow({
			name: "receiver",
			version: 3,
			input: Type.String(),
			output: Type.String(),
			async run(_ctx, input) {
				return `${this.name}:${this.version}:${input}`;
			},
		});
		const handlerWorkflow = defineWorkflow({
			name: "handler-receiver",
			input: Type.String(),
			output: Type.String(),
			handler: {
				version: 4,
				async run(_ctx, input) {
					return `${this.version}:${input}`;
				},
			},
		});
		const app = await createWorkflowApp({ durable, workflows: [workflow, handlerWorkflow] });
		try {
			expect(await (await app.start("receiver", "input")).join()).toEqual({
				status: "completed",
				value: "receiver:3:input",
			});
			expect(await (await app.start("handler-receiver", "input")).join()).toEqual({
				status: "completed",
				value: "4:input",
			});
		} finally {
			await app.close();
		}
	});
});
