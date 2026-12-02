import { expect, test, vi } from "vitest";
import type { ImageModel } from "../src/types.ts";

const mock: { error: unknown } = vi.hoisted(() => ({ error: undefined }));
vi.mock("../src/api/openrouter/images.ts", () => ({
	generateImages() {
		throw mock.error;
	},
}));

test.each([new Error("Image adapter unavailable"), "Image module rejected"])(
	"uncaught image adapter failures preserve the public result format: %s",
	async (error) => {
		vi.resetModules();
		mock.error = error;
		const { generateImagesOpenRouter } = await import("../src/providers/images/register-builtins.ts");
		const model: ImageModel<"openrouter-images"> = {
			type: "image",
			id: "image",
			name: "Image",
			provider: "test",
			api: "openrouter-images",
			baseUrl: "https://provider.invalid",
			input: ["text"],
			output: ["image"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const result = await generateImagesOpenRouter(model, { input: [] });
		expect(result).toMatchObject({
			output: [],
			stopReason: "error",
			errorMessage: error instanceof Error ? error.message : error,
		});
		expect(Object.keys(result)).toEqual([
			"api",
			"provider",
			"model",
			"output",
			"stopReason",
			"errorMessage",
			"timestamp",
		]);
	},
);
