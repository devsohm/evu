import { expect, test } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";
import { createModels, createProvider, ModelsError } from "../src/model-registry.ts";
import { InMemoryModelsStore } from "../src/model-store.ts";
import { fauxProvider } from "../src/providers/faux.ts";
import type { ClassifierModel, ImageModel, ProviderHeaders } from "../src/types.ts";
import {
	assertChatModel,
	assertClassifierInputSupported,
	assertClassifierModel,
	assertImageModel,
} from "../src/utils/model-operations.ts";

test("model operation guards reject the wrong model kind and unsupported classifier images", () => {
	const chat = fauxProvider().getModel();
	const image: ImageModel<"fixture-image"> = { ...chat, type: "image", api: "fixture-image", output: ["image"] };
	const classifier: ClassifierModel<"fixture-classifier"> = {
		...chat,
		type: "classifier",
		api: "fixture-classifier",
		input: ["text"],
	};
	expect(() => assertChatModel(image)).toThrow(ModelsError);
	expect(() => assertImageModel(classifier)).toThrow("is not an image model");
	expect(() => assertClassifierModel(chat)).toThrow("is not a classifier model");
	expect(() => assertChatModel(chat)).not.toThrow();
	expect(() => assertImageModel(image)).not.toThrow();
	expect(() => assertClassifierModel(classifier)).not.toThrow();
	expect(() =>
		assertClassifierInputSupported(classifier, {
			state: {},
			questions: {},
			images: [{ type: "image", data: "AQ==", mimeType: "image/png" }],
		}),
	).toThrow("does not accept image input");
});

test.each([
	{ failure: new Error("Adapter failed"), aborted: false },
	{ failure: "Adapter rejected", aborted: false },
	{ failure: new Error("Caller cancelled"), aborted: true },
	{ failure: "Caller left", aborted: true },
])("image and classifier errors retain their cause with aborted=$aborted", async ({ failure, aborted }) => {
	const faux = fauxProvider(),
		models = createModels(),
		chat = faux.getModel();
	const image: ImageModel<"fixture-image"> = { ...chat, type: "image", api: "fixture-image", output: ["image"] },
		classifier: ClassifierModel<"fixture-classifier"> = { ...chat, type: "classifier", api: "fixture-classifier" };
	models.setProvider({
		...faux.provider,
		generateImages: async () => {
			throw failure;
		},
		classify: async () => {
			throw failure;
		},
	});
	const options = aborted ? { signal: AbortSignal.abort(failure) } : undefined;
	const images = await models.generateImages(image, { input: [] }, options),
		answers = await models.classify(classifier, { state: {}, questions: {} }, options);
	const expected = {
		stopReason: aborted ? "aborted" : "error",
		errorMessage: failure instanceof Error ? failure.message : failure,
	};
	expect(images).toMatchObject({ ...expected, api: image.api, model: image.id, output: [] });
	expect(answers).toMatchObject({ ...expected, api: classifier.api, model: classifier.id, answers: {} });
});

test("an empty adapter map cannot create a provider", () => {
	expect(() => createProvider({ id: "empty", auth: {}, models: [], api: {} })).toThrow(/at least one/);
});

test("request headers replace differently cased authentication headers before transformation", async () => {
	const faux = fauxProvider();
	let observed: ProviderHeaders | undefined;
	const models = createModels();
	models.setProvider({
		...faux.provider,
		auth: {
			apiKey: {
				name: "Fixture",
				resolve: async () => ({ auth: { headers: { Authorization: "ambient", "X-Keep": "kept" } } }),
			},
		},
		stream: (_model, _context, options) => {
			observed = options?.headers;
			throw new Error("Request reached the adapter");
		},
	});
	let transformed: ProviderHeaders | undefined;
	const result = await models.complete(
		faux.getModel(),
		{ messages: [] },
		{
			headers: { authorization: null },
			transformHeaders(headers) {
				transformed = headers;
				return { ...headers, "X-Application": "added" };
			},
		},
	);
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toBe("Request reached the adapter");
	expect(transformed).toEqual({ "X-Keep": "kept", authorization: null });
	expect(observed).toEqual({ "X-Keep": "kept", authorization: null, "X-Application": "added" });
});

