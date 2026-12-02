import { expect, test } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import {
	applyOpenRouterNativeFinishReason,
	flagOpenRouterEmptyStop,
	readOpenRouterNativeFinishReason,
} from "../src/utils/openrouter-finish-reason.ts";

test.each([undefined, null, "", false, 2, "native reason"])(
	"only a nonempty string is a native finish reason: %j",
	(value) => {
		expect(readOpenRouterNativeFinishReason({ native_finish_reason: value })).toBe(
			value === "native reason" ? value : undefined,
		);
		let reads = 0;
		expect(
			readOpenRouterNativeFinishReason({
				get native_finish_reason() {
					reads++;
					return value;
				},
			}),
		).toBe(value === "native reason" ? value : undefined);
		expect(reads).toBe(1);
	},
);

test.each(["stop", "error"] as const)("native diagnostics preserve a %s outcome", (stopReason) => {
	const message = fauxAssistantMessage([], { stopReason, errorMessage: "Provider finish_reason: error" });
	message.rawStopReason = "original";
	applyOpenRouterNativeFinishReason(message, "stop", "stop");
	expect(message.rawStopReason).toBe("original");
	applyOpenRouterNativeFinishReason(message, "stop", "MALFORMED_RESPONSE");
	expect(message.stopReason).toBe(stopReason);
	expect(message.rawStopReason).toBe("stop.MALFORMED_RESPONSE");
	expect(message.errorMessage).toBe(
		"Provider finish_reason: error" + (stopReason === "error" ? " (native_finish_reason: MALFORMED_RESPONSE)" : ""),
	);
});

test("diagnostics do not manufacture an absent error message", () => {
	const message = fauxAssistantMessage([], { stopReason: "error" });
	applyOpenRouterNativeFinishReason(message, "error", "FAILED");
	expect(message).not.toHaveProperty("errorMessage");
});

test.each([
	"STOP",
	"End_Turn",
	"stop_sequence",
	"eos",
	"complete",
	"completed",
	"pause_turn",
	"compaction",
	"end_of_stream",
])("an empty clean native stop %s is preserved", (reason) => {
	const message = fauxAssistantMessage([], { stopReason: "stop" });
	flagOpenRouterEmptyStop(message, reason);
	expect(message.stopReason).toBe("stop");
	expect(message).not.toHaveProperty("errorMessage");
});

test("visible text and tool calls keep a completed turn successful", () => {
	for (const message of [
		fauxAssistantMessage("Done"),
		fauxAssistantMessage([{ type: "toolCall", id: "call-1", name: "inspect", arguments: {} }]),
	]) {
		flagOpenRouterEmptyStop(message, "MALFORMED_RESPONSE");
		expect(message.stopReason).toBe("stop");
	}
	const failed = fauxAssistantMessage([], { stopReason: "error", errorMessage: "Already failed" });
	flagOpenRouterEmptyStop(failed, "OTHER");
	expect(failed.errorMessage).toBe("Already failed");
});
