import assert from "node:assert/strict";
import { createModels, fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, Type } from "@evu/ai";
import { createEvu, defineExtension, defineTool } from "@evu/agent";
import { createDirectEngine, memoryEngine, memoryStore } from "@evu/engine";

function createObservingEngine(inner) {
	const metrics = { streamsCreated: 0, submits: 0, reads: 0 };
	const events = new Proxy(inner.events, {
		get(target, prop, receiver) {
			if (prop === "createStream") {
				return async (streamId, options) => {
					metrics.streamsCreated += 1;
					return target.createStream(streamId, options);
				};
			}
			if (prop === "read") {
				return async (streamId, options) => {
					metrics.reads += 1;
					return target.read(streamId, options);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const execution = new Proxy(inner.execution, {
		get(target, prop, receiver) {
			if (prop === "submit") {
				return async (draft) => {
					metrics.submits += 1;
					return target.submit(draft);
				};
			}
			const value = Reflect.get(target, prop, receiver);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
	const observed = {
		capabilities: inner.capabilities,
		events,
		execution,
		close: () => inner.close?.(),
	};
	return { engine: observed, metrics };
}

const echoExtension = defineExtension({
	name: "echo-demo",
	tools: [
		defineTool({
			name: "echo",
			description: "Echoes a greeting.",
			parameters: Type.Object({ text: Type.String() }),
			execute: async ({ text }) => ({ output: [{ type: "text", text }] }),
		}),
	],
});

async function runOnEngine(label, durable, createTargetEngine) {
	const { engine, metrics } = createObservingEngine(await createTargetEngine());
	const scripted = fauxProvider();
	scripted.setResponses([
		fauxAssistantMessage([fauxToolCall("echo", { text: label }, { id: "e1" })], { stopReason: "toolUse" }),
		fauxAssistantMessage([fauxText(`Answered via ${label}.`)]),
	]);
	const models = createModels();
	models.setProvider(scripted.provider);
	const model = scripted.getModel();

	const evu = await createEvu({
		engine,
		durable,
		models,
		model: { provider: model.provider, modelId: model.id },
		extensions: [echoExtension],
	});
	try {
		const streamId = await evu.createConversation();
		const res = await evu.prompt(streamId, "Echo engine label.");
		assert.equal(res.text, `Answered via ${label}.`);
		assert.equal(evu.durable, durable);
		assert.equal(metrics.streamsCreated, 1);
		assert.equal(metrics.submits, 1);
		assert.ok(metrics.reads > 0);
		return { label, text: res.text, durable: evu.durable, metrics };
	} finally {
		await evu.close();
		await engine.close?.();
	}
}

const results = [
	await runOnEngine("observed-direct-engine", false, async () => createDirectEngine(memoryStore())),
	await runOnEngine("observed-durable-memory-engine", true, () => memoryEngine()),
];

console.log(JSON.stringify({ example: "05-custom-engine", results }));
