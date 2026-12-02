import { expect, test } from "vitest";
import { SseDecoder } from "../src/utils/sse.ts";

test("event names, empty data, diagnostics and unknown fields keep their distinct meanings", () => {
	const decoder = new SseDecoder();
	expect(decoder.push(new Uint8Array())).toEqual([]);
	expect(
		decoder.push(new TextEncoder().encode("event: notice\n\n: ping\n\ndata\n\nid: discarded\n\nevent:\n\n")),
	).toEqual([
		{ event: "notice", data: "", raw: ["event: notice"] },
		{ event: null, data: "", raw: ["data"] },
	]);
	expect(decoder.end()).toEqual([]);
});

test("a split CRLF survives empty chunks and the final event need not end with a blank line", () => {
	const decoder = new SseDecoder(),
		encoder = new TextEncoder();
	expect(decoder.push(encoder.encode("data: first\r"))).toEqual([]);
	expect(decoder.push(new Uint8Array())).toEqual([]);
	expect(decoder.push(encoder.encode("\ndata:  second\r\nevent:tail"))).toEqual([]);
	expect(decoder.end()).toEqual([
		{ event: "tail", data: "first\n second", raw: ["data: first", "data:  second", "event:tail"] },
	]);
});

test("an unfinished UTF-8 sequence is flushed with the decoder replacement character", () => {
	const decoder = new SseDecoder();
	decoder.push(new TextEncoder().encode("data:"));
	decoder.push(new Uint8Array([0xe2]));
	expect(decoder.end()).toEqual([{ event: null, data: "�", raw: ["data:�"] }]);
});
