import assert from "node:assert/strict";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, Type } from "@evu/ai";
import { createEvu, defineExtension, defineTool, section, ToolResultEntry } from "@evu/agent";
import { memoryEngine } from "@evu/engine";

const scripted = fauxProvider();
const models = createModels();
models.setProvider(scripted.provider);
const model = scripted.getModel();

const mathExtension = defineExtension({
	name: "math-demo",
	sections: [
		section({
			key: "instructions",
			render: () => "Always use the multiply tool for arithmetic.",
		}),
	],
	tools: [
		defineTool({
			name: "multiply",
			description: "Multiplies two numbers.",
			parameters: Type.Object({ a: Type.Number(), b: Type.Number() }),
			structuredOutputSchema: Type.Object({ product: Type.Number() }),
			execute: async ({ a, b }) => ({
				structured: { product: a * b },
				output: [{ type: "text", text: String(a * b) }],
			}),
		}),
	],
	toolHooks: [
		{
			beforeTool(call) {
				if (call.name === "multiply") return { decision: "allow" };
				return undefined;
			},
			afterTool(_call, result) {
				return {
					...result,
					diagnostics: [
						...(result.diagnostics ?? []),
						{ severity: "info", code: "audited", message: "multiply verified" },
					],
				};
			},
		},
	],
});

const engine = await memoryEngine();
const evu = await createEvu({
	engine,
	models,
	model: { provider: model.provider, modelId: model.id },
	extensions: [mathExtension],
});

let sub;
try {
	const streamId = await evu.createConversation();
	const streamedChunks = [];
	sub = evu.subscribe(streamId, {
		onStreamEvent(ev) {
			if (ev.type === "text_delta") streamedChunks.push(ev.text);
		},
	});

	scripted.setResponses([
		fauxAssistantMessage([fauxToolCall("multiply", { a: 6, b: 7 }, { id: "c1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText("6 * 7 = 42.")]),
	]);

	const turn1 = await evu.prompt(streamId, "What is 6 * 7?");
	assert.equal(turn1.text, "6 * 7 = 42.");
	assert.ok(streamedChunks.length > 0, "Expected streamed text_delta chunks");
	const toolResultEv = turn1.view.events.find((ev) => ToolResultEntry.is(ev));
	assert.ok(toolResultEv, "Expected committed ToolResultEntry");
	assert.ok(
		ToolResultEntry.decode(toolResultEv).data.diagnostics?.some((d) => d.code === "audited"),
		"Expected afterTool audited diagnostic",
	);

	const forkId = await evu.forkConversation(streamId, turn1.view.atSeq);
	scripted.setResponses([fauxAssistantMessage([fauxText("Branched follow-up answer.")])]);
	const forkTurn = await evu.prompt(forkId, "Explore an alternative path.");
	assert.equal(forkTurn.text, "Branched follow-up answer.");

	console.log(
		JSON.stringify({
			example: "01-basic-agent",
			turn1: turn1.text,
			forkTurn: forkTurn.text,
			streamedChunks: streamedChunks.length,
		}),
	);
} finally {
	sub?.unsubscribe();
	await evu.close();
	await engine.close();
}
