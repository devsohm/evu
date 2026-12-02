import { expect, test } from "vitest";
import { stream as completionsStream } from "../src/api/openai/completions.ts";
import { stream as responsesStream } from "../src/api/openai/responses.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { Message, Model, ToolCall } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const responsesModel: Model<"openai-responses"> = {
	id: "offline",
	name: "Offline",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://provider.invalid/v1",
	input: ["text"],
	reasoning: false,
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const completionsModel: Model<"openai-completions"> = { ...responsesModel, api: "openai-completions" };
interface WireItem {
	type?: string;
	role?: string;
	id?: string;
	call_id?: string;
	tool_call_id?: string;
	arguments?: string;
	output?: string;
	content?: string;
	tool_calls?: { id: string; function: { arguments: string } }[];
}

test("OpenAI Responses matches each replayed result when a native turn reuses a foreign original ID", async () => {
	const id = "call_original_|fc_original";
	const call: ToolCall = { type: "toolCall", id, name: "lookup", arguments: {} };
	const result = (text: string): Message => ({
		role: "toolResult",
		toolCallId: id,
		toolName: call.name,
		content: [{ type: "text", text }],
		isError: false,
		timestamp: 1,
	});
	const source = fauxAssistantMessage(call, { stopReason: "toolUse" });
	const history = normalizeContext({
		messages: [
			source,
			result("first"),
			{ ...source, api: responsesModel.api, provider: responsesModel.provider, model: responsesModel.id },
			result("second"),
		],
	});
	let input: WireItem[] = [];
	const response = await responsesStream(responsesModel, history, {
		apiKey: "offline",
		maxRetries: 0,
		fetch: async (_url, init) => {
			input = JSON.parse(String(init?.body)).input;
			return new Response('data: {"type":"response.completed","response":{"id":"terminal","status":"completed"}}\n\n');
		},
	}).result();
	expect(response.stopReason).toBe("stop");
	expect(input.filter((item) => item.type === "function_call").map((item) => item.call_id)).toEqual([
		"call_original",
		"call_original_",
	]);
	expect(input.filter((item) => item.type === "function_call_output")).toEqual([
		{ type: "function_call_output", call_id: "call_original", output: "first" },
		{ type: "function_call_output", call_id: "call_original_", output: "second" },
	]);
});

for (const family of ["responses", "completions"] as const) {
	test.each(["distinct", "collision", "composite", "sanitized-empty", "nullable-history"] as const)(
		`${family} preserves distinct replay calls and matching results for %s IDs`,
		async (scenario) => {
			const ids =
				scenario === "distinct" || scenario === "nullable-history"
					? ["first", "second"]
					: scenario === "sanitized-empty"
						? [".|", "?|"]
						: scenario === "composite"
							? ["look.up|same", "look_up|same"]
							: family === "responses"
								? ["lookup.first", "lookup_first"]
								: ["a".repeat(40) + "1", "a".repeat(40) + "2"];
			const nativeId =
				scenario === "composite" && family === "responses"
					? "native|fc_stable"
					: scenario === "collision"
						? family === "responses"
							? "lookup_first_1"
							: "a".repeat(38) + "_1"
						: "native";
			const calls: ToolCall[] = [...ids, nativeId].map((id, index) => ({
				type: "toolCall",
				id,
				name: "lookup",
				arguments: { which: index + 1 },
			}));
			const resultFor = (call: ToolCall, index: number): Message => ({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: `result-${index + 1}` }],
				isError: false,
				timestamp: 1,
			});
			const input = {
				messages: [
					fauxAssistantMessage(calls.slice(0, 2)),
					...calls.slice(0, 2).map(resultFor),
					{
						...fauxAssistantMessage([calls[2]!]),
						api: family === "responses" ? responsesModel.api : completionsModel.api,
						provider: "openai",
						model: "offline",
					},
					resultFor(calls[2]!, 2),
					{ role: "user", content: "Continue", timestamp: 2 },
				],
			};
			const history = normalizeContext(
				scenario === "nullable-history"
					? JSON.parse(
							JSON.stringify({ messages: [fauxAssistantMessage([]), ...input.messages] }, (key, value) =>
								key === "content" && Array.isArray(value) && !value.length ? null : value,
							),
						)
					: input,
			);
			const before = structuredClone(history),
				bodies: string[] = [];
			const fetch: typeof globalThis.fetch = async (_url, init) => {
				bodies.push(String(init?.body));
				const terminal =
					family === "responses"
						? { type: "response.completed", response: { id: "terminal", status: "completed" } }
						: { choices: [{ delta: { content: "Ready" }, finish_reason: "stop" }] };
				return new Response(`data: ${JSON.stringify(terminal)}\n\n`, {
					headers: { "content-type": "text/event-stream" },
				});
			};
			for (let attempt = 0; attempt < 2; attempt++) {
				const options = { apiKey: "offline", maxRetries: 0, fetch };
				const message =
					family === "responses"
						? await responsesStream(responsesModel, history, options).result()
						: await completionsStream(completionsModel, history, options).result();
				expect(message.stopReason).toBe("stop");
			}
			expect(bodies[0]).toBe(bodies[1]);
			expect(history).toEqual(before);
			const wire: { input?: WireItem[]; messages?: WireItem[] } = JSON.parse(bodies[0] ?? "null");
			const serializedCalls =
				family === "responses"
					? (wire.input ?? [])
							.filter((item) => item.type === "function_call")
							.map((item) => ({ id: item.call_id, arguments: item.arguments, itemId: item.id }))
					: (wire.messages ?? [])
							.flatMap((item) => item.tool_calls ?? [])
							.map((item) => ({ id: item.id, arguments: item.function.arguments }));
			const serializedResults =
				family === "responses"
					? (wire.input ?? [])
							.filter((item) => item.type === "function_call_output")
							.map((item) => ({ id: item.call_id, output: item.output }))
					: (wire.messages ?? [])
							.filter((item) => item.role === "tool")
							.map((item) => ({ id: item.tool_call_id, output: item.content }));
			expect(serializedCalls).toHaveLength(3);
			expect(new Set(serializedCalls.map((call) => call.id)).size).toBe(3);
			expect(serializedCalls[2]?.id).toBe(family === "responses" ? nativeId.split("|")[0] : nativeId);
			for (const [index, call] of serializedCalls.entries()) {
				expect(call.id).toMatch(new RegExp(`^[a-zA-Z0-9_-]{1,${family === "responses" ? 64 : 40}}$`));
				expect(JSON.parse(call.arguments ?? "null")).toEqual({ which: index + 1 });
				expect(serializedResults[index]).toEqual({ id: call.id, output: `result-${index + 1}` });
			}
			if (family === "responses" && scenario === "composite") {
				const items = (wire.input ?? []).filter((item) => item.type === "function_call").map((item) => item.id);
				expect(new Set(items).size).toBe(3);
				expect(items[2]).toBe("fc_stable");
			}
		},
	);
}
