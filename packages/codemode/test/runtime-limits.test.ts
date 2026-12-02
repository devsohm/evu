import { expect, test } from "vitest";
import { CodemodeSandbox, InlineCodemodeSandbox, loadQuickJSWasm, type CodemodeHostCall } from "../src/index.ts";

test("a rejected worker location releases its reservation before a worker can start", async () => {
	let reservations = 0,
		started = 0;
	const sandbox = new CodemodeSandbox({
		workerUrl: new URL("https://runtime.example.test/worker.js"),
		acquireWorker() {
			reservations++;
			return () => reservations--;
		},
		onWorkerStarted() {
			started++;
		},
	});
	try {
		expect(await sandbox.execute("return 42;")).toMatchObject({
			ok: false,
			error: { kind: "sandbox", message: expect.stringContaining("Failed to start worker") },
		});
		expect(reservations).toBe(0);
		expect(started).toBe(0);
	} finally {
		await sandbox.close();
	}
});

test("an incompatible WebAssembly module fails initialization in both runtime modes", async () => {
	const wasm = await WebAssembly.compile(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0]));
	const exits: Promise<void>[] = [];
	for (const sandbox of [
		new InlineCodemodeSandbox({ wasm }),
		new CodemodeSandbox({ wasm, onWorkerStarted: (exit) => exits.push(exit) }),
	]) {
		try {
			expect(await sandbox.execute('store("key", 1); return 42;')).toMatchObject({
				ok: false,
				error: { kind: "sandbox" },
				calls: [],
				output: [],
			});
		} finally {
			await sandbox.close();
		}
	}
	await Promise.all(exits);
});

test("a failed worker-start callback terminates the worker and releases its reservation", async () => {
	const exited: Promise<void>[] = [],
		failure = new Error("Worker owner unavailable");
	let reservations = 0;
	const sandbox = new CodemodeSandbox({
		acquireWorker() {
			reservations++;
			return () => {
				reservations--;
			};
		},
		onWorkerStarted(exit) {
			exited.push(exit);
			throw failure;
		},
	});
	try {
		expect(await sandbox.execute("return 42;")).toMatchObject({
			ok: false,
			error: { kind: "sandbox", message: failure.message },
		});
		await Promise.all(exited);
		expect(reservations).toBe(0);
	} finally {
		await sandbox.close();
	}
});

test("unbounded asynchronous jobs exhaust their interrupt budget and leave a fresh invocation usable", async () => {
	const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm(), interruptBudget: 5 });
	try {
		expect(
			await sandbox.execute("async function loop() { while (true) await Promise.resolve(); } return loop();"),
		).toMatchObject({ ok: false, error: { kind: "timeout" } });
		expect(await sandbox.execute("return 6 * 7;")).toMatchObject({ ok: true, value: 42 });
	} finally {
		await sandbox.close();
	}
});

test.each([false, true])(
	"memory exhaustion before and after a host result stays a script failure, worker: %s",
	async (worker) => {
		const options = { memoryLimitBytes: 8 * 1024 * 1024, tools: [{ name: "ready", execute: () => 1 }] };
		const sandbox = worker
			? new CodemodeSandbox(options)
			: new InlineCodemodeSandbox({ ...options, wasm: loadQuickJSWasm() });
		try {
			for (const prefix of ["", "await tools.ready();"])
				expect(await sandbox.execute(`${prefix} return 'x'.repeat(32 * 1024 * 1024);`)).toMatchObject({
					ok: false,
					error: { kind: "script", message: expect.stringMatching(/memory/i) },
				});
			const waiting = Promise.withResolvers<CodemodeHostCall>();
			const run = sandbox.start("await tools.ready(); return 'x'.repeat(32 * 1024 * 1024);", {
				tools: [{ name: "ready" }],
				startedAt: 1000,
				seed: 1,
				onCall: waiting.resolve,
			});
			const call = await waiting.promise;
			run.deliver(1, 1001, call.id, { ok: true, value: 1 });
			expect(await run.result).toMatchObject({
				ok: false,
				error: { kind: "script", message: expect.stringMatching(/memory/i) },
				during: { seq: 1, issued: 1 },
			});
			expect(await sandbox.execute("return 6 * 7;")).toMatchObject({ ok: true, value: 42 });
		} finally {
			await sandbox.close();
		}
	},
);

test.each([false, true])(
	"recursive scripts fail within the sandbox and release the runtime, worker: %s",
	async (worker) => {
		const sandbox = worker ? new CodemodeSandbox() : new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		try {
			expect(await sandbox.execute("function recurse() { return recurse(); } return recurse();")).toMatchObject({
				ok: false,
				error: { kind: "script", message: expect.stringMatching(/stack/i) },
			});
			expect(await sandbox.execute("return 'usable';")).toMatchObject({ ok: true, value: "usable" });
		} finally {
			await sandbox.close();
		}
	},
);
