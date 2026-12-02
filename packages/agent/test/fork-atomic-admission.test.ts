import { DatabaseSync } from "node:sqlite";
import { asStreamId, createEngine, type EventStore } from "@evu/engine";
import { openNodeSqliteJournalBackend } from "@evu/engine/sqlite/node";
import { describe, expect, it } from "vitest";
import {
	AGENT_SNAPSHOT_KIND,
	CODEMODE_STORE_SNAPSHOT_KIND,
	PROVIDER_SESSION_SNAPSHOT_KIND,
	createServerAgent,
	createUserEvent,
	type EvuInstance,
} from "../src/index.ts";
import { useTempDir } from "./helpers/fakes.ts";

const { makeTempDir } = useTempDir();
const admissionNamespace = "ark.fork_admission";
const forkId = asStreamId("fork:atomic");
const pending = { state: "pending", sessionId: "legacy-provider-session" };

describe("SQLite fork admission", () => {
	it.each([false, true])("keeps the winning fork and its later configuration (legacy pending=%s)", async (legacy) => {
		const storage = `${await makeTempDir("evu-fork-atomic-")}/sessions.sqlite`;
		const engine = await createEngine(await openNodeSqliteJournalBackend(storage), { multiNode: true });
		const paused = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const original = engine.events;
		const tryWriteFork = original.tryWriteStreamFork;
		const events: EventStore = {
			...original,
			async createStream(id, options) {
				if (id === forkId && !tryWriteFork) {
					paused.resolve();
					await release.promise;
				}
				return original.createStream(id, options);
			},
			...(tryWriteFork && {
				async tryWriteStreamFork(id, proposal) {
					paused.resolve();
					await release.promise;
					return tryWriteFork.call(original, id, proposal);
				},
			}),
		};
		let first: EvuInstance | undefined;
		let second: EvuInstance | undefined;
		let attempted: Promise<string> | undefined;
		const observed: { readonly caller: string; readonly prompt?: string }[] = [];
		try {
			first = await createServerAgent({
				engine: { ...engine, events },
				extensions: [
					{
						name: "first",
						conversationCreated(info) {
							if (info.streamId === forkId) observed.push({ caller: "first" });
						},
					},
				],
			});
			second = await createServerAgent({
				storage,
				extensions: [
					{
						name: "second",
						async conversationCreated(info) {
							if (info.streamId === forkId) {
								observed.push({ caller: "second", prompt: (await second!.getConfig(forkId)).systemPrompt });
							}
						},
					},
				],
			});
			const parent = await second.createConversation();
			await second.events.append(parent, [createUserEvent("parent", 1)]);
			await second.events.putSnapshot(parent, PROVIDER_SESSION_SNAPSHOT_KIND, 1, "parent-provider-session");
			if (legacy) {
				await second.events.createStream(forkId, { fork: { parentId: parent, forkSeq: 1 } });
				await second.events.compareAndSetRecord(admissionNamespace, forkId, null, pending);
			}
			attempted = first.forkConversation(parent, 1, { id: forkId, config: { systemPrompt: "first" } });
			void attempted.then(() => paused.reject(new Error("Fork returned before its publication")), paused.reject);
			await paused.promise;
			await expect(
				second.forkConversation(parent, 1, { id: forkId, config: { systemPrompt: "second" } }),
			).resolves.toBe(forkId);
			const session = await second.events.getSnapshot(forkId, PROVIDER_SESSION_SNAPSHOT_KIND);
			expect(session?.value).toEqual(legacy ? pending.sessionId : expect.any(String));
			expect(session?.value).not.toBe("parent-provider-session");
			await second.configure(forkId, { systemPrompt: "configured after publication" });
			release.resolve();
			await expect(attempted).resolves.toBe(forkId);
			expect(await first.getConfig(forkId)).toMatchObject({ systemPrompt: "configured after publication" });
			expect(await first.events.getSnapshot(forkId, PROVIDER_SESSION_SNAPSHOT_KIND)).toEqual(session);
			expect(observed).toEqual([{ caller: "second", prompt: "second" }]);
			await expect(first.forkConversation(parent, 0, { id: forkId })).rejects.toThrow("different fork configuration");
		} finally {
			release.resolve();
			await attempted?.catch(() => {});
			await first?.close();
			await second?.close();
			await engine.close?.();
		}
	});

	it.each(["new", "legacy without child", "legacy with child"] as const)(
		"rolls back a failed snapshot batch and allows retry (%s)",
		async (start) => {
			const storage = `${await makeTempDir("evu-fork-rollback-")}/sessions.sqlite`;
			const observed: string[] = [];
			const evu = await createServerAgent({
				storage,
				extensions: [{ name: "observe", conversationCreated: (info) => void observed.push(info.streamId) }],
			});
			try {
				const parent = await evu.createConversation();
				await evu.events.append(parent, [createUserEvent("parent", 1)]);
				await evu.events.putSnapshot(parent, CODEMODE_STORE_SNAPSHOT_KIND, 1, { preserved: true });
				if (start !== "new") await evu.events.compareAndSetRecord(admissionNamespace, forkId, null, pending);
				if (start === "legacy with child") {
					await evu.events.createStream(forkId, { fork: { parentId: parent, forkSeq: 1 } });
					await evu.events.putSnapshot(forkId, PROVIDER_SESSION_SNAPSHOT_KIND, 1, "partial-session");
				}
				const before = await evu.events.getStream(forkId);
				const marker = await evu.events.getRecord(admissionNamespace, forkId);
				const session = await evu.events.getSnapshot(forkId, PROVIDER_SESSION_SNAPSHOT_KIND);
				using database = new DatabaseSync(storage);
				database.exec(`
					CREATE TRIGGER reject_last_fork_snapshot BEFORE INSERT ON ark_snapshots
					WHEN NEW.stream_id = '${forkId}' AND NEW.kind = '${CODEMODE_STORE_SNAPSHOT_KIND}'
					BEGIN SELECT RAISE(ABORT, 'injected fork snapshot failure'); END;
				`);
				const fork = () => evu.forkConversation(parent, 1, { id: forkId, config: { systemPrompt: "accepted" } });
				await expect(fork()).rejects.toThrow("injected fork snapshot failure");
				expect(await evu.events.getStream(forkId)).toEqual(before);
				expect(await evu.events.getRecord(admissionNamespace, forkId)).toEqual(marker);
				expect(await evu.events.getSnapshot(forkId, PROVIDER_SESSION_SNAPSHOT_KIND)).toEqual(session);
				expect(observed).toEqual([parent]);

				database.exec("DROP TRIGGER reject_last_fork_snapshot");
				await expect(fork()).resolves.toBe(forkId);
				expect(await evu.events.getSnapshot(forkId, AGENT_SNAPSHOT_KIND)).toMatchObject({
					seq: 1,
					value: { systemPrompt: "accepted" },
				});
				expect(await evu.events.getSnapshot(forkId, CODEMODE_STORE_SNAPSHOT_KIND)).toEqual({
					seq: 1,
					value: { preserved: true },
				});
				expect((await evu.events.getSnapshot(forkId, PROVIDER_SESSION_SNAPSHOT_KIND))?.value).toEqual(
					marker ? pending.sessionId : expect.any(String),
				);
				expect((await evu.events.getRecord(admissionNamespace, forkId))?.value).toEqual({ state: "ready" });
				await expect(fork()).resolves.toBe(forkId);
				expect(observed).toEqual([parent, forkId]);
			} finally {
				await evu.close();
			}
		},
	);
});
