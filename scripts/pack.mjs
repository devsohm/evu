import { createHash } from "node:crypto";
import {
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
const platform = process.platform === "win32" ? "windows" : process.platform;
const label = `${platform}-${process.arch}`;
const destination = path.resolve(
	process.argv[2] ?? path.join(root, "release", `evu-toolkit-${manifest.version}-${label}`),
);
const npm = process.env.npm_execpath;
if (!npm) throw new Error("Run this script with npm run pack.");
if (existsSync(destination) && readdirSync(destination).length)
	throw new Error(`Output directory is not empty: ${destination}`);
if (!existsSync(path.join(root, "LICENSE"))) throw new Error("The release license is missing.");
if (!existsSync(path.join(root, "docs/install.md"))) throw new Error("The release install guide is missing.");
mkdirSync(path.join(destination, "packages"), { recursive: true });
const dependencies = {};
const checksums = [];
for (const workspace of manifest.workspaces) {
	const directory = path.join(root, workspace);
	const pkg = JSON.parse(readFileSync(path.join(directory, "package.json"), "utf8"));
	if (pkg.version !== manifest.version) throw new Error(`Version mismatch: ${pkg.name}`);
	for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
		if (name.startsWith("@evu/") && version !== manifest.version)
			throw new Error(`Dependency version mismatch: ${name}`);
	}
	const staging = mkdtempSync(path.join(tmpdir(), "evu-pack-"));
	let result;
	try {
		cpSync(directory, staging, { recursive: true, filter: (file) => path.basename(file) !== "node_modules" });
		for (const target of Object.values(pkg.exports ?? {})) {
			if (target && typeof target === "object") delete target.source;
		}
		writeFileSync(path.join(staging, "package.json"), JSON.stringify(pkg, null, "\t") + "\n");
		result = spawnSync(
			process.execPath,
			[npm, "pack", staging, "--json", "--pack-destination", path.join(destination, "packages")],
			{
				cwd: root,
				encoding: "utf8",
			},
		);
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	if (result.status !== 0) throw new Error(result.stderr || `Packing ${pkg.name} failed.`);
	const [packed] = JSON.parse(result.stdout);
	if (!packed.files.some((file) => file.path.startsWith("dist/")))
		throw new Error(`Compiled files are missing: ${pkg.name}`);
	if (packed.files.some((file) => /^(?:src|test|tests|__tests__|node_modules)\/|\.tsbuildinfo$/.test(file.path)))
		throw new Error(`Unexpected source or build files: ${pkg.name}`);
	if (!packed.files.some((file) => file.path === "LICENSE")) throw new Error(`Package license is missing: ${pkg.name}`);
	dependencies[pkg.name] = `file:./packages/${packed.filename}`;
	const filename = `packages/${packed.filename}`;
	checksums.push(
		`${createHash("sha256")
			.update(readFileSync(path.join(destination, filename)))
			.digest("hex")}  ${filename}`,
	);
}
writeFileSync(
	path.join(destination, "package.json"),
	JSON.stringify(
		{
			name: "evu-toolkit",
			version: manifest.version,
			private: true,
			license: manifest.license,
			type: "module",
			engines: manifest.engines,
			dependencies,
		},
		null,
		2,
	) + "\n",
);
copyFileSync(path.join(root, "LICENSE"), path.join(destination, "LICENSE"));
copyFileSync(path.join(root, "docs/install.md"), path.join(destination, "README.md"));
copyFileSync(path.join(root, "docs/releases.md"), path.join(destination, "RELEASES.md"));
writeFileSync(
	path.join(destination, "release.json"),
	JSON.stringify(
		{
			version: manifest.version,
			packages: manifest.workspaces,
		},
		null,
		2,
	) + "\n",
);
writeFileSync(path.join(destination, "SHA256SUMS"), checksums.sort().join("\n") + "\n");
console.log(destination);
