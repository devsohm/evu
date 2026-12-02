import { expect, test } from "vitest";
import { transformMessages } from "../src/api/shared/transform-messages.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { Message, Model } from "../src/types.ts";

const model: Model<"openai-responses"> = {
	id: "input-order",
	name: "Input order",
	provider: "openai",
	api: "openai-responses",
	baseUrl: "https://provider.invalid",
	input: ["text", "image"],
	reasoning: false,
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

test("normalization admits all content before reading image support, including an empty history", () => {
	const events: string[] = [];
	const history: Message[] = ["first", "second"].map((text) => ({
		role: "user",
		timestamp: 1,
		get content() {
			events.push(text);
			return text;
		},
	}));
	const selected: typeof model = {
		...model,
		get input(): ("text" | "image")[] {
			events.push("capabilities");
			return ["text", "image"];
		},
	};
	for (const messages of [[], history]) {
		events.length = 0;
		const output = transformMessages(messages, selected);
		expect(events).toEqual(messages.length ? ["first", "second", "capabilities"] : ["capabilities"]);
		expect(output).toHaveLength(messages.length);
		for (const [index, message] of messages.entries()) expect(output[index]).toBe(message);
	}
});

test("image downgrade finishes before a caller's tool-ID normalization callback runs", () => {
	const events: string[] = [];
	const output = transformMessages(
		[
			fauxAssistantMessage([{ type: "toolCall", id: "old", name: "inspect", arguments: {} }]),
			{
				role: "user",
				timestamp: 1,
				get content() {
					events.push("image-content");
					return [{ type: "image" as const, data: "AQID", mimeType: "image/png" }];
				},
			},
		],
		{ ...model, input: ["text"] },
		() => {
			events.push("tool-id");
			return "translated";
		},
	);
	expect(events.filter((event) => event === "tool-id")).toHaveLength(1);
	expect(events.indexOf("tool-id")).toBeGreaterThan(events.lastIndexOf("image-content"));
	expect(output).toContainEqual({
		role: "user",
		timestamp: 1,
		content: [{ type: "text", text: "(image omitted: model does not support images)" }],
	});
	expect(output).toContainEqual(expect.objectContaining({ role: "toolResult", toolCallId: "translated" }));
});
