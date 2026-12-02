import { InMemoryTelemetryContext } from "@evu/telemetry";
import { expect, test } from "vitest";
import { createModels, createProvider } from "../src/model-registry.ts";
import { fauxAssistantMessage, fauxToolCall } from "../src/providers/faux.ts";
import type { Model } from "../src/types.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";

test("a complete tool event without argument deltas records metadata without retaining its arguments", async () => {
	const model: Model<"local"> = {
		id: "complete-tool",
		name: "Complete tool",
		api: "local",
		provider: "local",
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		contextWindow: 1000,
		maxTokens: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const recorder = new InMemoryTelemetryContext();
	const call = fauxToolCall("read", { path: "private-file.txt" }, { id: "read-1" });
	const message = fauxAssistantMessage([call], { stopReason: "toolUse" });
	const respond = () => {
		const stream = new AssistantMessageEventStream();
		stream.push({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message });
		stream.push({ type: "done", reason: "toolUse", message });
		stream.end(message);
		return stream;
	};
	const models = createModels();
	models.setProvider(
		createProvider({
			id: "local",
			models: [model],
			auth: { apiKey: { name: "Local", resolve: async () => ({ auth: {} }) } },
			api: { stream: respond, streamSimple: respond },
		}),
	);
	await recorder.startSpan({ name: "caller" }, async (telemetry) => {
		expect(await models.complete(model, { messages: [] }, { telemetry })).toBe(message);
	});
	const request = recorder.getSpans().find((span) => span.name === "evu.ai.request");
	expect(request?.events).toEqual([
		{ name: "evu.ai.first_chunk", attributes: {} },
		{ name: "evu.ai.block", attributes: { type: "tool_call", index: 0, chars: 0, tool: "read" } },
	]);
	expect(request?.attributes.stop).toBe("toolUse");
	expect(JSON.stringify(recorder.getSpans())).not.toContain("private-file.txt");
});
