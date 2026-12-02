import { getEventListeners } from "node:events";
import { expect, test } from "vitest";
import { sleep } from "../src/utils/sleep.ts";

test("finishing a delay removes its abort listener", async () => {
	const controller = new AbortController();
	await sleep(1, controller.signal);
	expect(getEventListeners(controller.signal, "abort")).toEqual([]);
	controller.abort(new Error("The completed delay is no longer listening"));
});

test("cancelling a pending delay preserves its reason and releases the listener", async () => {
	const controller = new AbortController(),
		reason = new Error("Retry cancelled");
	const pending = sleep(60000, controller.signal);
	const rejected = expect(pending).rejects.toBe(reason);
	controller.abort(reason);
	await rejected;
	expect(getEventListeners(controller.signal, "abort")).toEqual([]);
});

test("an already cancelled delay rejects immediately without adding a listener", async () => {
	const signal = AbortSignal.abort("Caller stopped");
	await expect(sleep(60000, signal)).rejects.toBe("Caller stopped");
	expect(getEventListeners(signal, "abort")).toEqual([]);
});
