import { expect, test } from "vitest";
import { Type } from "typebox";
import { Compile } from "typebox/compile";
import type { Tool, ToolCall } from "../src/types.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

function validate(parameters: Tool["parameters"], value: ToolCall["arguments"][string]) {
	return validateToolArguments(
		{ name: "read", description: "Read a declared value", parameters },
		{ type: "toolCall", id: "declared-value", name: "read", arguments: { value } },
	);
}

test.each([undefined, "https://json-schema.org/draft/2020-12/schema"])(
	"a reference chain enters its intermediate resource with dialect %s",
	(dialect) => {
		const resource = { $id: "urn:evu:inner", $defs: { item: { type: "string" } }, $ref: "#/$defs/item" };
		const parameters = {
			...(dialect ? { $schema: dialect } : {}),
			type: "object",
			$defs: { resource, item: { type: "integer" } },
			properties: { value: { $ref: "#/$defs/resource" } },
			required: ["value"],
		};
		const original = structuredClone(parameters);
		expect(validate(parameters, true)).toEqual({ value: "true" });
		expect(validate(parameters, "already valid")).toEqual({ value: "already valid" });
		expect(() => validate(parameters, { nested: 1 })).toThrow("value: expected string, got object");
		expect(parameters).toEqual(original);
	},
);

test.each(["#/$defs/resource", "urn:evu:record"])(
	"descendants reached through %s retain the referenced resource",
	(ref) => {
		const resource = {
			$id: "urn:evu:record",
			$defs: {
				count: { type: "integer" },
				entry: {
					type: "object",
					properties: { count: { $ref: "#/$defs/count" }, label: { type: "string" } },
					required: ["count"],
				},
			},
			$ref: "#/$defs/entry",
		};
		const parameters = {
			type: "object",
			$defs: { resource, count: { type: "string" }, entry: { type: "boolean" } },
			properties: { value: { $ref: ref } },
			required: ["value"],
		};
		const input = { count: "3.8", label: null };
		expect(validate(parameters, input)).toEqual({ value: { count: 3 } });
		expect(input).toEqual({ count: "3.8", label: null });
		expect(() => validate(parameters, { count: "bad" })).toThrow("value.count: expected integer, got string");
	},
);

test("resource-scoped recursive references convert each nested value", () => {
	const resource = {
		$id: "urn:evu:node",
		$defs: {
			count: { type: "integer" },
			node: {
				type: "object",
				properties: { count: { $ref: "#/$defs/count" }, next: { $ref: "#/$defs/node" } },
				required: ["count"],
			},
		},
		$ref: "#/$defs/node",
	};
	const parameters = { type: "object", $defs: { resource }, properties: { value: { $ref: "#/$defs/resource" } } };
	expect(validate(parameters, { count: "1", next: { count: "2" } })).toEqual({
		value: { count: 1, next: { count: 2 } },
	});
	expect(() => validate(parameters, { count: "1", next: { count: "bad" } })).toThrow(
		"value.next.count: expected integer, got string",
	);
});

test.each([
	{ ref: "#/$defs/resource/$defs/entry", expected: "true", type: "string" },
	{ ref: "urn:evu:pointer#/$defs/entry", expected: 1, type: "integer" },
])("resource pointer $ref retains TypeBox's reference scope", ({ ref, expected, type }) => {
	const parameters = {
		$schema: "https://json-schema.org/draft/2020-12/schema",
		type: "object",
		$defs: {
			count: { type: "string" },
			resource: {
				$id: "urn:evu:pointer",
				$defs: {
					count: { type: "integer" },
					entry: { type: "object", properties: { count: { $ref: "#/$defs/count" } }, required: ["count"] },
				},
			},
		},
		properties: { value: { $ref: ref } },
	};
	expect(Compile(parameters).Check({ value: { count: expected } })).toBe(true);
	expect(validate(parameters, { count: true })).toEqual({ value: { count: expected } });
	expect(() => validate(parameters, { count: { invalid: true } })).toThrow(`value.count: expected ${type}, got object`);
});