test("a failed catalog deletion preserves the stored overlay and reports the provider error", async () => {
	const faux = fauxProvider();
	const store = new InMemoryModelsStore();
	await store.write("faux", { models: [faux.getModel()], etag: "retained" });
	const failure = new Error("Catalog deletion failed");
	store.delete = async () => {
		throw failure;
	};
	let published = false;
	const models = createModels({ modelsStore: store });
	models.setProvider({
		...faux.provider,
		async refreshModels(context) {
			await context.publish({
				persist: null,
				update: () => {
					published = true;
				},
			});
		},
	});
	const result = await models.refresh({ allowNetwork: false });
	expect(result.errors.get("faux")).toBe(failure);
	expect(published).toBe(false);
	expect((await store.read("faux"))?.etag).toBe("retained");
});

test.each([
	{ kind: "string", cause: "catalog unavailable" },
	{ kind: "null-prototype record", cause: Object.setPrototypeOf({ message: "catalog unavailable" }, null) },
])("a refresh rejection with a $kind retains its cause without preventing later refreshes", async ({ cause }) => {
	const faux = fauxProvider();
	const models = createModels();
	models.setProvider({
		...faux.provider,
		refreshModels: async () => {
			throw cause;
		},
	});
	const failed = await models.refresh({ allowNetwork: false });
	expect(failed.aborted).toBe(false);
	const error = failed.errors.get("faux");
	expect(error).toBeInstanceOf(ModelsError);
	expect(error).toMatchObject({ code: "model_source" });
	expect(error?.cause).toBe(cause);
	models.setProvider({ ...faux.provider, refreshModels: async () => {} });
	expect((await models.refresh({ allowNetwork: false })).errors.size).toBe(0);
});

test("a stored OAuth record cannot authorize refresh after that provider removes OAuth support", async () => {
	const faux = fauxProvider();
	const credentials = new InMemoryCredentialStore();
	await credentials.modify("faux", async () => ({
		type: "oauth",
		access: "fixture",
		refresh: "fixture-refresh",
		expires: Date.now() + 600_000,
	}));
	const phases: boolean[] = [];
	const models = createModels({ credentials });
	models.setProvider({
		...faux.provider,
		refreshModels: async (context) => {
			phases.push(context.allowNetwork);
		},
	});
	expect((await models.refresh()).errors.size).toBe(0);
	expect(phases).toEqual([false]);
	expect(await models.checkAuth("faux")).toBeUndefined();
	expect((await credentials.read("faux"))?.type).toBe("oauth");
});

test("image and classifier maps report unsupported APIs without dispatching another implementation", async () => {
	const image: ImageModel<"missing-image"> = {
		type: "image",
		api: "missing-image",
		provider: "fixture",
		id: "image",
		name: "Image",
		baseUrl: "",
		input: ["text"],
		output: ["image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const classifier: ClassifierModel<"missing-classifier"> = {
		type: "classifier",
		api: "missing-classifier",
		provider: "fixture",
		id: "classifier",
		name: "Classifier",
		baseUrl: "",
		input: ["text"],
		contextWindow: 100,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const provider = createProvider({
		id: "fixture",
		auth: {},
		models: [image, classifier],
		images: {
			available: {
				generateImages: async () => {
					throw new Error("Unexpected image dispatch");
				},
			},
		},
		classifiers: {
			available: {
				classify: async () => {
					throw new Error("Unexpected classifier dispatch");
				},
			},
		},
	});
	expect(await provider.generateImages?.(image, { input: [] })).toMatchObject({
		stopReason: "error",
		output: [],
		errorMessage: expect.stringContaining('"missing-image"'),
	});
	expect(await provider.classify?.(classifier, { state: {}, questions: {} })).toMatchObject({
		stopReason: "error",
		answers: {},
		errorMessage: expect.stringContaining('"missing-classifier"'),
	});
});

test("unregistered and unconfigured models fail before a provider request", async () => {
	const faux = fauxProvider();
	const models = createModels();
	expect((await models.complete(faux.getModel(), { messages: [] })).errorMessage).toContain("Unknown provider");
	models.setProvider({ ...faux.provider, auth: { apiKey: { name: "Fixture", resolve: async () => undefined } } });
	expect((await models.completeSimple(faux.getModel(), { messages: [] })).errorMessage).toContain("not configured");
	expect(faux.state.callCount).toBe(0);
	await expect(
		models.cancelDeferred(faux.getModel(), {
			api: "faux",
			provider: "faux",
			modelId: faux.getModel().id,
			id: "pending",
		}),
	).rejects.toBeInstanceOf(ModelsError);
});
