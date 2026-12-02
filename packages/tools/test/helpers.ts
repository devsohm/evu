import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ToolApi, ToolCallContext, ToolDiagnostic } from "@evu/agent";
import { createModels, fauxProvider } from "@evu/ai";
import type { ExecutionEnv } from "@evu/env";
import { afterEach } from "vitest";

export function useTempDir(): (prefix: string) => Promise<string> {
	const tempDirs: string[] = [];
	afterEach(async () => {
		while (tempDirs.length > 0) {
			await rm(tempDirs.pop()!, { recursive: true, force: true });
		}
	});
	return async (prefix: string) => {
		const dir = await mkdtemp(path.join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	};
}

export function makeToolApi(
	env?: ExecutionEnv,
	modelLimits?: { maxWidth?: number; maxHeight?: number; maxBytes?: number },
): {
	readonly api: ToolApi;
	readonly emitted: string[];
	readonly diagnostics: ToolDiagnostic[];
} {
	const models = createModels();
	const faux = fauxProvider({
		provider: "faux",
		models: [
			{
				id: "faux-1",
				input: ["text", "image"],
				...(modelLimits ? { inputLimits: { images: { resize: modelLimits } } } : {}),
			},
		],
	});
	models.setProvider(faux.provider);
	const emitted: string[] = [];
	const diagnostics: ToolDiagnostic[] = [];
	const api = {
		models,
		env,
		async getAgentConfig() {
			return { model: { provider: "faux", modelId: "faux-1" } };
		},
		emitOutput(_stream: "stdout" | "stderr", text: string) {
			emitted.push(text);
		},
		diagnostic(diag: ToolDiagnostic) {
			diagnostics.push(diag);
		},
	} as unknown as ToolApi;
	return { api, emitted, diagnostics };
}

export const dummyCall: ToolCallContext = {
	callId: "call-1",
	name: "tool",
	arguments: {},
	caller: "model",
	resumeCount: 0,
};
