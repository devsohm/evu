import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { describe, expect, it } from "vitest";
import {
	createWindowedOutputHandler,
	getOrThrow,
	type ShellOutputInfo,
	wrapEnvWithOutputWindow,
} from "../src/index.ts";
import { createLocalEnv } from "../src/local/node.ts";
import { createMemoryTransportPair, createRemoteEnv } from "../src/remote/client.ts";
import { serveEnv } from "../src/remote/server-entry.ts";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();
const encoder = new TextEncoder();

describe("@evu/env ShellOutputWindow enforcement", () => {
	it("validates window bounds and rejects invalid configurations", () => {
		const noop = () => {};
		expect(() =>
			createWindowedOutputHandler({ maxBytes: -1, maxLines: 5, minIntervalMs: 0, bytesPerSecond: 100 }, noop),
		).toThrow(RangeError);
		expect(() =>
			createWindowedOutputHandler({ maxBytes: 10, maxLines: 1.5, minIntervalMs: 0, bytesPerSecond: 100 }, noop),
		).toThrow(RangeError);
		expect(() =>
			createWindowedOutputHandler({ maxBytes: 10, maxLines: 5, minIntervalMs: 1e30, bytesPerSecond: 100 }, noop),
		).toThrow(RangeError);
		expect(() =>
			createWindowedOutputHandler({ maxBytes: 10, maxLines: 5, minIntervalMs: 0, bytesPerSecond: Number.NaN }, noop),
		).toThrow(RangeError);
	});

	it("buffers throttled output across streams, drops excess into accurate skips, and preserves UTF-8 boundaries", async () => {
		let clock = 1000;
		const events: { text: string; info: ShellOutputInfo }[] = [];
		const handler = createWindowedOutputHandler(
			{ maxBytes: 12, maxLines: 2, minIntervalMs: 50, bytesPerSecond: 1000 },
			(text, _ctx, info) => {
				events.push({ text, info });
			},
			() => clock,
		);

		handler.onOutput("", BACKGROUND_CONTEXT, { stream: "stdout" });
		expect(events).toHaveLength(0);

		// First small chunk delivers immediately at t=1000
		handler.onOutput("hi\n", BACKGROUND_CONTEXT, { stream: "stdout" });
		expect(events).toEqual([{ text: "hi\n", info: { stream: "stdout" } }]);

		// Buffered chunks within minIntervalMs merge consecutive same-stream and separate distinct streams
		clock = 1010;
		handler.onOutput("a", BACKGROUND_CONTEXT, { stream: "stdout" });
		handler.onOutput("b", BACKGROUND_CONTEXT, { stream: "stdout" });
		handler.onOutput("e", BACKGROUND_CONTEXT, { stream: "stderr" });
		expect(events).toHaveLength(1);

		// Advance clock past nextReadyAt: delivers merged stdout + stderr cleanly without skipping
		clock = 1060;
		handler.onOutput("f", BACKGROUND_CONTEXT, { stream: "stderr" });
		expect(events.slice(1)).toEqual([
			{ text: "ab", info: { stream: "stdout" } },
			{ text: "ef", info: { stream: "stderr" } },
		]);

		// Burst exceeding 4*(max+1) drops whole pieces and trims UTF-8 safely across multi-byte chars
		clock = 1070;
		handler.onOutput("drop-whole-1\n", BACKGROUND_CONTEXT, { stream: "stdout" });
		handler.onOutput("drop-whole-2\n", BACKGROUND_CONTEXT, { stream: "stderr" });
		handler.onOutput("éééééééééééééééé", BACKGROUND_CONTEXT, { stream: "stdout" });
		handler.onOutput("tail-end", BACKGROUND_CONTEXT, { stream: "stderr" });
		handler.flush(BACKGROUND_CONTEXT);
		handler.flush(BACKGROUND_CONTEXT);

		const burst = events.at(-1)!;
		expect(burst.info.stream).toBe("stderr");
		expect(burst.info.skipped).toBeDefined();
		expect(burst.text.endsWith("tail-end")).toBe(true);
		const totalInput = "drop-whole-1\n" + "drop-whole-2\n" + "éééééééééééééééé" + "tail-end";
		expect(encoder.encode(burst.text).byteLength + burst.info.skipped!.bytes).toBe(
			encoder.encode(totalInput).byteLength,
		);
		expect(burst.text.split("\n").length - 1 + burst.info.skipped!.newlines).toBe(2);
		expect(burst.info.skipped!.endsWithNewline).toBe(false);

		handler.dispose();
		handler.dispose();
	});

	it("handles line-limited trimming, UTF-8 snap-to-zero without skip, and real-timer throttled delivery", async () => {
		// UTF-8 char boundary snap-to-zero case (2-byte 'é' at index 0 with maxBytes=0, maxLines=0 -> keepBytes=1 -> cut snaps from 1 to 0)
		const snapEvents: { text: string; info: ShellOutputInfo }[] = [];
		const snapHandler = createWindowedOutputHandler(
			{ maxBytes: 0, maxLines: 0, minIntervalMs: 0, bytesPerSecond: 1_000_000 },
			(text, _ctx, info) => snapEvents.push({ text, info }),
		);
		snapHandler.onOutput("é", BACKGROUND_CONTEXT, { stream: "stdout" });
		expect(snapEvents).toEqual([{ text: "é", info: { stream: "stdout" } }]);
		snapHandler.dispose();

		// Line-limited trim where bytes <= maxBytes but lines > maxLines
		const lineEvents: { text: string; info: ShellOutputInfo }[] = [];
		const lineHandler = createWindowedOutputHandler(
			{ maxBytes: 1000, maxLines: 2, minIntervalMs: 0, bytesPerSecond: 1_000_000 },
			(text, _ctx, info) => lineEvents.push({ text, info }),
		);
		lineHandler.onOutput("1\n2\n3\n4\n5\n", BACKGROUND_CONTEXT, { stream: "stdout" });
		expect(lineEvents).toHaveLength(1);
		expect(lineEvents[0]!.info.skipped).toEqual({ bytes: 5, newlines: 2, endsWithNewline: false });
		expect(lineEvents[0]!.text).toBe("\n4\n5\n");
		lineHandler.dispose();

		// Real timer delivery when minIntervalMs > 0
		const timedEvents: string[] = [];
		const timedHandler = createWindowedOutputHandler(
			{ maxBytes: 100, maxLines: 10, minIntervalMs: 15, bytesPerSecond: 1_000_000 },
			(text) => timedEvents.push(text),
		);
		timedHandler.onOutput("first", BACKGROUND_CONTEXT, { stream: "stdout" });
		timedHandler.onOutput("second", BACKGROUND_CONTEXT, { stream: "stdout" });
		expect(timedEvents).toEqual(["first"]);
		await new Promise((r) => setTimeout(r, 35));
		expect(timedEvents).toEqual(["first", "second"]);
		timedHandler.dispose();
	});

	it("propagates synchronous and asynchronous timer callback errors cleanly", async () => {
		const syncHandler = createWindowedOutputHandler(
			{ maxBytes: 100, maxLines: 10, minIntervalMs: 0, bytesPerSecond: 1_000_000 },
			() => {
				throw new Error("sync_boom");
			},
		);
		expect(() => syncHandler.onOutput("x", BACKGROUND_CONTEXT, { stream: "stdout" })).toThrow("sync_boom");
		// After failure, subsequent pushes and flush are no-ops
		syncHandler.onOutput("y", BACKGROUND_CONTEXT, { stream: "stdout" });
		syncHandler.flush(BACKGROUND_CONTEXT);
		syncHandler.dispose();

		// Async timer throw surfaces on next push
		let calls = 0;
		const asyncPushHandler = createWindowedOutputHandler(
			{ maxBytes: 100, maxLines: 10, minIntervalMs: 10, bytesPerSecond: 1_000_000 },
			() => {
				calls++;
				if (calls === 2) throw new Error("async_timer_boom");
			},
		);
		asyncPushHandler.onOutput("1", BACKGROUND_CONTEXT, { stream: "stdout" });
		asyncPushHandler.onOutput("2", BACKGROUND_CONTEXT, { stream: "stdout" });
		await new Promise((r) => setTimeout(r, 25));
		expect(() => asyncPushHandler.onOutput("3", BACKGROUND_CONTEXT, { stream: "stdout" })).toThrow("async_timer_boom");
		asyncPushHandler.dispose();

		// Async timer throw surfaces on flush
		let flushCalls = 0;
		const asyncFlushHandler = createWindowedOutputHandler(
			{ maxBytes: 100, maxLines: 10, minIntervalMs: 10, bytesPerSecond: 1_000_000 },
			() => {
				flushCalls++;
				if (flushCalls === 2) throw new Error("async_flush_boom");
			},
		);
		asyncFlushHandler.onOutput("1", BACKGROUND_CONTEXT, { stream: "stdout" });
		asyncFlushHandler.onOutput("2", BACKGROUND_CONTEXT, { stream: "stdout" });
		await new Promise((r) => setTimeout(r, 25));
		expect(() => asyncFlushHandler.flush(BACKGROUND_CONTEXT)).toThrow("async_flush_boom");
		asyncFlushHandler.dispose();
	});

	it("wrapEnvWithOutputWindow delegates properties, passthrough exec, windowed burst exec, and flush errors", async () => {
		const dir = await makeTempDir("evu-env-win-wrap-");
		const base = createLocalEnv({ cwd: dir });
		const wrapped = wrapEnvWithOutputWindow(base);

		expect(wrapped.id).toBe(base.id);
		expect(wrapped.cwd).toBe(dir);
		wrapped.cwd = dir;
		expect(getOrThrow(await wrapped.exists(".", BACKGROUND_CONTEXT))).toBe(true);

		// Passthrough without window
		const plain = getOrThrow(
			await wrapped.exec([process.execPath, "-e", "process.stdout.write('plain')"], undefined, BACKGROUND_CONTEXT),
		);
		expect(plain.exitCode).toBe(0);

		// Callback error thrown during final flush (throttled second chunk)
		let count = 0;
		const errRes = await wrapped.exec(
			[
				process.execPath,
				"-e",
				"process.stdout.write('first\\n'); setTimeout(() => process.stdout.write('second\\n'), 5);",
			],
			{
				window: { maxBytes: 100, maxLines: 10, minIntervalMs: 5000, bytesPerSecond: 1_000_000 },
				onOutput: () => {
					count++;
					if (count === 2) throw new Error("flush_cb_err");
				},
			},
			BACKGROUND_CONTEXT,
		);
		expect(errRes.ok).toBe(false);
		if (!errRes.ok) {
			expect(errRes.error.code).toBe("callback_error");
			expect(errRes.error.message).toBe("flush_cb_err");
		}

		await wrapped.cleanup(BACKGROUND_CONTEXT);
	});

	it("preserves info.skipped when layering window handlers and avoids double-windowing across serveEnv(wrapEnvWithOutputWindow(...))", async () => {
		let clock = 1000;
		const forwarded: { text: string; info: ShellOutputInfo }[] = [];
		const outer = createWindowedOutputHandler(
			{ maxBytes: 120, maxLines: 5, minIntervalMs: 50, bytesPerSecond: 1e9 },
			(text, _ctx, info) => forwarded.push({ text, info }),
			() => clock,
		);
		outer.onOutput("first\n", BACKGROUND_CONTEXT, { stream: "stdout" });
		clock = 1010;
		outer.onOutput("buf\n", BACKGROUND_CONTEXT, { stream: "stdout" });
		outer.onOutput("after\n", BACKGROUND_CONTEXT, {
			stream: "stdout",
			skipped: { bytes: 100, newlines: 10, endsWithNewline: true },
		});
		outer.flush(BACKGROUND_CONTEXT);
		expect(forwarded.at(-1)).toEqual({
			text: "after\n",
			info: { stream: "stdout", skipped: { bytes: 104, newlines: 11, endsWithNewline: true } },
		});
		outer.dispose();

		const dir = await makeTempDir("evu-env-double-win-");
		const base = createLocalEnv({ cwd: dir });
		const wrapped = wrapEnvWithOutputWindow(base);
		const pair = createMemoryTransportPair();
		const srv = serveEnv(wrapped, pair.server);
		const remote = createRemoteEnv(pair.client, { cwd: dir });
		try {
			const script = "for (let i = 0; i < 600; i++) process.stdout.write('line-' + i + '\\n');";
			let totalBytes = 0;
			let totalNewlines = 0;
			let sawSkipped = false;
			const res = getOrThrow(
				await remote.exec(
					[process.execPath, "-e", script],
					{
						window: { maxBytes: 120, maxLines: 5, minIntervalMs: 0, bytesPerSecond: 1e9 },
						onOutput(text, _ctx, info) {
							totalBytes += encoder.encode(text).byteLength + (info.skipped?.bytes ?? 0);
							totalNewlines += (text.match(/\n/g)?.length ?? 0) + (info.skipped?.newlines ?? 0);
							if (info.skipped) sawSkipped = true;
						},
					},
					BACKGROUND_CONTEXT,
				),
			);
			expect(res.exitCode).toBe(0);
			expect(sawSkipped).toBe(true);
			let expectedBytes = 0;
			for (let i = 0; i < 600; i++) expectedBytes += `line-${i}\n`.length;
			expect(totalBytes).toBe(expectedBytes);
			expect(totalNewlines).toBe(600);
		} finally {
			await remote.close();
			await srv.close();
			await wrapped.cleanup(BACKGROUND_CONTEXT);
		}
	});

	it("delivers buffered pieces and incoming info.skipped when followed by an empty-text skipped chunk", () => {
		let t = 0;
		const seen: Array<{ text: string; stream: string; skipped?: { bytes: number; newlines: number } }> = [];
		const handler = createWindowedOutputHandler(
			{ minIntervalMs: 50, maxBytes: 1024, maxLines: 100, bytesPerSecond: 1024 },
			(text, _ctx, info) => {
				seen.push({ text, stream: info.stream, skipped: info.skipped });
			},
			() => t,
		);
		handler.onOutput("first\n", BACKGROUND_CONTEXT, { stream: "stdout" });
		handler.onOutput("buf\n", BACKGROUND_CONTEXT, { stream: "stdout" });
		handler.onOutput("", BACKGROUND_CONTEXT, {
			stream: "stderr",
			skipped: { bytes: 50, newlines: 3, endsWithNewline: true },
		});
		t = 100;
		handler.flush(BACKGROUND_CONTEXT);
		expect(seen).toHaveLength(2);
		expect(seen[1]).toEqual({
			text: "",
			stream: "stderr",
			skipped: { bytes: 54, newlines: 4, endsWithNewline: true },
		});
	});
});
