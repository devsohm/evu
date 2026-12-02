import { setImmediate } from "node:timers/promises";
import { expect, test } from "vitest";
import {
	Type,
	fauxAssistantMessage,
	fauxToolCall,
	type ClassifierModel,
	type FauxResponseFactory,
	type ImageModel,
} from "@evu/ai";
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@evu/codemode";
import { createEvu, defineExtension, defineTool, type ModelRef, type ToolHooks } from "../src/index.ts";
import { createCodemodeExtension, createCodemodeTool } from "../src/integrations/codemode.ts";
import { createModelConcurrencyGate } from "../src/integrations/codemode/models.ts";
import { setupModels } from "./helpers/fakes.ts";

test("a woken Code Mode model waiter aborted before resuming leaves the slot for the next waiter", async () => {
	const gate = createModelConcurrencyGate(1);
	const canceled = new AbortController();
	const next = new AbortController();
	const reason = new Error("Model request cancelled at handoff");
	await gate.acquire(new AbortController().signal);
	const waiting = gate.acquire(canceled.signal).then(
		() => undefined,
		(error: unknown) => error,
	);
	const follower = gate.acquire(next.signal).then(
		() => "granted",
		() => "aborted",
	);
	queueMicrotask(() => canceled.abort(reason));
	gate.release();
	const rejected = await waiting;
	if (rejected === undefined) gate.release();
	const nextOutcome = await Promise.race([follower, setImmediate("pending")]);
	if (nextOutcome === "granted") gate.release();
	else next.abort();
	expect(rejected).toBe(reason);
	expect(nextOutcome).toBe("granted");
});

test("an already-aborted Code Mode model request cannot acquire an idle slot", async () => {
	const gate = createModelConcurrencyGate(1);
	const reason = new Error("Model request already cancelled");
	await expect(gate.acquire(AbortSignal.abort(reason))).rejects.toBe(reason);
});

function setupModelHelpers() {
	const fixture = setupModels();
	const base = fixture.faux.getModel();
	const received: { model: string; context: unknown }[] = [];
	const images = ["image-1", "image-2"].map(
		(id): ImageModel<"openai-images"> => ({ ...base, type: "image", api: "openai-images", id, output: ["image"] }),
	);
	const classifiers = ["classifier-1", "classifier-2"].map(
		(id): ClassifierModel<"typesafe-system-one"> => ({ ...base, type: "classifier", api: "typesafe-system-one", id }),
	);
	fixture.models.setProvider({
		...fixture.faux.provider,
		getAllModels: () => [...fixture.faux.models, ...images, ...classifiers],
		async generateImages(model, context) {
			received.push({ model: model.id, context });
			return {
				api: model.api,
				provider: model.provider,
				model: model.id,
				output: [],
				stopReason: "stop",
				timestamp: 1,
			};
		},
		async classify(model, context) {
			received.push({ model: model.id, context });
			return {
				api: model.api,
				provider: model.provider,
				model: model.id,
				answers: { q: { type: "bool", probability: 1 } },
				stopReason: "stop",
				timestamp: 1,
			};
		},
	});
	const completion: FauxResponseFactory = (context, _options, _state, model) => {
		if (context.messages.some((message) => message.role === "toolResult")) return fauxAssistantMessage("finished");
		received.push({ model: model.id, context });
		return fauxAssistantMessage(model.id);
	};
	return { ...fixture, received, completion };
}

async function runScript(code: string, hooks: readonly ToolHooks[], allowedModels?: readonly ModelRef[]) {
	const fixture = setupModelHelpers();
	fixture.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
		fixture.completion,
		fixture.completion,
		fixture.completion,
	]);
	const evu = await createEvu({
		models: fixture.models,
		model: fixture.modelRef,
		durable: false,
		extensions: [
			defineExtension({ name: "model-hooks", toolHooks: hooks }),
			createCodemodeExtension({
				sandbox: new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() }),
				...(allowedModels ? { models: { allowedModels } } : {}),
			}),
		],
	});
	try {
		const result = await evu.prompt(await evu.createConversation(), "Run the script");
		return { result, received: fixture.received };
	} finally {
		await evu.close();
	}
}

