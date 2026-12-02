import { cpSync, rmSync } from "node:fs";

const source = new URL("../src/providers/data/", import.meta.url);
const output = new URL("../dist/providers/data/", import.meta.url);
// TypeScript reformats JSON, but the catalog manifest hashes the original bytes.
rmSync(output, { recursive: true, force: true });
cpSync(source, output, { recursive: true });
