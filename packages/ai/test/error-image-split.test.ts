import { expect, test } from "vitest";
import { splitErrorToolResultImages } from "../src/api/shared/transform-messages.ts";
import type { ToolResultMessage } from "../src/types.ts";

test("error-image splits serialize content, caption and images without changing the source result", () => {
	const result: ToolResultMessage = {
		role: "toolResult",
		toolCallId: "call",
		toolName: "preview",
		isError: true,
		timestamp: 1,
		content: [
			{ type: "text", text: "Failed preview" },
			{ type: "image", mimeType: "image/png", data: "AA==" },
			{ type: "image", mimeType: "image/webp", data: "AQ==" },
		],
	};
	const before = structuredClone(result);
	const split = splitErrorToolResultImages(result);
	if (!split) throw new Error("Expected error images to be separated");
	expect(Object.keys(split)).toEqual(["content", "caption", "images"]);
	expect(split.content).toEqual([
		{ type: "text", text: "Failed preview" },
		{ type: "text", text: "(image attached after the tool results)" },
	]);
	expect(split.images).toEqual(result.content.slice(1));
	expect(result).toEqual(before);
	expect(splitErrorToolResultImages({ ...result, isError: false })).toBeUndefined();
});