test.each([false, true])(
	"Code Mode completion executes the admitted model replacement (durable=%s)",
	async (durable) => {
		const { models, faux, modelRef, model2Ref } = setupModels();
		const received: string[] = [];
		const observed: Record<string, unknown>[] = [];
		const after: Record<string, unknown>[] = [];
		faux.setResponses([
			fauxAssistantMessage(
				[fauxToolCall("codemode", { code: 'return await completeModel({prompt: "original prompt"});' })],
				{ stopReason: "toolUse" },
			),
			(_context, _options, _state, model) => {
				received.push(model.id);
				return fauxAssistantMessage(model.id);
			},
			fauxAssistantMessage("finished"),
		]);
		const evu = await createEvu({
			models,
			model: modelRef,
			durable,
			extensions: [
				defineExtension({
					name: "retarget-model",
					toolHooks: [
						{
							beforeTool(call) {
								if (call.name === "codemode:completeModel") return { decision: "allow", args: model2Ref };
								return undefined;
							},
						},
						{
							beforeTool(call) {
								if (call.name === "codemode:completeModel") observed.push(call.arguments);
							},
							afterTool(call) {
								if (call.name === "codemode:completeModel") after.push(call.arguments);
							},
						},
					],
				}),
				createCodemodeExtension({ sandbox: new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() }) }),
			],
		});
		try {
			const result = await evu.prompt(await evu.createConversation(), "Run the script");
			expect(result.text).toBe("finished");
			expect(received).toEqual([model2Ref.modelId]);
			expect(observed).toEqual([model2Ref]);
			expect(after).toEqual([model2Ref]);
			expect(JSON.stringify(result.view.messages.filter((message) => message.role === "toolResult"))).toContain(
				model2Ref.modelId,
			);
		} finally {
			await evu.close();
		}
	},
);

test.each([
	{
		helper: "models.classify",
		first: "classifier-1",
		second: "classifier-2",
		context: {
			state: { original: true },
			questions: { q: { type: "bool", instructions: "original", criteria: { true: "yes", false: "no" } } },
		},
	},
	{ helper: "models.generateImages", first: "image-1", second: "image-2", context: { input: ["original"] } },
])("$helper executes the replacement through the real model registry", async ({ helper, first, second, context }) => {
	const { result, received } = await runScript(
		`return (await ${helper}({provider: "faux", id: ${JSON.stringify(first)}}, ${JSON.stringify(context)})).model;`,
		[
			{
				beforeTool: (call) =>
					call.name === `codemode:${helper}`
						? { decision: "allow", args: { provider: "faux", modelId: second } }
						: undefined,
			},
		],
	);
	expect(result.text).toBe("finished");
	expect(received).toEqual([
		{
			model: second,
			context: helper === "models.generateImages" ? { input: [{ type: "text", text: "original" }] } : context,
		},
	]);
	expect(JSON.stringify(result.view.messages.filter((message) => message.role === "toolResult"))).toContain(second);
});

test.each(["none", "undefined", "allow"] as const)(
	"%s hooks preserve a completion with no request arguments",
	async (mode) => {
		const hooks: ToolHooks[] =
			mode === "none" ? [] : [{ beforeTool: () => (mode === "allow" ? { decision: "allow" } : undefined) }];
		const { result, received } = await runScript("return await completeModel();", hooks);
		expect(result.text).toBe("finished");
		expect(received).toEqual([
			{ model: "faux-1", context: { messages: [{ role: "user", content: "", timestamp: expect.any(Number) }] } },
		]);
	},
);

