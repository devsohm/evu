import { typesafeSystemOneApi } from "../api/typesafe/system-one.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../model-registry.ts";
import { TYPESAFE_CLASSIFIER_MODELS } from "./typesafe.models.ts";
export function typesafeProvider(): Provider {
	return createProvider({
		id: "typesafe",
		name: "TypeSafe",
		models: Object.values(TYPESAFE_CLASSIFIER_MODELS),
		classifiers: { "typesafe-system-one": typesafeSystemOneApi() },
		auth: { apiKey: envApiKeyAuth("TypeSafe API key", ["TYPESAFE_API_KEY"]) },
	});
}
