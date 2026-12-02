import { Type } from "typebox";
import { Compile } from "typebox/compile";
import type { TLocalizedValidationError } from "typebox/error";
import { NextStack, Resolve, Stack } from "typebox/schema";
import { Value } from "typebox/value";
import type { Tool, ToolCall } from "../types.ts";

type Schema = SchemaNode | boolean;
interface SchemaNode {
	type?: string | string[];
	properties?: Record<string, Schema>;
	patternProperties?: Record<string, Schema>;
	required?: string[];
	items?: Schema | Schema[];
	prefixItems?: Schema[];
	additionalItems?: Schema;
	additionalProperties?: boolean | Schema;
	allOf?: Schema[];
	anyOf?: Schema[];
	oneOf?: Schema[];
	if?: Schema;
	then?: Schema;
	else?: Schema;
	not?: Schema;
	dependentRequired?: Record<string, string[]>;
	dependentSchemas?: Record<string, Schema>;
	dependencies?: Record<string, Schema | string[]>;
	const?: unknown;
	enum?: unknown[];
	$ref?: string;
	$id?: string;
}
type CheckedSchema = Pick<ReturnType<typeof Compile>, "Check">;
interface PatternContext {
	legacyProperties: boolean;
	keys?: ReadonlySet<string>;
}
interface ValidatorOwner {
	references: Record<string, Tool["parameters"]>;
	validators: WeakMap<object, CheckedSchema>;
	legacyProperties: boolean;
}
type SchemaStack = Omit<ReturnType<typeof Stack>, "schema" | "lexicalSchema"> & {
	schema: SchemaNode;
	lexicalSchema: SchemaNode;
};
interface SchemaScope {
	node: Schema;
	stack: SchemaStack;
}
const cache = new WeakMap<object, WeakMap<object, Map<string, ValidatorOwner>>>();
const declarations = new WeakMap<object, { hash: string; snapshot: object }>();
const conversions = new Map<string, Tool["parameters"]>([
	["string", Type.String()],
	["number", Type.Number()],
	["integer", Type.Integer()],
	["boolean", Type.Boolean()],
	["bigint", Type.BigInt()],
	["undefined", Type.Undefined()],
	["null", Type.Null()],
	["array", Type.Array(Type.Unknown())],
]);
function refreshValidators(root: SchemaNode): void {
	const hash = Value.Hash(root),
		previous = declarations.get(root);
	if (previous?.hash === hash && Value.Equal(previous.snapshot, root)) return;
	cache.delete(root);
	declarations.set(root, { hash, snapshot: Value.Clone(root) });
}
function scopeFor(schema: Schema, root: SchemaScope): SchemaScope {
	// Object parameter roots only rebase to other object resources in TypeBox's stack.
	return root.node === schema ? root : { node: schema, stack: NextStack(root.stack, schema) as SchemaStack };
}
function resolve(schema: SchemaNode, root: SchemaScope): { schema: Schema; root: SchemaScope } {
	const visited = new Set<Schema>();
	let scope = scopeFor(schema, root);
	while (typeof schema.$ref === "string" && !visited.has(schema)) {
		visited.add(schema);
		let target: unknown;
		try {
			if (schema.$ref === "#" || schema.$ref.startsWith("#/")) {
				const local = Value.Pointer.Get(scope.stack.lexicalSchema, decodeURIComponent(schema.$ref.slice(1)));
				if (typeof local !== "boolean" && !Type.IsSchema(local)) break;
			}
			const resolved = Resolve.Ref(scope.stack, { $ref: schema.$ref });
			target = resolved.schema;
			scope = { node: schema, stack: resolved.stack as SchemaStack };
		} catch {
			break;
		}
		if (typeof target === "boolean") return { schema: target, root: scopeFor(target, scope) };
		if (!Type.IsSchema(target)) break;
		schema = target;
		scope = scopeFor(schema, scope);
	}
	return { schema, root: scope };
}
function propertyKeys(value: unknown): Set<string> {
	const keys = new Set<string>();
	const pending = [value];
	while (pending.length) {
		const current = pending.pop();
		if (typeof current !== "object" || current === null) continue;
		for (const key of Object.keys(current)) {
			keys.add(key);
			pending.push(Reflect.get(current, key));
		}
	}
	return keys;
}
function patternExpression(source: string): RegExp {
	try {
		return new RegExp(source, "u");
	} catch {
		return new RegExp(source);
	}
}
function schemaForValidation(schema: SchemaNode, root: SchemaScope, patterns?: PatternContext): Tool["parameters"] {
	const scope = scopeFor(schema, root);
	if (typeof schema.$ref === "string" && resolve(schema, scope).schema === schema) return Type.Never();
	const copy: Record<string, unknown> = { ...schema };
	for (const keyword of ["pattern", "patternProperties"]) {
		const sources = keyword === "pattern" ? [copy.pattern] : Object.keys(schema.patternProperties ?? {});
		for (const pattern of sources) {
			if (typeof pattern !== "string") continue;
			const expression = patternExpression(pattern);
			if (expression.unicode) continue;
			// Keep legacy flags in the compiled copy without changing the caller's JSON schema.
			if (keyword === "pattern") copy.pattern = expression;
			else if (patterns) {
				patterns.legacyProperties = true;
				if (patterns.keys) {
					const names = [...patterns.keys].filter((key) => expression.test(key));
					const alternatives = names.map((key) => key.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
					let exact = names.length ? `^(?:${alternatives.join("|")})$(?![\\s\\S])` : "(?!)";
					const fields = { ...(copy.patternProperties as Record<string, Schema>) };
					while (Object.hasOwn(fields, exact)) exact = `(?:${exact})`;
					fields[exact] = fields[pattern];
					delete fields[pattern];
					copy.patternProperties = fields;
				}
			}
		}
	}
	for (const key of ["$defs", "definitions", "properties", "patternProperties", "dependentSchemas"]) {
		const members = copy[key];
		if (Type.IsSchema(members))
			copy[key] = Object.fromEntries(
				Object.entries(members).map(([name, child]) => [
					name,
					Type.IsSchema(child) ? schemaForValidation(child, scope, patterns) : child,
				]),
			);
	}
	for (const key of [
		"items",
		"prefixItems",
		"allOf",
		"anyOf",
		"oneOf",
		"additionalProperties",
		"additionalItems",
		"not",
		"if",
		"then",
		"else",
		"contains",
		"propertyNames",
		"unevaluatedProperties",
		"unevaluatedItems",
	]) {
		const child = copy[key];
		if (Array.isArray(child))
			copy[key] = child.map((item) => (Type.IsSchema(item) ? schemaForValidation(item, scope, patterns) : item));
		else if (Type.IsSchema(child)) copy[key] = schemaForValidation(child, scope, patterns);
	}
	return copy;
}
function compile(schema: Tool["parameters"], references?: Record<string, Tool["parameters"]>): CheckedSchema {
	try {
		return references ? Compile(references, schema) : Compile(schema);
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		// Large enum expressions can exceed the compiler's stack; the interpreter checks the same schema.
		return { Check: (value): value is unknown => Value.Check(references ?? {}, schema, value) };
	}
}
function validationOwner(root: SchemaScope): ValidatorOwner {
	const { schema: document, lexicalSchema: resource } = root.stack;
	let resources = cache.get(document);
	if (!resources) cache.set(document, (resources = new WeakMap()));
	let owners = resources.get(resource);
	if (!owners) resources.set(resource, (owners = new Map()));
	const key = JSON.stringify([root.stack.lexicalBase, root.stack.resourceBase, root.stack.referenceBase]);
	let owner = owners.get(key);
	if (!owner) {
		const patterns: PatternContext = { legacyProperties: false };
		schemaForValidation(resource, root, patterns);
		const references: Record<string, Tool["parameters"]> = Object.create(null);
		const pending: unknown[] = [document];
		while (pending.length) {
			const current = pending.pop();
			if (Array.isArray(current)) pending.push(...current);
			else if (Type.IsSchema(current)) {
				if ("$ref" in current && typeof current.$ref === "string") {
					const reference = { $ref: current.$ref };
					const { schema: target, root: scope } = resolve(reference, root);
					if (target === reference) references[current.$ref] = Type.Never();
					else
						references[current.$ref] =
							typeof target === "boolean"
								? target
									? Type.Unknown()
									: Type.Never()
								: schemaForValidation(target, scope, patterns);
				}
				pending.push(...Object.values(current));
			}
		}
		owner = { references, validators: new WeakMap(), legacyProperties: patterns.legacyProperties };
		owners.set(key, owner);
	}
	return owner;
}
function validator(schema: Tool["parameters"], root: SchemaScope): CheckedSchema {
	const owner = validationOwner(root);
	const old = owner.validators.get(schema);
	if (old) return old;
	const normalized = schemaForValidation(schema, root);
	const references = owner.references;
	const compiled: CheckedSchema = owner.legacyProperties
		? {
				Check: (value): value is unknown => {
					// TypeBox requires Unicode property patterns. Exact names preserve legacy UTF-16 matches for this input.
					const patterns: PatternContext = { legacyProperties: false, keys: propertyKeys(value) };
					const context = Object.fromEntries(
						Object.entries(references).map(([name, target]) => [name, schemaForValidation(target, root, patterns)]),
					);
					return compile(
						schemaForValidation(schema, root, patterns),
						schema === root.stack.schema ? undefined : context,
					).Check(value);
				},
			}
		: compile(normalized, schema === root.stack.schema ? undefined : references);
	owner.validators.set(schema, compiled);
	return compiled;
}
function schemaErrors(value: unknown, schema: SchemaNode, root: SchemaScope): TLocalizedValidationError[] {
	const patterns: PatternContext = { legacyProperties: false, keys: propertyKeys(value) };
	const references = Object.fromEntries(
		Object.entries(validationOwner(root).references).map(([name, target]) => [
			name,
			schemaForValidation(target, root, patterns),
		]),
	);
	return Value.Errors(references, schemaForValidation(schema, root, patterns), value);
}
function subValidator(schema: Schema, root: SchemaScope): { Check(value: unknown): boolean } | undefined {
	if (typeof schema === "boolean") return { Check: () => schema };
	try {
		return validator(schema, root);
	} catch {
		return undefined;
	}
}
function matches(value: unknown, type: string): boolean {
	switch (type) {
		case "number":
			return typeof value === "number";
		case "integer":
			return typeof value === "number" && Number.isInteger(value);
		case "boolean":
			return typeof value === "boolean";
		case "string":
			return typeof value === "string";
		case "null":
			return value === null;
		case "array":
			return Array.isArray(value);
		case "object":
			return typeof value === "object" && value !== null && !Array.isArray(value);
		default:
			return false;
	}
}
function primitive(value: unknown, type: string): unknown {
	if (type === "string")
		return value === null ? "" : typeof value === "number" || typeof value === "boolean" ? String(value) : value;
	if (type === "null") return value === "" || value === 0 || value === false ? null : value;
	if (type === "boolean") {
		if (value === null || value === 0 || value === "false") return false;
		if (value === 1 || value === "true") return true;
		return value;
	}
	if (type === "number" || type === "integer") {
		if (value === null) return 0;
		if (typeof value === "boolean") return Number(value);
		if (typeof value === "string" && value.trim()) {
			const parsed = Number(value);
			if (type === "integer" ? Number.isInteger(parsed) : Number.isFinite(parsed)) return parsed;
		}
	}
	return value;
}
type Transform = (value: unknown, schema: Schema) => unknown;
function arrayItem(schema: SchemaNode, index: number): Schema | undefined {
	return Array.isArray(schema.items)
		? (schema.items[index] ?? schema.additionalItems)
		: (schema.prefixItems?.[index] ?? schema.items);
}
function arrayMembers(value: unknown[], schema: SchemaNode, transform: Transform): unknown[] {
	let result = value;
	for (let index = 0; index < value.length; index++) {
		const item = arrayItem(schema, index);
		if (item && typeof item === "object") {
			const next = transform(value[index], item);
			if (!Object.is(next, result[index])) {
				if (result === value) result = value.slice();
				result[index] = next;
			}
		}
	}
	return result;
}
function objectMembers(value: unknown, schema: SchemaNode, transform: Transform): unknown {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	let object = value as Record<string, unknown>;
	const set = (key: string, next: unknown) => {
		if (Object.is(object[key], next)) return;
		if (object === value) object = Object.assign(Object.create(Object.getPrototypeOf(object)), object);
		Object.defineProperty(object, key, { value: next, enumerable: true, writable: true, configurable: true });
	};
	for (const [key, property] of Object.entries(schema.properties ?? {}))
		if (Object.hasOwn(object, key) && object[key] !== undefined) set(key, transform(object[key], property));
	const patterns = Object.entries(schema.patternProperties ?? {}).map(
		([pattern, property]) => [patternExpression(pattern), property] as const,
	);
	if (patterns.length || typeof schema.additionalProperties === "object")
		for (const key of Object.keys(object)) {
			if (object[key] === undefined) continue;
			let matched = Object.hasOwn(schema.properties ?? {}, key);
			for (const [pattern, property] of patterns)
				if (pattern.test(key)) {
					matched = true;
					set(key, transform(object[key], property));
				}
			if (!matched && schema.additionalProperties && typeof schema.additionalProperties === "object")
				set(key, transform(object[key], schema.additionalProperties));
		}
	return object;
}
function literal(value: unknown, expected: unknown): unknown {
	const target = conversions.get(typeof expected);
	if (!target) return value;
	const next = Value.Convert(target, value);
	return next === expected ? next : value;
}
type Conversion = { state: "active" } | { state: "complete"; value: unknown };
interface ConversionContext {
	values: Map<ValidatorOwner, Map<Schema, Map<string, Map<unknown, Conversion>>>>;
	cycles: number;
}
type Descend = (value: unknown, schema: Schema, required?: ReadonlySet<string>, root?: SchemaScope) => unknown;
function requiredProperties(
	schema: Schema,
	root: SchemaScope,
	inherited: ReadonlySet<string>,
	value: unknown,
): ReadonlySet<string> {
	type BranchPolicy = "skip" | "select" | "protect";
	const required = new Set(inherited),
		seen = new Map<ValidatorOwner, Map<Schema, Set<BranchPolicy>>>();
	const visit = (schema: Schema, root: SchemaScope, policy: BranchPolicy) => {
		if (typeof schema !== "object") return;
		root = scopeFor(schema, root);
		const owner = validationOwner(root);
		let schemas = seen.get(owner);
		if (!schemas) seen.set(owner, (schemas = new Map()));
		let policies = schemas.get(schema);
		if (policies?.has(policy)) return;
		if (!policies) schemas.set(schema, (policies = new Set()));
		policies.add(policy);
		for (const key of schema.required ?? []) required.add(key);
		const nested = policy === "protect" ? "protect" : "select";
		if (typeof schema.$ref === "string") {
			const resolved = resolve(schema, root);
			visit(resolved.schema, resolved.root, nested);
		}
		for (const branch of schema.allOf ?? []) visit(branch, root, nested);
		if (schema.if !== undefined)
			for (const branch of [schema.then, schema.else]) if (branch !== undefined) visit(branch, root, "protect");
		if (typeof value === "object" && value !== null) {
			if (schema.not !== undefined && !Array.isArray(value)) {
				const complement = subValidator({ not: schema.not }, root);
				for (const key of Object.keys(value)) {
					if (Reflect.get(value, key) !== null) continue;
					const omitted = Object.assign(Object.create(Object.getPrototypeOf(value)), value);
					delete omitted[key];
					if (complement?.Check(omitted) !== true) required.add(key);
				}
			}
			for (const [trigger, keys] of Object.entries(schema.dependentRequired ?? {}))
				if (Object.hasOwn(value, trigger)) for (const key of keys) required.add(key);
			for (const dependencies of [schema.dependencies, schema.dependentSchemas])
				for (const [trigger, dependency] of Object.entries(dependencies ?? {}))
					if (Object.hasOwn(value, trigger)) {
						if (Array.isArray(dependency)) for (const key of dependency) required.add(key);
						else visit(dependency, root, "protect");
					}
		}
		if (policy !== "skip")
			for (const branches of [schema.anyOf, schema.oneOf]) {
				if (!branches) continue;
				const matching =
					policy === "select" ? branches.find((branch) => subValidator(branch, root)?.Check(value)) : undefined;
				const tag = policy === "select" && matching === undefined ? unionTag(branches, value, root) : undefined;
				const selected = matching ?? (tag && tag.index >= 0 ? branches[tag.index] : undefined);
				if (selected !== undefined) visit(selected, root, nested);
				else for (const branch of branches) visit(branch, root, "protect");
			}
	};
	visit(schema, root, "skip");
	return required;
}
function transform(
	value: unknown,
	schema: Schema,
	root: SchemaScope,
	operation: typeof convertNode,
	context: ConversionContext = { values: new Map(), cycles: 0 },
	required: ReadonlySet<string> = new Set(),
): unknown {
	root = scopeFor(schema, root);
	const key = required.size ? JSON.stringify([...required].toSorted()) : "";
	const owner = validationOwner(root);
	let schemas = context.values.get(owner);
	if (!schemas) context.values.set(owner, (schemas = new Map()));
	let scopes = schemas.get(schema);
	if (!scopes) schemas.set(schema, (scopes = new Map()));
	let values = scopes.get(key);
	if (!values) scopes.set(key, (values = new Map()));
	const previous = values.get(value);
	if (previous?.state === "complete") return previous.value;
	if (previous?.state === "active") {
		context.cycles++;
		return value;
	}
	values.set(value, { state: "active" });
	const cycles = context.cycles;
	try {
		const descend: Descend = (input, target, required, scope = root) =>
			transform(input, target, scope, operation, context, required);
		const normalized = operation(value, schema, root, required, descend);
		const result =
			operation === coerceTypes ? coerceConditional(normalized, schema, root, required, descend) : normalized;
		// A result reached through an active cycle depends on that call stack and must not enter the cache.
		if (context.cycles === cycles) values.set(value, { state: "complete", value: result });
		return result;
	} finally {
		if (values.get(value)?.state === "active") values.delete(value);
	}
}
function implicitContainerType(schema: SchemaNode): "object" | "array" | undefined {
	if (schema.properties || schema.patternProperties) return "object";
	if (schema.items !== undefined || schema.prefixItems) return "array";
}
function convertNode(
	value: unknown,
	schema: Schema,
	root: SchemaScope,
	inherited: ReadonlySet<string>,
	descend: Descend,
): unknown {
	if (!schema || typeof schema !== "object") return value;
	const required = requiredProperties(schema, root, inherited, value);
	const normalize = (input: unknown, protectedKeys = required) =>
		objectMembers(omitOptionalNulls(input, schema, root, protectedKeys), schema, descend);
	if (typeof schema.$ref === "string") {
		const resolved = resolve(schema, root);
		return resolved.schema === schema ? value : normalize(descend(value, resolved.schema, required, resolved.root));
	}
	if (Object.hasOwn(schema, "const")) return literal(value, schema.const);
	if (Array.isArray(schema.enum)) {
		if (schema.enum.includes(value)) return value;
		for (const member of schema.enum) {
			const next = literal(value, member);
			if (next === member && subValidator(schema, root)?.Check(next)) return next;
		}
		return value;
	}
	const branches = schema.anyOf ?? schema.oneOf;
	if (Array.isArray(branches)) {
		const matching = branches.find((branch) => subValidator(branch, root)?.Check(value));
		if (matching !== undefined) return normalize(value, requiredProperties(matching, root, required, value));
		for (const branch of branches) {
			const next = normalize(descend(value, branch, required), requiredProperties(branch, root, required, value));
			if (subValidator(schema, root)?.Check(next)) return next;
		}
		return normalize(value);
	}
	if (Array.isArray(schema.allOf)) {
		for (const branch of schema.allOf) value = descend(value, branch, required);
		return normalize(value);
	}
	const type = schema.type ?? implicitContainerType(schema);
	if (type === "object") return normalize(value);
	if (type === "array") {
		if (Array.isArray(value)) return arrayMembers(value, schema, descend);
		if (schema.prefixItems || Array.isArray(schema.items)) return value;
		return [schema.items && typeof schema.items === "object" ? descend(value, schema.items) : value];
	}
	const target = typeof type === "string" ? conversions.get(type) : undefined;
	return target ? Value.Convert(target, value) : value;
}
function coerceTypes(
	value: unknown,
	schema: Schema,
	root: SchemaScope,
	inherited: ReadonlySet<string>,
	descend: Descend,
): unknown {
	if (!schema || typeof schema !== "object") return value;
	const required = requiredProperties(schema, root, inherited, value);
	let protectedKeys = required;
	const members = (input: unknown) =>
		objectMembers(omitOptionalNulls(input, schema, root, protectedKeys), schema, descend);
	if (typeof schema.$ref === "string") {
		const resolved = resolve(schema, root);
		return resolved.schema === schema ? value : members(descend(value, resolved.schema, required, resolved.root));
	}
	if (Array.isArray(schema.allOf)) for (const branch of schema.allOf) value = descend(value, branch, required);
	for (const branches of [schema.anyOf, schema.oneOf]) {
		if (!Array.isArray(branches)) continue;
		const matching = branches.find((branch) => subValidator(branch, root)?.Check(value));
		if (matching !== undefined) {
			protectedKeys = requiredProperties(matching, root, protectedKeys, value);
			continue;
		}
		for (const branch of branches) {
			const next = descend(value, branch, required);
			if (subValidator(branch, root)?.Check(next)) {
				value = next;
				protectedKeys = requiredProperties(branch, root, protectedKeys, value);
				break;
			}
		}
	}
	const type = schema.type ?? implicitContainerType(schema);
	const types = typeof type === "string" ? [type] : (type ?? []);
	if (!(types.length > 1 && types.some((type) => matches(value, type))))
		for (const type of types) {
			const next = primitive(value, type);
			if (next !== value) {
				value = next;
				break;
			}
		}
	if (types.includes("array") && Array.isArray(value)) return arrayMembers(value, schema, descend);
	return types.includes("object") ? members(value) : value;
}
function coerceConditional(
	value: unknown,
	schema: Schema,
	root: SchemaScope,
	inherited: ReadonlySet<string>,
	descend: Descend,
): unknown {
	if (typeof schema !== "object" || schema.if === undefined) return value;
	const condition = subValidator(schema.if, root);
	if (!condition) return value;
	const matched = condition.Check(value);
	const branch = matched ? schema.then : schema.else;
	if (typeof branch !== "object") return value;
	const required = requiredProperties(schema, root, inherited, value);
	const converted = transform(value, branch, root, convertNode, undefined, required);
	const result = descend(converted, branch, required);
	// Repairing a branch must keep its condition selected.
	return result === value || condition.Check(result) === matched ? result : value;
}
function omitOptionalNulls(
	value: unknown,
	schema: SchemaNode,
	root: SchemaScope,
	required: ReadonlySet<string>,
): unknown {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return value;
	let object = value as Record<string, unknown>;
	for (const [key, property] of Object.entries(schema.properties ?? {})) {
		const scope = scopeFor(property, root);
		const resolved = typeof property === "object" ? resolve(property, scope).schema : property;
		if (
			Object.hasOwn(object, key) &&
			object[key] === null &&
			!required.has(key) &&
			(typeof resolved !== "object" || typeof resolved.$ref !== "string") &&
			subValidator(property, scope)?.Check(null) === false
		) {
			if (object === value) object = Object.assign(Object.create(Object.getPrototypeOf(object)), object);
			delete object[key];
		}
	}
	return object;
}
function location(pointer: string): string {
	return pointer
		? pointer
				.slice(1)
				.split("/")
				.map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"))
				.join(".")
		: "root";
}
function receivedType(value: unknown): string {
	if (value === null) return "null";
	if (Array.isArray(value)) return "array";
	if (value instanceof Uint8Array) return "bytes";
	if (typeof value === "number")
		return Number.isInteger(value) ? "integer" : Number.isFinite(value) ? "number" : String(value);
	return typeof value;
}
function diagnostic(error: TLocalizedValidationError, value: unknown, root: SchemaNode): string[] {
	if (error.keyword === "required")
		return error.params.requiredProperties.map((property) => {
			const pointer = `${error.instancePath}/${property.replaceAll("~", "~0").replaceAll("/", "~1")}`;
			return `  - ${location(pointer)}: missing`;
		});
	let message = error.message;
	if (error.keyword === "not" || error.keyword === "boolean") {
		const schema = errorSchema(root, error.schemaPath);
		if (typeof schema === "object" && schema !== null && "$ref" in schema && typeof schema.$ref === "string")
			message = `unresolved reference ${schema.$ref}`;
		else if (error.keyword === "not") message = "must not match the schema in not";
	}
	if (error.keyword === "type")
		message = `expected ${[error.params.type].flat().join(" or ")}, got ${receivedType(Value.Pointer.Get(value, error.instancePath))}`;
	else if (error.keyword === "boolean" && message === error.message)
		message = error.schemaPath.endsWith("/additionalProperties") ? "unknown field" : "no value is allowed here";
	else if (
		["minLength", "maxLength", "minItems", "maxItems", "minProperties", "maxProperties"].includes(error.keyword) &&
		"limit" in error.params
	) {
		const unit = error.keyword.endsWith("Length")
			? "characters"
			: error.keyword.endsWith("Items")
				? "items"
				: "properties";
		message = `expected at ${error.keyword.startsWith("min") ? "least" : "most"} ${error.params.limit} ${unit}`;
	} else if (
		["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"].includes(error.keyword) &&
		"comparison" in error.params &&
		"limit" in error.params
	)
		message = `expected ${error.params.comparison} ${error.params.limit}`;
	else if (error.keyword === "pattern") {
		const schema = errorSchema(root, error.schemaPath);
		const pattern =
			typeof schema === "object" && schema !== null && "pattern" in schema ? schema.pattern : error.params.pattern;
		message = `expected to match ${pattern}`;
	} else if (error.keyword === "format") message = `expected format ${error.params.format}`;
	else if (error.keyword === "dependentRequired" || error.keyword === "dependencies") {
		const input = Value.Pointer.Get(value, error.instancePath);
		return error.params.dependencies
			.filter((key) => typeof input !== "object" || input === null || !Object.hasOwn(input, key))
			.map(
				(key) =>
					`  - ${location(`${error.instancePath}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`)}: required when ${error.params.property} is present`,
			);
	} else if (error.keyword === "propertyNames")
		return error.params.propertyNames.map(
			(key) =>
				`  - ${location(`${error.instancePath}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`)}: invalid property name`,
		);
	else if (error.keyword === "unevaluatedProperties")
		return error.params.unevaluatedProperties.map(
			(key) =>
				`  - ${location(`${error.instancePath}/${String(key).replaceAll("~", "~0").replaceAll("/", "~1")}`)}: unknown field`,
		);
	else if (error.keyword === "unevaluatedItems")
		return error.params.unevaluatedItems.map(
			(index) => `  - ${location(`${error.instancePath}/${index}`)}: unexpected item`,
		);
	else if (error.keyword === "contains") {
		const min = error.params.minContains,
			max = error.params.maxContains;
		if (max === undefined) message = `expected at least ${min} matching ${min === 1 ? "item" : "items"}`;
		else if (min === 0) message = `expected at most ${max} matching ${max === 1 ? "item" : "items"}`;
		else message = `expected between ${min} and ${max} matching items`;
	} else if (error.keyword === "multipleOf") message = `expected a multiple of ${error.params.multipleOf}`;
	else if (error.keyword === "uniqueItems") message = "expected unique items";
	else if (error.keyword === "const") message = `expected ${JSON.stringify(error.params.allowedValue)}`;
	else if (error.keyword === "enum") {
		const allowed = error.params.allowedValues,
			json = JSON.stringify(allowed.slice(0, 20));
		message = `expected one of ${allowed.length <= 20 ? json : `${json.slice(0, -1)}, ... and ${allowed.length - 20} more]`}`;
	}
	return [`  - ${location(error.instancePath)}: ${message}`];
}

