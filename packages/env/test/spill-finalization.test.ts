import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { expect, test, vi } from "vitest";
import { getOrThrow, ok } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

const filesystem = vi.hoisted(() => ({
	fail: false,
	finished: 0,
	bytes: [] as Buffer[],
	error: Object.assign(new Error("Spill finalization failed"), { code: "EIO" }),
}));
vi.mock("node:fs", async (original) => {
	const actual = await original<typeof import("node:fs")>();
	const { Writable } = await import("node:stream");
	return {
		...actual,
		createWriteStream(...args: Parameters<typeof actual.createWriteStream>) {
			if (!filesystem.fail) return actual.createWriteStream(...args);
			return new Writable({
				write(bytes, _encoding, callback) {
					filesystem.bytes.push(Buffer.from(bytes));
					callback();
				},
				final(callback) {
					filesystem.finished++;
					setImmediate(() => callback(filesystem.error));
				},
			});
		},
	};
});

test("a spill stream finalization error settles the command and permits the next execution", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "evu-spill-finish-")),
		env = new NodeExecutionEnv({ cwd }),
		payload = "visible before finalization fails";
	const create = vi.spyOn(env, "createTempFile").mockResolvedValueOnce(ok(join(cwd, "output.log")));
	let output = "";
	try {
		filesystem.fail = true;
		const result = await env.exec(
			[process.execPath, "-e", `process.stdout.write(${JSON.stringify(payload)})`],
			{
				spill: { afterBytes: 0, afterLines: 0 },
				timeout: 5,
				onOutput(text) {
					output += text;
				},
			},
			context,
		);
		expect(result).toMatchObject({ ok: false, error: { code: "unknown", cause: filesystem.error } });
		expect(output).toBe(payload);
		expect(Buffer.concat(filesystem.bytes).toString()).toBe(payload);
		expect(filesystem.finished).toBe(1);
		expect(getOrThrow(await env.exec([process.execPath, "-e", ""], undefined, context))).toEqual({ exitCode: 0 });
	} finally {
		filesystem.fail = false;
		filesystem.bytes = [];
		filesystem.finished = 0;
		create.mockRestore();
		await env.cleanup(context);
		await rm(cwd, { recursive: true, force: true });
	}
});
