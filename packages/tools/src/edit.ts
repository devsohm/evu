import { defineTool } from "@evu/agent";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@evu/core/context";
import type { FileError } from "@evu/env";
import { type Static, Type } from "typebox";
import { applyEditsToContent, generateDiffString, generateUnifiedPatch, normalizeToLF, stripBom } from "./edit-diff.ts";
import { withFileMutationQueue } from "./file-mutation-queue.ts";
import { normalizeToolPath, resolveToolPath } from "./path-utils.ts";

const parameters = Type.Object({
	path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
	edits: Type.Array(
		Type.Object({
			oldText: Type.String({ description: "Exact unique text in the original file to replace." }),
			newText: Type.String({ description: "Replacement text." }),
		}),
		{ description: "One or more targeted non-overlapping replacements." },
	),
});

export type EditToolInput = Static<typeof parameters>;
export interface EditToolDetails {
	readonly diff: string;
	readonly patch: string;
	readonly firstChangedLine?: number;
}

function singleEdit(value: unknown): boolean {
	return (
		value !== null &&
		typeof value === "object" &&
		!Array.isArray(value) &&
		typeof Reflect.get(value, "oldText") === "string" &&
		typeof Reflect.get(value, "newText") === "string"
	);
}

function prepareEditArgs(input: Record<string, unknown>): Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input)) return input;
	const args: Record<string, unknown> = { ...input };
	if (typeof args.edits === "string") {
		try {
			const parsed: unknown = JSON.parse(args.edits);
			if (Array.isArray(parsed)) args.edits = parsed;
			else if (singleEdit(parsed)) args.edits = [parsed];
		} catch {}
	} else if (singleEdit(args.edits)) {
		args.edits = [args.edits];
	}
	if (
		typeof args.oldText === "string" &&
		typeof args.newText === "string" &&
		(args.edits === undefined || Array.isArray(args.edits))
	) {
		args.edits = [...((args.edits as unknown[] | undefined) ?? []), { oldText: args.oldText, newText: args.newText }];
		delete args.oldText;
		delete args.newText;
	}
	return args;
}

export function createEditTool() {
	return defineTool({
		name: "edit",
		description:
			"Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file.",
		parameters,
		replay: "once",
		prepareArguments: prepareEditArgs,
		mutates: ({ path }) => [normalizeToolPath(path)],
		async execute({ path, edits }, api, _call, signal) {
			if (!Array.isArray(edits) || edits.length === 0) {
				throw new Error("Edit tool input is invalid. edits must contain at least one replacement.");
			}
			if (!api.env) throw new Error("edit tool requires an ExecutionEnv configured on Evu.");
			const env = api.env;
			const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
			const absolute = await resolveToolPath(env, path, context);
			const accessError = (error: FileError) =>
				new Error(`Could not edit file: ${path}. Error code: ${error.code}.`, { cause: error });
			return withFileMutationQueue(
				env,
				absolute,
				async () => {
					const info = await env.fileInfo(absolute, context);
					if (!info.ok) throw accessError(info.error);
					if (info.value.kind !== "file" && info.value.kind !== "symlink") {
						throw new Error(`Could not edit file: ${path}. Path is not a file.`);
					}
					const read = await env.readBinaryFile(absolute, context);
					if (!read.ok) throw accessError(read.error);
					let original: string;
					try {
						original = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(read.value);
					} catch (error) {
						throw new Error(`Could not edit file: ${path}. File is not valid UTF-8.`, { cause: error });
					}
					const { bom, text } = stripBom(original);
					const newText = applyEditsToContent(text, edits, path);
					const { diff, firstChangedLine } = generateDiffString(normalizeToLF(text), normalizeToLF(newText));
					const newContent = bom + newText;
					const patch = generateUnifiedPatch(path, original, newContent);
					const written = await env.writeFile(absolute, newContent, context);
					if (!written.ok) throw accessError(written.error);
					return {
						output: [{ type: "text", text: `Successfully replaced ${edits.length} block(s) in ${path}.` }],
						details: {
							diff,
							patch,
							firstChangedLine: firstChangedLine!,
						},
					};
				},
				context,
			);
		},
	});
}
