import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { expect, test, vi } from "vitest";
import { getOrThrow, ok } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

test.each(["directory", "missing parent"])(
	"a spill destination replaced by a %s reports the write failure and permits the next command",
	async (replacement) => {
		const cwd = await mkdtemp(join(tmpdir(), "evu-spill-write-"));
		const env = new NodeExecutionEnv({ cwd });
		const path = join(cwd, "output.log");
		const create = vi.spyOn(env, "createTempFile").mockImplementationOnce(async () => {
			if (replacement === "directory") await mkdir(path);
			return ok(replacement === "directory" ? path : join(path, "output.log"));
		});
		let output = "";
		try {
			const result = await env.exec(
				[
					process.execPath,
					"-e",
					'process.stdout.write("visible before write failure\\n"); setInterval(() => {}, 1000)',
				],
				{
					spill: { afterBytes: 0, afterLines: 0 },
					timeout: 5,
					onOutput(text) {
						output += text;
					},
				},
				context,
			);
			expect(result).toMatchObject({
				ok: false,
				error: {
					code: "unknown",
					message: expect.stringContaining("Failed to preserve complete shell output:"),
					cause: expect.any(Error),
				},
			});
			expect(output).toBe("visible before write failure\n");
			expect(getOrThrow(await env.exec([process.execPath, "-e", ""], undefined, context))).toEqual({ exitCode: 0 });
			expect(create).toHaveBeenCalledOnce();
		} finally {
			create.mockRestore();
			await env.cleanup(context);
			await rm(cwd, { recursive: true, force: true });
		}
	},
);
