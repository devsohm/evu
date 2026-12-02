import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { err, ExecutionError, type ExecutionEnv, ok } from "@evu/env";
import { NodeExecutionEnv } from "@evu/env/node";
import { describe, expect, it } from "vitest";
import {
	coreToolsExtension,
	createBashTool,
	createCodingTools,
	createPowerShellTool,
	createWriteTool,
	withFileMutationQueue,
} from "../src/index.ts";
import { dummyCall, makeToolApi, useTempDir } from "./helpers.ts";

const makeTempDir = useTempDir();

describe("@evu/tools write, bash, powershell, and core extension", () => {
	it("handles write errors, bash/powershell timeouts, non-zero exit codes, spill paths, and extension helpers", async () => {
		const dir = await makeTempDir("evu-shell-edge-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const writeTool = createWriteTool();
		expect(writeTool.mutates!({ path: "a.txt", content: "" })).toEqual(["a.txt"]);
		await expect(
			writeTool.execute(
				{ path: "a.txt", content: "hi" },
				makeToolApi(undefined).api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("requires an ExecutionEnv");
		const aborted = new AbortController();
		const holdEntered = Promise.withResolvers<void>();
		const releaseHold = Promise.withResolvers<void>();
		const holdWrite = withFileMutationQueue(
			env,
			path.join(dir, "queued-write.txt"),
			async () => {
				holdEntered.resolve();
				await releaseHold.promise;
			},
			BACKGROUND_CONTEXT,
		);
		await holdEntered.promise;
		const queuedWrite = writeTool.execute(
			{ path: "queued-write.txt", content: "hi" },
			makeToolApi(env).api,
			dummyCall,
			aborted.signal,
		);
		await new Promise((r) => setTimeout(r, 25));
		aborted.abort();
		releaseHold.resolve();
		await Promise.all([holdWrite, expect(queuedWrite).rejects.toThrow("Operation aborted")]);

		const bash = createBashTool({
			commandPrefix: "export TEST_PREFIX=ok",
			prepare(execution) {
				execution.env.EXTRA = "1";
			},
		});
		const { api, emitted } = makeToolApi(env);

		await expect(
			bash.execute({ command: "echo hi" }, makeToolApi(undefined).api, dummyCall, new AbortController().signal),
		).rejects.toThrow("requires an ExecutionEnv");
		await expect(
			bash.execute({ command: "echo hi", timeout: 0 }, api, dummyCall, new AbortController().signal),
		).rejects.toThrow("Invalid timeout");
		await expect(
			bash.execute({ command: "echo hi", timeout: 3_000_000 }, api, dummyCall, new AbortController().signal),
		).rejects.toThrow("maximum");

		const okRes = await bash.execute(
			{ command: "echo $TEST_PREFIX-$EXTRA" },
			api,
			dummyCall,
			new AbortController().signal,
		);
		expect(okRes.isError).toBe(false);
		expect(emitted.join("")).toContain("ok-1");

		const failExit = await bash.execute({ command: "exit 7" }, api, dummyCall, new AbortController().signal);
		expect(failExit.isError).toBe(true);
		expect((failExit.structured as { exitCode: number }).exitCode).toBe(7);

		const spillEnv = {
			cwd: dir,
			async exec(_cmd: unknown, opts: { onOutput?: (t: string, c: unknown, info: { skipped?: undefined }) => void }) {
				opts.onOutput?.("out", BACKGROUND_CONTEXT, {});
				return ok({ exitCode: 0, spillPath: "/tmp/spill.log" });
			},
		} as unknown as ExecutionEnv;
		const spillRes = await bash.execute(
			{ command: "big" },
			makeToolApi(spillEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(spillRes.diagnostics?.some((d) => d.code === "full_output")).toBe(true);

		const timeoutEnv = {
			cwd: dir,
			async exec() {
				return err(new ExecutionError("timeout", "timed out"));
			},
		} as unknown as ExecutionEnv;
		await expect(
			bash.execute(
				{ command: "slow", timeout: 1 },
				makeToolApi(timeoutEnv).api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow("Command timed out");

		const timeoutWithPartialEnv = {
			cwd: dir,
			async exec(_cmd: unknown, opts: { onOutput?: (t: string, c: unknown, info: { skipped?: undefined }) => void }) {
				opts.onOutput?.("partial line", BACKGROUND_CONTEXT, {});
				return err(Object.assign(new ExecutionError("timeout", "timed out"), { spillPath: "/tmp/timeout-spill.log" }));
			},
		} as unknown as ExecutionEnv;
		await expect(
			bash.execute(
				{ command: "slow" },
				makeToolApi(timeoutWithPartialEnv).api,
				dummyCall,
				new AbortController().signal,
			),
		).rejects.toThrow(/Command timed out\npartial line\nFull output: \/tmp\/timeout-spill\.log/);

		const abortEnv = {
			cwd: dir,
			async exec() {
				return err(new ExecutionError("aborted", "aborted"));
			},
		} as unknown as ExecutionEnv;
		await expect(
			bash.execute({ command: "stop" }, makeToolApi(abortEnv).api, dummyCall, new AbortController().signal),
		).rejects.toThrow("Command aborted");

		const genericEnv = {
			cwd: dir,
			async exec() {
				return err(new ExecutionError("spawn_error", "no shell"));
			},
		} as unknown as ExecutionEnv;
		await expect(
			bash.execute({ command: "nope" }, makeToolApi(genericEnv).api, dummyCall, new AbortController().signal),
		).rejects.toThrow("no shell");

		const tried: unknown[] = [];
		const psEnv = {
			cwd: dir,
			async exec(cmd: unknown) {
				tried.push(cmd);
				if (tried.length === 1) return err(new ExecutionError("spawn_error", "pwsh missing"));
				return ok({ exitCode: 0 });
			},
		} as unknown as ExecutionEnv;
		const ps = createPowerShellTool({ programs: ["pwsh", "powershell"] });
		const psRes = await ps.execute(
			{ command: "Write-Host hi" },
			makeToolApi(psEnv).api,
			dummyCall,
			new AbortController().signal,
		);
		expect(psRes.isError).toBe(false);
		expect(tried).toHaveLength(2);

		expect(() => createPowerShellTool({ programs: [] })).toThrow("requires at least one program");

		expect(createCodingTools().map((t) => t.name)).toContain("bash");
		expect(createCodingTools({ includePowerShell: true }).map((t) => t.name)).toContain("powershell");
		expect(coreToolsExtension().tools?.map((t) => t.name)).toContain("read");
		expect(coreToolsExtension({ includeToolSearch: false }).tools?.map((t) => t.name)).not.toContain("tool_search");
	});

	it("uses a relative environment cwd once and honors a prepared cwd override", async () => {
		const dir = await mkdtemp(path.join(process.cwd(), ".evu-bash-relative-cwd-"));
		try {
			const env = new NodeExecutionEnv({ cwd: path.basename(dir) });
			const { api } = makeToolApi(env);
			const signal = new AbortController().signal;
			const command = { command: `${JSON.stringify(process.execPath)} -p "process.cwd()"` };

			const current = await createBashTool().execute(command, api, dummyCall, signal);
			expect(current.structured).toMatchObject({ output: `${dir}\n`, exitCode: 0 });

			const parent = await createBashTool({
				prepare(execution) {
					execution.cwd = "..";
				},
			}).execute(command, api, dummyCall, signal);
			expect(parent.structured).toMatchObject({ output: `${path.dirname(dir)}\n`, exitCode: 0 });
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("marks truncated bash output with warning diagnostics when exceeding outputWindow", async () => {
		const dir = await makeTempDir("evu-bash-window-");
		const env = new NodeExecutionEnv({ cwd: dir });
		const { api } = makeToolApi(env);

		const bashTool = createBashTool({
			outputWindow: { maxBytes: 1024, maxLines: 50, minIntervalMs: 100, bytesPerSecond: 100_000 },
		});
		const truncBash = await bashTool.execute(
			{ command: `${JSON.stringify(process.execPath)} -e "console.log('x'.repeat(4000))"` },
			api,
			dummyCall,
			new AbortController().signal,
		);
		expect(truncBash.structured).toMatchObject({ truncated: true, exitCode: 0 });
		expect((truncBash.structured as { output: string }).output.length).toBeLessThanOrEqual(1025);
		expect(truncBash.diagnostics?.some((d) => d.code === "truncated" && d.severity === "warning")).toBe(true);
	});
});
