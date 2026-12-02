import { expect, test } from "vitest";
import { Progress, type ProgressClock } from "../src/output.ts";

test.each(["close", "change"] as const)("a reentrant clock can %s progress without an extra write", async (mode) => {
	let onNow = (): void => {};
	const clock: ProgressClock = {
		now() {
			const callback = onNow;
			onNow = () => {};
			callback();
			return 0;
		},
		setTimer(callback) {
			let cancelled = false;
			queueMicrotask(() => {
				if (!cancelled) callback();
			});
			return () => {
				cancelled = true;
			};
		},
	};
	let writes = 0;
	const errors: unknown[] = [];
	const progress = new Progress(
		async () => {
			writes++;
			return 0;
		},
		(error) => errors.push(error),
		0,
		clock,
	);
	let stopping: ReturnType<Progress["stop"]> | undefined;
	try {
		onNow = () => {
			if (mode === "close") stopping = progress.stop();
			else progress.mark();
		};
		const waiting = progress.markAndWait();
		if (mode === "close") {
			if (!stopping) throw new Error("The clock did not request shutdown");
			const pending = await stopping;
			expect(pending).toHaveLength(1);
			expect(writes).toBe(0);
			pending[0]!.resolve();
		}
		await waiting;
		expect(writes).toBe(mode === "close" ? 0 : 1);
		expect(errors).toEqual([]);
		expect(await progress.stop()).toEqual([]);
	} finally {
		await progress.stop();
	}
});

test.each(["before writing", "before arming a timer", "while arming a timer"] as const)(
	"stopping progress %s returns the uncovered waiter",
	async (phase) => {
		let reads = 0;
		let writes = 0;
		let timers = 0;
		let stopAtRead = 0;
		let stopping: ReturnType<Progress["stop"]> | undefined;
		const progress = new Progress(
			async () => ++writes,
			() => {},
			100,
			{
				now() {
					if (++reads === stopAtRead) stopping = progress.stop();
					return 0;
				},
				setTimer() {
					timers++;
					if (phase === "while arming a timer") stopping = progress.stop();
					return () => {
						timers--;
					};
				},
			},
		);
		if (phase === "before writing") stopAtRead = 2;
		else {
			await progress.markAndWait();
			await Promise.resolve();
			if (phase === "before arming a timer") stopAtRead = reads + 1;
		}
		const waiting = progress.markAndWait();
		const pending = await stopping;
		expect(writes).toBe(phase === "before writing" ? 0 : 1);
		expect(timers).toBe(0);
		expect(pending).toHaveLength(1);
		pending?.[0]?.resolve();
		await waiting;
	},
);

test("a change reported during timer registration shares one timer and both waiters are returned by stop", async () => {
	const timers = new Set<() => void>();
	let whileArming = () => {};
	let writes = 0;
	const progress = new Progress(
		async () => ++writes,
		() => {},
		100,
		{
			now: () => 0,
			setTimer(callback) {
				timers.add(callback);
				const reenter = whileArming;
				whileArming = () => {};
				reenter();
				return () => {
					timers.delete(callback);
				};
			},
		},
	);
	await progress.markAndWait();
	await Promise.resolve();
	let nested: Promise<void> | undefined;
	whileArming = () => {
		nested = progress.markAndWait();
	};
	const outer = progress.markAndWait();
	const armed = [...timers];
	const waiters = await progress.stop();
	expect(waiters).toHaveLength(2);
	for (const waiter of waiters) waiter.resolve();
	await Promise.all([outer, nested]);
	for (const callback of armed) callback();
	expect(armed).toHaveLength(1);
	expect(timers.size).toBe(0);
	expect(writes).toBe(1);
});

test.each(["retry", "stop"] as const)("a clock that fails to arm a timer permits %s", async (action) => {
	const failure = new Error("Timer unavailable");
	let now = 0;
	let writes = 0;
	let failToArm = true;
	let next: (() => void) | undefined;
	let stopping: ReturnType<Progress["stop"]> | undefined;
	const progress = new Progress(
		async () => ++writes,
		() => {},
		100,
		{
			now: () => now,
			setTimer(callback) {
				if (failToArm) {
					if (action === "stop") stopping = progress.stop();
					throw failure;
				}
				next = callback;
				return () => {
					next = undefined;
				};
			},
		},
	);
	try {
		await progress.markAndWait();
		await Promise.resolve();
		expect(() => progress.mark()).toThrow(failure);
		if (action === "stop") {
			expect(await stopping).toEqual([]);
			expect(writes).toBe(1);
		} else {
			failToArm = false;
			const waiting = progress.markAndWait();
			expect(next).toBeTypeOf("function");
			now = 100;
			next?.();
			await waiting;
			expect(writes).toBe(2);
		}
	} finally {
		await progress.stop();
	}
});

test("a clock failure rejects its markAndWait caller and leaves the other waiter pending", async () => {
	const failure = new Error("Timer unavailable");
	let duringArm = () => {};
	const progress = new Progress(
		async () => 0,
		() => {},
		100,
		{
			now: () => 0,
			setTimer() {
				duringArm();
				return () => {};
			},
		},
	);
	try {
		await progress.markAndWait();
		await Promise.resolve();
		let nested: Promise<void> | undefined;
		duringArm = () => {
			nested = progress.markAndWait();
			throw failure;
		};
		await expect(progress.markAndWait()).rejects.toBe(failure);
		const uncovered = await progress.stop();
		for (const waiter of uncovered) waiter.resolve();
		expect(uncovered).toHaveLength(1);
		await expect(nested).resolves.toBeUndefined();
	} finally {
		for (const waiter of await progress.stop()) waiter.resolve();
	}
});