test("a shared reference node converts independently in each schema resource", () => {
	const reference = { $ref: "#/$defs/item" };
	const resource = (id: string, type: string) => ({
		$id: id,
		type: "object",
		$defs: { item: { type } },
		properties: { entry: reference },
	});
	const parameters = {
		type: "object",
		properties: {
			value: {
				type: "object",
				properties: { first: resource("urn:evu:first", "string"), second: resource("urn:evu:second", "integer") },
			},
		},
	};
	expect(validate(parameters, { first: { entry: true }, second: { entry: true } })).toEqual({
		value: { first: { entry: "true" }, second: { entry: 1 } },
	});
	expect(() => validate(parameters, { first: { entry: "allowed" }, second: { entry: "bad" } })).toThrow(
		"value.second.entry: expected integer, got string",
	);
});

test.each([false, true])("editing a %s TypeBox declaration updates successful cached validation", (typed) => {
	const item = { type: "integer", minimum: 1 };
	const parameters = typed
		? Type.Object({ value: Type.Integer({ minimum: 1 }) })
		: {
				type: "object",
				properties: { value: item },
				required: ["value"],
			};
	expect(validate(parameters, 5)).toEqual({ value: 5 });
	Reflect.set(parameters.properties.value, "minimum", 10);
	expect(() => validate(parameters, 5)).toThrow("value: expected >= 10");
	expect(validate(parameters, "12")).toEqual({ value: 12 });
	Reflect.set(parameters.properties.value, "minimum", 0);
	expect(validate(parameters, 5)).toEqual({ value: 5 });
	expect(validate(parameters, "5")).toEqual({ value: 5 });
});

test("editing referenced constraints, alternatives and required fields refreshes the declaration", () => {
	const count = { type: "integer", minimum: 1 };
	const properties = { count: { $ref: "#/$defs/count" }, label: { type: "string" } };
	const entry = { type: "object", properties, required: ["count"] };
	const parameters = {
		type: "object",
		$defs: { count },
		properties: { value: { anyOf: [entry, { type: "null" }] } },
	};
	expect(validate(parameters, { count: "5" })).toEqual({ value: { count: 5 } });
	count.minimum = 10;
	expect(() => validate(parameters, { count: 5 })).toThrow("value.count: expected >= 10");
	count.minimum = 0;
	entry.required.push("label");
	expect(() => validate(parameters, { count: "5" })).toThrow("value.label: missing");
	entry.required.pop();
	expect(validate(parameters, { count: "5" })).toEqual({ value: { count: 5 } });
});

test("editing a nested resource invalidates its earlier field checks", () => {
	const count = { type: "integer", minimum: 1 };
	const resource = {
		$id: "urn:evu:editable",
		type: "object",
		$defs: { count },
		properties: { count: { $ref: "#/$defs/count" } },
		required: ["count"],
	};
	const parameters = { type: "object", properties: { value: resource } };
	expect(validate(parameters, { count: "5" })).toEqual({ value: { count: 5 } });
	count.minimum = 10;
	expect(() => validate(parameters, { count: "5" })).toThrow("value.count: expected >= 10");
	count.minimum = 1;
	expect(validate(parameters, { count: "5" })).toEqual({ value: { count: 5 } });
});

test("an invalid edit cannot keep accepting arguments and repairing it restores validation", () => {
	const text = { type: "string", pattern: "^accepted$" };
	const parameters = { type: "object", properties: { value: text }, required: ["value"] };
	expect(validate(parameters, "accepted")).toEqual({ value: "accepted" });
	text.pattern = "[";
	expect(() => validate(parameters, "accepted")).toThrow(SyntaxError);
	text.pattern = "^changed$";
	expect(validate(parameters, "changed")).toEqual({ value: "changed" });
	expect(() => validate(parameters, "accepted")).toThrow("expected to match ^changed$");
});

test("mutating enum choices and RegExp constraints updates validation", () => {
	const choice = { enum: ["first"] };
	const parameters = { type: "object", properties: { value: choice } };
	expect(validate(parameters, "first")).toEqual({ value: "first" });
	choice.enum.push("second");
	expect(validate(parameters, "second")).toEqual({ value: "second" });
	choice.enum.shift();
	expect(() => validate(parameters, "first")).toThrow("Validation failed");
	const text = { type: "string", pattern: /^first$/ };
	const regular = { type: "object", properties: { value: text } };
	expect(validate(regular, "first")).toEqual({ value: "first" });
	text.pattern = /^second$/;
	expect(validate(regular, "second")).toEqual({ value: "second" });
	expect(() => validate(regular, "first")).toThrow("Validation failed");
});
