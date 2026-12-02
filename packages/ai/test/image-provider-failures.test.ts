import { expect, test } from "vitest";
import { generateImages } from "../src/api/openrouter/images.ts";
import type { ImageModel } from "../src/types.ts";
import { openRouterImageCost } from "../src/providers/openrouter-api.ts";

const model: ImageModel<"openrouter-images"> = {
	type: "image",
	api: "openrouter-images",
	provider: "openrouter",
	id: "drawing",
	name: "Drawing",
	baseUrl: "https://images.invalid",
	input: ["text"],
	output: ["image"],
	cost: { input: 2, output: 5, imageOutput: 30, cacheRead: 1, cacheWrite: 3 },
};
test.each([
	[{ choices: [] }, "Provider returned no choices"],
	[{ error: { message: "  unavailable  " } }, "unavailable"],
	[{ choices: [{ error: { code: 503 } }] }, "Provider error (503)"],
	[
		{ choices: [{ finish_reason: "length", native_finish_reason: "limit" }] },
		"Provider finish_reason: length (native_finish_reason: limit)",
	],
])("provider failures do not appear as successful empty images: %j", async (body, errorMessage) => {
	const result = await generateImages(model, { input: [] }, { apiKey: "test", fetch: async () => Response.json(body) });
	expect(result).toMatchObject({ stopReason: "error", output: [], errorMessage });
});

test("observes HTTP response headers before decoding malformed image JSON", async () => {
	const response = new Response("{", {
		headers: { "content-type": "application/json", "x-request-id": "image-1" },
	});
	const receipts: { status: number; id: string; bodyUsed: boolean }[] = [];
	const result = await generateImages(
		model,
		{ input: [] },
		{
			apiKey: "test",
			fetch: async () => response,
			async onResponse({ status, headers }) {
				await Promise.resolve();
				receipts.push({ status, id: headers["x-request-id"], bodyUsed: response.bodyUsed });
			},
		},
	);

	expect(result.stopReason).toBe("error");
	expect(receipts).toEqual([{ status: 200, id: "image-1", bodyUsed: false }]);
	expect(response.bodyUsed).toBe(true);
});

test("image generation uses token tiers and authoritative OpenRouter billing", async () => {
	const result = await generateImages(
		model,
		{ input: [] },
		{
			apiKey: "test",
			fetch: async () =>
				Response.json({
					choices: [{ message: { content: "" }, finish_reason: "stop" }],
					usage: {
						prompt_tokens: 10,
						completion_tokens: 100,
						completion_tokens_details: { image_tokens: 40, reasoning_tokens: 10 },
						cost: 0.09,
						is_byok: false,
					},
				}),
		},
	);
	expect(result.usage).toMatchObject({
		totalTokens: 110,
		imageOutput: 40,
		reasoning: 10,
		cost: { output: 0.0015, total: 0.09, totalFromProvider: true },
	});
});

test.each([
	undefined,
	{ completion: "0.000005" },
	{ completion: "0.000005", image_output: "0.00003" },
	{ completion: "0.000005", image_output: "invalid" },
])("image catalog pricing retains separate image rates and fallback values: %j", (pricing) => {
	const cost = openRouterImageCost(pricing);
	if (pricing?.image_output !== undefined) expect(cost.imageOutput).toBe(pricing.image_output === "invalid" ? 5 : 30);
	else expect(cost).not.toHaveProperty("imageOutput");
});

test.each([undefined, "length"])(
	"an unsuccessful image finish without a distinct native diagnostic stays an error: %s",
	async (native_finish_reason) => {
		const result = await generateImages(
			model,
			{ input: [] },
			{
				apiKey: "test",
				fetch: async () => Response.json({ choices: [{ finish_reason: "length", native_finish_reason }] }),
			},
		);
		expect(result).toMatchObject({ stopReason: "error", errorMessage: "Provider finish_reason: length", output: [] });
	},
);

test("a provider choice without its required message is an error", async () => {
	const result = await generateImages(
		model,
		{ input: [] },
		{ apiKey: "test", fetch: async () => Response.json({ choices: [{ finish_reason: "stop" }] }) },
	);
	expect(result.stopReason).toBe("error");
});
