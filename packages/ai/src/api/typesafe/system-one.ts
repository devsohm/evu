import type { ClassifierFunction } from "../../types.ts";
import { isOpenRouterModel } from "../../utils/openrouter-cost.ts";
import { isRecord } from "../shared/classifier-shared.ts";
import { classifySystemOne, type SystemOneTransport } from "../shared/system-one-shared.ts";
const transport: SystemOneTransport = {
	api: "typesafe-system-one",
	label: "System One API",
	detectCompat(model) {
		const openRouter = isOpenRouterModel(model);
		return { imageInput: openRouter ? "state-image-urls" : "assets", sendImageOptInHeader: !openRouter };
	},
	url: (model) => new URL("systemone", `${model.baseUrl.replace(/\/+$/u, "")}/`),
	payload: (model, request) => ({ model: model.id, ...request }),
	output: (value) => {
		if (!isRecord(value)) throw new Error("System One API returned an unexpected response");
		return value;
	},
};
export const classify: ClassifierFunction = (model, context, options) =>
	classifySystemOne(transport, model, context, options);
