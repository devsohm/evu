import type { ProviderImages } from "../../types.ts";

export function evuImageApi(): ProviderImages {
	return {
		async generateImages(model, context, options) {
			return (await import("./image.ts")).generateImages(model, context, options);
		},
	};
}
