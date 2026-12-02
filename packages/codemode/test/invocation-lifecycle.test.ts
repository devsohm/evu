import { expect, test, vi } from "vitest";
import {
	CodemodeSandbox,
	InlineCodemodeSandbox,
	RemoteCodemodeSandbox,
	loadQuickJSWasm,
	type CodemodeHostCall,
	type CodemodeRemoteReply,
} from "../src/index.ts";

test("deterministic execution delivers host results in explicit sequence and rejects duplicate delivery", async () => {
	const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
	const entered = Promise.withResolvers<CodemodeHostCall>();
	const run = sandbox.start('return await tools.answer({ question: "life" });', {
		startedAt: 1000,
		seed: 7,
		tools: [{ name: "answer" }],
		onCall: (call) => entered.resolve(call),
	});
	try {
		const call = await entered.promise;
		expect({ name: call.name, target: call.target, args: call.args }).toEqual({
			name: "answer",
			target: "tool",
			args: { question: "life" },
		});
		expect(() => run.deliver(0, 1001, call.id, { ok: true, value: 42 })).toThrow("not a positive integer used once");
		expect(() => run.deliver(1, NaN, call.id, { ok: true, value: 42 })).toThrow("not a finite number");
		expect(() => run.deliver(1, 1001, call.id + 1, { ok: true, value: 42 })).toThrow("not waiting for a result");
		run.deliver(1, 1001, call.id, { ok: true, value: 42 });
		expect(() => run.deliver(1, 1001, call.id, { ok: true, value: 99 })).toThrow("not a positive integer used once");
		expect(await run.result).toMatchObject({ ok: true, value: 42, calls: [{ name: "answer", status: "ok" }] });
		expect(run.finished).toBe(true);
	} finally {
		await sandbox.close();
	}
});

test("script-visible host failures preserve structured error properties and unsuccessful calls", async () => {
	const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
	const call = Promise.withResolvers<CodemodeHostCall>();
	const run = sandbox.start("try { await tools.answer(); } catch (error) { return [error.message, error.code]; }", {
		startedAt: 0,
		seed: 0,
		tools: [{ name: "answer" }],
		onCall: (value) => call.resolve(value),
	});
	try {
		run.deliver(1, 10, (await call.promise).id, {
			ok: false,
			message: "temporarily unavailable",
			properties: { code: "OFFLINE" },
		});
		expect(await run.result).toMatchObject({
			ok: true,
			value: ["temporarily unavailable", "OFFLINE"],
			calls: [{ name: "answer", status: "error" }],
		});
	} finally {
		await sandbox.close();
	}
});

test("closing an active sandbox aborts its host call and prevents later execution", async () => {
	const entered = Promise.withResolvers<AbortSignal>();
	const sandbox = new InlineCodemodeSandbox({
		wasm: loadQuickJSWasm(),
		tools: [
			{
				name: "wait",
				execute(_input, { signal }) {
					entered.resolve(signal);
					return new Promise(() => {});
				},
			},
		],
	});
	const result = sandbox.execute("return await tools.wait();");
	const signal = await entered.promise;
	await sandbox.close();
	expect(signal.aborted).toBe(true);
	expect(await result).toMatchObject({
		ok: false,
		error: { kind: "aborted", message: "Sandbox closed" },
		calls: [{ name: "wait", status: "cancelled" }],
	});
	await expect(sandbox.execute("return 42;")).rejects.toThrow("Sandbox is closed");
	await sandbox.close();
});

test("closing during WASM loading does not acquire capacity or start a worker afterward", async () => {
	const wasm = await loadQuickJSWasm();
	const loading = Promise.withResolvers<typeof wasm>();
	let acquisitions = 0;
	const exits: Promise<void>[] = [];
	const sandbox = new CodemodeSandbox({
		wasm: loading.promise,
		acquireWorker() {
			acquisitions++;
			return () => {};
		},
		onWorkerStarted: (exit) => exits.push(exit),
	});
	const pending = sandbox.execute("return 42;");
	try {
		await sandbox.close();
		expect(await pending).toMatchObject({ ok: false, error: { kind: "aborted", message: "Sandbox closed" } });
		loading.resolve(wasm);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(acquisitions).toBe(0);
		expect(exits).toEqual([]);
	} finally {
		loading.resolve(wasm);
		await sandbox.close();
		await Promise.all(exits);
	}
});

test("cancellation during worker acquisition releases the reservation without starting a worker", async () => {
	const controller = new AbortController();
	const release = vi.fn();
	const exits: Promise<void>[] = [];
	const sandbox = new CodemodeSandbox({
		wasm: await loadQuickJSWasm(),
		acquireWorker() {
			controller.abort(new Error("Cancelled while acquiring capacity"));
			return release;
		},
		onWorkerStarted: (exit) => exits.push(exit),
	});
	try {
		const result = await sandbox.execute("return 42;", { signal: controller.signal });
		expect(result).toMatchObject({
			ok: false,
			error: { kind: "aborted", message: "Cancelled while acquiring capacity" },
		});
		expect(exits).toEqual([]);
		expect(release).toHaveBeenCalledOnce();
	} finally {
		await sandbox.close();
		await Promise.all(exits);
	}
});

