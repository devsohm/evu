import { expect, test, vi } from "vitest";
import { stream } from "../src/api/anthropic/messages.ts";
import type { Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"anthropic-messages"> = {
	id: "hook-failure",
	name: "Hook failure",
	api: "anthropic-messages",
	provider: "offline",
	baseUrl: "https://offline.invalid",
	reasoning: false,
	input: ["text"],
	contextWindow: 1000,
	maxTokens: 100,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const cyclic: { cause?: unknown } = {};
cyclic.cause = cyclic;

test.each([
	{ label: "absent", failure: undefined, message: "undefined" },
	{ label: "bigint", failure: 7n, message: "7" },
	{ label: "cyclic cause", failure: cyclic, message: "[object Object]" },
])("an Anthropic $label hook failure settles as one printable error", async ({ failure, message }) => {
	const fetch = vi.fn(async () => new Response());
	const response = stream(model, normalizeContext({ messages: [] }), {
		apiKey: "offline",
		onPayload() {
			throw failure;
		},
		fetch,
	});
	const deadline = Promise.withResolvers<undefined>();
	const timer = setTimeout(() => deadline.resolve(undefined), 40);
	const result = await Promise.race([response.result(), deadline.promise]).finally(() => clearTimeout(timer));
	expect(result).toMatchObject({ stopReason: "error", errorMessage: message });
	const events: string[] = [];
	for await (const event of response) events.push(event.type);
	expect(events).toEqual(["error"]);
	expect(fetch).not.toHaveBeenCalled();
});