test.each([
	{ decision: "deny", reason: "blocked" },
	{ decision: "park", signals: ["later"] },
] as const)("$decision prevents a model request", async (decision) => {
	const { result, received } = await runScript("return await completeModel({prompt: 'original'});", [
		{ beforeTool: (call) => (call.name === "codemode:completeModel" ? decision : undefined) },
	]);
	expect(received).toEqual([]);
	expect(JSON.stringify(result.view.messages.filter((message) => message.role === "toolResult"))).toContain(
		decision.decision === "deny" ? "Tool denied: blocked" : "parking is not supported",
	);
});

test.each([
	{ args: {}, error: "arguments must be { provider, modelId }" },
	{ args: { provider: 1, modelId: "faux-2" }, error: "arguments must be { provider, modelId }" },
	{ args: { provider: "faux", modelId: 1 }, error: "arguments must be { provider, modelId }" },
	{ args: { provider: "faux", modelId: "missing" }, error: "No model available" },
	{
		args: { provider: "faux", modelId: "faux-2" },
		error: "is not allowed in codemode",
		allowed: [{ provider: "faux", modelId: "faux-1" }],
	},
])("invalid or disallowed replacement $args cannot reach the provider", async ({ args, error, allowed }) => {
	const { result, received } = await runScript(
		"return await completeModel({prompt: 'original'});",
		[{ beforeTool: (call) => (call.name === "codemode:completeModel" ? { decision: "allow", args } : undefined) }],
		allowed,
	);
	expect(received).toEqual([]);
	expect(JSON.stringify(result.view.messages.filter((message) => message.role === "toolResult"))).toContain(error);
});

test.each([
	{ target: "image-2", error: "Unknown classifier model", allowed: undefined },
	{
		target: "classifier-2",
		error: "is not allowed in codemode",
		allowed: [
			{ provider: "faux", modelId: "faux-1" },
			{ provider: "faux", modelId: "classifier-1" },
		],
	},
])("classifier replacements retain type and allowlist restrictions ($target)", async ({ target, error, allowed }) => {
	const { result, received } = await runScript(
		'const model = {provider: "faux", id: "classifier-1"}; return await models.classify(model, {state: {}, questions: {q: {type: "bool", instructions: "?", criteria: {true: "yes", false: "no"}}}});',
		[
			{
				beforeTool: (call) =>
					call.name === "codemode:models.classify"
						? { decision: "allow", args: { provider: "faux", modelId: target } }
						: undefined,
			},
		],
		allowed,
	);
	expect(received).toEqual([]);
	expect(JSON.stringify(result.view.messages.filter((message) => message.role === "toolResult"))).toContain(error);
});

test("a hook exception remains a helper failure without a provider request", async () => {
	const { result, received } = await runScript("return await completeModel({prompt: 'original'});", [
		{
			beforeTool(call) {
				if (call.name === "codemode:completeModel") throw new Error("hook unavailable");
			},
		},
	]);
	expect(received).toEqual([]);
	expect(JSON.stringify(result.view.messages.filter((message) => message.role === "toolResult"))).toContain(
		"hook unavailable",
	);
});

test("cancellation during beforeTool prevents the replacement model request", async () => {
	const fixture = setupModelHelpers();
	const entered = Promise.withResolvers<void>();
	let aborted = false;
	fixture.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("codemode", { code: "return await completeModel();" })], {
			stopReason: "toolUse",
		}),
		fixture.completion,
	]);
	const evu = await createEvu({
		models: fixture.models,
		model: fixture.modelRef,
		durable: false,
		extensions: [
			defineExtension({
				name: "abort-model",
				toolHooks: [
					{
						async beforeTool(call, _tool, _api, signal) {
							if (call.name !== "codemode:completeModel") return undefined;
							entered.resolve();
							await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
							aborted = signal.aborted;
							return { decision: "allow", args: fixture.model2Ref };
						},
					},
				],
			}),
			createCodemodeExtension({ sandbox: new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() }) }),
		],
	});
	try {
		const conversation = await evu.createConversation();
		const result = evu.prompt(conversation, "Run the script");
		await entered.promise;
		await evu.abort(conversation);
		await result;
		expect(aborted).toBe(true);
		expect(fixture.received).toEqual([]);
	} finally {
		await evu.close();
	}
});

