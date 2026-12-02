import { expect, test } from "vitest";
import { copyJson, isJsonValue } from "../src/json.ts";

test.each([
	{ name: "array subclass", value: new (class extends Array<number> {})(1, 2) },
	{ name: "array hole", value: [1, , 3] },
	{ name: "extra array key", value: Object.assign([1], { note: "extra" }) },
	{ name: "array symbol", value: Object.assign([1], { [Symbol("extra")]: true }) },
	{ name: "non-enumerable array item", value: Object.defineProperty([1], "0", { enumerable: false }) },
	{ name: "array accessor", value: Object.defineProperty([1], "0", { get: () => 1 }) },
	{ name: "class instance", value: new Date(0) },
	{ name: "inherited fields", value: Object.assign(Object.create({ inherited: 1 }), { own: 2 }) },
	{ name: "object symbol", value: { [Symbol("extra")]: true } },
])("strict JSON rejects $name without accepting it through the copy API", ({ value }) => {
	expect(isJsonValue(value)).toBe(false);
	expect(() => copyJson(value)).toThrow(TypeError);
	expect(copyJson({ ok: [1, 2, 3] })).toEqual({ ok: [1, 2, 3] });
});

test("object cycles are rejected while repeated children remain independent copies", () => {
	const input: { child?: unknown } = {};
	input.child = input;
	expect(isJsonValue(input)).toBe(false);
	expect(() => copyJson(input)).toThrow("cycles");
	input.child = { value: 1 };
	expect(isJsonValue(input)).toBe(true);
	const result = copyJson({ first: input, second: input });
	expect(result).toEqual({ first: { child: { value: 1 } }, second: { child: { value: 1 } } });
	if (result === null || typeof result !== "object" || Array.isArray(result)) throw new Error("Expected an object");
	expect(result.first).not.toBe(result.second);
});

test("array accessor validation does not run the getter", () => {
	let reads = 0;
	const input = Object.defineProperty([1], "0", {
		get() {
			reads++;
			throw new Error("Array accessors must not run");
		},
	});
	expect(isJsonValue(input)).toBe(false);
	expect(() => copyJson(input)).toThrow("indexed data properties");
	expect(reads).toBe(0);
});
