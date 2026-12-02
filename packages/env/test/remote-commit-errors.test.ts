import { spawnSync } from "node:child_process";
import { chmod, mkdir, readFile, readdir, stat, writeFile, type FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@evu/core/context";
import { getOrThrow } from "@evu/env";
import { createLocalEnv } from "@evu/env/node";
import { createMemoryTransportPair, createRemoteEnv } from "@evu/env/remote";
import { serveEnv } from "@evu/env/server";
import { afterEach, expect, test, vi } from "vitest";
import { useTempDir } from "./helpers.ts";

const boundary = vi.hoisted(
	(): {
		afterMissingRealpath?: (path: string) => Promise<void>;
		beforeStat?: (path: string) => Promise<void>;
		failSync: boolean;
		failedSync?: { handle: FileHandle; error: unknown };
	} => ({ failSync: false }),
);

vi.mock("node:fs/promises", async (original) => {
	const fs = await original<typeof import("node:fs/promises")>();
	return {
		...fs,
		async realpath(...args: Parameters<typeof fs.realpath>) {
			try {
				return await fs.realpath(...args);
			} catch (error) {
				await boundary.afterMissingRealpath?.(String(args[0]));
				throw error;
			}
		},
		async stat(...args: Parameters<typeof fs.stat>) {
			await boundary.beforeStat?.(String(args[0]));
			return fs.stat(...args);
		},
		async open(...args: Parameters<typeof fs.open>) {
			const handle = await fs.open(...args);
			if (boundary.failSync && args[1] === "r+" && basename(String(args[0])) === "contents") {
				const sync = handle.sync.bind(handle);
				vi.spyOn(handle, "sync").mockImplementationOnce(async () => {
					await handle.close();
					try {
						await sync();
					} catch (error) {
						boundary.failedSync = { handle, error };
						throw error;
					}
				});
			}
			return handle;
		},
	};
});

afterEach(() => {
	boundary.afterMissingRealpath = undefined;
	boundary.beforeStat = undefined;
	boundary.failSync = false;
	boundary.failedSync = undefined;
	vi.restoreAllMocks();
});
const makeTempDir = useTempDir();
const payload = new TextEncoder().encode("new contents");

async function fixture() {
	const cwd = await makeTempDir("evu-remote-commit-error-");
	await writeFile(join(cwd, "staged"), payload);
	const pair = createMemoryTransportPair();
	const served = serveEnv(createLocalEnv({ cwd }), pair.server);
	const remote = createRemoteEnv(pair.client, { cwd, chunkBytes: 4 });
	return {
		cwd,
		remote,
		async close() {
			await remote.close();
			await served.close();
		},
	};
}

test.each(process.platform === "win32" ? ["directory"] : ["directory", "fifo"])(
	"public chunked writes reject a %s destination and remove their staging file",
	async (kind) => {
		const app = await fixture();
		try {
			const target = join(app.cwd, "target");
			if (kind === "directory") await mkdir(target);
			else expect(spawnSync("mkfifo", [target], { timeout: 5000 }).status).toBe(0);
			expect(await app.remote.writeFile("target", payload, context)).toMatchObject({
				ok: false,
				error: { code: kind === "directory" ? "is_directory" : "invalid" },
			});
			expect(await readdir(app.cwd)).toEqual(["staged", "target"]);
		} finally {
			await app.close();
		}
	},
);

test.skipIf(process.platform === "win32" || process.getuid?.() === 0).each(["realpath", "lstat", "stat", "access"])(
	"public staged commit preserves a native %s permission failure",
	async (phase) => {
		const app = await fixture();
		const locked = join(app.cwd, "locked");
		const target = join(locked, "target");
		await mkdir(locked);
		if (phase !== "lstat") await writeFile(target, "retained");
		if (phase === "realpath") await chmod(locked, 0o000);
		if (phase === "access") await chmod(target, 0o444);
		if (phase === "lstat")
			boundary.afterMissingRealpath = async (path) => {
				if (path === target) await chmod(locked, 0o000);
			};
		if (phase === "stat")
			boundary.beforeStat = async (path) => {
				if (path === target) await chmod(locked, 0o000);
			};
		try {
			expect(await app.remote.commitStagedFile!("staged", "locked/target", context)).toMatchObject({
				ok: false,
				error: { code: "permission_denied" },
			});
			expect(new Uint8Array(await readFile(join(app.cwd, "staged")))).toEqual(payload);
		} finally {
			await chmod(locked, 0o700);
			await app.close();
		}
		if (phase !== "lstat") expect(await readFile(target, "utf8")).toBe("retained");
	},
);

test("a public staged commit retains the file and cleans its temporary copy after a native sync failure", async () => {
	const app = await fixture();
	await writeFile(join(app.cwd, "target"), "retained");
	boundary.failSync = true;
	try {
		expect(await app.remote.commitStagedFile!("staged", "target", context)).toMatchObject({
			ok: false,
			error: { code: "unknown" },
		});
		expect(await readFile(join(app.cwd, "target"), "utf8")).toBe("retained");
		expect(boundary.failedSync?.error).toMatchObject({ code: "EBADF" });
		expect(boundary.failedSync?.handle.fd).toBe(-1);
		expect(await readdir(app.cwd)).toEqual(["staged", "target"]);
		boundary.failSync = false;
		getOrThrow(await app.remote.commitStagedFile!("staged", "target", context));
		expect(new Uint8Array(await readFile(join(app.cwd, "target")))).toEqual(payload);
		expect(await readdir(app.cwd)).toEqual(["target"]);
	} finally {
		await app.close();
	}
});

test.skipIf(process.platform === "win32")(
	"a destination created after initial resolution retains its mode at staged commit",
	async () => {
		const app = await fixture();
		const target = join(app.cwd, "target");
		boundary.afterMissingRealpath = async (path) => {
			if (path !== target) return;
			await writeFile(target, "concurrent create", { mode: 0o600 });
		};
		try {
			getOrThrow(await app.remote.commitStagedFile!("staged", "target", context));
			expect(new Uint8Array(await readFile(target))).toEqual(payload);
			expect((await stat(target)).mode & 0o777).toBe(0o600);
			expect(await readdir(app.cwd)).toEqual(["target"]);
		} finally {
			await app.close();
		}
	},
);
