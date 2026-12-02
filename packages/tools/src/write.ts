import { defineTool } from "@evu/agent";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@evu/core/context";
import { getOrThrow } from "@evu/env";
import { type Static, Type } from "typebox";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { normalizeToolPath, resolveToolPath } from "./path-utils.ts";

const parameters = Type.Object({
	path: Type.String({ description: "Path to the file to write (relative or absolute)" }),
	content: Type.String({ description: "Content to write to the file" }),
});

export type WriteToolInput = Static<typeof parameters>;

export function createWriteTool() {
	return defineTool({
		name: "write",
		description:
			"Write content to a file. Creates the file if it does not exist, overwrites if it does, and creates parent directories automatically.",
		parameters,
		replay: "once",
		mutates: ({ path }) => [normalizeToolPath(path)],
		async execute({ path, content }, api, _call, signal) {
			if (!api.env) throw new Error("write tool requires an ExecutionEnv configured on Evu.");
			const env = api.env;
			const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
			const absolute = await resolveToolPath(env, path, context);
			return withFileMutationQueue(
				env,
				absolute,
				async () => {
					getOrThrow(await env.writeFile(absolute, content, context));
					return { output: [{ type: "text", text: `Successfully wrote to ${path}` }] };
				},
				context,
			);
		},
	});
}
