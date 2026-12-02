import { readFile, readlink, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { NodeExecutionEnv } from "@evu/env/node";
import { describe, expect, it } from "vitest";
import { createEditTool, createReadTool, createWriteTool } from "../src/index.ts";
import { dummyCall, makeToolApi, useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/tools native symlink mutation ordering", () => {
	it.each([
		{ existing: false, next: "write" },
		{ existing: true, next: "write" },
		{ existing: false, next: "edit" },
		{ existing: true, next: "edit" },
	])("queues $next behind a link write when the referent exists=$existing", async ({ existing, next }) => {
		const directory = await makeTempDir("evu-tools-native-alias-");
		const target = path.join(directory, "target.txt");
		const alias = path.join(directory, "link.txt");
		if (existing) await writeFile(target, "original");
		await symlink("target.txt", alias);

		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const order: string[] = [];
		class PausedWriteEnv extends NodeExecutionEnv {
			override async writeFile(...args: Parameters<NodeExecutionEnv["writeFile"]>) {
				const name = args[0] === alias ? "link" : "target";
				order.push(`${name}:write:start`);
				if (name === "link") {
					entered.resolve();
					await release.promise;
				}
				const result = await super.writeFile(...args);
				order.push(`${name}:write:end`);
				return result;
			}
			override readBinaryFile(...args: Parameters<NodeExecutionEnv["readBinaryFile"]>) {
				order.push("target:read");
				return super.readBinaryFile(...args);
			}
		}

		const env = new PausedWriteEnv({ cwd: directory });
		const { api } = makeToolApi(env);
		const signal = new AbortController().signal;
		const first = createWriteTool().execute({ path: "link.txt", content: "first writer" }, api, dummyCall, signal);
		await entered.promise;
		const second =
			next === "write"
				? createWriteTool().execute({ path: "target.txt", content: "second writer" }, api, dummyCall, signal)
				: createEditTool().execute(
						{ path: "target.txt", edits: [{ oldText: "first writer", newText: "second writer" }] },
						api,
						dummyCall,
						signal,
					);
		const secondOutcome = second.then(
			() => ({ ok: true }),
			(error: unknown) => ({ ok: false, error }),
		);
		let beforeRelease: string[];
		try {
			await new Promise((resolve) => setTimeout(resolve, 100));
			beforeRelease = [...order];
		} finally {
			release.resolve();
		}
		await first;
		expect(await secondOutcome).toEqual({ ok: true });
		expect(beforeRelease).toEqual(["link:write:start"]);
		expect(order).toEqual([
			"link:write:start",
			"link:write:end",
			...(next === "edit" ? ["target:read"] : []),
			"target:write:start",
			"target:write:end",
		]);
		expect(await readFile(target, "utf8")).toBe("second writer");
		expect(await readlink(alias)).toBe("target.txt");
		const read = await createReadTool().execute({ path: "link.txt" }, api, dummyCall, signal);
		expect(read.structured).toBe("second writer");
	});
});
