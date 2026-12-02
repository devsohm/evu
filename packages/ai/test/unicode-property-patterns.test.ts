import { expect, test } from "vitest";
import type { Tool, ToolCall } from "../src/types.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

test.each([
	{ pattern: "^.$", key: "💙" },
	{ pattern: "^\\u{1f499}$", key: "💙" },
	{ pattern: "^\\p{Script=Han}+$", key: "漢字" },
])("property pattern $pattern uses Unicode matching for conversion and diagnostics", ({ pattern, key }) => {
	const tool: Tool = {
		name: "unicode",
		description: "Read a Unicode field",
		parameters: { type: "object", patternProperties: { [pattern]: { type: "integer" } }, additionalProperties: false },
	};
	const call: ToolCall = { type: "toolCall", id: "unicode-1", name: tool.name, arguments: { [key]: "4" } };
	expect(validateToolArguments(tool, call)).toEqual({ [key]: 4 });
	expect(call.arguments).toEqual({ [key]: "4" });
	expect(() => validateToolArguments(tool, { ...call, arguments: { [key]: "bad" } })).toThrow(
		`${key}: expected integer`,
	);
});

test("a two-code-point property pattern does not consume a one-code-point emoji", () => {
	const tool: Tool = {
		name: "unicode",
		description: "Read paired names",
		parameters: {
			type: "object",
			patternProperties: { "^..$": { type: "integer" } },
			additionalProperties: { type: "string" },
		},
	};
	const call: ToolCall = { type: "toolCall", id: "unicode-2", name: tool.name, arguments: { "💙": 4, ab: "5" } };
	expect(validateToolArguments(tool, call)).toEqual({ "💙": "4", ab: 5 });
	expect(call.arguments).toEqual({ "💙": 4, ab: "5" });
});
