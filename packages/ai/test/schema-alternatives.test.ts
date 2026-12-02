import { expect, test } from "vitest";
import type { Tool, ToolCall } from "../src/types.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

function call(value: ToolCall["arguments"][string]): ToolCall {
	return { type: "toolCall", id: "schema-input", name: "read", arguments: { value } };
}
function tool(property: Tool["parameters"], definitions: Record<string, unknown> = {}): Tool {
	return {
		name: "read",
		description: "Read a schema value",
		parameters: {
			type: "object",
			required: ["value"],
			properties: { value: property },
			$defs: definitions,
		},
	};
}

test.each([
	{ type: "number", value: 1.25 },
	{ type: "integer", value: 8 },
	{ type: "boolean", value: false },
	{ type: "string", value: "seven" },
	{ type: "null", value: null },
	{ type: "array", value: [1, 2] },
	{ type: "object", value: { label: "nested" } },
])("a matching $type alternative preserves its type and caller ownership", ({ type, value }) => {
	const input = call(value),
		original = structuredClone(input);
	const validated = validateToolArguments(tool({ type: [type, type === "null" ? "string" : "null"] }), input);
	expect(validated).toEqual({ value });
	expect(input).toEqual(original);
	if (value !== null && typeof value === "object") expect(validated.value).not.toBe(value);
});

test.each([true, false])("local references retain boolean schema semantics (%s)", (allowed) => {
	const read = tool({ $ref: "#/$defs/choice" }, { choice: allowed });
	for (const value of [null, false, 0, "text", [], { nested: true }]) {
		if (allowed) expect(validateToolArguments(read, call(value))).toEqual({ value });
		else expect(() => validateToolArguments(read, call(value))).toThrow("no value is allowed here");
	}
});

test("oneOf distinguishes an ambiguous valid value from a value matching no alternative", () => {
	const read = tool({ oneOf: [{ type: "number" }, { type: "integer" }] });
	expect(validateToolArguments(read, call(1.5))).toEqual({ value: 1.5 });
	expect(() => validateToolArguments(read, call(3))).toThrow("matches more than one alternative");
	expect(() => validateToolArguments(read, call({ nested: true }))).toThrow("expected number, got object");
});

test.each([
	{ value: 2, schema: { const: { count: 2 } } },
	{ value: { count: 3 }, schema: { const: { count: 2 } } },
	{ value: "other", schema: { enum: [null, true, { count: 2 }] } },
])("failed literal conversion leaves transcript arguments intact: $value", ({ value, schema }) => {
	const input = call(value),
		original = structuredClone(input);
	expect(() => validateToolArguments(tool(schema), input)).toThrow("Validation failed");
	expect(input).toEqual(original);
});

test("tuple errors name a rejected additional position and preserve existing array entries", () => {
	const read = tool({ type: "array", prefixItems: [{ type: "string" }], items: false });
	const input = call(["first", "extra"]);
	expect(() => validateToolArguments(read, input)).toThrow("value.1");
	expect(input.arguments).toEqual({ value: ["first", "extra"] });
});

test("a failing pattern-property reference reports its escaped input field", () => {
	const read = tool(
		{ type: "object", patternProperties: { "^a/": { $ref: "#/$defs/count" } } },
		{
			count: { type: "integer", minimum: 2 },
		},
	);
	expect(() => validateToolArguments(read, call({ "a/~count": 1 }))).toThrow("value.a/~count: expected >= 2");
	expect(validateToolArguments(read, call({ "a/~count": "3" }))).toEqual({ value: { "a/~count": 3 } });
});

test.each([
	{ value: 4, type: "integer" },
	{ value: 4.25, type: "number" },
	{ value: NaN, type: "NaN" },
	{ value: Infinity, type: "Infinity" },
	{ value: -Infinity, type: "-Infinity" },
])("object validation reports a numeric $type input without changing it", ({ value, type }) => {
	const input = call(value);
	expect(() => validateToolArguments(tool({ type: "object" }), input)).toThrow(`value: expected object, got ${type}`);
	expect(input.arguments.value).toBe(value);
});

test.each(["[", "(", "\\"])("an invalid schema pattern %j fails before accepting arguments", (pattern) => {
	const input = call("text");
	expect(() => validateToolArguments(tool({ type: "string", pattern }), input)).toThrow(SyntaxError);
	expect(input.arguments.value).toBe("text");
});

test.each([{}, true])("an unconstrained array item schema %j wraps a scalar without losing its value", (items) => {
	expect(validateToolArguments(tool({ type: "array", items }), call(4))).toEqual({ value: [4] });
});

