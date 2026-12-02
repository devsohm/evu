import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { expect, it } from "vitest";
import { getOrThrow, type FileChange } from "../src/index.ts";
import { createMemoryTransportPair, createRemoteEnv } from "../src/remote/client.ts";
import type { EnvRpcMessage, EnvTransport } from "../src/remote/protocol.ts";

it.each([
	{ boundary: "reply", immediate: false },
	{ boundary: "installed", immediate: false },
	{ boundary: "reply", immediate: true },
] as const)(
	"restores a watch at the $boundary boundary with immediate replacement=$immediate",
	async ({ boundary, immediate }) => {
		const pairs = [createMemoryTransportPair(), createMemoryTransportPair()];
		const watches: { handleId: number; channel: string }[][] = [[], []];
		const stopped: number[][] = [[], []];
		const changes: FileChange[] = [];
		for (const [index, pair] of pairs.entries()) {
			pair.server.onMessage((message) => {
				if (message.kind !== "req") return;
				let result: unknown;
				if (message.method === "fs.watch") {
					const handleId = index + 1;
					watches[index]!.push({ handleId, channel: String(message.params?.channel) });
					result = { handleId, mode: index === 0 ? "native" : "polling" };
				} else if (message.method === "watch.stop") {
					stopped[index]!.push(Number(message.params?.handleId));
				} else if (message.method === "fs.absolutePath") result = "/fixture";
				pair.server.send({ kind: "res", id: message.id, ok: true, result });
				if (index === 0 && boundary === "reply" && message.method === "fs.watch") {
					queueMicrotask(() => void pair.server.close());
				}
			});
		}
		let replacementMessage: (message: EnvRpcMessage) => void = () => {};
		const replacement: EnvTransport = {
			...pairs[1]!.client,
			onMessage(listener) {
				replacementMessage = listener;
				return pairs[1]!.client.onMessage(listener);
			},
			send(message) {
				if (immediate && message.kind === "req" && message.method === "fs.watch") {
					watches[1]!.push({ handleId: 2, channel: String(message.params?.channel) });
					replacementMessage({ kind: "res", id: message.id, ok: true, result: { handleId: 2, mode: "polling" } });
				} else pairs[1]!.client.send(message);
			},
		};
		const remote = createRemoteEnv(pairs[0]!.client, {
			cwd: "/fixture",
			reconnectDelayMs: 0,
			maxReconnectAttempts: 1,
			reconnect: () => replacement,
		});
		try {
			const watcher = getOrThrow(
				await remote.watch([{ path: "." }], (change) => changes.push(change), BACKGROUND_CONTEXT),
			);
			if (boundary === "installed") await pairs[0]!.server.close();
			expect(getOrThrow(await remote.absolutePath(".", BACKGROUND_CONTEXT))).toBe("/fixture");
			expect(watches.map((requests) => requests.length)).toEqual([1, 1]);
			expect(changes).toEqual([{ kind: "overflow" }]);
			expect(watcher.mode).toBe("polling");
			await watcher.stop(BACKGROUND_CONTEXT);
			await watcher.stop(BACKGROUND_CONTEXT);
			expect(stopped).toEqual([[], [2]]);
			pairs[1]!.server.send({
				kind: "evt",
				channel: watches[1]![0]!.channel,
				data: { kind: "paths", paths: ["late"] },
			});
			await remote.absolutePath(".", BACKGROUND_CONTEXT);
			expect(changes).toEqual([{ kind: "overflow" }]);
		} finally {
			await remote.close();
			for (const pair of pairs) await pair.server.close();
		}
	},
);

it("releases a replacement watch when the original acquisition fails during reconnection", async () => {
	const first = createMemoryTransportPair();
	const second = createMemoryTransportPair();
	const active = new Set<number>();
	first.server.onMessage((message) => {
		if (message.kind === "req" && message.method === "fs.watch") void first.server.close();
	});
	second.server.onMessage((message) => {
		if (message.kind !== "req") return;
		let result: unknown;
		if (message.method === "fs.watch") {
			active.add(2);
			result = { handleId: 2, mode: "native" };
		} else if (message.method === "watch.stop") active.delete(Number(message.params?.handleId));
		else if (message.method === "fs.absolutePath") result = "/fixture";
		second.server.send({ kind: "res", id: message.id, ok: true, result });
	});
	const remote = createRemoteEnv(first.client, {
		cwd: "/fixture",
		reconnectDelayMs: 0,
		maxReconnectAttempts: 1,
		reconnect: () => second.client,
	});
	try {
		expect(await remote.watch([{ path: "." }], () => {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: false });
		expect(getOrThrow(await remote.absolutePath(".", BACKGROUND_CONTEXT))).toBe("/fixture");
		expect([...active]).toEqual([]);
	} finally {
		await remote.close();
		await first.server.close();
		await second.server.close();
	}
});
