import { parseCanonicalUsage } from "../../internal/canonical-usage.ts";
import type {
	ClassifierAnswer,
	ClassifierContext,
	ClassifierFunction,
	ClassifierOptions,
	ClassifierQuestion,
	ClassifierResult,
	Usage,
} from "../../types.ts";
import { formatProviderError, normalizeProviderError } from "../../utils/error-body.ts";
import { isRecord, postClassifierRequest, requiredNumber } from "../shared/classifier-shared.ts";

export interface EvuDecisionOptions extends ClassifierOptions {
	sessionId?: string;
}
export type EvuDecisionRequest = {
	model: string;
	context: ClassifierContext;
	options?: { sessionId?: string };
};
export type EvuDecisionResponse = {
	answers: Record<string, ClassifierAnswer>;
	usage?: Usage;
	responseId?: string;
};

const label = "Evu Decision";

function object(value: unknown, failure: string): Record<string, unknown> {
	if (!isRecord(value)) throw new Error(`${label} ${failure}`);
	return value;
}

function bounded(value: unknown, field: string, maximum = 1): number {
	const number = requiredNumber(label, value, field);
	if (number < 0 || number > maximum) throw new Error(`${label} returned out-of-range ${field}: ${number}`);
	return number;
}

function answer(question: ClassifierQuestion, id: string, value: unknown): ClassifierAnswer {
	const data = object(value, `returned an invalid answer for ${id}`);
	if (data.type !== question.type) throw new Error(`${label} did not return a ${question.type} answer for ${id}`);
	switch (question.type) {
		case "bool":
			return { type: "bool", probability: bounded(data.probability, `probability for ${id}`) };
		case "score":
			return {
				type: "score",
				score: bounded(data.score, `score for ${id}`, Math.max(0, question.criteria.length - 1)),
				confidence: bounded(data.confidence, `confidence for ${id}`),
			};
		case "choice": {
			const choice = data.choice;
			if (typeof choice !== "string") throw new Error(`${label} did not return a choice answer for ${id}`);
			if (!Object.hasOwn(question.criteria, choice))
				throw new Error(`${label} returned unknown choice "${String(choice)}" for ${id}`);
			const raw = object(data.probabilities, `returned invalid probabilities for ${id}`);
			const probabilities = Object.fromEntries(
				Object.entries(raw).map(([key, value]) => {
					if (!Object.hasOwn(question.criteria, key))
						throw new Error(`${label} returned unknown choice "${key}" in probabilities for ${id}`);
					return [key, bounded(value, `probability for ${id}.${key}`)];
				}),
			);
			return { type: "choice", choice, probabilities, confidence: bounded(data.confidence, `confidence for ${id}`) };
		}
	}
}

export const classify: ClassifierFunction<EvuDecisionOptions> = async (model, context, options) => {
	const result: ClassifierResult = {
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		answers: {},
		stopReason: "stop",
	};
	try {
		if (model.api !== "ark-decision") throw new Error(`Unsupported classifier API: ${model.api}`);
		const images = context.images ?? [];
		if (images.length && !model.input.includes("image"))
			throw new Error(`${label} model ${model.id} does not support image input`);
		const request: EvuDecisionRequest = {
			model: model.id,
			context: { state: context.state, questions: context.questions, ...(images.length ? { images } : {}) },
			...(options?.sessionId === undefined ? {} : { options: { sessionId: options.sessionId } }),
		};
		const url = new URL("decision", `${model.baseUrl.replace(/\/+$/u, "")}/`);
		const body = object(
			await postClassifierRequest(label, url, model, request, options),
			"returned an unexpected response",
		);
		if (typeof body.responseId === "string" && body.responseId) result.responseId = body.responseId;
		const billed = parseCanonicalUsage(body.usage, model);
		if (billed) result.usage = billed;
		const data = object(body.answers, "returned an unexpected response");
		result.answers = Object.fromEntries(
			Object.entries(context.questions).map(([id, question]) => {
				if (!Object.hasOwn(data, id)) throw new Error(`${label} did not return an answer for ${id}`);
				return [id, answer(question, id, data[id])];
			}),
		);
	} catch (error) {
		result.stopReason = options?.signal?.aborted ? "aborted" : "error";
		result.errorMessage = formatProviderError(normalizeProviderError(error), `${label} error`);
	}
	return result;
};