test("alternative coercion can select a number after a null value fails the original alternatives", () => {
	const read = tool({ anyOf: [{ type: "number" }, { type: "object" }] });
	expect(validateToolArguments(read, call(null))).toEqual({ value: 0 });
});

test("a pattern-property error preserves all input fields and a corrected retry uses the same schema", () => {
	const read = tool({
		type: "object",
		patternProperties: { "^count": { type: "number" } },
		additionalProperties: { type: "string" },
	});
	const fields = { countOne: "5", title: "sample" };
	const input = call(fields);
	Object.defineProperty(fields, "countTwo", {
		value: undefined,
		enumerable: true,
		writable: true,
		configurable: true,
	});
	expect(() => validateToolArguments(read, input)).toThrow('Validation failed for tool "read"');
	expect(input.arguments.value).toEqual({ countOne: "5", title: "sample", countTwo: undefined });
	Reflect.deleteProperty(fields, "countTwo");
	expect(validateToolArguments(read, input)).toEqual({ value: { countOne: 5, title: "sample" } });
});

test("boolean object-property schemas retain nulls while composed schemas still coerce declared fields", () => {
	const read = tool({
		type: "object",
		allOf: [true, { type: "object", properties: { count: { type: "integer" } } }],
		properties: { anything: true },
	});
	const input = call({ anything: null, count: "7" });
	expect(validateToolArguments(read, input)).toEqual({ value: { anything: null, count: 7 } });
	expect(input.arguments).toEqual({ value: { anything: null, count: "7" } });
});

test("a rejecting boolean union member does not hide the other member's missing fields", () => {
	const read = tool({
		oneOf: [false, { type: "object", properties: { label: { type: "string" } }, required: ["label"] }],
	});
	expect(() => validateToolArguments(read, call({}))).toThrow("label");
	expect(validateToolArguments(read, call({ label: "present" }))).toEqual({ value: { label: "present" } });
});

test("validation diagnostics follow local references inside a nested schema resource", () => {
	const read = tool({
		$id: "urn:evu:local-resource",
		type: "object",
		$defs: { amount: { type: "integer", minimum: 2 } },
		properties: { amount: { $ref: "#/$defs/amount" } },
		required: ["amount"],
	});
	const input = call({ amount: 1 });
	expect(() => validateToolArguments(read, input)).toThrow("value.amount: expected >= 2");
	expect(input.arguments).toEqual({ value: { amount: 1 } });
	expect(validateToolArguments(read, call({ amount: "3" }))).toEqual({ value: { amount: 3 } });
});

test("a whole-argument prohibition reports the root and preserves the supplied arguments", () => {
	const input = call(4);
	const read: Tool = {
		name: "read",
		description: "Read a schema value",
		parameters: { type: "object", not: {} },
	};
	expect(() => validateToolArguments(read, input)).toThrow("root: must not match the schema in not");
	expect(input.arguments).toEqual({ value: 4 });
});

test("reference discovery leaves literal object values outside the schema graph", () => {
	const read: Tool = {
		name: "read",
		description: "Read a schema value",
		parameters: {
			type: "object",
			const: { value: 4 },
			enum: [{ value: 4 }],
			properties: { value: { $ref: "Count" } },
			$defs: { count: { $id: "Count", type: "integer" } },
		},
	};
	const before = structuredClone(read.parameters);
	expect(validateToolArguments(read, call(4))).toEqual({ value: 4 });
	expect(read.parameters).toEqual(before);
	expect(() => validateToolArguments(read, call(5))).toThrow("Validation failed");
});

test("referenced union members report the tag or the selected member's failing field", () => {
	const read = tool(
		{ anyOf: [{ $ref: "#/$defs/count" }, { $ref: "#/$defs/text" }] },
		{
			count: {
				type: "object",
				required: ["kind", "count"],
				properties: { kind: { const: "count" }, count: { type: "integer" } },
			},
			text: {
				type: "object",
				required: ["kind", "text"],
				properties: { kind: { const: "text" }, text: { type: "string" } },
			},
		},
	);
	const input = call({ kind: "unknown" });
	expect(() => validateToolArguments(read, input)).toThrow("value.kind: expected one of");
	expect(input.arguments).toEqual({ value: { kind: "unknown" } });
	expect(() => validateToolArguments(read, call({ kind: "count", count: "invalid" }))).toThrow(
		"value.count: expected integer, got string",
	);
	expect(validateToolArguments(read, call({ kind: "count", count: "4" }))).toEqual({
		value: { kind: "count", count: 4 },
	});
});
