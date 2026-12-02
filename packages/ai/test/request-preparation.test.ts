import { getEventListeners } from "node:events";
import { expect, test } from "vitest";
import { lazyApi, lazyStream } from "../src/api/shared/lazy.ts";
import { envApiKeyAuth } from "../src/auth/helpers.ts";
import { createModels } from "../src/model-registry.ts";
import { fauxAssistantMessage, fauxProvider } from "../src/providers/faux.ts";
import type {
	ClassifierApi,
	ClassifierModel,
	ImageApi,
	ImageModel,
	ProviderHeaders,
	ProviderStreams,
} from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const context = normalizeContext({ messages: [] });
const env = { OFFLINE_PREPARATION_KEY: "synthetic-key" };

function fixture() {
	const faux = fauxProvider();
	faux.setResponses([fauxAssistantMessage("Unaffected caller")]);
	const entries: string[] = [];
	const streams: ProviderStreams = {
		stream: (model, context, options) => {
			entries.push("stream");
			return faux.provider.stream(model, context, options);
		},
		streamSimple: (model, context, options) => {
			entries.push("streamSimple");
			return faux.provider.streamSimple(model, context, options);
		},
		fetchDeferred: () => {
			entries.push("fetchDeferred");
			throw new Error("Cancelled fetch reached the adapter");
		},
		cancelDeferred: async () => {
			entries.push("cancelDeferred");
			throw new Error("Cancelled cancellation reached the adapter");
		},
	};
	const models = createModels({ authContext: { env: async () => undefined, fileExists: async () => false } });
	models.setProvider({
		...faux.provider,
		...streams,
		auth: { apiKey: envApiKeyAuth("Offline key", ["OFFLINE_PREPARATION_KEY"]) },
		generateImages: async () => {
			entries.push("generateImages");
			throw new Error("Cancelled image request reached the adapter");
		},
		classify: async () => {
			entries.push("classify");
			throw new Error("Cancelled classifier reached the adapter");
		},
	});
	return { models, model: faux.getModel(), entries, streams };
}

for (const operation of [
	"stream",
	"streamSimple",
	"streamDeferred",
	"cancelDeferred",
	"generateImages",
	"classify",
] as const)
	test.each(["resolve", "reject"] as const)(
		`${operation} cancels a held header transform before its later %s`,
		async (finish) => {
			const { models, model, entries } = fixture();
			const controller = new AbortController();
			const entered = Promise.withResolvers<void>();
			const held = Promise.withResolvers<void>();
			const cancelled = new Error("Cancelled preparation");
			const options = {
				env,
				signal: controller.signal,
				async transformHeaders(headers: ProviderHeaders) {
					entered.resolve();
					await held.promise;
					return headers;
				},
			};
			const handle = { api: model.api, provider: model.provider, modelId: model.id, id: "saved" };
			const image: ImageModel<ImageApi> = { ...model, type: "image", output: ["image"] };
			const classifier: ClassifierModel<ClassifierApi> = { ...model, type: "classifier" };
			const pending =
				operation === "cancelDeferred"
					? models.cancelDeferred(model, handle, options).then(
							() => ({ stopReason: "stop" }),
							(error: unknown) => ({
								stopReason: "aborted",
								errorMessage: error instanceof Error ? error.message : String(error),
							}),
						)
					: operation === "generateImages"
						? models.generateImages(image, { input: [] }, options)
						: operation === "classify"
							? models.classify(classifier, { state: {}, questions: {} }, options)
							: operation === "streamDeferred"
								? models.streamDeferred(model, handle, options).result()
								: models[operation](model, context, options).result();
			let result: { stopReason: string; errorMessage?: string } | undefined;
			void pending.then((value) => {
				result = value;
			});
			await entered.promise;
			expect(await models.completeSimple(model, context, { env })).toMatchObject({
				stopReason: "stop",
				content: [{ type: "text", text: "Unaffected caller" }],
			});
			controller.abort(cancelled);
			await turn();
			const beforeRelease = result;
			if (finish === "resolve") held.resolve();
			else held.reject(new Error("Late transform rejection"));
			await pending;
			await turn();
			expect(beforeRelease).toMatchObject({ stopReason: "aborted", errorMessage: cancelled.message });
			expect(result).toBe(beforeRelease);
			expect(entries).toEqual(["streamSimple"]);
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		},
	);

