import { expect, test, vi } from "vitest";
import { fetchCatalog } from "../catalog/sources.ts";
import { createModels, type RefreshModelsContext } from "../src/model-registry.ts";
import { InMemoryModelsStore, type ModelsStoreOperationOptions } from "../src/model-store.ts";
import { getImageModels } from "../src/image-models.ts";
import { getBuiltinModels, getBuiltinImageModels, getBuiltinClassifierModels } from "../src/providers/all.ts";
import { fauxProvider } from "../src/providers/faux.ts";

test("catalog lookups tolerate unavailable providers and use chat models when no all-model accessor exists", () => {
	const scripted = fauxProvider(),
		models = createModels();
	const plain = { ...scripted.provider, getAllModels: undefined };
	models.setProvider(plain);
	expect(models.getProvider("faux")).toBe(plain);
	expect(models.getAllModels("faux")).toEqual([scripted.getModel()]);
	expect(models.getAllModels()).toEqual([scripted.getModel()]);
	expect(models.getModels("missing")).toEqual([]);
	expect(models.getAllModels("missing")).toEqual([]);
	expect(models.getModelsOfType("image", "faux")).toEqual([]);
	expect(models.getModelOfType("classifier", "faux", "missing")).toBeUndefined();
	const failed = {
		...scripted.provider,
		id: "failed",
		getModels(): never {
			throw new Error("catalog unavailable");
		},
		getAllModels: undefined,
	};
	models.setProvider(failed);
	expect(models.getModels("failed")).toEqual([]);
	expect(models.getAllModels("failed")).toEqual([]);
	expect(models.getModels()).toEqual([scripted.getModel()]);
	expect(models.getAllModels()).toEqual([scripted.getModel()]);
	models.clearProviders();
	expect(models.getProvider("faux")).toBeUndefined();
	expect(models.getProviders()).toEqual([]);
});

test("failed catalog removal retains the previous catalog and a later publication can recover", async () => {
	const failure = new Error("cache unavailable");
	class Store extends InMemoryModelsStore {
		fail = true;
		override async delete(id: string, options?: ModelsStoreOperationOptions): Promise<void> {
			if (this.fail) throw failure;
			return super.delete(id, options);
		}
	}
	const store = new Store(),
		scripted = fauxProvider(),
		initial = scripted.getModel();
	const updated = { ...initial, id: "updated" };
	let catalog = [initial];
	await store.write("faux", { models: catalog });
	const models = createModels({ modelsStore: store });
	models.setProvider({
		...scripted.provider,
		getModels: () => catalog,
		async refreshModels(context: RefreshModelsContext) {
			await context.publish({
				persist: null,
				update() {
					catalog = [updated];
				},
			});
		},
	});
	const failed = await models.refresh({ allowNetwork: false });
	expect(failed.errors.has("faux")).toBe(true);
	expect(models.getModels("faux")).toEqual([initial]);
	expect((await store.read("faux"))?.models).toEqual([initial]);
	store.fail = false;
	expect((await models.refresh({ allowNetwork: false })).errors.size).toBe(0);
	expect(models.getModels("faux")).toEqual([updated]);
	expect(await store.read("faux")).toBeUndefined();
});

test("built-in catalog lists return an empty result for an unavailable provider without changing existing entries", () => {
	const before = getBuiltinModels("openai");
	expect(before.length).toBeGreaterThan(0);
	for (const query of [getBuiltinModels, getBuiltinImageModels, getBuiltinClassifierModels, getImageModels])
		expect(Reflect.apply(query, undefined, ["unavailable-provider"])).toEqual([]);
	expect(getBuiltinModels("openai")).toEqual(before);
});

test("strict catalog generation requires a gateway list and accepts an explicitly empty list", async () => {
	let gateway: unknown = {};
	const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
		const url = new URL(String(input));
		if (url.hostname === "models.dev")
			return Response.json({ "typesafe/jev-latest": { type: "decision", name: "Fixture classifier" } });
		if (url.hostname === "openrouter.ai")
			return Response.json({
				data:
					url.searchParams.get("output_modalities") === "image"
						? [{ id: "fixture/image", name: "Fixture image", architecture: { output_modalities: ["image"] } }]
						: [],
			});
		if (url.hostname === "ai-gateway.vercel.sh") return Response.json(gateway);
		throw new Error(`Unexpected catalog request: ${url}`);
	});
	try {
		await expect(fetchCatalog({}, true)).rejects.toThrow("Invalid AI Gateway model list");
		await expect(fetchCatalog({}, false)).resolves.not.toHaveProperty("vercel-ai-gateway");
		gateway = { data: [] };
		await expect(fetchCatalog({}, true)).resolves.not.toHaveProperty("vercel-ai-gateway");
	} finally {
		fetch.mockRestore();
	}
});
