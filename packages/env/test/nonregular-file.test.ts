import { spawnSync } from "node:child_process";
import { mkdtemp, open, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@evu/core/context";
import { expect, test, vi } from "vitest";
import { getOrThrow } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

test("the Windows no-follow policy refuses a symlink while ordinary reads can follow it", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "evu-file-link-policy-"));
	const env = new NodeExecutionEnv({ cwd });
	try {
		await writeFile(join(cwd, "target"), "contents");
		await symlink(join(cwd, "target"), join(cwd, "link"));
		// Exercise the Windows policy with real files; this does not emulate Windows filesystem APIs.
		vi.stubGlobal("process", { ...process, platform: "win32" });
		expect(await env.openBinaryReader("link", { noFollow: true }, context)).toMatchObject({
			ok: false,
			error: { code: "invalid", message: "Refusing to follow a symbolic link" },
		});
		for (const [path, options] of [
			["link", undefined],
			["target", { noFollow: true }],
		] as const) {
			const reader = getOrThrow(await env.openBinaryReader(path, options, context));
			try {
				expect(new TextDecoder().decode(getOrThrow(await reader.read(0, 8, context)))).toBe("contents");
			} finally {
				await reader.close(context);
			}
		}
	} finally {
		vi.unstubAllGlobals();
		await env.cleanup(context);
		await rm(cwd, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")("binary reads refuse a named pipe without waiting for a writer", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "evu-nonregular-file-"));
	const env = new NodeExecutionEnv({ cwd });
	try {
		const created = spawnSync("mkfifo", [join(cwd, "pipe")], { timeout: 5000 });
		expect(created.status).toBe(0);
		expect(await env.openBinaryReader("pipe", undefined, context)).toMatchObject({
			ok: false,
			error: { code: "invalid" },
		});
		await writeFile(join(cwd, "regular"), "readable");
		const reader = getOrThrow(await env.openBinaryReader("regular", undefined, context));
		try {
			expect(new TextDecoder().decode(getOrThrow(await reader.read(0, 8, context)))).toBe("readable");
		} finally {
			await reader.close(context);
		}
	} finally {
		await env.cleanup(context);
		await rm(cwd, { recursive: true, force: true });
	}
});

test.skipIf(process.platform === "win32")(
	"text-line readers refuse a named pipe without waiting for a writer",
	async () => {
		const cwd = await mkdtemp(join(tmpdir(), "evu-nonregular-lines-"));
		const env = new NodeExecutionEnv({ cwd });
		const controller = new AbortController();
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			const path = join(cwd, "pipe");
			expect(spawnSync("mkfifo", [path], { timeout: 5000 }).status).toBe(0);
			const reading = env.openTextLineReader("pipe", withAbortSignal(controller.signal, context)).then((result) => {
				settled = true;
				return result;
			});
			try {
				const result = await Promise.race([
					reading,
					new Promise<undefined>((resolve) => {
						timer = setTimeout(() => resolve(undefined), 1000);
					}),
				]);
				expect(result).toMatchObject({ ok: false, error: { code: "invalid" } });
			} finally {
				clearTimeout(timer);
				controller.abort();
				if (!settled) {
					const writer = await open(path, "w");
					await writer.close();
				}
				const result = await reading;
				if (result.ok) await result.value.close(context);
			}
		} finally {
			await env.cleanup(context);
			await rm(cwd, { recursive: true, force: true });
		}
	},
);