for (const operation of ["stream", "streamSimple", "fetchDeferred", "cancelDeferred"] as const)
	test.each(["resolve", "reject"] as const)(
		`${operation} isolates cancellation from a shared lazy load's later %s`,
		async (finish) => {
			const { model, streams, entries } = fixture();
			const held = Promise.withResolvers<ProviderStreams>();
			const api = lazyApi(() => held.promise, { fetchDeferred: true, cancelDeferred: true });
			const controller = new AbortController();
			const handle = { api: model.api, provider: model.provider, modelId: model.id, id: "saved" };
			const pending =
				operation === "cancelDeferred"
					? api.cancelDeferred!(model, handle, { signal: controller.signal }).then(
							() => ({ stopReason: "stop" }),
							(error: unknown) => ({
								stopReason: "aborted",
								errorMessage: error instanceof Error ? error.message : String(error),
							}),
						)
					: (operation === "fetchDeferred"
							? api.fetchDeferred!(model, handle, { signal: controller.signal })
							: api[operation](model, context, { signal: controller.signal })
						).result();
			const survivor = api.streamSimple(model, context).result();
			let result: { stopReason: string; errorMessage?: string } | undefined;
			void pending.then((value) => {
				result = value;
			});
			controller.abort(new Error("Cancelled preparation"));
			await turn();
			const beforeRelease = result;
			if (finish === "resolve") held.resolve(streams);
			else held.reject(new Error("Shared module unavailable"));
			await pending;
			expect(await survivor).toMatchObject(
				finish === "resolve"
					? { stopReason: "stop", content: [{ type: "text", text: "Unaffected caller" }] }
					: { stopReason: "error", errorMessage: "Shared module unavailable" },
			);
			await turn();
			expect(beforeRelease).toMatchObject({ stopReason: "aborted", errorMessage: "Cancelled preparation" });
			expect(result).toBe(beforeRelease);
			expect(entries).toEqual(finish === "resolve" ? ["streamSimple"] : []);
			expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		},
	);

test("lazyStream settles a cancelled setup once and consumes a late rejection", async () => {
	const { model } = fixture();
	const held = Promise.withResolvers<AsyncIterable<never>>();
	const controller = new AbortController();
	const observed: unknown[] = [];
	const output = lazyStream(
		model,
		() => held.promise,
		{ onResult: (result) => observed.push(result) },
		controller.signal,
	);
	let result: unknown;
	void output.result().then((value) => {
		result = value;
	});
	controller.abort(new Error("Cancelled setup"));
	await turn();
	const beforeRelease = result;
	held.reject(new Error("Late setup rejection"));
	await output.result();
	await turn();
	expect(beforeRelease).toMatchObject({ stopReason: "aborted", errorMessage: "Cancelled setup" });
	expect(observed).toEqual([beforeRelease]);
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

test("cancellation at the loaded-provider handoff prevents adapter entry", async () => {
	const { model, streams, entries } = fixture();
	const held = Promise.withResolvers<ProviderStreams>();
	const api = lazyApi(() => held.promise);
	const controller = new AbortController();
	const output = api.streamSimple(model, context, { signal: controller.signal });
	void held.promise.then(() => queueMicrotask(() => controller.abort(new Error("Cancelled at handoff"))));
	held.resolve(streams);
	expect(await output.result()).toMatchObject({ stopReason: "aborted" });
	expect(entries).toEqual([]);
});

test("cancellation at the prepared-header handoff prevents adapter entry", async () => {
	const { models, model, entries } = fixture();
	const held = Promise.withResolvers<ProviderHeaders>();
	const entered = Promise.withResolvers<void>();
	const controller = new AbortController();
	const output = models.streamSimple(model, context, {
		env,
		signal: controller.signal,
		transformHeaders() {
			entered.resolve();
			return held.promise;
		},
	});
	await entered.promise;
	void held.promise.then(() => queueMicrotask(() => controller.abort(new Error("Cancelled at handoff"))));
	held.resolve({});
	expect(await output.result()).toMatchObject({ stopReason: "aborted" });
	expect(entries).toEqual([]);
});
