import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	parseCodemodeSource,
	renderDeclarations,
	renderToolSignature,
	schemaToType,
	resolveSchemaRef,
} from "../src/index.ts";

test("local schema lookup preserves identity and ignores unusable URI fragments", () => {
	const field = { type: "string" },
		schema = { $defs: { "a/b~ c": field } };
	expect(resolveSchemaRef("#", schema)).toBe(schema);
	expect(resolveSchemaRef("#/$defs/a~1b~0%20c", schema)).toBe(field);
	expect(resolveSchemaRef("#", false)).toBe(false);
	for (const fragment of ["other.json#/$defs/item", "#/$defs/missing", "#/$defs/%E2%28", "#/$defs/%"])
		expect(resolveSchemaRef(fragment, schema)).toBeUndefined();
});

test("local schema pointers traverse array indices and preserve schema targets", () => {
	const field = { type: "string" },
		schema = { anyOf: [field, false], $ref: "#/anyOf/0" };
	expect(resolveSchemaRef("#/anyOf/0", schema)).toBe(field);
	expect(resolveSchemaRef("#/anyOf/1", schema)).toBe(false);
	expect(resolveSchemaRef("#/0", [field])).toBe(field);
	expect(resolveSchemaRef("#/0", Array(1))).toBeUndefined();
	expect(schemaToType(schema)).toBe("string");
	expect(resolveSchemaRef("#/items/10", { items: Array.from({ length: 11 }, () => field) })).toBe(field);
	for (const index of ["00", "01", "-1", "+1", "1.0", "1e0", "-", "length", "2"])
		expect(resolveSchemaRef(`#/anyOf/${index}`, schema)).toBeUndefined();
	expect(resolveSchemaRef("#/01", { "01": field })).toBe(field);
});

test("local schema pointers decode URI fragments before tokens and reject malformed escapes", () => {
	const field = { type: "string" },
		schema = { $defs: { a: { b: field }, "a/b~ c": field, "bad~2": field, "bad~": field } };
	expect(resolveSchemaRef("#%2F$defs%2Fa%2Fb", schema)).toBe(field);
	expect(resolveSchemaRef("#/$defs/a%2Fb", schema)).toBe(field);
	expect(resolveSchemaRef("#/$defs/a%7E1b~0%20c", schema)).toBe(field);
	expect(resolveSchemaRef("#/$defs/bad~02", schema)).toBe(field);
	for (const pointer of ["#/$defs/bad~2", "#/$defs/bad~", "#%", "#/%E2%28", "#anyOf/0"])
		expect(resolveSchemaRef(pointer, schema)).toBeUndefined();
});

test("a malformed schema reference cannot prevent rendering another tool", () => {
	const text = renderDeclarations({
		tools: [
			{ name: "broken", inputSchema: { $defs: {}, $ref: "#/$defs/%" }, execute() {} },
			{ name: "ready", inputSchema: { type: "string" }, execute() {} },
		],
	});
	expect(text).toContain("broken(args: unknown)");
	expect(text).toContain("ready(args: string)");
});

test("source options preserve script line positions and reject ambiguous or invalid limits", () => {
	expect(parseCodemodeSource('  // @options: {"timeout_ms":75,"max_output_tokens":0}\r\nreturn 42;')).toEqual({
		code: "\nreturn 42;",
		options: { timeoutMs: 75, maxOutputTokens: 0 },
	});
	for (const code of ["return 42;", 'text("// @options: {}")', "// @optionsx: {}\nreturn 42;"])
		expect(parseCodemodeSource(code)).toEqual({ code, options: {} });
	for (const value of [
		null,
		[],
		1,
		false,
		{ extra: 1 },
		{ timeout_ms: 0 },
		{ timeout_ms: 2147483648 },
		{ timeout_ms: 1.2 },
		{ timeout_ms: "1" },
		{ max_output_tokens: -1 },
		{ max_output_tokens: 1.2 },
	])
		expect(() => parseCodemodeSource(`// @options: ${JSON.stringify(value)}\nreturn 42;`)).toThrow();
	for (const code of [
		"",
		" \n",
		"// @options: {}",
		"// @options: {}\n \n",
		"// @options: {\nreturn 1;",
		"// @options:\nreturn 1;",
		"return 1;\n// @options: {}",
	])
		expect(() => parseCodemodeSource(code)).toThrow();
});

