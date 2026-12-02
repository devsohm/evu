import { execFile } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { asRequestId, asRunId, asStreamId, createEngine, MemoryJournalBackend } from "../src/index.ts";
import { openNodeJsonlJournalBackend } from "../src/stores/jsonl/node.ts";
import { useTempDir } from "./helpers/fakes.ts";

const { tempDirs } = useTempDir();

it("captures the notification target when a Memory submission is admitted", async () => {
	const backend = new MemoryJournalBackend();
	const engine = await createEngine(backend);
	const streamId = asStreamId("notification-input");
	const original = { runId: asRunId("observer"), name: "original" };
	const notify = { ...original };
	try {
		const result = await engine.execution.submit({
			streamId,
			requestId: asRequestId("request"),
			kind: "input",
			payload: "hello",
			notify,
		});
		expect(result.status).toBe("admitted");
		notify.runId = asRunId("next-observer");
		notify.name = "next-request";
		expect((await backend.listInbox("stream", streamId))[0]?.policy.notify).toEqual(original);
	} finally {
		await engine.close();
	}
});

it.each(["append", "abort", "close"] as const)(
	"keeps a standalone JSONL tail alive until %s and then releases the process",
	async (mode) => {
		const directory = await mkdtemp(join(tmpdir(), "evu-tail-process-"));
		tempDirs.push(directory);
		const streamId = asStreamId("tail-stream");
		const seed = await openNodeJsonlJournalBackend(directory);
		try {
			await seed.events.append(streamId, [{ type: "entry", payload: 1, schemaVersion: 1 }]);
		} finally {
			await seed.close();
		}

		const nodeModule = new URL("../src/stores/jsonl/node.ts", import.meta.url).href;
		const worker = `
			import { openNodeJsonlReader } from ${JSON.stringify(nodeModule)};
			const [directory, mode] = process.argv.slice(1);
			const reader = await openNodeJsonlReader(directory);
			const abort = new AbortController();
			const iterator = reader.tail("tail-stream", {
				afterSeq: 1,
				pollMs: mode === "append" ? 10 : 10000,
				signal: abort.signal,
			})[Symbol.asyncIterator]();
			const pending = iterator.next();
			console.log("READY");
			if (mode !== "append") {
				setTimeout(() => mode === "abort" ? abort.abort() : void reader.close(), 50);
			}
			const result = await pending;
			console.log(JSON.stringify(result.done ? { done: true } : { done: false, seq: result.value.seq }));
			await iterator.return();
			await reader.close();
		`;
		const ready = Promise.withResolvers<void>();
		const finished = Promise.withResolvers<{
			readonly error: Error | null;
			readonly stdout: string;
			readonly stderr: string;
		}>();
		let output = "";
		const child = execFile(
			process.execPath,
			["--conditions=source", "--experimental-strip-types", "--input-type=module", "--eval", worker, directory, mode],
			{ timeout: 5000 },
			(error, stdout, stderr) => {
				ready.reject(error ?? new Error("Tail process exited before announcing readiness"));
				finished.resolve({ error, stdout, stderr });
			},
		);
		child.stdout?.on("data", (chunk: string) => {
			output += chunk;
			if (output.includes("READY\n")) ready.resolve();
		});
		try {
			await ready.promise;
			if (mode === "append") {
				await new Promise((resolve) => setTimeout(resolve, 100));
				expect(child.exitCode, output).toBeNull();
				const writer = await openNodeJsonlJournalBackend(directory);
				try {
					await writer.events.append(streamId, [{ type: "entry", payload: 2, schemaVersion: 1 }]);
				} finally {
					await writer.close();
				}
			}
			const result = await finished.promise;
			expect(result.error, result.stderr).toBeNull();
			expect(result.stdout).toContain(mode === "append" ? '{"done":false,"seq":2}' : '{"done":true}');
		} finally {
			child.kill();
			await finished.promise;
		}
	},
);