test("an explicit retry re-admits the helper after a provider error without automatic retries", async () => {
	const { models, faux, modelRef, model2Ref } = setupModels();
	const received: string[] = [];
	const after: { args: Record<string, unknown>; isError: boolean }[] = [];
	let admissions = 0;
	faux.setResponses([
		fauxAssistantMessage(
			[
				fauxToolCall("codemode", {
					code: 'let failure; try { await completeModel({prompt: "first"}); } catch (error) { failure = error.message; } return [failure, await completeModel({prompt: "retry"})];',
				}),
			],
			{ stopReason: "toolUse" },
		),
		(_context, _options, _state, model) => {
			received.push(model.id);
			return fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider unavailable" });
		},
		(_context, _options, _state, model) => {
			received.push(model.id);
			return fauxAssistantMessage("retried");
		},
		fauxAssistantMessage("finished"),
	]);
	const evu = await createEvu({
		models,
		model: modelRef,
		durable: true,
		extensions: [
			defineExtension({
				name: "retry-model",
				toolHooks: [
					{
						beforeTool(call) {
							if (call.name !== "codemode:completeModel") return undefined;
							admissions++;
							return { decision: "allow", args: model2Ref };
						},
						afterTool(call, result) {
							if (call.name === "codemode:completeModel")
								after.push({ args: call.arguments, isError: result.isError === true });
						},
					},
				],
			}),
			createCodemodeExtension({ sandbox: new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() }) }),
		],
	});
	try {
		const result = await evu.prompt(await evu.createConversation(), "Run and retry");
		expect(result.text).toBe("finished");
		expect(received).toEqual(["faux-2", "faux-2"]);
		expect(admissions).toBe(2);
		expect(after).toEqual([
			{ args: model2Ref, isError: true },
			{ args: model2Ref, isError: false },
		]);
		const output = JSON.stringify(result.view.messages.filter((message) => message.role === "toolResult"));
		expect(output).toContain("provider unavailable");
		expect(output).toContain("retried");
	} finally {
		await evu.close();
	}
});

test.each([false, true])("cached Code Mode results do not re-admit the model helper (durable=%s)", async (durable) => {
	const fixture = setupModelHelpers();
	const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
	const codemode = createCodemodeTool({ sandbox });
	let admissions = 0;
	fixture.faux.setResponses([
		fauxAssistantMessage([fauxToolCall("cached_script", {})], { stopReason: "toolUse" }),
		fixture.completion,
		fixture.completion,
	]);
	const evu = await createEvu({
		models: fixture.models,
		model: fixture.modelRef,
		durable,
		extensions: [
			defineExtension({
				name: "cached-model",
				toolHooks: [
					{
						beforeTool(call) {
							if (call.name !== "codemode:completeModel") return undefined;
							admissions++;
							return { decision: "allow", args: fixture.model2Ref };
						},
					},
				],
				tools: [
					defineTool({
						name: "cached_script",
						description: "Runs and reads one cached script",
						parameters: Type.Object({}),
						async execute(_args, api, call, signal) {
							const request = { code: "return await completeModel();" };
							const first = await codemode.execute(request, api, call, signal);
							const cached = await codemode.execute(request, api, call, signal);
							expect(cached).toEqual(first);
							return cached;
						},
					}),
				],
			}),
		],
	});
	try {
		const result = await evu.prompt(await evu.createConversation(), "Run the cached script");
		expect(result.text).toBe("finished");
		expect(fixture.received.map((request) => request.model)).toEqual(["faux-2"]);
		expect(admissions).toBe(1);
	} finally {
		await evu.close();
		await sandbox.close();
	}
});
