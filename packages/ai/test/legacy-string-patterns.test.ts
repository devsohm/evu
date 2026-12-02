import { expect, test } from "vitest";
import type { Tool, ToolCall } from "../src/types.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

test.each([
	{ pattern: "^\\a+$", accepted: "aaa", rejected: "bbb" },
	{ pattern: "^\\141+$", accepted: "aaa", rejected: "bbb" },
	{ pattern: "^[\\q]+$", accepted: "qq", rejected: "pp" },
	{ pattern: "^\\8$", accepted: "8", rejected: "9" },
	{ pattern: "^\\a..$", accepted: "a💙", rejected: "aX" },
	{ pattern: "^\\a/$", accepted: "a/", rejected: "b/" },
])("legacy string pattern $pattern retains its matching and diagnostic behavior", ({ pattern, accepted, rejected }) => {
	const parameters = { type: "object", required: ["value"], properties: { value: { type: "string", pattern } } };
	const original = structuredClone(parameters);
	const tool: Tool = { name: "legacy", description: "Read a legacy pattern", parameters };
	const call = (value: string): ToolCall => ({
		type: "toolCall",
		id: "legacy-1",
		name: "legacy",
		arguments: { value },
	});
	const valid = call(accepted),
		invalid = call(rejected);
	expect(validateToolArguments(tool, valid)).toEqual({ value: accepted });
	expect(() => validateToolArguments(tool, invalid)).toThrow(`value: expected to match ${pattern}`);
	expect(valid.arguments).toEqual({ value: accepted });
	expect(invalid.arguments).toEqual({ value: rejected });
	expect(parameters).toEqual(original);
	expect(typeof parameters.properties.value.pattern).toBe("string");
});

test("legacy pattern fallback retains UTF-16 matching rather than enabling Unicode matching", () => {
	const tool: Tool = {
		name: "one-code-unit",
		description: "Read one code unit",
		parameters: {
			type: "object",
			properties: { value: { type: "string", pattern: "^\\a.$" } },
			required: ["value"],
		},
	};
	const call: ToolCall = { type: "toolCall", id: "unit-1", name: tool.name, arguments: { value: "a💙" } };
	expect(() => validateToolArguments(tool, call)).toThrow("value: expected to match ^\\a.$");
	expect(validateToolArguments(tool, { ...call, arguments: { value: "aX" } })).toEqual({ value: "aX" });
});
