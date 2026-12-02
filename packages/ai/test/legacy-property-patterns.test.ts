import { expect, test } from "vitest";
import type { Tool, ToolCall } from "../src/types.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

function validate(parameters: Tool["parameters"], args: ToolCall["arguments"]) {
	const original = structuredClone(parameters);
	const tool: Tool = { name: "read", description: "Read matching fields", parameters };
	const call: ToolCall = { type: "toolCall", id: "fields-1", name: tool.name, arguments: args };
	const before = structuredClone(args);
	try {
		return validateToolArguments(tool, call);
	} finally {
		expect(parameters).toEqual(original);
		expect(call.arguments).toEqual(before);
	}
}

test.each([
	{ pattern: "^\\a+$", accepted: "aaa", rejected: "bbb" },
	{ pattern: "^\\141+$", accepted: "aaa", rejected: "bbb" },
	{ pattern: "^[\\q]+$", accepted: "qq", rejected: "pp" },
	{ pattern: "^\\8$", accepted: "8", rejected: "9" },
	{ pattern: "^\\a..$", accepted: "a💙", rejected: "aX" },
	{ pattern: "^\\a/$", accepted: "a/", rejected: "b/" },
])(
	"legacy property pattern $pattern validates matching names and rejects others",
	({ pattern, accepted, rejected }) => {
		const parameters = {
			type: "object",
			patternProperties: { [pattern]: { type: "integer" } },
			additionalProperties: false,
		};
		expect(validate(parameters, { [accepted]: "4" })).toEqual({ [accepted]: 4 });
		expect(() => validate(parameters, { [accepted]: "bad" })).toThrow("expected integer");
		expect(() => validate(parameters, { [rejected]: 4 })).toThrow("unknown field");
		expect(validate(parameters, {})).toEqual({});
	},
);

test("overlapping legacy patterns apply every constraint alongside declared properties", () => {
	const parameters = {
		type: "object",
		properties: { aaa: { maximum: 5 } },
		patternProperties: { "^\\a+$": { type: "integer" }, "^\\141+$": { minimum: 2 } },
		additionalProperties: false,
	};
	expect(validate(parameters, { aaa: "4" })).toEqual({ aaa: 4 });
	expect(() => validate(parameters, { aaa: 1 })).toThrow("expected >= 2");
	expect(() => validate(parameters, { aaa: 6 })).toThrow("expected <= 5");
});

test("legacy patterns retain UTF-16 matching and escape exact names safely", () => {
	const parameters = {
		type: "object",
		patternProperties: { "^\\a.$": { type: "integer" }, "^\\q": { type: "boolean" } },
		additionalProperties: false,
	};
	expect(validate(parameters, { aX: "4", "q[.*]\\\n": "true" })).toEqual({ aX: 4, "q[.*]\\\n": true });
	expect(() => validate(parameters, { "a💙": 4 })).toThrow("unknown field");
	expect(() => validate(parameters, { "aX\n": 4 })).toThrow("unknown field");
	expect(validate(parameters, { aY: "6" })).toEqual({ aY: 6 });
});

test("legacy matches remain evaluated across references, alternatives and array items", () => {
	const parameters = {
		type: "object",
		$defs: {
			fields: {
				type: "object",
				anyOf: [
					{ patternProperties: { "^\\a+$": { type: "integer" } }, required: ["aaa"] },
					{ properties: { fallback: { type: "string" } }, required: ["fallback"] },
				],
				unevaluatedProperties: false,
			},
		},
		properties: { rows: { type: "array", items: { $ref: "#/$defs/fields" } } },
	};
	expect(validate(parameters, { rows: [{ aaa: "4" }, { fallback: "ok" }] })).toEqual({
		rows: [{ aaa: 4 }, { fallback: "ok" }],
	});
	expect(() => validate(parameters, { rows: [{ aaa: 4, extra: 1 }] })).toThrow("rows.0.extra: unknown field");
	expect(() => validate(parameters, { rows: [{ aaa: "bad" }] })).toThrow("rows.0.fallback: missing");
});

test("legacy patterns work inside contains, negation and additional-property schemas", () => {
	const fields = { type: "object", patternProperties: { "^\\a+$": { type: "integer" } }, additionalProperties: false };
	const parameters = {
		type: "object",
		properties: {
			rows: { type: "array", contains: { ...fields, minProperties: 1 } },
			rejected: { not: { ...fields, minProperties: 1 } },
		},
		additionalProperties: fields,
	};
	expect(validate(parameters, { rows: [{ aaa: 4 }], rejected: { bbb: 1 }, other: { aaa: "6" } })).toEqual({
		rows: [{ aaa: 4 }],
		rejected: { bbb: 1 },
		other: { aaa: 6 },
	});
	expect(() => validate(parameters, { rows: [{ bbb: 4 }] })).toThrow("expected at least 1 matching item");
	expect(() => validate(parameters, { rejected: { aaa: 4 } })).toThrow("must not match the schema in not");
});
