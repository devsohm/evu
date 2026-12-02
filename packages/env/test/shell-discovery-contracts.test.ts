import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { BACKGROUND_CONTEXT as context, withAbortSignal } from "@evu/core/context";
import { getOrThrow } from "../src/index.ts";
import { NodeExecutionEnv } from "../src/local/node.ts";

const lookup = vi.hoisted(() => ({ hideDefault: false }));
vi.mock("node:fs/promises", async () => {
	const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
	return {
		...fs,
		access: async (...args: Parameters<typeof fs.access>) => {
			if (lookup.hideDefault && args[0] === "/bin/bash")
				throw Object.assign(new Error("The default shell is absent"), { code: "ENOENT" });
			return fs.access(...args);
		},
	};
});

afterEach(() => {
	lookup.hideDefault = false;
	vi.unstubAllEnvs();
});

async function fixture() {
	const cwd = await mkdtemp(join(tmpdir(), "evu-shell-discovery-")),
		env = new NodeExecutionEnv({ cwd });
	return {
		cwd,
		env,
		async [Symbol.asyncDispose]() {
			await env.cleanup(context);
			await rm(cwd, { recursive: true, force: true });
		},
	};
}

test.skipIf(process.platform === "win32").each(["located", "absent", "empty", "failed", "missing-lookup"])(
	"shell discovery executes safely when the lookup result is %s",
	async (outcome) => {
		await using app = await fixture();
		await symlink("/bin/sh", join(app.cwd, "sh"));
		if (outcome !== "missing-lookup") {
			const body =
				outcome === "located"
					? "printf '/bin/sh\\n'"
					: outcome === "absent"
						? "printf '/missing/shell\\n'"
						: outcome === "failed"
							? "exit 7"
							: "exit 0";
			await writeFile(join(app.cwd, "which"), "#!/bin/sh\n" + body, { mode: 0o700 });
		}
		lookup.hideDefault = true;
		vi.stubEnv("PATH", app.cwd);
		let output = "";
		const result = await app.env.exec(
			"printf discovered",
			{
				onOutput: (text) => {
					output += text;
				},
			},
			context,
		);
		expect(getOrThrow(result).exitCode).toBe(0);
		expect(output).toBe("discovered");
	},
);

test.skipIf(process.platform === "win32")(
	"a stalled shell lookup is terminated before the fallback command runs",
	async () => {
		await using app = await fixture();
		const pidFile = join(app.cwd, "lookup.pid");
		const quoted = "'" + pidFile.replaceAll("'", "'\\''") + "'";
		await writeFile(join(app.cwd, "which"), `#!/bin/sh\nprintf '%s' "$$" > ${quoted}\nexec /bin/sleep 30`, {
			mode: 0o700,
		});
		await symlink("/bin/sh", join(app.cwd, "sh"));
		lookup.hideDefault = true;
		vi.stubEnv("PATH", app.cwd);
		let output = "";
		const result = await app.env.exec(
			"printf fallback",
			{
				onOutput: (text) => {
					output += text;
				},
			},
			context,
		);
		expect(getOrThrow(result).exitCode).toBe(0);
		expect(output).toBe("fallback");
		const pid = Number(await readFile(pidFile, "utf8"));
		expect(pid).toBeGreaterThan(1);
		expect(() => process.kill(pid, 0)).toThrow();
	},
	10000,
);

test.skipIf(process.platform === "win32")(
	"an explicit shell executes and a previously cancelled command never starts",
	async () => {
		await using app = await fixture();
		const env = new NodeExecutionEnv({ cwd: app.cwd, shellPath: "/bin/sh" });
		try {
			let output = "";
			expect(
				getOrThrow(
					await env.exec(
						"printf explicit",
						{
							onOutput: (text) => {
								output += text;
							},
						},
						context,
					),
				).exitCode,
			).toBe(0);
			expect(output).toBe("explicit");
			expect(
				await env.exec("touch unexpected", undefined, withAbortSignal(AbortSignal.abort(), context)),
			).toMatchObject({ ok: false, error: { code: "aborted" } });
			await expect(readFile(join(app.cwd, "unexpected"))).rejects.toMatchObject({ code: "ENOENT" });
		} finally {
			await env.cleanup(context);
		}
	},
);
