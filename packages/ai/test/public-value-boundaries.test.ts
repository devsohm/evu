import { expect, test } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import type { DeferredHandle, Tool, ToolCall } from "../src/types.ts";
import { estimateMessageTokens } from "../src/utils/estimate.ts";
import { normalizeProviderError } from "../src/utils/error-body.ts";
import { getCurrentSystemMessage } from "../src/utils/transcript.ts";

test("a parsed error body with no prototype retains its provider diagnostic", () => {
	const body = Object.assign(Object.create(null), { message: "gateway rejected the request" });
	const error = Object.assign(new Error("Gateway error"), { status: 502, error: body });
	expect(normalizeProviderError(error)).toEqual({
		status: 502,
		body: '{"message":"gateway rejected the request"}',
		message: "Gateway error",
		messageCarriesBody: false,
	});
	expect(Object.getPrototypeOf(body)).toBeNull();
});

test("token estimation tolerates arguments whose custom JSON representation is absent", () => {
	const arguments_: ToolCall["arguments"] = {};
	Object.defineProperty(arguments_, "toJSON", { value: () => undefined });
	const message = fauxAssistantMessage({ type: "toolCall", id: "opaque", name: "inspect", arguments: arguments_ });
	expect(estimateMessageTokens(message)).toBe(Math.ceil(("inspect".length + "undefined".length) / 3.5));
	expect(message.content[0]).toHaveProperty("arguments", arguments_);
	expect(Object.keys(arguments_)).toEqual([]);
});

test("a tools-only transcript record gets a canonical timestamp without changing its declaration", () => {
	const tool: Tool = { name: "read", description: "Read a file", parameters: { type: "object" } };
	const record = { role: "system", content: "", toolsAdded: [tool] };
	expect(getCurrentSystemMessage([record])).toEqual({
		role: "system",
		content: "",
		toolsAdded: [tool],
		timestamp: 0,
	});
	expect(record).not.toHaveProperty("timestamp");
});

test("a scripted assistant result retains a supplied deferred handle and polling metadata", () => {
	const handle: DeferredHandle = {
		provider: "faux",
		modelId: "faux-1",
		api: "faux",
		id: "pending-response",
		pollAfterMs: 20,
	};
	const message = fauxAssistantMessage([], { stopReason: "pending", deferred: handle, timestamp: 0 });
	expect(message).toMatchObject({ stopReason: "pending", timestamp: 0, deferred: handle });
	expect(message.deferred).toBe(handle);
});
