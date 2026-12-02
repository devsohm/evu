import { Type, fauxAssistantMessage } from "@evu/ai";
import { createDirectEngine, memoryEngine, memoryStore, type EvuEngine } from "@evu/engine";
import { describe, expect, it } from "vitest";
import { createEvu, defineExtension } from "../src/index.ts";
import { createWorkflowApp, defineWorkflow } from "../src/integrations/workflow.ts";
import { setupModels } from "./helpers/fakes.ts";

async function makeEngine(durable: boolean): Promise<EvuEngine> {
	return durable ? memoryEngine() : createDirectEngine(memoryStore());
}

function handler(name: string, version: number, value: string) {
	return {
		name,
		version,
		async run() {
			return value;
		},
	};
}

function workflow(name: string, version: number, value: string) {
	return defineWorkflow({
		name,
		version,
		input: Type.Null(),
		output: Type.String(),
		handler: handler(name, version, value),
	});
}

describe.each([false, true])("shared engine handler ownership (durable=%s)", (durable) => {
	it("rejects conflicting workflow attachments and keeps unrelated handlers usable", async () => {
		const engine = await makeEngine(durable);
		const first = await createWorkflowApp({ engine, workflows: [workflow("shared", 1, "first")] });
		let closeContender: (() => Promise<void>) | undefined;
		try {
			await expect(
				createWorkflowApp({
					engine,
					workflows: [workflow("staged", 1, "cleanup"), workflow("shared", 2, "contender")],
				}).then((contender) => {
					closeContender = () => contender.close();
					return contender;
				}),
			).rejects.toThrow('Handler "shared" is already registered');
			expect(engine.execution.getHandlerInfo?.("staged")).toBeUndefined();

			const unrelated = await createWorkflowApp({ engine, workflows: [workflow("unrelated", 1, "other")] });
			try {
				await expect((await unrelated.start("unrelated", null)).join(AbortSignal.timeout(1000))).resolves.toEqual({
					status: "completed",
					value: "other",
				});
			} finally {
				await unrelated.close();
			}

			await expect((await first.start("shared", null)).join(AbortSignal.timeout(1000))).resolves.toEqual({
				status: "completed",
				value: "first",
			});
		} finally {
			await closeContender?.();
			await first.close();
			await engine.close?.();
		}
	});

	it("allows explicit replacement and preserves a later raw engine registration on close", async () => {
		const engine = await makeEngine(durable);
		const app = await createWorkflowApp({ engine, workflows: [workflow("shared", 1, "original")] });
		const rawApp = await createWorkflowApp({ engine });
		try {
			const updated = app.registerWorkflow(workflow("shared", 2, "replacement in the same app"));
			await expect((await updated.start("shared", null)).join(AbortSignal.timeout(1000))).resolves.toEqual({
				status: "completed",
				value: "replacement in the same app",
			});

			engine.execution.registerHandler(handler("shared", 2, "replacement on the engine"));
			await app.close();
			expect(engine.execution.getHandlerInfo?.("shared")?.version).toBe(2);
			expect(() => rawApp.registerWorkflow(workflow("shared", 3, "conflicting workflow"))).toThrow(
				'Handler "shared" is already registered',
			);
			await expect((await rawApp.start("shared", null)).join(AbortSignal.timeout(1000))).resolves.toEqual({
				status: "completed",
				value: "replacement on the engine",
			});
		} finally {
			await rawApp.close();
			await app.close();
			await engine.close?.();
		}
	});

	it("rejects a second writable agent without changing the existing agent's model", async () => {
		const engine = await makeEngine(durable);
		const first = setupModels();
		const second = setupModels();
		first.faux.setResponses([fauxAssistantMessage("first agent")]);
		second.faux.setResponses([fauxAssistantMessage("second agent")]);
		const app = await createEvu({ engine, models: first.models, model: first.modelRef });
		let closeContender: (() => Promise<void>) | undefined;
		try {
			await expect(
				createEvu({ engine, models: second.models, model: second.modelRef }).then((contender) => {
					closeContender = () => contender.close();
					return contender;
				}),
			).rejects.toThrow('Handler "ark.agent_turn" is already registered');
			const original = await app.createConversation();
			expect((await app.prompt(original, "Reply from the first agent.")).text).toBe("first agent");
			await app.close();

			const replacement = await createEvu({ engine, models: second.models, model: second.modelRef });
			try {
				const conversation = await replacement.createConversation();
				expect((await replacement.prompt(conversation, "Reply from the second agent.")).text).toBe("second agent");
			} finally {
				await replacement.close();
			}
		} finally {
			await closeContender?.();
			await app.close();
			await engine.close?.();
		}
	});

	it("releases the old extension handler before notifying a listener that re-registers it", async () => {
		const engine = await makeEngine(durable);
		const first = defineExtension({ name: "work", handlers: [handler("work", 1, "first")] });
		const second = defineExtension({ name: "work", handlers: [handler("work", 2, "second")] });
		const evu = await createEvu({ engine, extensions: [first] });
		const observer = await createWorkflowApp({ engine });
		let error: unknown;
		const unsubscribe = evu.registry.onChange(() => {
			if (evu.registry.allExtensions().some((extension) => extension.name === "work")) return;
			try {
				evu.registerExtension(second);
			} catch (caught) {
				error = caught;
			}
		});
		try {
			expect(evu.unregisterExtension(first.name)).toBe(true);
			expect(error).toBeUndefined();
			await expect((await observer.start("work", null)).join(AbortSignal.timeout(1000))).resolves.toEqual({
				status: "completed",
				value: "second",
			});
		} finally {
			unsubscribe();
			await observer.close();
			await evu.close();
			await engine.close?.();
		}
	});
});

it("keeps ownership consistent across failed registrations on an injected driver", async () => {
	const backing = createDirectEngine(memoryStore());
	let rejectedVersion: number | undefined = 1;
	const engine: EvuEngine = {
		...backing,
		execution: {
			...backing.execution,
			getHandlerInfo: undefined,
			isHandlerCurrent: undefined,
			registerHandler(registration) {
				if (registration.version === rejectedVersion) throw new Error("driver rejected registration");
				backing.execution.registerHandler(registration);
			},
		},
	};
	await expect(createWorkflowApp({ engine, workflows: [workflow("shared", 1, "first")] })).rejects.toThrow(
		"driver rejected registration",
	);
	rejectedVersion = undefined;
	const first = await createWorkflowApp({ engine, workflows: [workflow("shared", 1, "first")] });
	const next = await createWorkflowApp({ engine });
	try {
		rejectedVersion = 2;
		expect(() => first.registerWorkflow(workflow("shared", 2, "replacement"))).toThrow("driver rejected registration");
		rejectedVersion = undefined;
		expect(() => next.registerWorkflow(workflow("shared", 2, "next"))).toThrow(
			'Handler "shared" is already registered',
		);
		await expect((await first.start("shared", null)).join(AbortSignal.timeout(1000))).resolves.toEqual({
			status: "completed",
			value: "first",
		});

		await first.close();
		const attached = next.registerWorkflow(workflow("shared", 2, "next"));
		await expect((await attached.start("shared", null)).join(AbortSignal.timeout(1000))).resolves.toEqual({
			status: "completed",
			value: "next",
		});
	} finally {
		await next.close();
		await first.close();
		await backing.close?.();
	}
});
