import { expect, test } from "vitest";
import { loadQuickJSWasm } from "../src/sandbox/load-wasm.ts";
import { startVm } from "../src/sandbox/vm.ts";
import type { HostToWorkerMessage, WorkerToHostMessage } from "../src/protocol.ts";

async function fixture(code: string, deterministic = true) {
	const messages: WorkerToHostMessage[] = [];
	const vm = await startVm({
		wasm: await loadQuickJSWasm(),
		shouldInterrupt: () => false,
		post: (message) => messages.push(message),
		data: {
			code,
			tools: ["one", "two", "tick"].map((name) => ({ name, jsName: name, description: name })),
			globals: [],
			store: {},
			memoryLimitBytes: undefined,
			...(deterministic ? { deterministic: { startedAt: 100, seed: 7 } } : {}),
		},
	});
	const call = (name: string, index = 0) => {
		const message = messages.filter((message) => message.type === "call" && message.name === name)[index];
		if (message?.type !== "call") throw new Error(`Missing host call ${name}`);
		return message;
	};
	return { vm, messages, call };
}

test("deterministic host replies are applied in sequence even when received out of order", async () => {
	const { vm, messages, call } = await fixture(
		"const a=tools.one(); const b=tools.two(); return [await a,await b,Date.now()];",
	);
	try {
		vm.deliver({ type: "result", id: call("two").id, ok: true, payload: "22", seq: 2, now: 250 });
		expect(messages.some((message) => message.type === "done")).toBe(false);
		vm.deliver({ type: "result", id: call("one").id, ok: true, payload: "11", seq: 1, now: 200 });
		expect(messages.find((message) => message.type === "done")).toMatchObject({
			type: "done",
			ok: true,
			value: "[11,22,250]",
			during: { seq: 2, issued: 2 },
		});
		expect(messages.flatMap((message) => (message.type === "idle" ? [message.seq] : []))).toEqual([0, 1, 2]);
	} finally {
		vm.dispose();
	}
});

test.each([undefined, 0, -1, 1.5, NaN])(
	"an invalid deterministic sequence %s fails before the waiting script observes a result",
	async (seq) => {
		const { vm, messages, call } = await fixture("return await tools.one();");
		try {
			vm.deliver({
				type: "result",
				id: call("one").id,
				ok: true,
				payload: "42",
				...(seq === undefined ? {} : { seq }),
			});
			expect(messages.filter((message) => message.type === "crash")).toMatchObject([
				{ message: expect.stringContaining("sequence number") },
			]);
			expect(messages.some((message) => message.type === "done")).toBe(false);
		} finally {
			vm.dispose();
		}
	},
);

test.each(["queued", "delivered"] as const)("a %s sequence cannot be reused", async (state) => {
	const { vm, messages, call } = await fixture("const a=tools.one(); const b=tools.two(); return [await a,await b];");
	try {
		const reply: HostToWorkerMessage = {
			type: "result",
			id: call(state === "queued" ? "two" : "one").id,
			ok: true,
			payload: "7",
			seq: state === "queued" ? 2 : 1,
		};
		vm.deliver(reply);
		vm.deliver(reply);
		expect(messages.filter((message) => message.type === "crash")).toMatchObject([
			{ message: expect.stringContaining("once") },
		]);
		expect(messages.some((message) => message.type === "done")).toBe(false);
	} finally {
		vm.dispose();
	}
});

test("logical time never moves backward and ignores non-finite host timestamps", async () => {
	const { vm, messages, call } = await fixture(
		"const times=[]; for(let i=0;i<3;i++){await tools.tick();times.push(Date.now());} return times;",
	);
	try {
		for (const [index, now] of [0, NaN, 150].entries())
			vm.deliver({ type: "result", id: call("tick", index).id, ok: true, payload: undefined, seq: index + 1, now });
		expect(messages.find((message) => message.type === "done")).toMatchObject({
			type: "done",
			ok: true,
			value: "[100,100,150]",
		});
	} finally {
		vm.dispose();
	}
});

test("failed host replies expose structured properties to script error handling", async () => {
	const { vm, messages, call } = await fixture(
		"try {await tools.one();} catch(error) {return [error.message,error.category,Date.now()];}",
	);
	try {
		vm.deliver({
			type: "result",
			id: call("one").id,
			ok: false,
			payload: "Quota exceeded",
			properties: '{"category":"quota"}',
			seq: 1,
			now: 125,
		});
		expect(messages.find((message) => message.type === "done")).toMatchObject({
			type: "done",
			ok: true,
			value: '["Quota exceeded","quota",125]',
		});
	} finally {
		vm.dispose();
	}
});

