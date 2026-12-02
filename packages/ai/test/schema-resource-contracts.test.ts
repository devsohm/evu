import { expect, test } from "vitest";
import type { Tool, ToolCall } from "../src/types.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

test("a named schema reports the failing field without changing the transcript", () => {
	const tool: Tool = {
		name: "count",
		description: "Read a positive count",
		parameters: {
			$id: "count-input",
			type: "object",
			properties: { count: { type: "integer", minimum: 1 } },
			required: ["count"],
		},
	};
	const call: ToolCall = { type: "toolCall", id: "count-1", name: "count", arguments: { count: "0" } };
	expect(() => validateToolArguments(tool, call)).toThrow(
		'Validation failed for tool "count":\n  - count: expected >= 1',
	);
	expect(call.arguments).toEqual({ count: "0" });
	expect(validateToolArguments(tool, { ...call, arguments: { count: "4" } })).toEqual({ count: 4 });
});

test("an invalid alternative pattern cannot accept a call or poison a repaired definition", () => {
	const alternative = { type: "string", pattern: "[" };
	const tool: Tool = {
		name: "read",
		description: "Read text or a number",
		parameters: {
			type: "object",
			required: ["value"],
			properties: { value: { anyOf: [alternative, { type: "integer" }] } },
		},
	};
	const call: ToolCall = { type: "toolCall", id: "alternative-1", name: "read", arguments: { value: 7 } };
	expect(() => validateToolArguments(tool, call)).toThrow(SyntaxError);
	expect(call.arguments).toEqual({ value: 7 });
	alternative.pattern = "^accepted$";
	expect(validateToolArguments(tool, call)).toEqual({ value: 7 });
	expect(validateToolArguments(tool, { ...call, arguments: { value: "accepted" } })).toEqual({ value: "accepted" });
});

test("a serialized bigint alternative preserves a value matching its string alternative", () => {
	const tool: Tool = {
		name: "extended",
		description: "Read extended values",
		parameters: {
			type: "object",
			required: ["value"],
			properties: { value: { type: ["bigint", "string"] } },
		},
	};
	const call: ToolCall = { type: "toolCall", id: "extended-1", name: "extended", arguments: { value: "42" } };
	expect(validateToolArguments(tool, call)).toEqual({ value: "42" });
	expect(call.arguments).toEqual({ value: "42" });
});
