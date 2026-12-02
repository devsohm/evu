import { chmod, lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@evu/core/context";
import { err, FileError, getOrThrow, type ExecutionEnv } from "@evu/env";
import { createLocalEnv, NodeExecutionEnv } from "@evu/env/node";
import { createMemoryTransportPair, createRemoteEnv, type EnvTransport } from "@evu/env/remote";
import { serveEnv } from "@evu/env/server";
import { expect, test } from "vitest";
import { useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();
const payload = new TextEncoder().encode("updated contents");

function connect(
	cwd: string,
	wrap: (transport: EnvTransport) => EnvTransport = (transport) => transport,
	env: ExecutionEnv = createLocalEnv({ cwd }),
) {
	const pair = createMemoryTransportPair();
	const served = serveEnv(env, pair.server);
	const remote = createRemoteEnv(wrap(pair.client), { cwd, chunkBytes: 4 });
	return {
		remote,
		async close() {
			await remote.close();
			await served.close();
		},
	};
}

test.skipIf(process.platform === "win32").each([0o755, 0o600])(
	"remote chunked writes preserve an existing file's mode %i like direct writes",
	async (mode) => {
		const cwd = await makeTempDir("evu-remote-write-mode-");
		for (const name of ["direct", "chunked"]) {
			await writeFile(join(cwd, name), "old contents");
			await chmod(join(cwd, name), mode);
		}
		const app = connect(cwd);
		try {
			getOrThrow(await app.remote.writeFile("direct", "updated contents", context));
			getOrThrow(await app.remote.writeFile("chunked", payload, context));
			expect((await stat(join(cwd, "direct"))).mode & 0o777).toBe(mode);
			expect((await stat(join(cwd, "chunked"))).mode & 0o777).toBe(mode);
			expect(new Uint8Array(await readFile(join(cwd, "chunked")))).toEqual(payload);
			expect((await readdir(cwd)).filter((name) => name.includes(".evu-upload-"))).toEqual([]);
		} finally {
			await app.close();
		}
	},
);

test("remote new chunked files use the same default permissions as new direct files", async () => {
	const cwd = await makeTempDir("evu-remote-write-new-");
	const app = connect(cwd);
	try {
		getOrThrow(await app.remote.writeFile("direct", "updated contents", context));
		getOrThrow(await app.remote.writeFile("chunked", payload, context));
		expect((await stat(join(cwd, "chunked"))).mode & 0o777).toBe((await stat(join(cwd, "direct"))).mode & 0o777);
		expect(new Uint8Array(await readFile(join(cwd, "chunked")))).toEqual(payload);
	} finally {
		await app.close();
	}
});

test.skipIf(process.platform === "win32")(
	"remote chunked writes update a symlink referent and retain the link",
	async () => {
		const cwd = await makeTempDir("evu-remote-write-link-");
		await writeFile(join(cwd, "referent"), "old contents");
		await chmod(join(cwd, "referent"), 0o755);
		await symlink("referent", join(cwd, "link"));
		const app = connect(cwd);
		try {
			getOrThrow(await app.remote.writeFile("link", payload, context));
			expect((await lstat(join(cwd, "link"))).isSymbolicLink()).toBe(true);
			expect(new Uint8Array(await readFile(join(cwd, "referent")))).toEqual(payload);
			expect((await stat(join(cwd, "referent"))).mode & 0o777).toBe(0o755);
		} finally {
			await app.close();
		}
	},
);

test.skipIf(process.platform === "win32")("remote chunked writes create a dangling symlink's referent", async () => {
	const cwd = await makeTempDir("evu-remote-write-dangling-");
	const referentDir = await makeTempDir("evu-remote-write-referent-");
	await symlink(join(referentDir, "new"), join(cwd, "link"));
	const app = connect(cwd);
	try {
		getOrThrow(await app.remote.writeFile("link", payload, context));
		expect((await lstat(join(cwd, "link"))).isSymbolicLink()).toBe(true);
		expect(new Uint8Array(await readFile(join(referentDir, "new")))).toEqual(payload);
		expect(await readdir(cwd)).toEqual(["link"]);
		expect(await readdir(referentDir)).toEqual(["new"]);
	} finally {
		await app.close();
	}
});

test("the public staged-file RPC rejects the same source and destination without deleting it", async () => {
	const cwd = await makeTempDir("evu-remote-write-same-");
	await writeFile(join(cwd, "same"), "retained");
	const app = connect(cwd);
	try {
		expect(await app.remote.commitStagedFile?.("same", "same", context)).toMatchObject({
			ok: false,
			error: { code: "invalid" },
		});
		expect(await readFile(join(cwd, "same"), "utf8")).toBe("retained");
	} finally {
		await app.close();
	}
});

test.each(["backend commit", "rename fallback"])(
	"the public staged-file RPC forwards a successful %s",
	async (kind) => {
		const cwd = await makeTempDir("evu-remote-write-forward-");
		await writeFile(join(cwd, "staged"), payload);
		await writeFile(join(cwd, "target"), "old contents");
		const local = createLocalEnv({ cwd });
		const env: ExecutionEnv =
			kind === "backend commit"
				? local
				: Object.assign(Object.create(Object.getPrototypeOf(local)), local, { commitStagedFile: undefined });
		const app = connect(cwd, undefined, env);
		try {
			getOrThrow(await app.remote.commitStagedFile!("staged", "target", context));
			expect(new Uint8Array(await readFile(join(cwd, "target")))).toEqual(payload);
			expect(await readdir(cwd)).toEqual(["target"]);
		} finally {
			await app.close();
		}
	},
);

test("failed atomic publication leaves the target intact, removes both temporary files, and permits retry", async () => {
	const cwd = await makeTempDir("evu-remote-write-retry-");
	await writeFile(join(cwd, "target"), "old contents");
	class RetryEnv extends NodeExecutionEnv {
		fail = true;
		override renameFile(...args: Parameters<NodeExecutionEnv["renameFile"]>) {
			return this.fail
				? Promise.resolve({
						ok: false as const,
						error: new FileError("permission_denied", "Publication denied", args[1]),
					})
				: super.renameFile(...args);
		}
	}
	const env = new RetryEnv({ cwd });
	const app = connect(cwd, undefined, env);
	try {
		expect(await app.remote.writeFile("target", payload, context)).toMatchObject({
			ok: false,
			error: { code: "permission_denied" },
		});
		expect(await readFile(join(cwd, "target"), "utf8")).toBe("old contents");
		expect(await readdir(cwd)).toEqual(["target"]);
		env.fail = false;
		getOrThrow(await app.remote.writeFile("target", payload, context));
		expect(new Uint8Array(await readFile(join(cwd, "target")))).toEqual(payload);
		expect(await readdir(cwd)).toEqual(["target"]);
	} finally {
		await app.close();
	}
});

test("an adapter without staged commit keeps its atomic rename fallback", async () => {
	const cwd = await makeTempDir("evu-remote-write-fallback-");
	const local = createLocalEnv({ cwd });
	const legacy: ExecutionEnv = Object.assign(Object.create(Object.getPrototypeOf(local)), local, {
		commitStagedFile: undefined,
	});
	await writeFile(join(cwd, "target"), "old contents");
	const ready = Promise.withResolvers<() => void>();
	const app = connect(
		cwd,
		(transport) => ({
			...transport,
			send(message) {
				if (message.kind === "req" && message.method === "fs.writeBinaryCommit") {
					ready.resolve(() => transport.send(message));
					return;
				}
				transport.send(message);
			},
		}),
		legacy,
	);
	try {
		const pending = app.remote.writeFile("target", payload, context);
		const commit = await ready.promise;
		expect(await readFile(join(cwd, "target"), "utf8")).toBe("old contents");
		commit();
		getOrThrow(await pending);
		expect(new Uint8Array(await readFile(join(cwd, "target")))).toEqual(payload);
		expect(await readdir(cwd)).toEqual(["target"]);
	} finally {
		await app.close();
	}
});

test.each(["cancel", "cancel and close"])("removes a partially created upload on %s", async (action) => {
	const cwd = await makeTempDir("evu-remote-write-cancel-begin-");
	await writeFile(join(cwd, "target"), "old contents");
	const created = Promise.withResolvers<void>();
	const canceled = Promise.withResolvers<void>();
	class PausedEnv extends NodeExecutionEnv {
		override async writeFile(...args: Parameters<NodeExecutionEnv["writeFile"]>) {
			const result = await super.writeFile(...args);
			const [path, , context] = args;
			if (!result.ok || !path.includes(".evu-upload-")) return result;
			context.abortSignal?.addEventListener("abort", () => canceled.resolve(), { once: true });
			created.resolve();
			await canceled.promise;
			return err<void, FileError>(new FileError("aborted", "Canceled after creating the staging file", path));
		}
	}
	const app = connect(cwd, undefined, new PausedEnv({ cwd }));
	const abort = new AbortController();
	try {
		const pending = app.remote.writeFile("target", payload, withAbortSignal(abort.signal, context));
		await created.promise;
		expect(await readdir(cwd)).toEqual(expect.arrayContaining(["target", expect.stringContaining(".evu-upload-")]));
		abort.abort();
		expect(await pending).toMatchObject({ ok: false, error: { code: "aborted" } });
		if (action === "cancel and close") {
			await app.close();
			expect(await readdir(cwd)).toEqual(["target"]);
		} else {
			await expect.poll(() => readdir(cwd), { timeout: 500 }).toEqual(["target"]);
		}
		expect(await readFile(join(cwd, "target"), "utf8")).toBe("old contents");
	} finally {
		abort.abort();
		canceled.resolve();
		await app.close();
	}
});

test("a rejected cleanup preserves the original upload creation failure", async () => {
	const cwd = await makeTempDir("evu-remote-write-cleanup-rejection-");
	await writeFile(join(cwd, "target"), "old contents");
	let writeFailure: FileError | undefined;
	let cleanupFailure: FileError | undefined;
	class CollidingStageEnv extends NodeExecutionEnv {
		override async writeFile(...args: Parameters<NodeExecutionEnv["writeFile"]>) {
			await mkdir(args[0]);
			const result = await super.writeFile(...args);
			if (!result.ok) writeFailure = result.error;
			return result;
		}
		override async remove(...args: Parameters<NodeExecutionEnv["remove"]>) {
			const result = await super.remove(...args);
			if (!result.ok) cleanupFailure = result.error;
			getOrThrow(result);
			return result;
		}
	}
	const app = connect(cwd, undefined, new CollidingStageEnv({ cwd }));
	try {
		const result = await app.remote.writeFile("target", payload, context);
		expect(writeFailure).toBeInstanceOf(FileError);
		expect(cleanupFailure).toBeInstanceOf(FileError);
		expect(result).toMatchObject({ ok: false, error: { code: writeFailure?.code, message: writeFailure?.message } });
		expect(await readFile(join(cwd, "target"), "utf8")).toBe("old contents");
	} finally {
		await app.close();
	}
});

test("a partial remote upload is invisible until commit and abort removes its staging file", async () => {
	const cwd = await makeTempDir("evu-remote-write-abort-");
	await writeFile(join(cwd, "target"), "old contents");
	const paused = Promise.withResolvers<void>();
	let maxChunk = 0;
	let chunks = 0;
	const app = connect(cwd, (transport) => ({
		...transport,
		send(message) {
			if (message.kind === "req" && message.method === "fs.writeBinaryChunk") {
				const bytes = message.params?.bytes;
				if (typeof bytes !== "string") throw new Error("Expected a binary chunk");
				maxChunk = Math.max(maxChunk, Buffer.from(bytes, "base64").length);
				if (++chunks === 2) {
					paused.resolve();
					return;
				}
			}
			transport.send(message);
		},
	}));
	const abort = new AbortController();
	try {
		const pending = app.remote.writeFile("target", payload, withAbortSignal(abort.signal, context));
		await paused.promise;
		expect(await readFile(join(cwd, "target"), "utf8")).toBe("old contents");
		expect(maxChunk).toBe(4);
		const staging = (await readdir(cwd)).filter((name) => name.includes(".evu-upload-"));
		expect(staging).toHaveLength(1);
		expect(new Uint8Array(await readFile(join(cwd, staging[0]!)))).toEqual(payload.subarray(0, 4));
		abort.abort();
		expect(await pending).toMatchObject({ ok: false, error: { code: "aborted" } });
		await expect.poll(async () => (await readdir(cwd)).filter((name) => name.includes(".evu-upload-"))).toEqual([]);
		expect(await readFile(join(cwd, "target"), "utf8")).toBe("old contents");
	} finally {
		abort.abort();
		await app.close();
	}
});

test.each(["commit", "abort"])("atomic publication keeps the original visible before %s", async (action) => {
	const cwd = await makeTempDir("evu-remote-write-publish-");
	await writeFile(join(cwd, "target"), "old contents");
	const publishing = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const abort = new AbortController();
	class PausedEnv extends NodeExecutionEnv {
		override async renameFile(...args: Parameters<NodeExecutionEnv["renameFile"]>) {
			publishing.resolve();
			await release.promise;
			return super.renameFile(...args);
		}
	}
	const app = connect(cwd, undefined, new PausedEnv({ cwd }));
	try {
		const pending = app.remote.writeFile("target", payload, withAbortSignal(abort.signal, context));
		await publishing.promise;
		expect(await readFile(join(cwd, "target"), "utf8")).toBe("old contents");
		if (action === "abort") abort.abort();
		release.resolve();
		const result = await pending;
		if (action === "commit") {
			getOrThrow(result);
			expect(new Uint8Array(await readFile(join(cwd, "target")))).toEqual(payload);
		} else {
			expect(result).toMatchObject({ ok: false, error: { code: "aborted" } });
			expect(await readFile(join(cwd, "target"), "utf8")).toBe("old contents");
		}
		await expect.poll(() => readdir(cwd)).toEqual(["target"]);
	} finally {
		abort.abort();
		release.resolve();
		await app.close();
	}
});

test("a large public remote write keeps each transfer chunk bounded", async () => {
	const cwd = await makeTempDir("evu-remote-write-bounded-");
	const bytes = Uint8Array.from({ length: 1024 * 1024 + 17 }, (_, index) => index % 251);
	const pair = createMemoryTransportPair();
	const served = serveEnv(createLocalEnv({ cwd }), pair.server);
	const sizes: number[] = [];
	const remote = createRemoteEnv(
		{
			...pair.client,
			send(message) {
				if (message.kind === "req" && message.method === "fs.writeBinaryChunk") {
					const encoded = message.params?.bytes;
					if (typeof encoded !== "string") throw new Error("Expected a binary chunk");
					sizes.push(Buffer.from(encoded, "base64").length);
				}
				pair.client.send(message);
			},
		},
		{ cwd },
	);
	try {
		getOrThrow(await remote.writeFile("large", bytes, context));
		expect(sizes).toEqual([262144, 262144, 262144, 262144, 17]);
		expect(new Uint8Array(await readFile(join(cwd, "large")))).toEqual(bytes);
		expect(await readdir(cwd)).toEqual(["large"]);
	} finally {
		await remote.close();
		await served.close();
	}
});
