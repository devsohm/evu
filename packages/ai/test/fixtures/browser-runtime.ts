import { stream } from "../../src/api/openai/codex-responses.ts";
import { getEnvApiKey } from "../../src/env-api-keys.ts";
import type { Model, Tool, ToolCall } from "../../src/types.ts";
import { formatUserAgent } from "../../src/utils/identity.ts";
import { normalizeContext } from "../../src/utils/transcript.ts";
import { validateToolArguments } from "../../src/utils/validation.ts";

async function run() {
	const vertex = [
		getEnvApiKey("google-vertex", {}),
		getEnvApiKey("google-vertex", {}),
		getEnvApiKey("google-vertex", { GOOGLE_APPLICATION_CREDENTIALS: "/unavailable.json" }),
	].map((value) => value ?? null);
	const model: Model<"openai-codex-responses"> = {
		id: "browser-model",
		name: "Browser",
		api: "openai-codex-responses",
		provider: "openai-codex",
		baseUrl: "https://provider.invalid",
		reasoning: false,
		input: ["text"],
		contextWindow: 1000,
		maxTokens: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	let body: Record<string, unknown> | undefined;
	let compressed: boolean | undefined;
	const apiKey = `a.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "browser-account" } }))}.b`;
	const result = await stream(
		model,
		normalizeContext({ messages: [{ role: "user", content: "Hello", timestamp: 1 }] }),
		{
			apiKey,
			transport: "sse",
			fetch: async (_url, init) => {
				compressed = new Headers(init?.headers).has("content-encoding");
				if (typeof init?.body !== "string") throw new Error("Expected a browser JSON request");
				body = JSON.parse(init.body);
				const events = [
					{ type: "response.created", response: { id: "browser-response" } },
					{
						type: "response.output_item.done",
						output_index: 0,
						item: {
							type: "message",
							id: "browser-message",
							role: "assistant",
							status: "completed",
							content: [{ type: "output_text", text: "Browser accepted", annotations: [] }],
						},
					},
					{
						type: "response.done",
						response: {
							id: "browser-response",
							status: "completed",
							usage: {
								input_tokens: 1,
								output_tokens: 1,
								total_tokens: 2,
							},
						},
					},
				];
				return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
					headers: { "content-type": "text/event-stream" },
				});
			},
		},
	).result();
	const parameters = () => ({ type: "object", required: ["count"], properties: { count: { type: "integer" } } });
	const tool: Tool = { name: "count", description: "Read a count", parameters: parameters() };
	const input: ToolCall = { type: "toolCall", id: "browser-count", name: "count", arguments: { count: "7" } };
	const before = validateToolArguments(tool, input);
	const policy = document.createElement("meta");
	policy.httpEquiv = "Content-Security-Policy";
	policy.content = "script-src 'self'";
	document.head.appendChild(policy);
	let blocked: string | undefined;
	try {
		validateToolArguments({ ...tool, parameters: parameters() }, input);
	} catch (error) {
		blocked = error instanceof Error ? error.name : String(error);
	}
	return {
		vertex,
		identity: formatUserAgent({ version: "browser-test" }),
		compressed,
		model: body?.model,
		input: body?.input,
		stopReason: result.stopReason,
		text: result.content
			.filter((block) => block.type === "text")
			.map((block) => block.text)
			.join(""),
		validation: { before, blocked, after: validateToolArguments(tool, input), arguments: input.arguments },
	};
}

void run()
	.then(
		(value) => ({ value }),
		(error) => ({ error: String(error) }),
	)
	.then((result) => {
		const report = { ...result, coverage: Reflect.get(globalThis, "__VITEST_COVERAGE__") };
		const bytes = new TextEncoder().encode(JSON.stringify(report));
		let binary = "";
		for (let start = 0; start < bytes.length; start += 16_384)
			binary += String.fromCharCode(...bytes.subarray(start, start + 16_384));
		document.getElementById("result")!.textContent = btoa(binary);
	});
