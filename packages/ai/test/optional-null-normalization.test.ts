import { expect, test } from "vitest";
import { validateToolArguments } from "../src/index.ts";
import type { Tool, ToolCall } from "../src/types.ts";

const entry = { type: "object", properties: { label: { type: "string", default: "fallback" } } };
function validate(parameters: Tool["parameters"], args: ToolCall["arguments"]) {
	const tool: Tool = { name: "read", description: "Read optional settings", parameters };
	const call: ToolCall = { type: "toolCall", id: "optional-settings", name: tool.name, arguments: args };
	const before = structuredClone({ parameters, args });
	try {
		return validateToolArguments(tool, call);
	} finally {
		expect({ parameters, args }).toEqual(before);
	}
}

test.each([
	{ name: "inline", item: entry },
	{ name: "local reference", item: { $ref: "#/$defs/entry" } },
	{ name: "anyOf", item: { anyOf: [entry, { type: "null" }] } },
	{ name: "oneOf", item: { oneOf: [entry, { type: "null" }] } },
	{ name: "allOf", item: { allOf: [entry, { type: "object" }] } },
	{ name: "nullable object type", item: { ...entry, type: ["object", "null"] } },
] satisfies { name: string; item: Tool["parameters"] }[])(
	"optional null fields are omitted through an equivalent $name schema without applying defaults",
	({ item }) => {
		expect(
			validate(
				{ type: "object", $defs: { entry }, properties: { item }, required: ["item"] },
				{ item: { label: null } },
			),
		).toEqual({ item: {} });
	},
);

test("referenced optional fields use the referenced nullability and keep unresolved references invalid", () => {
	const parameters = {
		type: "object",
		$defs: { text: { type: "string" }, nullable: { type: ["string", "null"] } },
		properties: { label: { $ref: "#/$defs/text" }, nullable: { $ref: "#/$defs/nullable" } },
	};
	expect(validate(parameters, { label: null, nullable: null })).toEqual({ nullable: null });
	expect(() =>
		validate({ ...parameters, properties: { label: { $ref: "#/$defs/missing" } } }, { label: null }),
	).toThrow("unresolved reference");
});

test("a property reference resolves within its own schema resource", () => {
	const parameters = {
		type: "object",
		properties: {
			label: { $id: "urn:evu:optional-label", $defs: { text: { type: "string" } }, $ref: "#/$defs/text" },
		},
	};
	expect(validate(parameters, { label: null })).toEqual({});
});

test.each(["anyOf", "oneOf"] as const)(
	"%s attempts do not remove fields required by a later alternative",
	(keyword) => {
		const first = {
			type: "object",
			properties: { kind: { const: "first" }, label: { type: "string" } },
			required: ["kind"],
		};
		const second = {
			type: "object",
			properties: { kind: { const: "second" }, label: { type: ["string", "null"] }, count: { type: "integer" } },
			required: ["kind", "label", "count"],
		};
		expect(
			validate(
				{ type: "object", properties: { item: { [keyword]: [first, second] } } },
				{
					item: { kind: "second", label: null, count: "4" },
				},
			),
		).toEqual({ item: { kind: "second", label: null, count: 4 } });
	},
);

test.each([
	{ name: "allOf member", item: { allOf: [entry, { required: ["label"] }] } },
	{
		name: "intersected alternative",
		item: { allOf: [entry, { anyOf: [{ required: ["label"] }, { required: ["other"] }] }] },
	},
	{ name: "reference sibling", item: { $ref: "#/$defs/entry", required: ["label"] } },
	{ name: "alternative sibling", item: { anyOf: [entry, { type: "null" }], required: ["label"] } },
] satisfies { name: string; item: Tool["parameters"] }[])("the $name keeps required null coercion", ({ item }) => {
	expect(validate({ type: "object", $defs: { entry }, properties: { item } }, { item: { label: null } })).toEqual({
		item: { label: "null" },
	});
});