test.each([
	["template", "return `before\n// @options: {}\nafter`;"],
	["block comment", "const value = 1;\n// ordinary comment\n/*\n  // @options: {}\n*/\nreturn value;"],
	["continued string", "return 'before\\\n// @options: {}\\\nafter';"],
	["division before a template", "return function () {} / 2 + `text\n// @options: {}\n`;"],
	["malformed syntax with a template", "const = `text\n// @options: {}\n`;"],
	["unterminated template", "return `text\n// @options: {}"],
])("leaves a directive-like line in a %s untouched", (_kind, code) => {
	expect(parseCodemodeSource(code)).toEqual({ code, options: {} });
});

test("keeps the first-line options and the body line numbers when a template contains directive text", () => {
	const body = "return `before\r\n// @options: {}\r\nafter`;";
	expect(parseCodemodeSource('  // @options: {"timeout_ms":75}\r\n' + body)).toEqual({
		code: "\n" + body,
		options: { timeoutMs: 75 },
	});
});

test.each([
	["\n  // @options: {}\nreturn 1;", 2],
	["await /`/.test('');\n// @options: {}\nreturn 1;", 2],
	["return `${(\n// @options: {}\n1)}`;", 2],
	["/*\n// @options: {}\n*/\n  // @options: {}\nreturn 1;", 4],
	["// @options: {}\n// @options: {}\nreturn 1;", 2],
	["const = 1;\n// @options: {}\nreturn 1;", 2],
] as const)("reports the actual misplaced options line in %j", (code, line) => {
	expect(() => parseCodemodeSource(code)).toThrow(
		"The // @options: line must be the first line of the input; found one on line " + line,
	);
});

test("passes JavaScript syntax errors through to the sandbox", () => {
	const code = "return ( // @options: {}";
	expect(parseCodemodeSource("// @options: {}\n" + code)).toEqual({ code: "\n" + code, options: {} });
});

test("schema declarations represent alternatives, tuples, dictionaries and bounded references", () => {
	const cases = [
		[{ enum: ["on", "off", "on", null] }, '"on" | "off" | null'],
		[{ anyOf: [{ type: "string" }, true] }, "unknown"],
		[{ allOf: [{ type: ["string", "number"] }, { const: 3 }] }, "(string | number) & 3"],
		[
			{ type: "array", prefixItems: [{ type: "string" }, { type: "boolean" }] },
			"[string?, boolean?, ...Array<unknown>]",
		],
		[{ items: { type: "integer" } }, "Array<number>"],
		[{ type: "object", additionalProperties: { type: "boolean" } }, "{ [key: string]: boolean; }"],
		[{ type: "object", additionalProperties: false }, "{}"],
		[false, "never"],
		[{ $defs: { "a/b": { const: 7 } }, $ref: "#/$defs/a~1b" }, "7"],
		[{ $defs: { loop: { $ref: "#/$defs/loop" } }, $ref: "#/$defs/loop" }, "unknown"],
		[{ $ref: "https://example.test/schema" }, "unknown"],
	] as const;
	for (const [schema, expected] of cases) expect(schemaToType(schema)).toBe(expected);
});

test("modern tuple declarations retain their prefix, optional entries and permitted rest items", () => {
	const prefix = { type: "array", prefixItems: [{ type: "string" }, { type: "boolean" }] };
	expect(schemaToType({ ...prefix, items: false })).toBe("[string?, boolean?]");
	expect(schemaToType({ ...prefix, minItems: 1, items: false })).toBe("[string, boolean?]");
	expect(schemaToType({ ...prefix, minItems: 2, items: { type: "number" } })).toBe(
		"[string, boolean, ...Array<number>]",
	);
	expect(schemaToType({ ...prefix, items: true })).toBe("[string?, boolean?, ...Array<unknown>]");
});

test("optional tuple union entries use grouped TypeScript syntax in tool declarations", () => {
	expect(
		renderToolSignature({
			name: "lookup",
			inputSchema: { type: "array", prefixItems: [{ type: ["string", "number"] }], items: false },
		}),
	).toBe("lookup(args: [(string | number)?]): Promise<unknown>;");
});

