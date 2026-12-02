import { expect, it } from "vitest";
import { err, FileError, getOrThrow, getOrUndefined, LineScanner, ok, StreamDecoder, toError } from "../src/index.ts";

it("retains a byte-order mark on a selected later line across one-byte chunks", () => {
	const scan = new LineScanner(1, 2);
	const bytes = Uint8Array.of(239, 187, 191, 97, 195, 10, 239, 187, 191, 97, 10, 120);
	for (const byte of bytes) scan.push(Uint8Array.of(byte));
	expect(scan.finish()).toEqual({
		newlines: 2,
		start: 6,
		end: 10,
		firstLineEnd: 10,
		lastLineStart: 6,
		selectedBytes: 4,
		firstLineBytes: 4,
	});
});
it("preserves an interior byte-order mark after incomplete UTF-8", () => {
	const decoder = new StreamDecoder();
	let text = "";
	for (const byte of [226, 130, 239, 187, 191, 97]) text += decoder.decode(Uint8Array.of(byte));
	expect(text + decoder.decode()).toBe("\ufffd\ufeffa");
});
it("decodes empty chunks and leading byte-order marks like a complete byte stream", () => {
	for (const bytes of [
		Uint8Array.of(),
		Uint8Array.of(239, 187, 191),
		Uint8Array.of(239, 187, 191, 65, 239, 187, 191, 66),
		Uint8Array.of(240, 159, 153, 130, 226, 130),
	]) {
		for (const width of [1, 2, 7]) {
			const decoder = new StreamDecoder();
			let text = decoder.decode(Uint8Array.of());
			for (let offset = 0; offset < bytes.length; offset += width)
				text += decoder.decode(bytes.subarray(offset, offset + width));
			expect(text + decoder.decode()).toBe(new TextDecoder().decode(bytes));
		}
	}
});
it("rejects invalid line ranges while allowing an unbounded range", () => {
	for (const [from, to] of [
		[-1, 1],
		[0.5, 2],
		[0, 0],
		[2, 1],
		[0, 1.5],
		[0, Number.NaN],
		[0, Number.MAX_SAFE_INTEGER + 1],
	]) {
		expect(() => new LineScanner(from, to)).toThrow(RangeError);
	}
	const scan = new LineScanner(0, Infinity);
	scan.push(new TextEncoder().encode("one\ntwo"));
	expect(scan.finish()).toEqual({
		newlines: 1,
		start: 0,
		end: 7,
		firstLineEnd: 3,
		lastLineStart: 4,
		selectedBytes: 7,
		firstLineBytes: 3,
	});
});
it("preserves filesystem failure identity and returns successful values", () => {
	const failure = new FileError("not_found", "Missing file", "/missing", new Error("Cause"));
	expect(() => getOrThrow(err(failure))).toThrow(failure);
	expect(toError(failure)).toBe(failure);
	expect(failure).toMatchObject({ code: "not_found", path: "/missing", cause: { message: "Cause" } });
	expect(getOrUndefined(err<object, FileError>(failure))).toBeUndefined();
	expect(getOrThrow(ok(17))).toBe(17);
	expect(getOrUndefined(ok({ value: 17 }))).toEqual({ value: 17 });
	expect(toError({ status: 404 }).message).toBe('{"status":404}');
});
it("retains thrown text and falls back to a string for circular values", () => {
	const circular: { value?: unknown } = {};
	circular.value = circular;
	expect(toError("read failed").message).toBe("read failed");
	expect(toError(circular).message).toBe("[object Object]");
	expect(toError(undefined).message).toBe("");
});
