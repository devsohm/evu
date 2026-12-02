import { Type, fauxAssistantMessage, fauxToolCall } from "@evu/ai";
import { InlineCodemodeSandbox, loadQuickJSWasm } from "@evu/codemode";
import type { JsonValue } from "@evu/core/json";
import { createDirectEngine, createEngine, MemoryJournalBackend } from "@evu/engine";
import { expect, test } from "vitest";
import { createEvu, defineTool } from "../src/index.ts";
import { createCodemodeExtension } from "../src/integrations/codemode.ts";
import { setupFaux } from "./helpers/fakes.ts";

for (const durable of [false, true]) {
	test.each(["timeout", "aborted"] as const)(
		`Code Mode settles a pending custom global after %s (${durable ? "durable" : "direct"})`,
		async (kind) => {
			const sandbox = new InlineCodemodeSandbox({ wasm: await loadQuickJSWasm() });
			const entered = Promise.withResolvers<AbortSignal>();
			const release = Promise.withResolvers<void>();
			const stopped = Promise.withResolvers<string | undefined>();
			const start = sandbox.start.bind(sandbox);
			sandbox.start = (code, options) => {
				const run = start(code, options);
				void run.result.then((outcome) => stopped.resolve(outcome.ok ? undefined : outcome.error.kind), stopped.reject);
				return run;
			};
			const { models, faux, modelRef } = setupFaux();
			const marker = defineTool({
				name: "save_marker",
				description: "Record a fixture value",
				parameters: Type.Object({}),
				callers: ["codemode"],
				replay: "safe",
				async execute(_args, api) {
					await api.compareAndSetRecord("fixture", "marker", null, "saved");
					return { structured: "saved" };
				},
			});
			const evu = await createEvu({
				durable,
				models,
				model: modelRef,
				extensions: [
					{ name: "fixture", tools: [marker] },
					createCodemodeExtension({
						sandbox,
						models: false,
						globals: [
							{
								name: "held",
								execute(_args, _api, signal) {
									entered.resolve(signal);
									return release.promise;
								},
							},
						],
					}),
				],
			});
			try {
				const conversation = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall("codemode", {
								code: "await tools.save_marker({}); return await held();",
								timeoutMs: kind === "timeout" ? 500 : 3_000,
							}),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("Finished"),
				]);
				const submission = await evu.submit(conversation, "Call the fixture");
				const hostSignal = await entered.promise;
				if (kind === "aborted") await evu.abort(conversation);
				expect(await stopped.promise).toBe(kind);
				const receipt = await submission.wait(AbortSignal.timeout(1_000));
				expect(receipt.state).toBe(kind === "timeout" ? "done" : "unanswered");
				expect(hostSignal.aborted).toBe(true);
				await evu.waitForIdle(conversation, AbortSignal.timeout(1_000));
				expect(await evu.events.getRecord("fixture", "marker")).toMatchObject({ value: "saved", version: 1 });
				release.reject(new Error("The host callback rejected after the turn settled"));
				await new Promise<void>((resolve) => setImmediate(resolve));
				const toolResult = (await evu.view(conversation)).messages.find(
					(message) => message.role === "toolResult" && message.toolName === "codemode",
				);
				expect(toolResult).toMatchObject({
					isError: true,
					content: expect.arrayContaining([
						{
							type: "text",
							text: expect.stringContaining(kind === "timeout" ? "Script error (timeout)" : "Tool cancelled"),
						},
					]),
				});
			} finally {
				release.resolve();
				await evu.close();
				await sandbox.close();
			}
		},
	);

	test(`Code Mode retains parent cancellation when a pending replay read later fails (${durable ? "durable" : "direct"})`, async () => {
		const backend = new MemoryJournalBackend();
		const getRecord = backend.events.getRecord.bind(backend.events);
		const entered = Promise.withResolvers<void>(),
			release = Promise.withResolvers<void>();
		const interrupted = Promise.withResolvers<unknown>();
		const lateFailure = new Error("Replay storage failed after cancellation");
		backend.events.getRecord = async <T extends JsonValue>(namespace: string, key: string) => {
			if (namespace === "ark.codemode.fingerprint") {
				entered.resolve();
				await release.promise;
				throw lateFailure;
			}
			return getRecord<T>(namespace, key);
		};
		const engine = durable ? await createEngine(backend) : createDirectEngine(backend.events);
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		const start = sandbox.start.bind(sandbox);
		sandbox.start = (code, options) => {
			const signal = options.signal;
			signal?.addEventListener("abort", () => interrupted.resolve(signal.reason), { once: true });
			return start(code, options);
		};
		const { models, faux, modelRef } = setupFaux();
		let effects = 0;
		const evu = await createEvu({
			engine,
			models,
			model: modelRef,
			extensions: [
				createCodemodeExtension({
					sandbox,
					models: false,
					globals: [
						{
							name: "effect",
							async execute() {
								effects++;
								return 1;
							},
						},
					],
				}),
			],
		});
		try {
			const conversation = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("codemode", { code: "return await effect();" })], { stopReason: "toolUse" }),
			]);
			const pending = evu.prompt(conversation, "Start the script");
			await entered.promise;
			const stopping = evu.abort(conversation);
			const reason = await interrupted.promise;
			release.resolve();
			const [result] = await Promise.all([pending, stopping]);
			expect(reason).toBeDefined();
			expect(reason).not.toBe(lateFailure);
			expect(JSON.stringify(result.view.messages)).not.toContain(lateFailure.message);
			expect(effects).toBe(0);
		} finally {
			release.resolve();
			await evu.close();
			await sandbox.close();
			await engine.close?.();
		}
	});

	for (const phase of ["fingerprint", "idle", "order"]) {
		test(`Code Mode reports ${phase} storage failure without a late call (${durable ? "durable" : "direct"})`, async () => {
			const backend = new MemoryJournalBackend();
			const failure = new Error(`Code Mode ${phase} storage unavailable`);
			const getRecord = backend.events.getRecord.bind(backend.events);
			backend.events.getRecord = async <T extends JsonValue>(namespace: string, key: string) => {
				if (namespace === `ark.codemode.${phase}`) throw failure;
				return getRecord<T>(namespace, key);
			};
			const engine = durable ? await createEngine(backend) : createDirectEngine(backend.events);
			const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
			const { models, faux, modelRef } = setupFaux();
			const called: string[] = [];
			const evu = await createEvu({
				engine,
				models,
				model: modelRef,
				extensions: [
					createCodemodeExtension({
						sandbox,
						models: false,
						globals: [
							{
								name: "first",
								async execute() {
									called.push("first");
									return 7;
								},
							},
							{
								name: "second",
								async execute() {
									called.push("second");
									return 9;
								},
							},
						],
					}),
				],
			});
			try {
				const conversation = await evu.createConversation();
				faux.setResponses([
					fauxAssistantMessage(
						[
							fauxToolCall("codemode", {
								code: '// @options: {"timeout_ms":500}\nstore("incomplete", 1); await first(); await second(); return "done";',
							}),
						],
						{ stopReason: "toolUse" },
					),
					fauxAssistantMessage("done"),
				]);
				const result = await evu.prompt(conversation, "Run the two calls");
				const toolResult = result.view.messages.find((message) => message.role === "toolResult");
				expect(toolResult?.role).toBe("toolResult");
				if (toolResult?.role !== "toolResult") throw new Error("Missing tool result");
				expect(toolResult.isError).toBe(true);
				const text = toolResult.content
					.filter((block) => block.type === "text")
					.map((block) => block.text)
					.join("\n");
				expect(text).toContain(failure.message);
				expect(text).not.toContain("Script error (timeout)");
				expect(called).not.toContain("second");
				if (phase === "fingerprint") expect(called).toEqual([]);
				if (phase === "order") expect(called).toEqual(["first"]);
				await evu.waitForIdle(conversation);
				expect(await backend.events.getSnapshot(conversation, "ark.codemode.store")).toBeUndefined();
			} finally {
				await evu.close();
				await sandbox.close();
				await engine.close?.();
			}
		});
	}

	test(`Code Mode keeps successful delivery order (${durable ? "durable" : "direct"})`, async () => {
		const backend = new MemoryJournalBackend();
		const engine = durable ? await createEngine(backend) : createDirectEngine(backend.events);
		const sandbox = new InlineCodemodeSandbox({ wasm: loadQuickJSWasm() });
		const { models, faux, modelRef } = setupFaux();
		const first = Promise.withResolvers<number>(),
			second = Promise.withResolvers<number>();
		const started = Promise.withResolvers<void>();
		let calls = 0;
		const evu = await createEvu({
			engine,
			models,
			model: modelRef,
			extensions: [
				createCodemodeExtension({
					sandbox,
					models: false,
					globals: [
						{
							name: "wait",
							async execute(args) {
								if (++calls === 2) started.resolve();
								return typeof args === "object" && args !== null && "id" in args && args.id === 1
									? first.promise
									: second.promise;
							},
						},
					],
				}),
			],
		});
		try {
			const conversation = await evu.createConversation();
			faux.setResponses([
				fauxAssistantMessage(
					[
						fauxToolCall("codemode", {
							code: "const order = []; await Promise.all([wait({id:1}).then(v => order.push(v)), wait({id:2}).then(v => order.push(v))]); return order;",
						}),
					],
					{ stopReason: "toolUse" },
				),
				fauxAssistantMessage("done"),
			]);
			const pending = evu.prompt(conversation, "Complete the second call first");
			await started.promise;
			second.resolve(2);
			await expect.poll(async () => (await backend.events.listRecords("ark.codemode.order"))[0]?.value).toEqual([2]);
			first.resolve(1);
			const result = await pending;
			const toolResult = result.view.messages.find((message) => message.role === "toolResult");
			expect(toolResult?.role === "toolResult" && toolResult.content).toContainEqual({ type: "text", text: "[2,1]" });
			expect((await backend.events.listRecords("ark.codemode.order"))[0]?.value).toEqual([2, 1]);
		} finally {
			first.resolve(1);
			second.resolve(2);
			await evu.close();
			await sandbox.close();
			await engine.close?.();
		}
	});
}
