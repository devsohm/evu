import { expect, test } from "vitest";
import { generateImages } from "../src/api/openrouter/images.ts";
import type { ImageModel } from "../src/types.ts";

const model: ImageModel<"openrouter-images"> = {
	type: "image",
	id: "image-accounting",
	name: "Image accounting",
	api: "openrouter-images",
	provider: "image-service",
	baseUrl: "https://image-service.invalid/v1",
	input: ["text"],
	output: ["image"],
	cost: { input: 2, output: 8, cacheRead: 1, cacheWrite: 4 },
};

test.each([
	{
		name: "unreported token counts",
		usage: {},
		expected: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
		cost: 0,
	},
	{
		name: "ordinary uncached input",
		usage: { prompt_tokens: 50, completion_tokens: 2 },
		expected: { input: 50, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 52 },
		cost: 0.000116,
	},
	{
		name: "cache reads without writes",
		usage: { prompt_tokens: 50, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 19 } },
		expected: { input: 31, output: 2, cacheRead: 19, cacheWrite: 0, totalTokens: 52 },
		cost: 0.000097,
	},
	{
		name: "writes exceeding the reported prompt and cached counts",
		usage: { prompt_tokens: 5, prompt_tokens_details: { cached_tokens: 7, cache_write_tokens: 10 } },
		expected: { input: 0, output: 0, cacheRead: 0, cacheWrite: 10, totalTokens: 10 },
		cost: 0.00004,
	},
])("image usage keeps disjoint token categories for $name", async ({ usage, expected, cost }) => {
	const result = await generateImages(
		model,
		{ input: [{ type: "text", text: "Draw a square" }] },
		{
			apiKey: "fixture-key",
			fetch: async () => Response.json({ id: "accounted", choices: [{ message: { content: "" } }], usage }),
		},
	);
	expect(result.stopReason).toBe("stop");
	expect(result.responseId).toBe("accounted");
	expect(result.output).toEqual([]);
	expect(result.usage).toMatchObject(expected);
	expect(result.usage?.cost.total).toBeCloseTo(cost, 12);
	expect(result.usage?.cost.totalFromProvider).toBe(false);
});

test.each([{ choices: [] }, { choices: [{ message: { content: "" } }] }])(
	"an empty image response does not invent output or usage: %j",
	async (body) => {
		const result = await generateImages(
			model,
			{ input: [] },
			{
				apiKey: "fixture-key",
				fetch: async () => Response.json({ id: "empty", ...body }),
			},
		);
		expect(result).toMatchObject({
			responseId: "empty",
			stopReason: body.choices.length ? "stop" : "error",
			output: [],
		});
		expect(result).not.toHaveProperty("usage");
	},
);

test("unusable image references do not hide the following embedded image", async () => {
	const result = await generateImages(
		model,
		{ input: [] },
		{
			apiKey: "fixture-key",
			fetch: async () =>
				Response.json({
					id: "mixed",
					choices: [
						{
							message: {
								content: null,
								images: [
									{},
									{ image_url: {} },
									{ image_url: "" },
									{ image_url: "data:invalid" },
									{ image_url: { url: "data:image/png;base64,AA==" } },
								],
							},
						},
					],
				}),
		},
	);
	expect(result.stopReason).toBe("stop");
	expect(result.output).toEqual([{ type: "image", mimeType: "image/png", data: "AA==" }]);
	expect(result).not.toHaveProperty("usage");
});
