import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { expect, test, vi } from "vitest";
import { getOrThrow, type FileChange } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

const filesystem = vi.hoisted(() => ({ beforeRead: undefined as ((path: string) => Promise<void>) | undefined }));
vi.mock("node:fs/promises", async (original) => {
	const actual = await original<typeof import("node:fs/promises")>();
	return {
		...actual,
		async readdir(...args: Parameters<typeof actual.readdir>) {
			await filesystem.beforeRead?.(String(args[0]));
			return actual.readdir(...args);
		},
	};
});

test("stopping during a directory read waits for the scan without publishing its late change", async () => {
	const directory = await mkdtemp(join(tmpdir(), "evu-watch-stop-")),
		entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>(),
		changes: FileChange[] = [];
	const env = new NodeExecutionEnv({ cwd: directory, watch: { mode: "polling", pollIntervalMs: 5 } });
	const watcher = getOrThrow(await env.watch([{ path: "." }], (change) => changes.push(change), context));
	try {
		filesystem.beforeRead = async (path) => {
			if (path === directory) {
				entered.resolve();
				await release.promise;
			}
		};
		await entered.promise;
		await writeFile(join(directory, "late.txt"), "arrived during the scan");
		let stopped = false;
		const stopping = watcher.stop(context).then(() => {
			stopped = true;
		});
		await Promise.resolve();
		expect(stopped).toBe(false);
		release.resolve();
		await stopping;
		expect(stopped).toBe(true);
		expect(changes).toEqual([]);
		await watcher.stop(context);
	} finally {
		release.resolve();
		filesystem.beforeRead = undefined;
		await watcher.stop(context);
		await rm(directory, { recursive: true, force: true });
	}
});
