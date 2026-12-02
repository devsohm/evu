import { expect, test } from "vitest";
import type { Tool, ToolCall } from "../src/types.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

const pattern = { type: "string", pattern: "^\\a+$" };
test.each([
	{ name: "legacy tuple", schema: { type: "array", items: [pattern] }, value: ["bbb"] },
	{ name: "prefix tuple", schema: { type: "array", prefixItems: [pattern], items: false }, value: ["bbb"] },
	{ name: "array items", schema: { type: "array", items: pattern }, value: ["bbb"] },
	{
		name: "boolean alternative",
		schema: { anyOf: [{ type: "object", properties: { kind: { const: "row" }, name: pattern } }, false] },
		value: { kind: "row", name: "bbb" },
	},
])("legacy patterns in a $name retain their diagnostic and leave input unchanged", ({ schema, value }) => {
	const tool: Tool = {
		name: "container",
		description: "Read structured arguments",
		parameters: { type: "object", properties: { value: schema }, required: ["value"] },
	};
	const call: ToolCall = { type: "toolCall", id: "container", name: tool.name, arguments: { value } };
	const before = structuredClone({ tool, call });
	expect(() => validateToolArguments(tool, call)).toThrow("expected to match ^\\a+$");
	expect({ tool, call }).toEqual(before);
});