test.each(["abort", "close"] as const)("remote launch is skipped when a queued run ends through %s", async (ending) => {
	const controller = new AbortController();
	const execute = vi.fn(async () => {});
	const sandbox = new RemoteCodemodeSandbox({ remote: () => ({ execute }) });
	try {
		const pending = sandbox.execute("return 42;", { signal: controller.signal });
		if (ending === "abort") controller.abort();
		else await sandbox.close();
		expect(await pending).toMatchObject({ ok: false, error: { kind: "aborted" } });
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(execute).not.toHaveBeenCalled();
	} finally {
		await sandbox.close();
	}
});

test("a remote exchange returns stop when the caller aborts during endpoint startup", async () => {
	const controller = new AbortController();
	const reply = Promise.withResolvers<CodemodeRemoteReply>();
	const sandbox = new RemoteCodemodeSandbox({
		remote: () => ({
			async execute(_request, exchange) {
				controller.abort();
				reply.resolve(await exchange([{ type: "output", item: { type: "text", text: "Late output" } }]));
			},
		}),
	});
	try {
		expect(await sandbox.execute("return 42;", { signal: controller.signal })).toMatchObject({
			ok: false,
			error: { kind: "aborted" },
			output: [],
		});
		expect(await reply.promise).toEqual({ type: "stop" });
	} finally {
		await sandbox.close();
	}
});

test("closing during WASM loading does not instantiate an inline VM afterward", async () => {
	const wasm = await loadQuickJSWasm();
	const loading = Promise.withResolvers<typeof wasm>();
	const instantiate = vi.spyOn(WebAssembly, "instantiate");
	const sandbox = new InlineCodemodeSandbox({ wasm: loading.promise });
	try {
		const pending = sandbox.execute("return 42;");
		await sandbox.close();
		expect(await pending).toMatchObject({ ok: false, error: { kind: "aborted", message: "Sandbox closed" } });
		loading.resolve(wasm);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(instantiate).not.toHaveBeenCalled();
	} finally {
		instantiate.mockRestore();
		loading.resolve(wasm);
		await sandbox.close();
	}
});

test("invalid deterministic configuration fails before executing code", async () => {
	const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
	try {
		for (const options of [
			{ startedAt: -1, seed: 0 },
			{ startedAt: 0, seed: 0.5 },
			{ startedAt: 0, seed: 0, tools: [{ name: "x" }, { name: "x" }] },
			{
				startedAt: 0,
				seed: 0,
				tools: [
					{ name: "a", jsName: "x" },
					{ name: "b", jsName: "x" },
				],
			},
		])
			expect(() => sandbox.start("return 42;", { ...options, onCall() {} })).toThrow();
		expect(await sandbox.execute("return 42;")).toMatchObject({ ok: true, value: 42 });
	} finally {
		await sandbox.close();
	}
});

test("a host callback throwing a value without a string representation rejects the awaiting call", async () => {
	const sandbox = new InlineCodemodeSandbox({
		wasm: loadQuickJSWasm(),
		tools: [
			{
				name: "answer",
				execute() {
					throw Object.create(null);
				},
			},
		],
	});
	try {
		expect(
			await sandbox.execute("try { await tools.answer(); } catch (error) { return error.message; }", {
				timeoutMs: 1500,
			}),
		).toMatchObject({ ok: true, value: "Unknown error", calls: [{ status: "error" }] });
	} finally {
		await sandbox.close();
	}
});

test("unsupported result values and clock times leave the result slot available", async () => {
	const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
	const limit = 18_446_744_073_709;
	const call = Promise.withResolvers<CodemodeHostCall>();
	try {
		expect(() => sandbox.start("return Date.now();", { startedAt: limit + 1, seed: 0, onCall() {} })).toThrow(
			RangeError,
		);
		const run = sandbox.start("return [Date.now(), await tools.answer(), Date.now()];", {
			startedAt: limit - 1,
			seed: 0,
			tools: [{ name: "answer" }],
			onCall: call.resolve,
		});
		const { id } = await call.promise;
		expect(() => run.deliver(1, limit, id, { ok: true, value: () => 1 })).toThrow(TypeError);
		expect(() => run.deliver(1, limit + 1, id, { ok: true, value: 42 })).toThrow(RangeError);
		run.deliver(1, limit, id, { ok: true, value: 42 });
		expect(await run.result).toMatchObject({ ok: true, value: [limit - 1, 42, limit] });
	} finally {
		await sandbox.close();
	}
});
