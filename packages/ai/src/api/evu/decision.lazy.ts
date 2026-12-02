import type { ProviderClassifier } from "../../types.ts";

export function evuDecisionApi(): ProviderClassifier {
	return {
		async classify(model, context, options) {
			const api = await import("./decision.ts");
			return api.classify(model, context, options);
		},
	};
}
