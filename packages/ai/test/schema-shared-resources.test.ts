import { expect, test } from "vitest";
import { Compile } from "typebox/compile";
import { Format } from "typebox/format";
import type { Tool, ToolCall } from "../src/types.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

function validate(parameters: Tool["parameters"], value: ToolCall["arguments"][string]) {
	return validateToolArguments(
		{ name: "read", description: "Read a resource", parameters },
		{ type: "toolCall", id: "shared-resource", name: "read", arguments: { value } },
	);
}

const combinations = [undefined, "https://json-schema.org/draft/2020-12/schema"].flatMap((dialect) =>
	["inline", "local", "absolute"].map((entry) => ({ dialect, entry })),
);
test.each(combinations)("a $entry resource can refer to a sibling with dialect $dialect", ({ dialect, entry }) => {
	const shared = { $id: "https://example.test/evu/shared", type: "integer", minimum: 1 };
	const resource = {
		$id: "https://example.test/evu/container",
		type: "object",
		properties: { count: { $ref: shared.$id } },
		required: ["count"],
	};
	const parameters = {
		...(dialect ? { $schema: dialect } : {}),
		$id: "https://example.test/evu/root",
		type: "object",
		$defs: { shared, resource },
		properties: {
			value: entry === "inline" ? resource : { $ref: entry === "local" ? "#/$defs/resource" : resource.$id },
		},
		required: ["value"],
	};
	const original = structuredClone(parameters);
	const checker = Compile(parameters);
	expect(checker.Check({ value: { count: 3 } })).toBe(true);
	expect(checker.Check({ value: { count: "bad" } })).toBe(false);
	expect(validate(parameters, { count: 3 })).toEqual({ value: { count: 3 } });
	const input = { count: "3.8" };
	expect(validate(parameters, input)).toEqual({ value: { count: 3 } });
	expect(input).toEqual({ count: "3.8" });
	expect(() => validate(parameters, { count: "bad" })).toThrow("value.count: expected integer, got string");
	expect(parameters).toEqual(original);
	shared.minimum = 4;
	expect(() => validate(parameters, { count: 3 })).toThrow("value.count: expected >= 4");
});

test("shared resource nodes keep separate enclosing document registries", () => {
	const resource = {
		$id: "urn:evu:shared-container",
		type: "object",
		properties: { count: { $ref: "urn:evu:shared-value" } },
		required: ["count"],
	};
	const document = (type: string) => ({
		type: "object",
		$defs: { shared: { $id: "urn:evu:shared-value", type }, resource },
		properties: { value: { $ref: resource.$id } },
	});
	const numeric = document("integer"),
		textual = document("string");
	for (let repeat = 0; repeat < 2; repeat++) {
		expect(validate(numeric, { count: true })).toEqual({ value: { count: 1 } });
		expect(validate(textual, { count: true })).toEqual({ value: { count: "true" } });
	}
});

test("reentrant validation retains the outer resource registry", () => {
	const format = "evu-reentrant-resource";
	const formats = Format.Entries();
	const resource = {
		$id: "urn:evu:reentrant-container",
		type: "object",
		properties: { count: { $ref: "urn:evu:reentrant-value" }, label: { type: "string", format } },
		required: ["count", "label"],
	};
	const document = (type: string) => ({
		type: "object",
		$defs: { shared: { $id: "urn:evu:reentrant-value", type }, resource },
		properties: { value: { $ref: resource.$id } },
	});
	const numeric = document("integer"),
		textual = document("string"),
		inner: unknown[] = [];
	let reentrant = false;
	Format.Set(format, () => {
		if (!reentrant) {
			reentrant = true;
			try {
				inner.push(validate(textual, { count: true, label: "inner" }));
			} finally {
				reentrant = false;
			}
		}
		return true;
	});
	try {
		for (let repeat = 0; repeat < 2; repeat++)
			expect(validate(numeric, { count: true, label: "outer" })).toEqual({ value: { count: 1, label: "outer" } });
		expect(inner.length).toBeGreaterThan(0);
		for (const result of inner) expect(result).toEqual({ value: { count: "true", label: "inner" } });
	} finally {
		Format.Clear();
		for (const [name, check] of formats) Format.Set(name, check);
	}
});

test("an absent optional unresolved sibling remains allowed and a present value still fails", () => {
	const parameters = {
		type: "object",
		properties: {
			value: {
				$id: "urn:evu:unresolved-container",
				type: "object",
				properties: { count: { $ref: "urn:evu:absent-value" } },
			},
		},
	};
	expect(validate(parameters, {})).toEqual({ value: {} });
	expect(() => validate(parameters, { count: 3 })).toThrow("unresolved reference urn:evu:absent-value");
});
