import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { describe, expect, it } from "vitest";
import { createEnvConformance } from "../src/conformance/index.ts";
import { getOrThrow } from "../src/index.ts";
import { createLocalEnv } from "../src/local/node.ts";
import { createMemoryTransportPair, createRemoteEnv, createWebSocketTransport } from "../src/remote/client.ts";
import { createProcessTransport, listenEnvWebSocket, serveEnv } from "../src/remote/server-entry.ts";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

it.each(["local", "remote"])("%s delivers each line once when reads overlap", async (mode) => {
	const cwd = await makeTempDir("evu-env-line-overlap-");
	await writeFile(join(cwd, "lines"), "first\nsecond\nlast");
	const local = createLocalEnv({ cwd });
	const pair = createMemoryTransportPair();
	const served = serveEnv(local, pair.server);
	const remote = createRemoteEnv(pair.client, { cwd });
	const context = BACKGROUND_CONTEXT;
	try {
		const env = mode === "local" ? local : remote;
		const reader = getOrThrow(await env.openTextLineReader("lines", context));
		try {
			const reads = await Promise.all([reader.readLine(context), reader.readLine(context), reader.readLine(context)]);
			expect(reads.map(getOrThrow)).toEqual([
				{ text: "first", terminated: true },
				{ text: "second", terminated: true },
				{ text: "last", terminated: false },
			]);
			expect(getOrThrow(await reader.readLine(context))).toBeUndefined();
		} finally {
			await reader.close(context);
		}
	} finally {
		await remote.close();
		await served.close();
	}
});

describe("@evu/env conformance over local NodeExecutionEnv", () => {
	for (const testCase of createEnvConformance(
		async () => {
			const dir = await makeTempDir("evu-env-local-");
			const env = createLocalEnv({ cwd: dir });
			return {
				env,
				cleanup: () => env.cleanup(BACKGROUND_CONTEXT),
			};
		},
		{ windowSupported: true },
	)) {
		it(testCase.name, () => testCase.run());
	}

	it("runs the watch conformance case at the default polling interval", async () => {
		const dir = await makeTempDir("evu-env-watch-polling-");
		const env = createLocalEnv({ cwd: dir, watch: { mode: "polling" } });
		const watchCase = createEnvConformance(async () => ({ env, cleanup: () => env.cleanup(BACKGROUND_CONTEXT) })).find(
			(testCase) => testCase.name.startsWith("watches "),
		);
		expect(watchCase).toBeDefined();
		await watchCase!.run();
	});

	it("skips listFiles conformance gracefully when an ExecutionEnv omits listFiles and supports symlinks: false", async () => {
		const dir = await makeTempDir("evu-env-no-list-");
		const env = createLocalEnv({ cwd: dir });
		const noListEnv = Object.assign(Object.create(Object.getPrototypeOf(env)), env, { listFiles: undefined });
		const cases = createEnvConformance(async () => ({ env: noListEnv, cleanup: async () => {} }), { symlinks: false });
		const listCase = cases.find((c) => c.name.includes("lists files"));
		expect(listCase).toBeDefined();
		await listCase!.run();
		const binCase = cases.find((c) => c.name.includes("binary reader"));
		expect(binCase).toBeDefined();
		await binCase!.run();
		await env.cleanup(BACKGROUND_CONTEXT);
	});
});

describe("@evu/env conformance over pure-TS remote RPC (in-memory transport)", () => {
	for (const testCase of createEnvConformance(
		async () => {
			const dir = await makeTempDir("evu-env-mem-");
			const local = createLocalEnv({ cwd: dir });
			const pair = createMemoryTransportPair();
			const served = serveEnv(local, pair.server);
			const remote = createRemoteEnv(pair.client, { id: "remote:mem", cwd: dir });
			return {
				env: remote,
				cleanup: async () => {
					await remote.close();
					await served.close();
				},
			};
		},
		{ windowSupported: true },
	)) {
		it(testCase.name, () => testCase.run());
	}
});

describe("@evu/env conformance over real WebSocket transport (bearer auth)", () => {
	for (const testCase of createEnvConformance(async () => {
		const dir = await makeTempDir("evu-env-ws-");
		const server = await listenEnvWebSocket(() => createLocalEnv({ cwd: dir }), {
			authToken: "secret-token-123",
		});
		const transport = await createWebSocketTransport(server.url, { token: "secret-token-123" });
		const remote = createRemoteEnv(transport, { id: "remote:ws", cwd: dir });
		return {
			env: remote,
			cleanup: async () => {
				await remote.close();
				await server.close();
			},
		};
	})) {
		it(testCase.name, () => testCase.run());
	}
});

describe("@evu/env conformance over real child-process stdio (evu-env --stdio)", () => {
	const binPath = fileURLToPath(new URL("../bin/evu-env.mjs", import.meta.url));
	for (const testCase of createEnvConformance(async () => {
		const dir = await makeTempDir("evu-env-stdio-");
		const transport = createProcessTransport(process.execPath, [binPath, "--stdio", "--cwd", dir]);
		const remote = createRemoteEnv(transport, { id: "remote:stdio", cwd: dir });
		return {
			env: remote,
			cleanup: async () => {
				await remote.close();
			},
		};
	})) {
		it(testCase.name, () => testCase.run());
	}
});
