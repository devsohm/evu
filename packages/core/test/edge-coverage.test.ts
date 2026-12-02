import { describe, expect, it } from "vitest";
import { isJsonValue } from "../src/json.ts";
import { OutputBuffer, Progress, sanitizeOutput } from "../src/output.ts";

describe("@evu/core uncovered edge coverage", () => {
	it("evicts excess chunks on tail OutputBuffer, preserves single-chunk head snapshots, and strips CSI/C1 sequences", () => {
		const tail = new OutputBuffer({ retain: "tail", maxBytes: 10, maxLines: 2 });
		for (let i = 0; i < 80; i++) {
			tail.push(`l${i}\n`);
		}
		expect(tail.snapshot().text).toContain("l79");
		expect(tail.push("", { bytes: 5, newlines: 1, endsWithNewline: true })).toBe(true);

		const head = new OutputBuffer({ retain: "head", maxBytes: 100, maxLines: 10 });
		head.push("short");
		expect(head.snapshot().text).toBe("short");
		expect(sanitizeOutput("\x1b[1 mhello")).toBe("hello");
		expect(sanitizeOutput("\u009dtitle\u009cworld")).toBe("world");
		expect(sanitizeOutput("\x1b]0;title\u009c\x07ok")).toBe("ok");
		expect(sanitizeOutput("\u009b31mred\u009b0m")).toBe("red");
	});

	it("handles Progress markAndWait after stop and synchronous write throws", async () => {
		const errors: unknown[] = [];
		const progress = new Progress(
			() => {
				throw new Error("sync boom");
			},
			(err) => errors.push(err),
			0,
		);
		await expect(progress.markAndWait()).rejects.toThrow("sync boom");
		expect(errors).toHaveLength(1);
		await progress.stop();
		await expect(progress.markAndWait()).resolves.toBeUndefined();
	});

	it("validates non-empty JSON arrays", () => {
		expect(isJsonValue([1, "ok", true, null, { nested: [false] }])).toBe(true);
	});
});
