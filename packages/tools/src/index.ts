import { createToolSearchTool, defineExtension, type Extension } from "@evu/agent";
import type { ImageProcessor } from "@evu/images/fit";
import { type BashToolOptions, createBashTool, createPowerShellTool } from "./bash.ts";
import { createEditTool } from "./edit.ts";
import { createReadTool } from "./read.ts";
import { createWriteTool } from "./write.ts";

export {
	type BashExecution,
	type BashPrepare,
	type BashToolInput,
	type BashToolOptions,
	createBashTool,
	createPowerShellTool,
	type PowerShellToolInput,
	type PowerShellToolOptions,
	type ShellStructuredOutput,
} from "./bash.ts";
export { createEditTool, type EditToolDetails, type EditToolInput } from "./edit.ts";
export {
	applyEditsToNormalizedContent,
	detectLineEnding,
	type Edit,
	fuzzyFindText,
	generateDiffString,
	generateUnifiedPatch,
	normalizeForFuzzyMatch,
	normalizeToLF,
	restoreLineEndings,
	stripBom,
} from "./edit-diff.ts";
export { withFileMutationQueue } from "./file-mutation-queue.ts";
export { resolveReadToolPath, resolveToolPath } from "./path-utils.ts";
export { createReadTool, type ReadToolDetails, type ReadToolInput, type ReadToolOptions } from "./read.ts";
export {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	formatSize,
	truncateHead,
	truncateHeadOf,
	type TruncationOptions,
	type TruncationResult,
} from "./truncate.ts";
export { createWriteTool, type WriteToolInput } from "./write.ts";

export interface CoreToolsOptions {
	readonly images?: ImageProcessor;
	readonly bash?: BashToolOptions;
	readonly includePowerShell?: boolean;
	readonly includeToolSearch?: boolean;
}

export function createCodingTools(options: CoreToolsOptions = {}) {
	return [
		createReadTool({ images: options.images }),
		createWriteTool(),
		createEditTool(),
		createBashTool(options.bash),
		...(options.includePowerShell ? [createPowerShellTool(options.bash)] : []),
		...(options.includeToolSearch ? [createToolSearchTool()] : []),
	];
}

export function coreToolsExtension(options: CoreToolsOptions = {}): Extension {
	return defineExtension({
		name: "core-tools",
		tools: createCodingTools(options),
	});
}
