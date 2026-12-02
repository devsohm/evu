import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createDocStore, defineDoc } from "../src/docs.ts";
import { asStreamId, MemoryJournalBackend, type JournalBackend } from "../src/index.ts";
import { openNodeSqliteJournalBackend } from "../src/stores/sqlite/node.ts";

for (const backend of ["memory", "sqlite"] as const)
	describe(`no-op document migration with ${backend}`, () => {
		it.each(["update", "mutate"] as const)("persists a version checkpoint during %s", async (method) => {
			const directory = await mkdtemp(join(tmpdir(), "evu-doc-noop-")),
				path = join(directory, "engine.db");
			let store: JournalBackend =
				backend === "memory" ? new MemoryJournalBackend() : await openNodeSqliteJournalBackend(path);
			const docs = createDocStore(store.events),
				streamId = asStreamId("noop-migration"),
				original = defineDoc({ kind: "counter", version: 1, initial: () => ({ count: 0 }) }),
				upgraded = defineDoc({
					kind: "counter",
					version: 2,
					initial: () => ({ count: 0 }),
					migrate: () => ({ count: 1 }),
				});
			try {
				await docs.update(streamId, original, () => ({ count: 1 }));
				const firstHead = (await store.events.getStream(streamId))!.nextSeq;
				const sameVersion =
					method === "update"
						? await docs.update(streamId, original, (value) => value)
						: await docs.mutate(streamId, original, () => {});
				expect(sameVersion.checkpointed).toBe(false);
				expect((await store.events.getStream(streamId))!.nextSeq).toBe(firstHead);
				const result =
					method === "update"
						? await docs.update(streamId, upgraded, (value) => value)
						: await docs.mutate(streamId, upgraded, () => {});
				expect(result).toMatchObject({ value: { count: 1 }, ops: [], checkpointed: true });
				const history = await store.events.read(streamId);
				expect(history).toHaveLength(2);
				expect(history[1]).toMatchObject({ type: "doc.checkpoint", payload: { version: 2, value: { count: 1 } } });
				expect(await docs.get(streamId, upgraded)).toEqual({ count: 1 });
				await expect(docs.get(streamId, original)).rejects.toThrow("newer than declared version 1");
				if (backend === "sqlite") {
					await store.close?.();
					store = await openNodeSqliteJournalBackend(path);
					const recovered = createDocStore(store.events);
					expect(await recovered.get(streamId, upgraded)).toEqual({ count: 1 });
					await expect(recovered.get(streamId, original)).rejects.toThrow("newer than declared version 1");
				}
			} finally {
				await store.close?.();
				await rm(directory, { recursive: true, force: true });
			}
		});
	});
