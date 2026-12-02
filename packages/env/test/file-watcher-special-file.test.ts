import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { expect, test } from "vitest";
import { getOrThrow, type FileChange } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

test.skipIf(process.platform === "win32")(
	"a native watcher can observe a Unix socket without reading it as a file",
	async () => {
		const directory = await mkdtemp(join(tmpdir(), "evu-watch-socket-")),
			path = join(directory, "endpoint"),
			server = createServer(),
			changes: FileChange[] = [];
		try {
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(path, resolve);
			});
			const watcher = getOrThrow(
				await new NodeExecutionEnv({ cwd: directory, watch: { mode: "native" } }).watch(
					[{ path: "endpoint" }],
					(change) => changes.push(change),
					context,
				),
			);
			try {
				expect(watcher.mode).toBe("native");
				expect(changes).toEqual([]);
				await watcher.stop(context);
				await watcher.stop(context);
			} finally {
				await watcher.stop(context);
			}
		} finally {
			if (server.listening)
				await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
			await rm(directory, { recursive: true, force: true });
		}
	},
);