for (const requirement of ["dependentRequired", "conditional"] as const)
	for (const composition of ["inline", "reference", "anyOf", "oneOf", "allOf"] as const)
		test(`${composition} retains genuine coercion for ${requirement} fields`, () => {
			const item = {
				type: "object",
				properties: { mode: { type: "string" }, label: { type: "string" } },
				...(requirement === "dependentRequired"
					? { dependentRequired: { mode: ["label"] } }
					: { if: { properties: { mode: { const: "named" } }, required: ["mode"] }, then: { required: ["label"] } }),
			};
			const property =
				composition === "inline"
					? item
					: composition === "reference"
						? { $ref: "#/$defs/item" }
						: { [composition]: composition === "allOf" ? [item] : [item, { type: "null" }] };
			const parameters = { type: "object", $defs: { item }, properties: { item: property }, required: ["item"] };
			expect(validate(parameters, { item: { mode: "named", label: null } })).toEqual({
				item: { mode: "named", label: "null" },
			});
			expect(validate(parameters, { item: { label: null } })).toEqual({
				item: requirement === "dependentRequired" ? {} : { label: "null" },
			});
		});

test("conditional requirements survive a condition changed by ordinary field coercion", () => {
	const item = {
		type: "object",
		properties: { mode: { type: "string" }, label: { type: "string" }, fallback: { type: "string" } },
		if: { properties: { mode: { const: "0" } }, required: ["mode"] },
		then: { required: ["label"] },
		else: { required: ["fallback"] },
	};
	expect(
		validate(
			{ type: "object", properties: { item: { anyOf: [item, { type: "null" }] } } },
			{
				item: { mode: 0, label: null, fallback: null },
			},
		),
	).toEqual({ item: { mode: "0", label: "null", fallback: "null" } });
});

test.each(["dependentSchemas", "dependencies"] as const)(
	"%s keeps a present dependency's required field",
	(keyword) => {
		const item = {
			type: "object",
			properties: { mode: { type: "string" }, label: { type: "string" } },
			[keyword]: { mode: { required: ["label"] } },
		};
		const parameters = { type: "object", properties: { item: { allOf: [item] } } };
		expect(validate(parameters, { item: { mode: "named", label: null } })).toEqual({
			item: { mode: "named", label: "null" },
		});
		expect(validate(parameters, { item: { label: null } })).toEqual({ item: {} });
	},
);

test("legacy dependency arrays keep a present trigger's required null field", () => {
	const item = {
		type: "object",
		properties: { mode: { type: "string" }, label: { type: "string" } },
		dependencies: { mode: ["label"] },
	};
	const parameters = { type: "object", properties: { item: { $ref: "#/$defs/item" } }, $defs: { item } };
	expect(validate(parameters, { item: { mode: "named", label: null } })).toEqual({
		item: { mode: "named", label: "null" },
	});
	expect(validate(parameters, { item: { label: null } })).toEqual({ item: {} });
});

test("conditional alternatives protect potential required fields while ordinary validation still applies", () => {
	const item = {
		type: "object",
		properties: { count: { type: "integer" }, label: { type: "string" }, proof: { type: "string" } },
		if: { type: "object" },
		then: { anyOf: [{ required: ["label"] }, { required: ["proof"] }] },
	};
	const parameters = { type: "object", properties: { item } };
	expect(validate(parameters, { item: { count: "4", label: null, proof: null } })).toEqual({
		item: { count: 4, label: "null", proof: "null" },
	});
	expect(() => validate(parameters, { item: { count: "4" } })).toThrow("Validation failed");
});

test.each(["optional", "required"])("a tagged %s alternative is selected before its fields are coerced", (kind) => {
	const branch = (kind: string, required: string[]) => ({
		type: "object",
		properties: { kind: { const: kind }, count: { type: "integer" }, label: { type: "string" } },
		required,
	});
	const item = { anyOf: [branch("optional", ["kind", "count"]), branch("required", ["kind", "count", "label"])] };
	expect(
		validate({ type: "object", properties: { item: { allOf: [item] } } }, { item: { kind, count: "4", label: null } }),
	).toEqual({ item: { kind, count: 4, ...(kind === "required" ? { label: "null" } : {}) } });
});

