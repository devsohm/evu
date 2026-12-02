import { describe, expect, it } from "vitest";
import { Type, type Tool } from "@evu/ai";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { asStreamId, type StreamEventRecord } from "@evu/engine";
import {
	buildContextView,
	createCompactionEvent,
	createRegistry,
	createSystemEvent,
	defineExtension,
	defineTool,
	hook,
	planSystemEntries,
	rankDocuments,
	registryReader,
	renderSections,
	replaySections,
	resolveLocalSchemaRef,
	section,
	tokenize,
	wrapSection,
} from "../src/index.ts";

describe("@evu/agent prompt sections, BM25 search, and ExtensionRegistry", () => {
	it("renders sections with error recovery, abort propagation, section deletion/reorder, and tool dedup/reorder", async () => {
		const reported: string[] = [];
		const shown = new Map([
			["a", "<a>\nold-a\n</a>"],
			["b", "<b>\nold-b\n</b>"],
		]);
		const secA = section({
			key: "a",
			render() {
				throw new Error("boom");
			},
		});
		const secB = section({
			key: "b",
			render: () => undefined,
		});
		const secC = section({
			key: "c",
			tag: false,
			render: () => "raw-c",
		});
		const reg = createRegistry();
		const baseInput = {
			streamId: asStreamId("p"),
			config: {},
			view: { entries: [], contributions: [], messages: [] },
			tools: [],
			deferredTools: [],
			registry: reg.reader(),
		};
		const rendered = await renderSections(
			[secA, secB, secC],
			[],
			baseInput,
			shown,
			(_err, s) => reported.push(s.key),
			BACKGROUND_CONTEXT,
		);
		expect(reported).toEqual(["a"]);
		expect(rendered.get("a")).toBe("<a>\nold-a\n</a>");
		expect(rendered.has("b")).toBe(false);
		expect(rendered.get("c")).toBe("raw-c");

		// Error on section without prior shown value
		const renderedMissing = await renderSections(
			[
				section({
					key: "z",
					render: () => {
						throw new Error("fail");
					},
				}),
			],
			[],
			baseInput,
			new Map(),
			() => {},
			BACKGROUND_CONTEXT,
		);
		expect(renderedMissing.size).toBe(0);

		// Abort signal rethrows
		const ac = new AbortController();
		ac.abort(new Error("cancelled"));
		await expect(
			renderSections([secA], [], baseInput, shown, () => {}, { ...BACKGROUND_CONTEXT, abortSignal: ac.signal }),
		).rejects.toThrow("boom");

		// replaySections handles null deletions
		expect(
			replaySections([
				{ role: "system", content: "", sections: { a: "1", b: "2" }, timestamp: 1 },
				{ role: "system", content: "", sections: { b: null }, timestamp: 2 },
			]),
		).toEqual(new Map([["a", "1"]]));

		// planSystemEntries: head reset omits prior SystemEntry, deduplicates tools, reorders sections & tools
		const t1: Tool = { name: "t1", description: "one", parameters: Type.Object({}) };
		const t2: Tool = { name: "t2", description: "two", parameters: Type.Object({}) };
		const sId = asStreamId("p");
		const oldSys: StreamEventRecord = {
			streamId: sId,
			seq: 1,
			...createSystemEvent({
				role: "system",
				content: "",
				sections: { b: "2", a: "1" },
				toolsAdded: [t1, t2],
				timestamp: 1,
			}),
			committedAt: 1,
		};
		const headRec: StreamEventRecord & { headSeq: number } = {
			streamId: sId,
			seq: 2,
			...createCompactionEvent("sum", 1, "manual", 2),
			committedAt: 2,
			headSeq: 1,
		};
		const headDrafts = planSystemEntries(
			{ head: headRec, entries: [headRec, oldSys], contributions: [], messages: [] },
			new Map([["a", "1"]]),
			[t1, t1, t2],
			3,
		);
		expect(headDrafts).toHaveLength(1);
		expect((headDrafts[0]!.payload as { edits?: unknown[] }).edits).toEqual([{ targetSeq: 1, action: "omit" }]);

		// Section reorder + tool reorder
		const viewWithSys = buildContextView([oldSys]);
		const reorderDrafts = planSystemEntries(
			viewWithSys,
			new Map([
				["a", "1"],
				["b", "2"],
			]),
			[t2, t1],
			4,
		);
		expect(reorderDrafts).toHaveLength(2);
		// Section value removal / modification without reorder
		const modDrafts = planSystemEntries(viewWithSys, new Map([["b", "2-new"]]), [t1], 5);
		expect(modDrafts).toHaveLength(1);
		// Tool-only change (no section change)
		const toolOnly = planSystemEntries(
			viewWithSys,
			new Map([
				["b", "2"],
				["a", "1"],
			]),
			[t1],
			6,
		);
		expect(toolOnly).toHaveLength(1);
		// No change at all
		expect(
			planSystemEntries(
				viewWithSys,
				new Map([
					["b", "2"],
					["a", "1"],
				]),
				[t1, t2],
				7,
			),
		).toEqual([]);
	});

	it("retains the previous section and renders later sections when a wrapper throws during setup", async () => {
		const failure = new Error("section wrapper failed");
		const wrapped = section({ key: "wrapped", tag: false, render: () => "new" });
		const next = section({ key: "next", tag: false, render: () => "next" });
		const wrapper = wrapSection("wrapped", () => {
			throw failure;
		});
		const reports: { error: unknown; key: string }[] = [];
		const rendered = await renderSections(
			[wrapped, next],
			[wrapper],
			{
				streamId: asStreamId("prompt-wrapper-fallback"),
				config: {},
				view: { entries: [], contributions: [], messages: [] },
				tools: [],
				deferredTools: [],
				registry: createRegistry().reader(),
			},
			new Map([["wrapped", "previous"]]),
			(error, failed) => reports.push({ error, key: failed.key }),
			BACKGROUND_CONTEXT,
		);
		expect(reports).toEqual([{ error: failure, key: "wrapped" }]);
		expect([...rendered]).toEqual([
			["wrapped", "previous"],
			["next", "next"],
		]);
	});

	it("handles BM25 unicode/stemming/empty search and RFC 6901 schema refs safely", () => {
		expect(tokenize("cities boxes classes dogs café日本語")).toEqual(["city", "box", "class", "dog", "café", "日本語"]);
		expect(tokenize("camelCaseHTTPServer")).toEqual(["camel", "case", "http", "server"]);
		expect(rankDocuments("", [{ name: "a", text: "b" }], 5)).toEqual([]);
		expect(rankDocuments("foo", [], 5)).toEqual([]);
		expect(rankDocuments("foo", [{ name: "a", text: "foo" }], 0)).toEqual([]);
		expect(rankDocuments("café_tool", [{ name: "ns__café_tool", text: "", namespaceText: "café" }], 5)).toEqual([
			"ns__café_tool",
		]);

		const schema = {
			$defs: {
				"a/b~c": { type: "string" },
				"has space": { type: "number" },
			},
		};
		expect(resolveLocalSchemaRef("#", schema)).toBe(schema);
		expect(resolveLocalSchemaRef("#bad", schema)).toBeUndefined();
		expect(resolveLocalSchemaRef("http://example.com/a", schema)).toBeUndefined();
		expect(resolveLocalSchemaRef("#/$defs/a~1b~0c", schema)).toEqual({ type: "string" });
		expect(resolveLocalSchemaRef("#/$defs/has%20space", schema)).toEqual({ type: "number" });
		expect(resolveLocalSchemaRef("#/$defs/%E0%A4%A", schema)).toBeUndefined();
		expect(resolveLocalSchemaRef("#/__proto__/toString", schema)).toBeUndefined();
		expect(resolveLocalSchemaRef("#/constructor", schema)).toBeUndefined();
	});

	it("exercises ExtensionRegistry register/unregister/listeners/hook helper/method binding", async () => {
		expect(hook({})).toEqual({});
		expect(
			hook({
				beforeRequest: () => undefined,
				beforeTool: () => undefined,
				beforeCompact: () => undefined,
			}),
		).toMatchObject({
			generationHooks: [expect.any(Object)],
			toolHooks: [expect.any(Object)],
			compactionHooks: [expect.any(Object)],
		});

		const reg = createRegistry();
		let changes = 0;
		const unsub1 = reg.onChange(() => {
			changes++;
		});
		reg.onChange(() => {
			throw new Error("isolated");
		});

		const toolObj = {
			tag: "bound",
			name: "t1",
			description: "d",
			parameters: Type.Object({ x: Type.String() }),
			prepareArguments(args: Record<string, unknown>) {
				return { ...args, tag: this.tag };
			},
			async reconcile() {
				return { status: "completed" as const, value: "ok" };
			},
			async cancel() {},
			async execute() {
				return { output: [{ type: "text" as const, text: "ok" }] };
			},
		};

		reg.register(
			defineExtension({
				name: "e1",
				tools: [toolObj],
				sections: [
					section({ key: "s2", priority: 10, render: () => "2" }),
					section({ key: "s1", priority: -1, render: () => "1" }),
					section({ key: "s0", render: () => "0" }),
				],
			}),
		);
		reg.register(
			defineExtension({
				name: "e2",
				tools: [
					defineTool({
						name: "t1",
						description: "dup",
						parameters: Type.Object({}),
						async execute() {
							return {};
						},
					}),
				],
			}),
		);

		expect(reg.version).toBe(2);
		expect(changes).toBe(2);
		expect(() => registryReader(reg)).toThrow(/Duplicate tool "t1".*"e1".*"e2"/);
		const r = registryReader(reg, ["e1"]);
		expect(r.sections.map((s) => s.key)).toEqual(["s1", "s0", "s2"]);
		const t = r.getTool("t1")!;
		expect(t.prepareArguments?.({ x: "1" })).toEqual({ x: "1", tag: "bound" });
		expect(await t.reconcile?.({} as never, {}, new AbortController().signal)).toEqual({
			status: "completed",
			value: "ok",
		});
		await t.cancel?.({} as never, {} as never, new AbortController().signal);
		expect(r.toolsForCaller("model")).toHaveLength(1);

		expect(reg.unregister("missing")).toBe(false);
		expect(reg.unregister("e2")).toBe(true);
		unsub1();
		expect(reg.unregister("e1")).toBe(true);
		expect(changes).toBe(3);
	});
});