test("ordinary replies need no replay sequence and disposal prevents any later delivery", async () => {
	const { vm, messages, call } = await fixture("return await tools.one();", false);
	try {
		vm.deliver({ type: "result", id: call("one").id, ok: true, payload: "42" });
		expect(messages.find((message) => message.type === "done")).toMatchObject({ type: "done", ok: true, value: "42" });
		vm.dispose();
		vm.dispose();
		const count = messages.length;
		vm.deliver({ type: "result", id: 100, ok: true, payload: "99" });
		expect(messages).toHaveLength(count);
	} finally {
		vm.dispose();
	}
});

test("failure to read the host's script source reports a crash and leaves a disposable VM", async () => {
	const messages: WorkerToHostMessage[] = [];
	const vm = await startVm({
		wasm: await loadQuickJSWasm(),
		shouldInterrupt: () => false,
		post: (message) => messages.push(message),
		data: {
			get code(): string {
				throw new Error("Source unavailable");
			},
			tools: [],
			globals: [],
			store: {},
			memoryLimitBytes: undefined,
		},
	});
	try {
		expect(messages).toEqual([{ type: "crash", message: "Error: Source unavailable" }]);
	} finally {
		vm.dispose();
	}
});

test("rejects out-of-range deterministic startedAt, ignores post-done deliveries, and blocks calls after caught exit", async () => {
	for (const startedAt of [Number.NaN, -1, 18_446_744_073_710]) {
		await expect(
			startVm({
				wasm: await loadQuickJSWasm(),
				shouldInterrupt: () => false,
				post() {},
				data: {
					code: "return 1;",
					tools: [],
					globals: [],
					store: {},
					memoryLimitBytes: undefined,
					deterministic: { startedAt, seed: 1 },
				},
			}),
		).rejects.toThrow(RangeError);
	}

	const early = await fixture("const a = tools.one(); const b = tools.two(); return await a;");
	try {
		early.vm.deliver({ type: "result", id: early.call("two").id, ok: true, payload: "2", seq: 2 });
		early.vm.deliver({ type: "result", id: early.call("one").id, ok: true, payload: "1", seq: 1 });
		const beforeExtra = early.messages.length;
		early.vm.deliver({ type: "result", id: early.call("two").id, ok: true, payload: "3", seq: 3 });
		expect(early.messages).toHaveLength(beforeExtra);
		expect(early.messages.filter((message) => message.type === "done")).toHaveLength(1);
	} finally {
		early.vm.dispose();
	}

	const escaped = await fixture(
		'try { exit(); } catch {} console.log("late"); try { await tools.one(); } catch {} return "ignored";',
		false,
	);
	try {
		expect(escaped.messages.filter((message) => message.type === "done")).toHaveLength(1);
		expect(escaped.messages.filter((message) => message.type === "call")).toEqual([]);
		expect(escaped.messages.filter((message) => message.type === "output")).toEqual([]);
	} finally {
		escaped.vm.dispose();
	}
});

test("reverts finished flag when terminal post throws and propagates non-terminal post errors", async () => {
	const seen: WorkerToHostMessage[] = [];
	let failTerminalOnce = true;
	const vmTerm = await startVm({
		wasm: await loadQuickJSWasm(),
		shouldInterrupt: () => false,
		post(message) {
			if (message.type === "done" && failTerminalOnce) {
				failTerminalOnce = false;
				throw new Error("post_done_failed");
			}
			seen.push(message);
		},
		data: {
			code: "return (",
			tools: [],
			globals: [],
			store: {},
			memoryLimitBytes: undefined,
		},
	});
	try {
		expect(seen).toEqual([{ type: "crash", message: "Error: post_done_failed" }]);
	} finally {
		vmTerm.dispose();
	}

	const seenNonTerm: WorkerToHostMessage[] = [];
	const vmNonTerm = await startVm({
		wasm: await loadQuickJSWasm(),
		shouldInterrupt: () => false,
		post(message) {
			if (message.type === "output") {
				throw new Error("post_output_failed");
			}
			seenNonTerm.push(message);
		},
		data: {
			code: 'text("hello"); return 1;',
			tools: [],
			globals: [],
			store: {},
			memoryLimitBytes: undefined,
		},
	});
	try {
		expect(seenNonTerm.some((m) => m.type === "done")).toBe(true);
	} finally {
		vmNonTerm.dispose();
	}
});

test("an out-of-range remote clock cannot wrap the VM clock", async () => {
	const { vm, messages, call } = await fixture("return await tools.one();");
	try {
		vm.deliver({ type: "result", id: call("one").id, ok: true, payload: "1", seq: 1, now: 18_446_744_073_710 });
		expect(messages.at(-1)).toMatchObject({ type: "crash", message: expect.stringContaining("clock value") });
	} finally {
		vm.dispose();
	}
});