test("additional-property declarations include fixed property values without widening the fixed properties", () => {
	expect(
		schemaToType({
			type: "object",
			properties: { id: { type: "string" } },
			required: ["id"],
			additionalProperties: { type: "boolean" },
		}),
	).toBe("{ id: string; [key: string]: boolean | string; }");
});

test("schema constraints remain informative within budgets without injecting comment lines", () => {
	const schema = {
		type: "object",
		properties: {
			limit: { anyOf: [{ type: "integer", minimum: 2, maximum: 9 }, { type: "null" }], minimum: 0, maximum: 5 },
		},
	};
	expect(schemaToType(schema)).toBe("{\n  // @integer @minimum 2 @maximum 5\n  limit?: number | null;\n}");
	expect(schemaToType(schema, { maxChars: 40 })).toBe("{ limit?: number | null; }");
	expect(schemaToType(schema, { maxChars: 8 })).toBe("unknown");
	expect(schemaToType({ properties: { value: { type: "string", pattern: "a\nb", default: "\u2028" } } })).toBe(
		'{\n  // @pattern a\\u000ab @default "\\u2028"\n  value?: string;\n}',
	);
});

test("tool and global declarations preserve names, descriptions, output types and signatures", () => {
	expect(
		renderToolSignature({
			name: "read-file",
			inputSchema: { properties: { path: { type: "string" } }, required: ["path"] },
			outputSchema: { type: "string" },
		}),
	).toBe("read_file(args: { path: string; }): Promise<string>;");
	expect(
		renderDeclarations({
			tools: [{ name: "answer", description: "Return */ safely", execute() {}, outputSchema: { type: "integer" } }],
			globals: [
				{ name: "format", description: "Format text", signature: "(text: string): string", execute() {} },
				{ name: "files.exists", inputSchema: { type: "string" }, outputSchema: { type: "boolean" }, execute() {} },
			],
		}),
	).toBe(
		"declare const tools: {\n  /** Return *\\/ safely */\n  answer(args: unknown): Promise<number>;\n};\n\n/** Format text */\ndeclare function format(text: string): string;\n\ndeclare const files: {\n  exists(args: string): Promise<boolean>;\n};",
	);
});

test("keyword globals retain quoted globalThis access in strict generated declarations", () => {
	const directory = mkdtempSync(join(tmpdir(), "evu-codemode-declarations-"));
	try {
		const declarations = renderDeclarations({
			tools: [{ name: "answer", outputSchema: { type: "number" }, execute() {} }],
			globals: [
				{ name: "class", signature: "(value: number): Promise<number>", execute() {} },
				{ name: "await.read", inputSchema: { type: "string" }, outputSchema: { type: "string" }, execute() {} },
				{
					name: "ordinary",
					description: "An ordinary function",
					inputSchema: { type: "number" },
					outputSchema: { type: "number" },
					execute() {},
				},
				{ name: "files.class", inputSchema: { type: "string" }, outputSchema: { type: "boolean" }, execute() {} },
				{ name: "__codemode_global_0", signature: "(value: string): Promise<string>", execute() {} },
			],
		});
		const file = join(directory, "consumer.mts");
		writeFileSync(
			file,
			`${declarations}
const keyword: Promise<number> = globalThis["class"](42);
const grouped: Promise<string> = globalThis["await"].read("text");
const normal: Promise<number> = ordinary(42);
const globalNormal: Promise<number> = globalThis.ordinary(42);
const member: Promise<boolean> = files.class("text");
const collision: Promise<string> = __codemode_global_0("text");
const tool: Promise<number> = tools.answer(undefined);
const builtin: number = globalThis.Math.abs(-1);
// @ts-expect-error The custom signature remains narrow.
globalThis["class"]("wrong");
// @ts-expect-error Declaration aliases are not guest globals.
globalThis.__codemode_global_1(42);
`,
		);
		const require = createRequire(import.meta.url);
		const result = spawnSync(
			process.execPath,
			[
				join(require.resolve("typescript/package.json"), "../bin/tsc"),
				"--ignoreConfig",
				"--noEmit",
				"--strict",
				"--module",
				"nodenext",
				"--target",
				"esnext",
				"--types",
				"node",
				"--typeRoots",
				join(require.resolve("@types/node/package.json"), "../.."),
				file,
			],
			{ encoding: "utf8", timeout: 15_000 },
		);
		expect(result.status, result.stdout + result.stderr).toBe(0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
