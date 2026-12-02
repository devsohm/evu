import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { getOrThrow } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

test("withdrawing spill configuration before queued retention preserves output without creating a file", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "evu-shell-live-spill-")),
		env = new NodeExecutionEnv({ cwd }),
		create = vi.spyOn(env, "createTempFile");
	let enabled = true,
		scheduled = false,
		output = "";
	try {
		const result = await env.exec(
			[process.execPath, "-e", 'process.stdout.write("visible output");'],
			{
				get spill() {
					if (!scheduled) {
						scheduled = true;
						queueMicrotask(() => {
							enabled = false;
						});
					}
					return enabled ? { afterBytes: 0, afterLines: 0 } : undefined;
				},
				onOutput(text) {
					output += text;
				},
			},
			context,
		);
		expect(getOrThrow(result)).toEqual({ exitCode: 0 });
		expect(output).toBe("visible output");
		expect(create).not.toHaveBeenCalled();
	} finally {
		create.mockRestore();
		await env.cleanup(context);
		await rm(cwd, { recursive: true, force: true });
	}
});
