import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const allowed = new Map([
	["@evu/telemetry", []],
	["@evu/core", ["@evu/telemetry"]],
	["@evu/env", ["@evu/core"]],
	["@evu/engine", ["@evu/core", "@evu/env", "@evu/telemetry"]],
	["@evu/ai", ["@evu/telemetry"]],
	["@evu/images", ["@evu/ai"]],
	["@evu/codemode", []],
	["@evu/agent", ["@evu/core", "@evu/ai", "@evu/engine", "@evu/env", "@evu/images", "@evu/telemetry", "@evu/codemode"]],
	["@evu/tools", ["@evu/agent", "@evu/core", "@evu/env", "@evu/images"]],
]);
const packages = new Map(
	manifest.workspaces.map((directory) => {
		const value = JSON.parse(readFileSync(path.join(root, directory, "package.json"), "utf8"));
		return [value.name, { directory, value }];
	}),
);
const failures = [];
for (const name of allowed.keys()) if (!packages.has(name)) failures.push(`Missing workspace: ${name}`);
for (const entry of readdirSync(path.join(root, "packages"), { withFileTypes: true }))
	if (entry.isDirectory() && !manifest.workspaces.includes(`packages/${entry.name}`))
		failures.push(`Undeclared package directory: ${entry.name}`);

function stripComments(source, stripStrings = false) {
	return source.replace(
		/\/\*[\s\S]*?\*\/|\/\/[^\n]*|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g,
		(match) => (stripStrings || match.startsWith("/") ? match.replace(/[^\n]/g, " ") : match),
	);
}

const agentOptionalDeps = new Set(["@evu/images", "@evu/codemode"]);
const agentForbiddenStaticSubpaths = new Set([
	"@evu/env/node",
	"@evu/env/server",
	"@evu/engine/sqlite/node",
	"@evu/engine/jsonl/node",
	"@evu/engine/postgres",
]);

for (const [name, { directory, value }] of packages) {
	const dependencies = allowed.get(name);
	if (!dependencies) {
		failures.push(`Unknown workspace: ${name}`);
		continue;
	}
	for (const field of ["dependencies", "peerDependencies", "optionalDependencies"])
		for (const [dependency, version] of Object.entries(value[field] ?? {})) {
			if (!dependency.startsWith("@evu/")) continue;
			if (!dependencies.includes(dependency)) failures.push(`${name}: forbidden ${field} entry ${dependency}`);
			else if (version !== packages.get(dependency)?.value.version)
				failures.push(`${name}: workspace dependency version differs for ${dependency}`);
		}
	function sourceFiles(folder) {
		for (const entry of readdirSync(folder, { withFileTypes: true })) {
			const file = path.join(folder, entry.name);
			if (entry.isDirectory()) sourceFiles(file);
			else if (/\.[cm]?[jt]sx?$/.test(entry.name)) {
				const source = stripComments(readFileSync(file, "utf8"));
				const relativeFile = path.relative(root, file).replaceAll("\\", "/");
				const imports = source.matchAll(/(?:from\s*|import\s*\(?\s*|require\(\s*)["'](@evu\/[^"']+)["']/g);
				for (const [, specifier] of imports) {
					const dependency = specifier.split("/").slice(0, 2).join("/");
					if (dependency !== name && !dependencies.includes(dependency))
						failures.push(`${relativeFile}: forbidden source dependency ${dependency}`);
					else if (
						dependency !== name &&
						![value.dependencies, value.peerDependencies, value.optionalDependencies].some(
							(field) => field?.[dependency],
						)
					)
						failures.push(`${relativeFile}: undeclared source dependency ${dependency}`);
				}
				if (
					name === "@evu/engine" &&
					!relativeFile.endsWith("/stores/sqlite/node.ts") &&
					!relativeFile.endsWith("/stores/jsonl/node.ts") &&
					!relativeFile.includes("/conformance/")
				) {
					const staticNodeImports = source.matchAll(
						/^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](node:[^"']+)["']/gm,
					);
					for (const [, specifier] of staticNodeImports) {
						failures.push(`${relativeFile}: static Node built-in import ${specifier} breaks portable @evu/engine`);
					}
				}
				if (name === "@evu/agent") {
					const code = stripComments(source, true);
					if (/\bPromise\s*\.\s*(?:race|any)\b/.test(code)) {
						failures.push(`${relativeFile}: forbidden non-deterministic Promise.race/Promise.any in @evu/agent source`);
					}
					const staticNodeImports = source.matchAll(
						/^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](node:[^"']+)["']/gm,
					);
					for (const [, specifier] of staticNodeImports) {
						failures.push(
							`${relativeFile}: static Node built-in import ${specifier} breaks browser portability (use Web APIs or dynamic import)`,
						);
					}
					if (
						relativeFile !== "packages/agent/src/integrations/codemode.ts" &&
						!relativeFile.startsWith("packages/agent/src/integrations/codemode/")
					) {
						const staticEvuImports = source.matchAll(
							/^\s*(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](@evu\/[^"']+)["']/gm,
						);
						for (const [, specifier] of staticEvuImports) {
							const dependency = specifier.split("/").slice(0, 2).join("/");
							if (agentOptionalDeps.has(dependency) || agentForbiddenStaticSubpaths.has(specifier)) {
								failures.push(
									`${relativeFile}: static import of optional/node-only dependency ${specifier} (use dynamic import and structural types)`,
								);
							}
						}
					}
				}
			}
		}
	}
	sourceFiles(path.join(root, directory, "src"));
}
if (failures.length) throw new Error(failures.join("\n"));
console.log("Package dependency boundaries passed.");
