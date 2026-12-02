import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall, Type } from "@evu/ai";
import { openNodeSqliteJournalBackend } from "@evu/engine/sqlite/node";
import { describe, expect, it } from "vitest";
import { createEvu, defineExtension, defineTool } from "../src/index.ts";

describe("@evu/agent pluggable engine head-to-head benchmark", () => {
	it.each([
		{ name: "direct SQLite NORMAL", durable: false, synchronous: "NORMAL" },
		{ name: "durable SQLite NORMAL", durable: true, synchronous: "NORMAL" },
		{ name: "durable SQLite FULL", durable: true, synchronous: "FULL" },
	] as const)(
		"measures 20 warmed tool-calling turns with $name",
		async ({ name, durable, synchronous }) => {
			const directory = await mkdtemp(path.join(tmpdir(), "evu-agent-bench-"));
			const warmup = 2;
			const turns = 20;
			const models = createModels();
			const faux = fauxProvider({ provider: "faux", models: [{ id: "faux-1" }], tokensPerSecond: 1_000_000 });
			models.setProvider(faux.provider);
			faux.setResponses(
				Array.from({ length: warmup + turns }, (_, value) => [
					fauxAssistantMessage([fauxToolCall("inc", { value }, { id: `c${value}` })], { stopReason: "toolUse" }),
					fauxAssistantMessage(`Result ${value + 1}`),
				]).flat(),
			);
			const calls: number[] = [];
			const extension = defineExtension({
				name: "inc",
				tools: [
					defineTool({
						name: "inc",
						description: "Increments a value",
						parameters: Type.Object({ value: Type.Number() }),
						async execute({ value }) {
							calls.push(value);
							return { output: [{ type: "text", text: String(value + 1) }] };
						},
					}),
				],
			});

			try {
				const backend = await openNodeSqliteJournalBackend(path.join(directory, "agent.sqlite"), { synchronous });
				try {
					const evu = await createEvu({
						models,
						model: { provider: "faux", modelId: "faux-1" },
						extensions: [extension],
						storage: backend,
						durable,
					});
					try {
						const conversation = await evu.createConversation();
						for (let i = 0; i < warmup; i++) await evu.prompt(conversation, `Warmup ${i}`);
						const replies: string[] = [];
						const start = performance.now();
						for (let i = 0; i < turns; i++) {
							replies.push((await evu.prompt(conversation, `Increment ${i}`)).text);
						}
						const elapsedMs = performance.now() - start;

						expect(replies).toEqual(Array.from({ length: turns }, (_, i) => `Result ${warmup + i + 1}`));
						expect(calls).toEqual(Array.from({ length: warmup + turns }, (_, i) => i));
						console.info(JSON.stringify({ name, turns, elapsedMs, perTurnMs: elapsedMs / turns }));
					} finally {
						await evu.close();
					}
				} finally {
					await backend.close();
				}
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		},
		30_000,
	);
});
