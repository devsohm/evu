import { expect, test } from "vitest";
import { EventStream } from "../src/utils/event-stream.ts";
import { retryDelayMs } from "../src/utils/retry.ts";
import { StringEnum } from "../src/utils/string-enum.ts";

test.each([2, 3])("a terminal event releases all %i already waiting readers", async (count) => {
	const stream = new EventStream<string>((event) => event === "finished", String);
	const pending = Array.from({ length: count }, () => stream[Symbol.asyncIterator]().next());
	const settled: IteratorResult<string>[] = [];
	for (const [index, next] of pending.entries())
		void next.then((item) => {
			settled[index] = item;
		});
	try {
		stream.push("finished");
		expect(await pending[0]).toEqual({ value: "finished", done: false });
		expect(await stream.result()).toBe("finished");
		for (let turn = 0; turn < 20; turn++) await Promise.resolve();
		expect(settled).toEqual([
			{ value: "finished", done: false },
			...Array.from({ length: count - 1 }, () => ({ value: undefined, done: true })),
		]);
	} finally {
		stream.end();
		await Promise.all(pending);
	}
});

test("a queued terminal event remains available after earlier events", async () => {
	const stream = new EventStream<string>((event) => event === "finished", String);
	stream.push("first");
	stream.push("finished");
	stream.push("ignored");
	const received = [];
	for await (const event of stream) received.push(event);
	expect(received).toEqual(["first", "finished"]);
	expect(await stream.result()).toBe("finished");
});

test.each([1.5, 2.5, 1000.5])("fractional base delay %s retains the exponential schedule", (baseDelayMs) => {
	expect(retryDelayMs({ baseDelayMs }, 1)).toBe(baseDelayMs);
	expect(retryDelayMs({ baseDelayMs }, 2)).toBe(baseDelayMs * 2);
	expect(retryDelayMs({ baseDelayMs, maxAgentDelayMs: 2 }, 1)).toBe(Math.min(baseDelayMs, 2));
});

test("StringEnum retains an explicitly supplied empty default", () => {
	expect(StringEnum(["", "specified"], { default: "" })).toEqual({
		type: "string",
		enum: ["", "specified"],
		default: "",
	});
	expect(StringEnum(["specified"], { default: "specified" })).toMatchObject({ default: "specified" });
	expect(Object.hasOwn(StringEnum(["specified"]), "default")).toBe(false);
});
