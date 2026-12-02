import { defineTool, type ToolApi, type ToolDiagnostic, type ToolResult } from "@evu/agent";
import { BACKGROUND_CONTEXT, type Context, withAbortSignal } from "@evu/core/context";
import { OutputBuffer } from "@evu/core/output";
import type { ShellOutputWindow } from "@evu/env";
import { type Static, Type } from "typebox";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "./truncate.ts";

const bashSchema = Type.Object({
	command: Type.String({ description: "Bash command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional)" })),
});

const powershellSchema = Type.Object({
	command: Type.String({ description: "PowerShell command to execute" }),
	timeout: Type.Optional(Type.Number({ description: "Timeout in seconds (optional)" })),
});

const resultSchema = Type.Object({
	output: Type.String({ description: "Combined stdout and stderr tail" }),
	truncated: Type.Boolean({ description: "Whether earlier output was dropped" }),
	fullOutputPath: Type.Optional(Type.String({ description: "Spill file path when truncated" })),
	exitCode: Type.Number(),
});

export type BashToolInput = Static<typeof bashSchema>;
export type PowerShellToolInput = Static<typeof powershellSchema>;
export type ShellStructuredOutput = Static<typeof resultSchema>;

export interface BashExecution {
	command: string;
	cwd: string;
	env: Record<string, string>;
	inheritEnv: boolean;
}

export type BashPrepare = (execution: BashExecution, api: ToolApi, context: Context) => void | Promise<void>;

export interface BashToolOptions {
	readonly commandPrefix?: string;
	readonly prepare?: BashPrepare;
	readonly outputWindow?: ShellOutputWindow;
}

export interface PowerShellToolOptions extends BashToolOptions {
	readonly programs?: readonly string[];
}

async function executeShell(
	args: BashToolInput,
	api: ToolApi,
	signal: AbortSignal,
	options: BashToolOptions | undefined,
	commands: (script: string) => readonly (string | readonly string[])[],
): Promise<ToolResult> {
	if (!api.env) throw new Error("Shell tool requires an ExecutionEnv configured on Evu.");
	const env = api.env;
	const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
	const timeout = args.timeout;
	if (timeout !== undefined) {
		if (!Number.isFinite(timeout) || timeout <= 0) {
			throw new Error("Invalid timeout: must be a finite positive number of seconds");
		}
		if (timeout > 2_147_483.647) throw new Error("Invalid timeout: maximum is 2147483.647 seconds");
	}
	const execution: BashExecution = {
		command: options?.commandPrefix ? `${options.commandPrefix}\n${args.command}` : args.command,
		cwd: env.cwd,
		env: {},
		inheritEnv: true,
	};
	await options?.prepare?.(execution, api, context);

	const effectiveWindow = options?.outputWindow ?? api.outputWindow;
	const buffer = new OutputBuffer({ maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES, retain: "tail" });
	const commandList = commands(execution.command);
	const runCommand = (command: string | readonly string[]) =>
		env.exec(
			command,
			{
				...(execution.cwd === env.cwd ? {} : { cwd: execution.cwd }),
				env: execution.env,
				inheritEnv: execution.inheritEnv,
				...(timeout === undefined ? {} : { timeout }),
				onOutput: (text, _ctx, info) => {
					buffer.push(text, info.skipped);
					api.emitOutput(info.stream ?? "stdout", text, info.skipped);
				},
				spill: { afterBytes: DEFAULT_MAX_BYTES, afterLines: DEFAULT_MAX_LINES },
				...(effectiveWindow ? { window: effectiveWindow } : {}),
			},
			context,
		);
	let result = await runCommand(commandList[0]!);
	for (let i = 1; i < commandList.length && !result.ok && result.error.code === "spawn_error"; i++) {
		result = await runCommand(commandList[i]!);
	}
	const diagnostics: ToolDiagnostic[] = [];
	const spill = result.ok ? result.value.spillPath : result.error.spillPath;
	if (spill !== undefined) {
		const spillDiag: ToolDiagnostic = { severity: "info", code: "full_output", message: `Full output: ${spill}` };
		diagnostics.push(spillDiag);
		api.diagnostic(spillDiag);
	}
	buffer.end();
	const bounded = buffer.snapshot();
	if (!result.ok) {
		const partialParts: string[] = [];
		if (bounded.text) partialParts.push(bounded.text);
		if (spill !== undefined) partialParts.push(`Full output: ${spill}`);
		const suffix = partialParts.length ? `\n${partialParts.join("\n")}` : "";
		if (result.error.code === "timeout") {
			const header = timeout === undefined ? "Command timed out" : `Command timed out after ${timeout} seconds`;
			throw new Error(`${header}${suffix}`);
		}
		if (result.error.code === "aborted") throw new Error(`Command aborted${suffix}`);
		throw result.error;
	}
	const exitCode = result.value.exitCode;
	const structured: ShellStructuredOutput = {
		output: bounded.text,
		truncated: bounded.droppedBytes > 0 || bounded.droppedLines > 0,
		...(spill === undefined ? {} : { fullOutputPath: spill }),
		exitCode,
	};
	if (structured.truncated) {
		diagnostics.push({
			severity: "warning",
			code: "truncated",
			message: `Truncated ${bounded.droppedLines} earlier lines (${bounded.droppedBytes} bytes).`,
		});
	}
	if (exitCode !== 0) {
		diagnostics.push({ severity: "error", code: "exit_code", message: `Command exited with code ${exitCode}` });
	}
	return {
		output: [{ type: "text", text: structured.output || `(exit code ${exitCode})` }],
		structured,
		isError: exitCode !== 0,
		diagnostics,
	};
}

export function createBashTool(options?: BashToolOptions) {
	return defineTool({
		name: "bash",
		description: `Execute a bash command in the current working directory. Output is truncated to the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB.`,
		parameters: bashSchema,
		structuredOutputSchema: resultSchema,
		executionMode: "sequential",
		replay: "once",
		outputLimits: { keep: "tail", maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES },
		execute: (args, api, _call, signal) => executeShell(args, api, signal, options, (script) => [script]),
	});
}

export function createPowerShellTool(options?: PowerShellToolOptions) {
	const programs = options?.programs ?? ["pwsh", "powershell"];
	if (programs.length === 0) throw new Error("PowerShell tool requires at least one program.");
	return defineTool({
		name: "powershell",
		description: `Execute a PowerShell command in the current working directory. Output is truncated to the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB.`,
		parameters: powershellSchema,
		structuredOutputSchema: resultSchema,
		executionMode: "sequential",
		replay: "once",
		outputLimits: { keep: "tail", maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES },
		execute: (args, api, _call, signal) =>
			executeShell(args, api, signal, options, (script) =>
				programs.map((program) => [
					program,
					"-NoProfile",
					"-NonInteractive",
					"-ExecutionPolicy",
					"Bypass",
					"-Command",
					`try { [Console]::OutputEncoding=[System.Text.Encoding]::UTF8 } catch {}\n${script}`,
				]),
			),
	});
}
