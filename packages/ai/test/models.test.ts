import { expect, it } from "vitest";
import {
	createModels,
	createProvider,
	type CreateProviderOptions,
	type ModelsApiStreamOptions,
} from "../src/model-registry.ts";
import type { ImageModel, Model } from "../src/types.ts";
import { InMemoryModelsStore } from "../src/model-store.ts";

const model: Model<"test"> = {
	api: "test",
	id: "initial",
	name: "Test",
	provider: "test",
	baseUrl: "",
	reasoning: false,
	input: ["text"],
	contextWindow: 100,
	maxTokens: 10,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const input = {
	id: "test",
	models: [model],
	auth: { apiKey: { name: "Test", resolve: async () => ({ auth: { apiKey: "ambient" } }) } },
	api: {
		stream(_model, _context, options) {
			throw new Error(options?.apiKey);
		},
		streamSimple() {
			throw new Error("unused");
		},
	},
} satisfies CreateProviderOptions<"test">;

it("observes provider removal and addition while a catalog is being listed", () => {
	for (const method of ["getModels", "getAllModels"] as const) {
		const models = createModels();
		const firstModel = { ...model, id: "first", provider: "first" };
		const first = createProvider({ ...input, id: "first", models: [firstModel] });
		const added = createProvider({ ...input, id: "added", models: [{ ...model, id: "added", provider: "added" }] });
		const list = () => {
			models.deleteProvider("removed");
			models.setProvider(added);
			return [firstModel];
		};
		first.getModels = list;
		first.getAllModels = list;
		models.setProvider(first);
		models.setProvider(createProvider({ ...input, id: "removed", models: [{ ...model, id: "removed" }] }));
		expect(models[method]().map((entry) => entry.id)).toEqual(["first", "added"]);
	}
});

it("keeps an offline refresh offline when the cache callback changes its options", async () => {
	const models = createModels(),
		provider = createProvider(input);
	const options = { allowNetwork: false },
		phases: boolean[] = [];
	provider.refreshModels = async (context) => {
		phases.push(context.allowNetwork);
		options.allowNetwork = true;
	};
	models.setProvider(provider);
	const result = await models.refresh(options);
	expect({ phases, aborted: result.aborted, errors: [...result.errors] }).toEqual({
		phases: [false],
		aborted: false,
		errors: [],
	});
});

it("refreshes registered providers when public enumeration is overridden", async () => {
	const models = createModels(),
		provider = createProvider(input),
		phases: boolean[] = [];
	provider.refreshModels = async (context) => {
		phases.push(context.allowNetwork);
	};
	models.setProvider(provider);
	models.getProviders = () => [];
	await models.refresh({ allowNetwork: false });
	expect(phases).toEqual([false]);
});

it("selects the request key before running the header transformation", async () => {
	const models = createModels();
	models.setProvider(createProvider(input));
	const options: ModelsApiStreamOptions<"test"> = {
		apiKey: "initial",
		transformHeaders: (headers) => {
			options.apiKey = "changed";
			return headers;
		},
	};
	const result = await models.complete(model, { messages: [] }, options);
	expect({ reason: result.stopReason, key: result.errorMessage }).toEqual({ reason: "error", key: "initial" });
});

it("keeps the selected baseline catalog when the construction options change", () => {
	const options = { ...input, models: [model] };
	const provider = createProvider(options);
	options.models = [{ ...model, id: "changed" }];
	expect(provider.getModels().map((model) => model.id)).toEqual(["initial"]);
});

it("publishes stable catalog snapshots with type-specific overlays and ordered replacements", async () => {
	const first = { ...model, id: "shared", name: "first" };
	const duplicate = { ...first, name: "duplicate" };
	const image: ImageModel<"test"> = { ...model, id: "shared", type: "image", output: ["image"] };
	const replacement = { ...first, type: "chat" as const, name: "refreshed" };
	const added = { ...model, id: "added" };
	const last = { ...added, name: "last overlay wins" };
	const baseline = [first, duplicate, image];
	let fetched = [added, replacement, last];
	const provider = createProvider({ ...input, models: baseline, fetchModels: async () => fetched });
	const initialChat = provider.getModels();
	expect(provider.getModels()).toBe(initialChat);
	expect(provider.getAllModels?.()).toBe(baseline);
	const models = createModels();
	models.setProvider(provider);
	expect((await models.refresh()).errors.size).toBe(0);
	const chat = provider.getModels();
	const all = provider.getAllModels?.();
	expect(chat).toEqual([replacement, duplicate, last]);
	expect(all).toEqual([replacement, duplicate, image, last]);
	for (let read = 0; read < 10; read++) {
		expect(models.getModel("test", "shared")).toBe(replacement);
		expect(provider.getModels()).toBe(chat);
		expect(provider.getAllModels?.()).toBe(all);
	}
	fetched = [];
	expect((await models.refresh()).errors.size).toBe(0);
	expect(provider.getAllModels?.()).toEqual(baseline);
	expect(provider.getModels()).toEqual([first, duplicate]);
	expect(provider.getModels()).not.toBe(chat);
	expect(chat).toEqual([replacement, duplicate, last]);
	expect(initialChat).toEqual([first, duplicate]);
});

it("ignores network catalog entries owned by another provider", async () => {
	const store = new InMemoryModelsStore();
	const models = createModels({ modelsStore: store });
	const fresh = { ...model, id: "network" };
	const foreign = { ...model, provider: "other", name: "Foreign replacement" };
	const options = {
		...input,
		fetchModels: async () => [fresh, foreign, { ...foreign, id: "other-only" }],
	};
	models.setProvider(createProvider(options));
	expect((await models.refresh()).errors.size).toBe(0);
	expect(models.getModels("test")).toEqual([model, fresh]);
	expect((await store.read("test"))?.models).toEqual([fresh]);

	const reopened = createModels({ modelsStore: store });
	reopened.setProvider(createProvider(options));
	expect((await reopened.refresh({ allowNetwork: false })).errors.size).toBe(0);
	expect(reopened.getModels("test")).toEqual([model, fresh]);
});

it("hydrates stable catalog snapshots offline and keeps rejected publications invisible", async () => {
	const cached = { ...model, id: "cached" };
	const store = new InMemoryModelsStore();
	await store.write("test", { models: [cached] });
	let fetches = 0;
	const provider = createProvider({
		...input,
		fetchModels: async () => {
			fetches++;
			return [{ ...model, id: "network" }];
		},
	});
	const models = createModels({ modelsStore: store });
	models.setProvider(provider);
	expect((await models.refresh({ allowNetwork: false })).errors.size).toBe(0);
	const hydrated = provider.getModels();
	const all = provider.getAllModels?.();
	expect(hydrated).toEqual([model, cached]);
	expect(provider.getModels()).toBe(hydrated);
	expect(provider.getAllModels?.()).toBe(all);
	let publications = 0;
	await provider.refreshModels?.({
		stored: { models: [{ ...model, id: "rejected" }] },
		allowNetwork: true,
		signal: new AbortController().signal,
		publish: async () => {
			publications++;
			return false;
		},
	});
	expect(publications).toBe(1);
	expect(fetches).toBe(0);
	expect(provider.getModels()).toBe(hydrated);
	expect(provider.getAllModels?.()).toBe(all);
});

it.each([":", "\0"])("indexes raw catalog identities with the defined separator, input %j", async (separator) => {
	const raw = { ...model, id: "b", name: "unknown type" };
	Reflect.set(raw, "type", `chat${separator}a`);
	const chat = { ...model, id: `a${separator}b` };
	const replacement = { ...chat, name: "published" };
	const provider = createProvider({ ...input, models: [raw, chat], fetchModels: async () => [replacement] });
	const models = createModels();
	models.setProvider(provider);
	expect((await models.refresh()).errors.size).toBe(0);
	expect(provider.getAllModels?.()).toEqual(separator === ":" ? [raw, replacement] : [replacement, chat]);
	expect(provider.getModels()).toEqual(separator === ":" ? [replacement] : [replacement, chat]);
});

it("dispatches through a proxy adapter whose has trap hides its methods", async () => {
	const models = createModels();
	models.setProvider(createProvider({ ...input, api: new Proxy(input.api, { has: () => false }) }));
	const result = await models.complete(model, { messages: [] });
	expect({ reason: result.stopReason, message: result.errorMessage }).toEqual({
		reason: "error",
		message: "ambient",
	});
});

it("captures image capabilities before reading provider metadata", () => {
	const images: NonNullable<CreateProviderOptions<"test">["images"]> = {};
	const provider = createProvider({
		...input,
		images,
		get auth() {
			images.fixture = {
				generateImages: async () => {
					throw new Error("Unexpected image request");
				},
			};
			return input.auth;
		},
	});
	expect(provider.generateImages).toBeUndefined();
});

it.each(["unknown", null])("does not recognize or derive a stored credential tagged %s", async (type) => {
	const credentials = {
		read: async () => JSON.parse(JSON.stringify({ type, expires: Date.now() + 3_600_000 })),
		list: async () => [],
		modify: async () => {
			throw new Error("Unexpected credential mutation");
		},
		delete: async () => {},
	};
	let derived = 0;
	const models = createModels({ credentials });
	models.setProvider(
		createProvider({
			...input,
			auth: {
				...input.auth,
				oauth: {
					name: "Test",
					login: async () => {
						throw new Error("Unexpected login");
					},
					refresh: async () => {
						throw new Error("Unexpected refresh");
					},
					toAuth: async () => {
						derived++;
						return { apiKey: "derived" };
					},
				},
			},
		}),
	);
	expect(await models.checkAuth("test")).toBeUndefined();
	expect(await models.getAuth("test")).toBeUndefined();
	expect(derived).toBe(0);
});
