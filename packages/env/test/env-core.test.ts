import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import {
	err,
	ExecutionError,
	FileError,
	getOrThrow,
	getOrUndefined,
	LineScanner,
	ok,
	rangeDecoder,
	startsWithBom,
	StreamDecoder,
	toError,
} from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

describe("@evu/env", () => {
	it("provides Result helpers, error classes, BOM detection, streaming UTF-8 decoding, and line scanning", () => {
		expect(getOrThrow(ok(42))).toBe(42);
		expect(() => getOrThrow(err(new FileError("not_found", "missing", "/tmp/a")))).toThrow(FileError);
		expect(getOrUndefined(ok({ ok: true }))).toEqual({ ok: true });
		expect(getOrUndefined(err<{ ok: boolean }, string>("boom"))).toBeUndefined();
		expect(toError(new Error("e")).message).toBe("e");
		expect(toError("s").message).toBe("s");
		expect(toError({ a: 1 }).message).toBe('{"a":1}');
		const execError = new ExecutionError("timeout", "timed out");
		expect(execError.code).toBe("timeout");
		expect(execError.name).toBe("ExecutionError");

		const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, 0x61, 0x0a, 0x62]);
		expect(startsWithBom(bomBytes)).toBe(true);
		expect(startsWithBom(new Uint8Array([0x61]))).toBe(false);
		expect(rangeDecoder().decode(bomBytes.subarray(3))).toBe("a\nb");

		const decoder = new StreamDecoder();
		expect(decoder.decode(bomBytes.subarray(0, 4)) + decoder.decode(bomBytes.subarray(4)) + decoder.decode()).toBe(
			"a\nb",
		);

		const scanner = new LineScanner(0, 2);
		scanner.push(new TextEncoder().encode("first\nsecond\nthird"));
		const scan = scanner.finish();
		expect(scan.newlines).toBe(2);
		expect(scan.start).toBe(0);
		expect(scan.end).toBe(12);
	});

	it("runs file and shell operations via NodeExecutionEnv with zero durable dependencies", async () => {
		const dir = await mkdtemp(join(tmpdir(), "evu-env-core-"));
		const env = new NodeExecutionEnv({ cwd: dir });
		try {
			getOrThrow(await env.writeFile("hello.txt", "line1\nline2\n", context));
			expect(getOrThrow(await env.readTextFile("hello.txt", context))).toBe("line1\nline2\n");
			expect(getOrThrow(await env.readTextLines("hello.txt", { maxLines: 1 }, context))).toEqual(["line1"]);
			let stdout = "";
			const shell = getOrThrow(
				await env.exec(
					[process.execPath, "-e", "process.stdout.write('ok')"],
					{
						onOutput: (chunk, _ctx, info) => {
							if (info.stream === "stdout") stdout += chunk;
						},
					},
					context,
				),
			);
			expect(shell.exitCode).toBe(0);
			expect(stdout).toBe("ok");
		} finally {
			await env.cleanup(context);
			await rm(dir, { recursive: true, force: true });
		}
	});
});
