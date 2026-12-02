import path from "node:path";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { err, type ExecutionEnv, FileError, ok } from "@evu/env";
import { NodeExecutionEnv } from "@evu/env/node";
import { describe, expect, it } from "vitest";
import { createWriteTool, withFileMutationQueue } from "../src/index.ts";
import { dummyCall, makeToolApi, useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/tools file mutation queue", () => {
	it("writes normalized root and nested children through a legacy canonical-path fallback without root I/O", async () => {
		const root = path.parse(process.cwd()).root;
		const writes: [string, string | Uint8Array][] = [];
		const canonicalCalls: string[] = [];
		class RecordingEnv extends NodeExecutionEnv {
			override readonly id = "recording:tools-root-fallback";
			override canonicalPath(
				...[target]: Parameters<NodeExecutionEnv["canonicalPath"]>
			): ReturnType<NodeExecutionEnv["canonicalPath"]> {
				canonicalCalls.push(target);
				return Promise.resolve(
					target === root ? ok(root) : err(new FileError("not_found", "Missing recorded file", target)),
				);
			}
			override writeFile(
				...[target, content]: Parameters<NodeExecutionEnv["writeFile"]>
			): ReturnType<NodeExecutionEnv["writeFile"]> {
				writes.push([target, content]);
				return Promise.resolve(ok(undefined));
			}
		}
		const { api } = makeToolApi(new RecordingEnv({ cwd: root }));
		const signal = new AbortController().signal;
		const rootChild = path.join(root, "evu-tools-recorded.txt");
		const nestedChild = path.join(root, "evu-tools-recorded", "child.txt");
		const tool = createWriteTool();
		await tool.execute({ path: rootChild, content: "root child" }, api, dummyCall, signal);
		await tool.execute({ path: nestedChild, content: "nested child" }, api, dummyCall, signal);
		expect(writes).toEqual([
			[rootChild, "root child"],
			[nestedChild, "nested child"],
		]);
		expect(canonicalCalls).toEqual([rootChild, root, nestedChild, path.dirname(nestedChild), root]);
	});

	it("handles canonicalPath not_supported, not_found recursive parent, root guard, and hard errors", async () => {
		const dir = await makeTempDir("evu-queue-edge-");
		const env = new NodeExecutionEnv({ cwd: dir });

		let ran = false;
		await withFileMutationQueue(
			env,
			path.join(dir, "new-dir", "child.txt"),
			async () => {
				ran = true;
			},
			BACKGROUND_CONTEXT,
		);
		expect(ran).toBe(true);

		const unsupportedEnv = {
			id: "fake-1",
			async absolutePath(p: string) {
				return ok(p);
			},
			async canonicalPath() {
				return err(new FileError("not_supported", "no realpath", "/a"));
			},
		} as unknown as ExecutionEnv;
		expect(await withFileMutationQueue(unsupportedEnv, "/a", async () => "ok", BACKGROUND_CONTEXT)).toBe("ok");

		const rootNotFoundEnv = {
			id: "fake-2",
			async absolutePath(p: string) {
				return ok(p);
			},
			async canonicalPath(p: string) {
				return err(new FileError("not_found", "missing", p));
			},
			async joinPath(parts: readonly string[]) {
				return ok(path.resolve(...parts));
			},
		} as unknown as ExecutionEnv;
		expect(
			await withFileMutationQueue(rootNotFoundEnv, "/missing.txt", async () => "root-ok", BACKGROUND_CONTEXT),
		).toBe("root-ok");

		const deniedEnv = {
			id: "fake-3",
			async absolutePath(p: string) {
				return ok(p);
			},
			async canonicalPath(p: string) {
				return err(new FileError("permission_denied", "denied", p));
			},
		} as unknown as ExecutionEnv;
		await expect(withFileMutationQueue(deniedEnv, "/secret", async () => "nope", BACKGROUND_CONTEXT)).rejects.toThrow(
			"denied",
		);
	});

	it("rejects pre-aborted callers immediately and preserves serialization when a queued waiter aborts", async () => {
		const preAborted = new AbortController();
		preAborted.abort();
		const passthroughEnv = {
			id: "passthrough",
			absolutePath: async (p: string) => ok(p),
			canonicalPath: async (p: string) => ok(p),
		} as unknown as ExecutionEnv;
		await expect(
			withFileMutationQueue(passthroughEnv, "/two.txt", async () => "no", {
				...BACKGROUND_CONTEXT,
				abortSignal: preAborted.signal,
			}),
		).rejects.toThrow("Operation aborted");

		const order: string[] = [];
		let releaseA!: () => void;
		const aDone = new Promise<void>((r) => {
			releaseA = r;
		});
		const opA = withFileMutationQueue(
			passthroughEnv,
			"/race.txt",
			async () => {
				order.push("A:start");
				await aDone;
				order.push("A:end");
			},
			BACKGROUND_CONTEXT,
		);
		const abortB = new AbortController();
		const opB = withFileMutationQueue(
			passthroughEnv,
			"/race.txt",
			async () => {
				order.push("B:ran");
			},
			{ ...BACKGROUND_CONTEXT, abortSignal: abortB.signal },
		);
		await new Promise((r) => setTimeout(r, 5));
		abortB.abort();
		await expect(opB).rejects.toThrow("Operation aborted");
		const opC = withFileMutationQueue(
			passthroughEnv,
			"/race.txt",
			async () => {
				order.push("C:start");
			},
			BACKGROUND_CONTEXT,
		);
		await new Promise((r) => setTimeout(r, 5));
		expect(order).toEqual(["A:start"]);
		releaseA();
		await Promise.all([opA, opC]);
		expect(order).toEqual(["A:start", "A:end", "C:start"]);
	});

	it("never starts a queued mutation canceled while its predecessor completes", async () => {
		const env = new NodeExecutionEnv({ cwd: await makeTempDir("evu-queue-cancel-") });
		const outcomes: string[] = [];
		const cause = new Error("Cancel this mutation");
		for (let delay = 0; delay < 12; delay++) {
			const started = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const waiterResolvedPath = Promise.withResolvers<void>();
			env.canonicalPath = async (target, context) => {
				if (context.abortSignal) waiterResolvedPath.resolve();
				return ok(target);
			};
			const first = withFileMutationQueue(
				env,
				"race.txt",
				async () => {
					started.resolve();
					await release.promise;
				},
				BACKGROUND_CONTEXT,
			);
			await started.promise;
			const controller = new AbortController();
			const second = withFileMutationQueue(
				env,
				"race.txt",
				async () => (controller.signal.aborted ? "started after cancellation" : "started while active"),
				{ ...BACKGROUND_CONTEXT, abortSignal: controller.signal },
			).catch((error) => {
				expect(error).toMatchObject({ message: "Operation aborted", cause });
				return "canceled";
			});
			await waiterResolvedPath.promise;
			release.resolve();
			for (let tick = 0; tick < delay; tick++) await Promise.resolve();
			controller.abort(cause);
			await first;
			outcomes.push(await second);
		}
		expect(outcomes).toContain("canceled");
		expect(outcomes).toContain("started while active");
		expect(outcomes).not.toContain("started after cancellation");
	});
});
