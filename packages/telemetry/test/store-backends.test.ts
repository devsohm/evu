import { afterEach, expect, test, vi } from "vitest";
import { InMemoryTelemetryContext, type TelemetryContext, type TelemetryStore } from "../src/index.ts";

afterEach(() => vi.restoreAllMocks());
function fixture() {
	const recorder = new InMemoryTelemetryContext();
	return { context: recorder, store: recorder, propagation: recorder, async flush() {}, async close() {} };
}
for (const backend of ["memory"] as const) {
	test(`${backend} queries expose a finished child while its parent is still running`, async () => {
		const f = await fixture();
		const childFinished = Promise.withResolvers<void>(),
			releaseParent = Promise.withResolvers<void>();
		const running = f.context.startSpan({ name: "parent" }, async (parent) => {
			await parent.startSpan({ name: "child" }, () => {});
			childFinished.resolve();
			await releaseParent.promise;
		});
		try {
			await childFinished.promise;
			await f.flush();
			const first = (await f.store.findTraces()).traces;
			expect(first).toHaveLength(1);
			expect(first[0]!.spans.map((span) => span.name)).toEqual(["child"]);
			expect(first[0]!.spans[0]!.parentId).toBe(first[0]!.traceId);
			releaseParent.resolve();
			await running;
			await f.flush();
			expect((await f.store.getTrace(first[0]!.traceId))?.spans.map((span) => span.name)).toEqual(["parent", "child"]);
		} finally {
			releaseParent.resolve();
			await running;
			await f.close();
		}
	});

	test(`${backend} trace pages retain whole traces with tied timestamps and detached snapshots`, async () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(10000);
		const clock = vi.spyOn(performance, "now").mockReturnValue(0);
		const f = await fixture();
		try {
			for (let i = 0; i < 7; i++) {
				now.mockReturnValue(10000);
				clock.mockReturnValue(0);
				await f.context.startSpan({ name: "request", attributes: { index: i } }, async (parent) => {
					parent.addEvent("sent", { labels: ["initial"] });
					now.mockReturnValue(10001);
					clock.mockReturnValue(1);
					await parent.startSpan({ name: "parse" }, () => {});
				});
			}
			await f.flush();
			const all = await f.store.findTraces({ limit: 100 });
			expect(all.traces.map((trace) => trace.spans.map((span) => span.name))).toEqual(
				Array.from({ length: 7 }, () => ["request", "parse"]),
			);
			expect(all.traces.map((trace) => trace.spans.map((span) => span.startedMs))).toEqual(
				Array.from({ length: 7 }, () => [10000, 10001]),
			);
			const ids: string[] = [];
			let cursor: string | undefined;
			do {
				const page = await f.store.findTraces({ limit: 2, cursor });
				ids.push(...page.traces.map((trace) => trace.traceId));
				cursor = page.cursor;
			} while (cursor);
			expect(ids).toEqual(all.traces.map((trace) => trace.traceId));
			expect(new Set(ids).size).toBe(7);
			const first = all.traces[0]!;
			first.spans[0]!.attributes.index = -1;
			first.spans[0]!.events[0]!.attributes.labels = ["edited"];
			expect((await f.store.getTrace(first.traceId))?.spans[0]?.attributes.index).not.toBe(-1);
			expect((await f.store.getTrace(first.traceId))?.spans[0]?.events[0]?.attributes.labels).toEqual(["initial"]);
		} finally {
			await f.close();
		}
	});

	test(`${backend} store requires a complete trace and matches typed attributes on the same span`, async () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(10000);
		let tick = 0;
		vi.spyOn(performance, "now").mockImplementation(() => ++tick / 1000);
		const f = await fixture();
		const gate = Promise.withResolvers<void>();
		const active = f.context.startSpan({ name: "pending" }, () => gate.promise);
		try {
			await f.flush();
			expect((await f.store.findTraces()).traces).toEqual([]);
			gate.resolve();
			await active;
			await f.context.startSpan({ name: "split" }, async (root) => {
				await root.startSpan({ name: "left", attributes: { a: true } }, () => {});
				await root.startSpan({ name: "right", attributes: { b: 2 } }, () => {});
			});
			now.mockReturnValue(20000);
			await f.context.startSpan({ name: "matched" }, async (root) => {
				await root.startSpan({ name: "child", attributes: { a: true, b: 2 } }, (span) =>
					span.setStatus({ status: "error" }),
				);
			});
			await f.flush();
			const names = async (query: Parameters<TelemetryStore["findTraces"]>[0]) =>
				(await f.store.findTraces(query)).traces.map((trace) => trace.spans[0]?.name);
			expect(await names({ attributes: { a: true, b: 2 } })).toEqual(["matched"]);
			expect(await names({ attributes: { a: 1 } })).toEqual([]);
			expect(await names({ errors: true, startMin: 20000, startMax: 20000 })).toEqual(["matched"]);
			expect(await names({ name: "child" })).toEqual([]);
		} finally {
			gate.resolve();
			await active;
			await f.close();
		}
	});

	test(`${backend} propagation continues across recorders without turning links into parents`, async () => {
		const sender = await fixture(),
			receiver = await fixture();
		try {
			let remote: TelemetryContext | undefined;
			await sender.context.startSpan({ name: "sender" }, (span) => {
				const wire = JSON.parse(JSON.stringify(sender.propagation.inject(span)));
				remote = receiver.propagation.extract(wire);
			});
			if (!remote) throw new Error("Missing remote context");
			await remote.startSpan({ name: "receiver" }, () => {});
			await receiver.context.startSpan(
				{ name: "linked", links: [{ context: remote, attributes: { why: "work" } }] },
				() => {},
			);
			await sender.flush();
			await receiver.flush();
			const sent = (await sender.store.findTraces()).traces[0]!;
			expect((await receiver.store.getTrace(sent.traceId))?.spans.map((span) => [span.name, span.parentId])).toEqual([
				["receiver", sent.spans[0]!.id],
			]);
			const linked = (await receiver.store.findTraces({ name: "linked" })).traces[0]!;
			expect(linked.spans[0]!.parentId).toBeUndefined();
			expect(linked.spans[0]!.links).toEqual([
				{ traceId: sent.traceId, spanId: sent.spans[0]!.id, attributes: { why: "work" } },
			]);
		} finally {
			await sender.close();
			await receiver.close();
		}
	});
}
