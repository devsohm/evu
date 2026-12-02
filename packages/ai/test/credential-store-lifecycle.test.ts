import { expect, test } from "vitest";
import { InMemoryCredentialStore } from "../src/auth/credential-store.ts";

test("a queued credential edit preserves its asynchronous callback ordering", async () => {
	const store = new InMemoryCredentialStore();
	const order: string[] = [];
	const edit = store.modify("one", async () => {
		order.push("edit");
		return { type: "api_key", key: "fixture" };
	});
	queueMicrotask(() => order.push("queued"));
	await Promise.resolve();
	order.push("first await");
	await edit;
	expect(order).toEqual(["queued", "first await", "edit"]);
});

test("credential enumeration tracks changes, retained values and deletions by provider", async () => {
	const store = new InMemoryCredentialStore();
	await store.modify("key-provider", async () => ({ type: "api_key", key: "fixture" }));
	await store.modify("oauth-provider", async () => ({
		type: "oauth",
		access: "access",
		refresh: "refresh",
		expires: 100,
	}));
	expect(await store.list()).toEqual([
		{ providerId: "key-provider", type: "api_key" },
		{ providerId: "oauth-provider", type: "oauth" },
	]);
	expect(await store.modify("key-provider", async () => undefined)).toEqual({ type: "api_key", key: "fixture" });
	await store.delete("key-provider");
	expect(await store.read("key-provider")).toBeUndefined();
	expect(await store.list()).toEqual([{ providerId: "oauth-provider", type: "oauth" }]);
});

test("a failed credential edit does not block later edits on that provider or another provider", async () => {
	const store = new InMemoryCredentialStore(),
		entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const failure = new Error("Credential edit failed");
	const first = store.modify("one", async () => {
		entered.resolve();
		await release.promise;
		throw failure;
	});
	const rejected = expect(first).rejects.toBe(failure);
	await entered.promise;
	const next = store.modify("one", async (prior) => {
		expect(prior).toBeUndefined();
		return { type: "api_key", key: "next" };
	});
	await store.modify("two", async () => ({ type: "api_key", key: "independent" }));
	expect(await store.read("two")).toEqual({ type: "api_key", key: "independent" });
	release.resolve();
	await rejected;
	await next;
	expect(await store.read("one")).toEqual({ type: "api_key", key: "next" });
});

test("cancelling a queued credential deletion preserves the current value and does not block its successor", async () => {
	const store = new InMemoryCredentialStore(),
		entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const controller = new AbortController(),
		failure = new Error("Caller cancelled deletion");
	const first = store.modify("one", async () => {
		entered.resolve();
		await release.promise;
		return { type: "api_key", key: "retained" };
	});
	await entered.promise;
	const deletion = store.delete("one", { signal: controller.signal });
	const rejected = expect(deletion).rejects.toBe(failure);
	controller.abort(failure);
	release.resolve();
	await first;
	await rejected;
	await store.modify("one", async () => undefined);
	expect(await store.read("one")).toEqual({ type: "api_key", key: "retained" });
	expect(await store.list()).toEqual([{ providerId: "one", type: "api_key" }]);
});

function credentialWithRegion() {
	return { type: "api_key" as const, key: "fixture", env: { REGION: "original" } };
}

test("returning no credential replacement discards changes to the callback's input", async () => {
	const store = new InMemoryCredentialStore();
	await store.modify("one", async () => credentialWithRegion());
	const retained = await store.modify("one", async (current) => {
		if (current?.type !== "api_key" || !current.env) throw new Error("Missing stored credential");
		current.env.REGION = "discarded";
		return undefined;
	});
	expect(retained).toEqual(credentialWithRegion());
	expect(await store.read("one")).toEqual(credentialWithRegion());
});

test("a running credential edit remains private when the caller cancels", async () => {
	const store = new InMemoryCredentialStore();
	await store.modify("one", async () => credentialWithRegion());
	const controller = new AbortController();
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const edit = store.modify(
		"one",
		async (current) => {
			if (current?.type !== "api_key" || !current.env) throw new Error("Missing stored credential");
			current.env.REGION = "unpublished";
			entered.resolve();
			await release.promise;
			return current;
		},
		{ signal: controller.signal },
	);
	const rejected = expect(edit).rejects.toMatchObject({ name: "AbortError" });
	await entered.promise;
	const during = await store.read("one");
	controller.abort();
	release.resolve();
	await rejected;
	const after = await store.modify("one", async () => undefined);
	expect(during).toEqual(credentialWithRegion());
	expect(after).toEqual(credentialWithRegion());
});

test("callers hold detached credential values after a successful write", async () => {
	const store = new InMemoryCredentialStore();
	const input = credentialWithRegion();
	const written = await store.modify("one", async () => input);
	const read = await store.read("one");
	if (written?.type !== "api_key" || !written.env || read?.type !== "api_key" || !read.env)
		throw new Error("Missing stored credential");
	input.env.REGION = "write input";
	written.env.REGION = "write result";
	read.env.REGION = "read result";
	expect(await store.read("one")).toEqual(credentialWithRegion());
});
