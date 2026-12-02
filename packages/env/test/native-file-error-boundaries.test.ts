import { mkdtemp, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:net";
import { expect, test } from "vitest";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { fileError } from "../src/local/files.ts";
import { getOrThrow } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

test.each(["aborted", "invalid"] as const)(
	"native %s filesystem errors retain their normalized code and original cause",
	async (code) => {
		const directory = await mkdtemp(join(tmpdir(), "evu-native-file-error-")),
			path = join(directory, "file");
		await writeFile(path, "contents");
		try {
			let failure: unknown;
			try {
				if (code === "aborted") await readFile(path, { signal: AbortSignal.abort() });
				else await readlink(path);
			} catch (error) {
				failure = error;
			}
			expect(failure).toBeInstanceOf(Error);
			expect(fileError(failure, path)).toMatchObject({ code, path, cause: failure });
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	},
);

test.skipIf(process.platform === "win32")(
	"directory pages omit Unix sockets while retaining regular files",
	async () => {
		const directory = await mkdtemp(join(tmpdir(), "evu-sock-")),
			server = createServer(),
			env = new NodeExecutionEnv({ cwd: directory });
		try {
			await writeFile(join(directory, "plain"), "readable");
			await new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(join(directory, "socket"), resolve);
			});
			const reader = getOrThrow(await env.openDirReader(".", context));
			try {
				expect(getOrThrow(await reader.next(10, context))).toMatchObject({
					done: true,
					entries: [{ name: "plain", kind: "file" }],
				});
			} finally {
				await reader.close(context);
			}
		} finally {
			await env.cleanup(context);
			if (server.listening)
				await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
			await rm(directory, { recursive: true, force: true });
		}
	},
);
