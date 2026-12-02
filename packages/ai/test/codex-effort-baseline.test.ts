import { expect, it } from "vitest";
import { stream } from "../src/api/openai/codex-responses.ts";
import type { Message, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"openai-codex-responses"> = {
	id: "effort-model",
	name: "Effort model",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://model.invalid",
	reasoning: true,
	input: ["text"],
	contextWindow: 10000,
	maxTokens: 1000,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	compat: { supportsMidConvoEffort: true },
};
const apiKey = `a.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "offline" } }))}.b`;
const fetch = async () =>
	new Response(
		[
			{
				type: "response.output_item.done",
				output_index: 0,
				item: {
					type: "message",
					id: "answer",
					role: "assistant",
					status: "completed",
					content: [{ type: "output_text", text: "Ready", annotations: [] }],
				},
			},
			{ type: "response.done", response: { id: "reply", status: "completed" } },
		]
			.map((event) => `data: ${JSON.stringify(event)}\n\n`)
			.join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);

it("pins the starting effort and adds transcript updates only when that effort changes", async () => {
	const bodies: unknown[] = [];
	const messages: Message[] = [];
	for (const reasoningEffort of ["high", "high", "low", "low"] as const) {
		messages.push({ role: "user", content: "Continue", timestamp: 1 });
		const reply = await stream(model, normalizeContext({ messages }), {
			apiKey,
			fetch,
			transport: "sse",
			reasoningEffort,
			onPayload(body) {
				bodies.push(body);
			},
		}).result();
		expect(reply.stopReason).toBe("stop");
		expect(reply.providerThinkingLevel).toBe(reasoningEffort);
		messages.push(reply);
	}
	const updates = bodies.map((body) => {
		if (!body || typeof body !== "object" || !("input" in body) || !Array.isArray(body.input))
			throw new Error("Missing input");
		return body.input.filter((item) => item.type === "configuration_update");
	});
	expect(bodies).toEqual(
		Array.from({ length: 4 }, () => expect.objectContaining({ reasoning: { effort: "high", summary: "auto" } })),
	);
	expect(updates).toEqual([
		[],
		[],
		[{ type: "configuration_update", reasoning: { effort: "low" } }],
		[{ type: "configuration_update", reasoning: { effort: "low" } }],
	]);
});

it("uses retained replies from this model, survives serialization, and resets after history removal", async () => {
	const bodies: unknown[] = [];
	const messages: Message[] = [{ role: "user", content: "Start", timestamp: 1 }];
	const ask = (target: typeof model, reasoningEffort: "low" | "high", history: Message[]) =>
		stream(target, normalizeContext({ messages: history }), {
			apiKey,
			fetch,
			transport: "sse",
			reasoningEffort,
			onPayload(body) {
				bodies.push(body);
			},
		}).result();
	messages.push(await ask({ ...model, id: "other-model" }, "low", messages));
	messages.push({ role: "user", content: "Switch", timestamp: 2 });
	messages.push(await ask(model, "high", messages));
	messages.push({ role: "user", content: "Continue", timestamp: 3 });
	await ask(model, "low", JSON.parse(JSON.stringify(messages)));
	await ask(model, "low", [{ role: "user", content: "New context", timestamp: 4 }]);
	expect(bodies).toEqual(
		["low", "high", "high", "low"].map((effort) => expect.objectContaining({ reasoning: { effort, summary: "auto" } })),
	);
});
