import { describe, expect, it } from "vitest";
import { Type } from "typebox";
import { fauxProvider, fauxToolCall } from "../src/providers/faux.ts";
import { cleanupSessionResources, registerSessionResourceCleanup } from "../src/session-resources.ts";
import { toToolDeclaration } from "../src/utils/transcript.ts";
import { validateToolArguments } from "../src/utils/validation.ts";

describe("@evu/ai uncovered edge coverage", () => {
	it("registers, invokes, aggregates errors, and unsubscribes session resource cleanups", () => {
		const seen: (string | undefined)[] = [];
		const offOk = registerSessionResourceCleanup((id) => seen.push(id));
		const offFail = registerSessionResourceCleanup(() => {
			throw new Error("cleanup_failed");
		});
		try {
			expect(() => cleanupSessionResources("sess-1")).toThrow(AggregateError);
			expect(seen).toEqual(["sess-1"]);
		} finally {
			offOk();
			offFail();
		}
		cleanupSessionResources("sess-2");
		expect(seen).toEqual(["sess-1"]);
	});

	it("generates default fauxToolCall IDs and ignores unknown cancelDeferred handles", async () => {
		const call = fauxToolCall("ping", { a: 1 });
		expect(call.id).toBeTruthy();
		const faux = fauxProvider();
		const model = faux.getModel();
		await faux.provider.cancelDeferred?.(model, {
			id: "missing-deferred-id",
			provider: faux.provider.name,
			modelId: model.id,
			api: model.api,
		});
		expect(faux.state.cancelledDeferred.length).toBe(1);
	});

	it("preserves constrainedSampling in toToolDeclaration", () => {
		const decl = toToolDeclaration({
			name: "strict_tool",
			description: "strict",
			parameters: Type.Object({ x: Type.String() }),
			constrainedSampling: { type: "json_schema", strict: "require" },
		});
		expect(decl.constrainedSampling).toEqual({ type: "json_schema", strict: "require" });
	});

	it("covers validation union type matching, subValidator errors, and cloneNullProto fallbacks", () => {
		const badAnyOfTool = {
			name: "t_anyof",
			description: "d",
			parameters: {
				type: "object",
				properties: {
					v: { anyOf: [123, { type: "number" }] },
					n: { type: "number" },
				},
				required: ["v", "n"],
			} as never,
		};
		expect(
			validateToolArguments(badAnyOfTool, {
				type: "toolCall",
				id: "1",
				name: "t_anyof",
				arguments: { v: "42", n: "7" },
			}),
		).toEqual({ v: 42, n: 7 });

		const unionTool = {
			name: "t_union",
			description: "d",
			parameters: {
				type: "object",
				properties: {
					a: { type: ["integer", "string"] },
					b: { type: ["custom", "string"] },
				},
			} as never,
		};
		expect(
			validateToolArguments(unionTool, {
				type: "toolCall",
				id: "2",
				name: "t_union",
				arguments: { a: 3, b: "hi" },
			}),
		).toEqual({ a: 3, b: "hi" });
		expect(
			validateToolArguments(unionTool, {
				type: "toolCall",
				id: "3",
				name: "t_union",
				arguments: { a: 3.5, b: "hi" },
			}),
		).toEqual({ a: "3.5", b: "hi" });

		const anyTool = {
			name: "t_any",
			description: "d",
			parameters: Type.Object({ x: Type.Any() }),
		};
		expect(() =>
			validateToolArguments(anyTool, {
				type: "toolCall",
				id: "4",
				name: "t_any",
				arguments: { x: () => 1 } as never,
			}),
		).toThrow();
		const big = new Array<number>(4097).fill(1);
		expect(
			(
				validateToolArguments(anyTool, {
					type: "toolCall",
					id: "5",
					name: "t_any",
					arguments: { x: big },
				}) as { x: number[] }
			).x.length,
		).toBe(4097);
		const sparse: unknown[] = [];
		sparse[2] = 1;
		expect(
			(
				validateToolArguments(anyTool, {
					type: "toolCall",
					id: "6",
					name: "t_any",
					arguments: { x: sparse } as never,
				}) as { x: unknown[] }
			).x.length,
		).toBe(3);
		const throwingObj = {};
		Object.defineProperty(throwingObj, "x", {
			enumerable: true,
			get() {
				throw new Error("getter_boom");
			},
		});
		expect(() =>
			validateToolArguments(anyTool, {
				type: "toolCall",
				id: "7",
				name: "t_any",
				arguments: throwingObj as never,
			}),
		).toThrow("getter_boom");
	});
});