test.each(["optional", "required"])("intersected alternatives keep the selected %s field policy", (kind) => {
	const item = {
		allOf: [
			{ type: "object", properties: { label: { type: "string" }, count: { type: "integer" } } },
			{
				anyOf: [
					{ properties: { kind: { const: "optional" } }, required: ["kind"] },
					{ properties: { kind: { const: "required" } }, required: ["kind", "label"] },
				],
			},
		],
	};
	expect(validate({ type: "object", properties: { item } }, { item: { kind, label: null, count: "4" } })).toEqual({
		item: { kind, count: 4, ...(kind === "required" ? { label: "null" } : {}) },
	});
});

test("recursive references omit nested optional nulls and keep explicit nullable leaves", () => {
	const node = {
		type: "object",
		properties: {
			label: { type: "string" },
			next: { anyOf: [{ $ref: "#/$defs/node" }, { type: "null" }] },
		},
	};
	expect(
		validate(
			{ type: "object", $defs: { node }, properties: { item: { $ref: "#/$defs/node" } } },
			{
				item: { label: null, next: { label: null, next: null } },
			},
		),
	).toEqual({ item: { next: { next: null } } });
});

test("nullable containers omit optional nulls without broadening primitive conversions", () => {
	const item = {
		type: ["object", "null"],
		properties: { label: { $ref: "#/$defs/text" }, count: { type: "integer" } },
		required: ["count"],
	};
	const parameters = {
		type: "object",
		$defs: { text: { type: "string" } },
		properties: { values: { type: ["array", "null"], items: item } },
	};
	expect(validate(parameters, { values: [{ label: null, count: "4" }, null] })).toEqual({
		values: [{ count: 4 }, null],
	});
	expect(() => validate(parameters, { values: [{ label: null, count: "4.8" }] })).toThrow("expected integer");
	expect(validate(parameters, { values: null })).toEqual({ values: null });
});

test("cleanup does not normalize the negated schema or assign a missing default", () => {
	const parameters = {
		type: "object",
		properties: { count: { type: "integer" }, defaulted: { type: "string", default: "fallback" } },
		not: { type: "object", properties: { label: { type: "string" } }, required: ["label"] },
	};
	expect(validate(parameters, { count: "4", label: null })).toEqual({ count: 4, label: null });
});

test.each([{ not: { not: { required: ["label"] } } }, { not: { properties: { label: false } } }])(
	"complement-implied presence keeps genuine field coercion: %j",
	(constraint) => {
		const item = { ...entry, ...constraint };
		for (const property of [item, { $ref: "#/$defs/item" }, { anyOf: [item, { type: "null" }] }, { allOf: [item] }])
			expect(
				validate({ type: "object", $defs: { item }, properties: { item: property } }, { item: { label: null } }),
			).toEqual({
				item: { label: "null" },
			});
	},
);

test("a complement that forbids presence still permits omission of an optional null field", () => {
	const item = { ...entry, not: { required: ["label"] } };
	expect(validate({ type: "object", properties: { item: { allOf: [item] } } }, { item: { label: null } })).toEqual({
		item: {},
	});
});

test("null acceptance follows compiled JSON Schema types and format validation", () => {
	const parameters = {
		type: "object",
		properties: {
			email: { type: "string", format: "email" },
			annotated: { type: "string", nullable: true },
			nullable: { type: ["string", "null"] },
			unknownFormat: { type: "string", format: "evu-unregistered-format" },
		},
	};
	expect(validate(parameters, { email: null, annotated: null, nullable: null, unknownFormat: "unchanged" })).toEqual({
		nullable: null,
		unknownFormat: "unchanged",
	});
	expect(() => validate(parameters, { email: "invalid" })).toThrow("expected format email");
});
