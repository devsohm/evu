import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const phaseTimeoutMs = 8_000;
export const NODE_FIXTURE_TEST_TIMEOUT_MS = 40_000;

export function spawnNodeFixture(label: string, script: string) {
	const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "pipe" });
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	let stderr = "";
	let processError: Error | undefined;
	child.stderr.setEncoding("utf8").on("data", (text: string) => {
		stderr += text;
	});
	child.on("error", (error) => {
		processError = error;
	});
	child.stdin.on("error", (error) => {
		processError ??= error;
	});
	const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
		child.once("close", (code, signal) => resolve({ code, signal }));
	});

	const failure = (phase: string, detail: string) =>
		new Error([label + " " + phase + ": " + detail, processError?.message, stderr.trim()].filter(Boolean).join("\n"));
	async function bounded<T>(phase: string, pending: Promise<T>): Promise<T> {
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				pending,
				new Promise<never>((_, reject) => {
					timeout = setTimeout(() => reject(failure(phase, `timed out after ${phaseTimeoutMs}ms`)), phaseTimeoutMs);
				}),
			]);
		} finally {
			clearTimeout(timeout);
		}
	}

	return {
		child,
		async nextLine(phase: string): Promise<string> {
			const next = await bounded(phase, lines.next());
			if (!next.done) return next.value;
			const { code, signal } = await bounded("exit", closed);
			throw failure(phase, `exited before writing a line (${code ?? signal})`);
		},
		async waitForExit(): Promise<void> {
			const { code, signal } = await bounded("exit", closed);
			if (code !== 0) throw failure("exit", `exited with ${code ?? signal}`);
		},
		async stop(): Promise<void> {
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			await bounded("cleanup", closed);
		},
	};
}