const errorKeywords = [
	"type",
	"enum",
	"const",
	"minLength",
	"maxLength",
	"pattern",
	"format",
	"minimum",
	"maximum",
	"exclusiveMinimum",
	"exclusiveMaximum",
	"multipleOf",
	"required",
	"properties",
	"patternProperties",
	"additionalProperties",
	"minProperties",
	"maxProperties",
	"items",
	"prefixItems",
	"additionalItems",
	"minItems",
	"maxItems",
	"uniqueItems",
	"contains",
	"allOf",
	"anyOf",
	"oneOf",
	"not",
	"if",
	"then",
	"else",
	"$ref",
	"unevaluatedProperties",
	"unevaluatedItems",
];
function errorSchema(root: SchemaNode, pointer: string): unknown {
	let node: unknown = root,
		scope: SchemaScope = { node: root, stack: NextStack(Stack({}, root), root) as SchemaStack };
	const keys =
		pointer === "#"
			? []
			: pointer
					.slice(2)
					.split("/")
					.map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
	for (const key of [...keys, undefined]) {
		if (typeof node === "object" && node !== null && !Array.isArray(node)) {
			const schema = node as SchemaNode;
			scope = scopeFor(schema, scope);
			if (typeof schema.$ref === "string") {
				const resolved = resolve(schema, scope);
				node = resolved.schema;
				scope = resolved.root;
			}
		}
		if (key === undefined) return node;
		node = typeof node === "object" && node !== null ? Reflect.get(node, key) : undefined;
	}
}
function errorPosition(error: TLocalizedValidationError, schema: SchemaNode): number[] {
	const segments =
		error.schemaPath === "#"
			? []
			: error.schemaPath
					.slice(2)
					.split("/")
					.map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
	let fields = false;
	return [...segments, error.keyword].map((key, index) => {
		const prefix = segments.slice(0, index).map((segment) => segment.replaceAll("~", "~0").replaceAll("/", "~1"));
		const node = errorSchema(schema, index ? `#/${prefix.join("/")}` : "#");
		const keys = typeof node === "object" && node !== null ? Object.keys(node) : [];
		const position = Array.isArray(node) ? Number(key) : fields ? keys.indexOf(key) : errorKeywords.indexOf(key);
		fields = ["properties", "patternProperties", "$defs", "definitions"].includes(key);
		return position < 0 ? errorKeywords.length : position;
	});
}
function comparePosition(a: number[], b: number[]): number {
	for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i] - b[i];
	return a.length - b.length;
}
function unionTag(
	branches: Schema[],
	input: unknown,
	root: SchemaScope,
): { key: string; values: unknown[]; index: number } | undefined {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return;
	const members = branches.map((branch) => (typeof branch === "object" ? resolve(branch, root).schema : branch));
	const first = members[0];
	if (typeof first !== "object") return;
	for (const key of Object.keys(first.properties ?? {})) {
		const values = members.map((member) => {
			const field = typeof member === "object" ? member.properties?.[key] : undefined;
			return typeof field === "object" && Object.hasOwn(field, "const") ? field.const : undefined;
		});
		if (
			values.some((value) => value === undefined || (value !== null && typeof value === "object")) ||
			new Set(values).size !== values.length
		)
			continue;
		return { key, values, index: values.indexOf(Reflect.get(input, key)) };
	}
}
type FailureMemo = { state: "active" } | { state: "complete"; errors: TLocalizedValidationError[] };
interface FailureContext {
	values: Map<ValidatorOwner, Map<Schema, Map<unknown, FailureMemo>>>;
	cycles: number;
}
function failures(
	value: unknown,
	schema: Schema,
	root: SchemaScope,
	context: FailureContext = { values: new Map(), cycles: 0 },
): TLocalizedValidationError[] {
	root = scopeFor(schema, root);
	const owner = validationOwner(root);
	let schemas = context.values.get(owner);
	if (!schemas) context.values.set(owner, (schemas = new Map()));
	let values = schemas.get(schema);
	if (!values) schemas.set(schema, (values = new Map()));
	const old = values.get(value);
	if (old?.state === "complete") return old.errors;
	if (old?.state === "active") {
		context.cycles++;
		return [];
	}
	if (typeof schema === "boolean") return Value.Errors(schema, value);
	values.set(value, { state: "active" });
	const cycles = context.cycles;
	try {
		const shallow: Record<string, unknown> = { ...schema };
		for (const key of ["anyOf", "oneOf", "allOf", "if", "then", "else"]) delete shallow[key];
		for (const key of ["properties", "patternProperties"]) {
			const fields = shallow[key];
			if (Type.IsSchema(fields)) shallow[key] = Object.fromEntries(Object.keys(fields).map((key) => [key, true]));
		}
		for (const key of ["items", "prefixItems", "additionalItems", "additionalProperties"]) {
			if (Array.isArray(shallow[key])) shallow[key] = shallow[key].map(() => true);
			else if (
				Type.IsSchema(shallow[key]) ||
				((key === "items" || key === "additionalItems") && typeof shallow[key] === "boolean")
			)
				shallow[key] = true;
		}
		const resolved = typeof schema.$ref === "string" ? resolve(schema, root) : { schema, root };
		const target = resolved.schema;
		if (target !== schema) delete shallow.$ref;
		const errors = schemaErrors(value, shallow, root);
		const append = (child: Schema, input: unknown, schemaPath: string, instancePath = "", scope = root) => {
			errors.push(
				...failures(input, child, scope, context).map((error) => ({
					...error,
					schemaPath: schemaPath + error.schemaPath.slice(1),
					instancePath: instancePath + error.instancePath,
				})),
			);
		};
		if (target !== schema) append(target, value, "#", "", resolved.root);
		if (typeof value === "object" && value !== null && !Array.isArray(value)) {
			const fields = schema.properties ?? {};
			for (const key of Object.keys(value)) {
				const path = key.replaceAll("~", "~0").replaceAll("/", "~1"),
					input: unknown = Reflect.get(value, key);
				if (input === undefined && !schema.required?.includes(key)) continue;
				let matched = Object.hasOwn(fields, key);
				if (matched) append(fields[key], input, `#/properties/${path}`, `/${path}`);
				for (const [pattern, child] of Object.entries(schema.patternProperties ?? {}))
					if (patternExpression(pattern).test(key)) {
						matched = true;
						append(
							child,
							input,
							`#/patternProperties/${pattern.replaceAll("~", "~0").replaceAll("/", "~1")}`,
							`/${path}`,
						);
					}
				if (!matched && typeof schema.additionalProperties === "object")
					append(schema.additionalProperties, input, "#/additionalProperties", `/${path}`);
			}
		}
		if (Array.isArray(value)) {
			const legacyTuple = Array.isArray(schema.items) ? schema.items : undefined;
			const tuple = legacyTuple ?? schema.prefixItems;
			for (const [index, input] of value.entries()) {
				const child = arrayItem(schema, index);
				if (child === undefined) continue;
				const path =
					tuple && index < tuple.length
						? `#/${legacyTuple ? "items" : "prefixItems"}/${index}`
						: legacyTuple
							? "#/additionalItems"
							: "#/items";
				append(child, input, path, `/${index}`);
			}
		}
		for (const [index, child] of (schema.allOf ?? []).entries()) append(child, value, `#/allOf/${index}`);
		for (const keyword of ["anyOf", "oneOf"] as const) {
			const branches = schema[keyword];
			if (!branches) continue;
			const passing = branches.filter((branch) => subValidator(branch, root)?.Check(value)).length;
			if (passing > 0) {
				if (keyword === "oneOf" && passing > 1)
					errors.push(
						...Value.Errors({ oneOf: [true, true] }, value).map((error) => ({
							...error,
							message: "matches more than one alternative",
						})),
					);
				continue;
			}
			const tag = unionTag(branches, value, root);
			if (tag?.index === -1) {
				errors.push(
					...Value.Errors({ enum: tag.values }, Reflect.get(value as object, tag.key)).map((error) => ({
						...error,
						instancePath: `/${tag.key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
					})),
				);
				continue;
			}
			let selected = tag?.index ?? 0,
				score = -1,
				depth = -1;
			if (!tag)
				for (const [index, branch] of branches.entries()) {
					const child = typeof branch === "object" ? resolve(branch, root).schema : branch;
					const fields = typeof child === "object" ? child.properties : undefined;
					const declared =
						fields && typeof value === "object" && value !== null
							? Object.keys(value).filter((key) => Object.hasOwn(fields, key)).length
							: 0;
					const first = failures(value, branch, root, context)[0];
					const size = first
						? 1 +
							first.instancePath.length +
							(first.keyword === "required" ? first.params.requiredProperties[0].length + 1 : 0)
						: 0;
					if (declared > score || (declared === score && size > depth)) {
						selected = index;
						score = declared;
						depth = size;
					}
				}
			append(branches[selected], value, `#/${keyword}/${selected}`);
		}
		if (typeof schema.if === "boolean" || Type.IsSchema(schema.if)) {
			const keyword = subValidator(schema.if, root)?.Check(value) ? "then" : "else";
			const branch = schema[keyword];
			if (typeof branch === "boolean" || Type.IsSchema(branch)) append(branch, value, `#/${keyword}`);
		}
		// Cache only the selected branch's errors, so rejected recursive unions do not expand every alternative.
		const propertyNameDetails = new Set(
			errors.filter((error) => error.keyword === "propertyNames").map((error) => `${error.schemaPath}/propertyNames`),
		);
		let result = errors.filter(
			(error, index) =>
				error.keyword !== "additionalProperties" &&
				!propertyNameDetails.has(error.schemaPath) &&
				(!["dependentRequired", "dependencies"].includes(error.keyword) ||
					errors.findIndex(
						(other) =>
							other.keyword === error.keyword &&
							other.schemaPath === error.schemaPath &&
							other.instancePath === error.instancePath,
					) === index),
		);
		const localUnevaluated = (error: TLocalizedValidationError) =>
			error.instancePath === "" && (error.keyword === "unevaluatedItems" || error.keyword === "unevaluatedProperties");
		if (result.some(localUnevaluated)) {
			const earlier = result.filter((error) => !localUnevaluated(error));
			result = earlier.length ? earlier : schemaErrors(value, schema, root).filter(localUnevaluated);
		}
		if (context.cycles === cycles) values.set(value, { state: "complete", errors: result });
		return result;
	} finally {
		if (values.get(value)?.state === "active") values.delete(value);
	}
}
export function validateToolCall(tools: Tool[], call: ToolCall): any {
	const tool = tools.find((tool) => tool.name === call.name);
	if (!tool) throw new Error(`Tool "${call.name}" not found`);
	return validateToolArguments(tool, call);
}
export function validateToolArguments(tool: Tool, call: ToolCall): any {
	if (call.argumentsError) throw new Error(`Invalid arguments for tool "${call.name}": ${call.argumentsError}`);
	const input = cloneNullProto(call.arguments),
		schema = tool.parameters as SchemaNode;
	refreshValidators(schema);
	const scope: SchemaScope = { node: schema, stack: NextStack(Stack({}, schema), schema) as SchemaStack };
	const compiled = validator(tool.parameters, scope);
	if (compiled.Check(input)) return ownProperties(input, Object.prototype);
	const converted = transform(input, schema, scope, convertNode);
	const args = transform(converted, schema, scope, coerceTypes);
	if (compiled.Check(args)) return ownProperties(args, Object.prototype);
	const problems =
		failures(args, schema, scope)
			.toSorted((a, b) => comparePosition(errorPosition(a, schema), errorPosition(b, schema)))
			.flatMap((error) => diagnostic(error, args, schema))
			.join("\n") || "Unknown validation error";
	throw new Error(
		`Validation failed for tool "${call.name}":\n${problems}\n\nReceived arguments:\n${JSON.stringify(call.arguments, null, 2)}`,
	);
}

const cloneFailed = Symbol("cloneFailed");
function clonePlainNullProto(value: unknown, depth: number, budget: { nodes: number }): unknown {
	if (value === null || typeof value !== "object") {
		if (typeof value === "function" || typeof value === "symbol") throw cloneFailed;
		return value;
	}
	if (depth > 32 || ++budget.nodes > 4096) throw cloneFailed;
	if (Array.isArray(value)) {
		const length = value.length;
		if (length > 4096) throw cloneFailed;
		const copy = new Array(length);
		for (let index = 0; index < length; index++) {
			if (!(index in value)) throw cloneFailed;
			copy[index] = clonePlainNullProto(value[index], depth + 1, budget);
		}
		return copy;
	}
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) throw cloneFailed;
	const copy: Record<string, unknown> = Object.create(null);
	const source = value as Record<string, unknown>;
	const keys = Object.keys(source);
	for (let index = 0; index < keys.length; index++) {
		const key = keys[index]!;
		copy[key] = clonePlainNullProto(source[key], depth + 1, budget);
	}
	return copy;
}
function cloneNullProto(value: unknown): unknown {
	try {
		return clonePlainNullProto(value, 0, { nodes: 0 });
	} catch (error) {
		if (error !== cloneFailed) throw error;
		return ownProperties(structuredClone(value), null);
	}
}

function ownProperties(value: unknown, prototype: object | null, seen = new WeakSet<object>()): unknown {
	if (typeof value !== "object" || value === null || seen.has(value)) return value;
	seen.add(value);
	if (Array.isArray(value)) for (const item of value) ownProperties(item, prototype, seen);
	else if (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null) {
		// Validation must not mistake inherited methods for JSON arguments.
		Object.setPrototypeOf(value, prototype);
		for (const item of Object.values(value)) ownProperties(item, prototype, seen);
	}
	return value;
}
