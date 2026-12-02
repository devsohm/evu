import type { AssistantMessage } from "../types.ts";

export function readOpenRouterNativeFinishReason(choice: object): string | undefined {
	const value: unknown = Reflect.get(choice, "native_finish_reason");
	return typeof value === "string" && value !== "" ? value : undefined;
}

/** Add provider diagnostics without changing the normalized completion status. */
export function applyOpenRouterNativeFinishReason(
	message: AssistantMessage,
	finishReason: string,
	nativeReason: string,
): void {
	if (finishReason !== nativeReason) {
		message.rawStopReason = `${finishReason}.${nativeReason}`;
		if (message.errorMessage && message.stopReason === "error")
			message.errorMessage += ` (native_finish_reason: ${nativeReason})`;
	}
}

const cleanStop = /^(?:stop|end_turn|stop_sequence|eos|complete|completed|pause_turn|compaction|end_of_stream)$/;

export function flagOpenRouterEmptyStop(message: AssistantMessage, nativeReason: string): void {
	if (message.stopReason !== "stop" || cleanStop.test(nativeReason.toLowerCase())) return;
	if (message.content.some((block) => block.type === "toolCall" || (block.type === "text" && block.text.trim() !== "")))
		return;
	message.stopReason = "error";
	message.errorMessage = `OpenRouter returned an empty response (native_finish_reason: ${nativeReason})`;
}
