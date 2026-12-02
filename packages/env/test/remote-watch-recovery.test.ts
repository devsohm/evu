import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { getOrThrow, type FileChange, type WatchTarget } from "@evu/env";
import { createLocalEnv } from "@evu/env/node";
import { createMemoryTransportPair, createRemoteEnv } from "@evu/env/remote";
import { serveEnv } from "@evu/env/server";
import { expect, test } from "vitest";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

async function fixture() {
	const cwd = await makeTempDir("evu-watch-recovery-");
	await mkdir(join(cwd, "a"));
	await mkdir(join(cwd, "b"));
	const local = createLocalEnv({ cwd, watch: { mode: "polling", pollIntervalMs: 5 } });
	const pairs: ReturnType<typeof createMemoryTransportPair>[] = [];
	const servers: ReturnType<typeof serveEnv>[] = [];
	const connect = () => {
		const pair = createMemoryTransportPair();
		pairs.push(pair);
		servers.push(serveEnv(local, pair.server));
		return pair.client;
	};
	const remote = createRemoteEnv(connect(), { cwd, reconnectDelayMs: 0, reconnect: connect });
	return {
		cwd,
		remote,
		async reconnect() {
			await pairs[0]!.client.close();
			expect(getOrThrow(await remote.exists("a", context))).toBe(true);
		},
		async close() {
			await remote.close();
			for (const server of servers) await server.close();
		},
	};
}

test.each(["path", "array", "exclusions"])(
	"reconnect retains the watch opened before the caller reuses its %s input",
	async (mutation) => {
		const app = await fixture();
		const names: string[] = [];
		const targets = [{ path: "a", recursive: true, exclude: { names } }];
		const changes: FileChange[] = [];
		const watcher = getOrThrow(await app.remote.watch(targets, (change) => changes.push(change), context));
		try {
			if (mutation === "path") targets[0]!.path = "b";
			else if (mutation === "array") targets.push({ path: "b", recursive: true, exclude: { names: [] } });
			else targets[0]!.exclude.names.push("visible.txt");
			await app.reconnect();
			expect(changes.some((change) => change.kind === "overflow")).toBe(true);
			changes.length = 0;
			await writeFile(join(app.cwd, "a", "visible.txt"), "original watch");
			await writeFile(join(app.cwd, "b", "outside.txt"), "outside original watch");
			await expect
				.poll(() => changes.flatMap((change) => (change.kind === "paths" ? change.paths : [])))
				.toContain(join(app.cwd, "a", "visible.txt"));
			expect(changes.flatMap((change) => (change.kind === "paths" ? change.paths : []))).not.toContain(
				join(app.cwd, "b", "outside.txt"),
			);
		} finally {
			await watcher.stop(context);
			await app.close();
		}
	},
);

test("an application callback error during recovery leaves the restored native watch active", async () => {
	const app = await fixture();
	const changes: FileChange[] = [];
	const targets: readonly WatchTarget[] = [{ path: "a", exclude: { hidden: true } }];
	const watcher = getOrThrow(
		await app.remote.watch(
			targets,
			(change) => {
				changes.push(change);
				if (change.kind === "overflow") throw new Error("application callback failed");
			},
			context,
		),
	);
	try {
		await app.reconnect();
		expect(changes.map((change) => change.kind)).toEqual(["overflow"]);
		await writeFile(join(app.cwd, "a", "visible.txt"), "after recovery");
		await expect
			.poll(() => changes.flatMap((change) => (change.kind === "paths" ? change.paths : [])))
			.toContain(join(app.cwd, "a", "visible.txt"));
	} finally {
		await watcher.stop(context);
		await app.close();
	}
});
