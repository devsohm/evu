import { expect, test, vi } from "vitest";
import { RemoteCodemodeSandbox } from "../src/index.ts";

vi.mock("cloudflare:workers", () => ({ DurableObject: class {} }));
vi.mock("quickjs-wasi/quickjs.wasm", async () => {
	const { readFile } = await import("node:fs/promises");
	const { createRequire } = await import("node:module");
	const bytes = await readFile(createRequire(import.meta.url).resolve("quickjs-wasi/quickjs.wasm"));
	return { default: await WebAssembly.compile(new Uint8Array(bytes)) };
});

test("the inline Cloudflare adapter executes with the imported WASM module", async () => {
	const { createInlineCodemodeSandbox } = await import("../src/cloudflare.ts");
	for (const sandbox of [createInlineCodemodeSandbox(), createInlineCodemodeSandbox({})]) {
		try {
			expect(await sandbox.execute("return 42;")).toMatchObject({ ok: true, value: 42 });
		} finally {
			await sandbox.close();
		}
	}
});

test("the Durable Object adapter executes a remote exchange through the real VM", async () => {
	const { CodemodeSandboxDurableObject } = await import("../src/cloudflare.ts");
	const object = new CodemodeSandboxDurableObject({}, {});
	const sandbox = new RemoteCodemodeSandbox({ remote: () => object });
	try {
		expect(await sandbox.execute("return 42;")).toMatchObject({ ok: true, value: 42 });
	} finally {
		await sandbox.close();
	}
});
