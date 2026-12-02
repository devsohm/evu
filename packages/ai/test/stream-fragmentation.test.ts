import { expect, test } from "vitest";
import { anthropicEvents } from "../src/api/anthropic/sse.ts";
import { codexSSE } from "../src/api/openai/codex-protocol.ts";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import { isContextOverflow } from "../src/utils/overflow.ts";

function stream(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
	return new ReadableStream({
		start(controller) {
			for (let i = 0; i < bytes.length; i += size) controller.enqueue(bytes.subarray(i, i + size));
			controller.close();
		},
	});
}

test.each(["\r\n", "\r", "\n"])(
	"Anthropic retains one multi-line event across every fragmentation with %j",
	async (ending) => {
		const text = [": waiting", "event: message_stop", 'data: {"type":', 'data: "message_stop"}', "", ""].join(ending);
		const bytes = new TextEncoder().encode(text);
		for (let size = 1; size <= bytes.length; size++) {
			const output = [];
			for await (const event of anthropicEvents(new Response(stream(bytes, size)))) output.push(event);
			expect(output).toEqual([{ type: "message_stop" }]);
		}
	},
);

test.each(["\r\n", "\r", "\n"])("Codex decodes UTF-8 and multi-line data with %j boundaries", async (ending) => {
	const bytes = new TextEncoder().encode(
		['data: {"type":"response.created",', 'data: "label":"é🙂"}', "", "data: [DONE]"].join(ending),
	);
	for (let size = 1; size <= bytes.length; size++) {
		const output = [];
		for await (const event of codexSSE(new Response(stream(bytes, size)))) output.push(event);
		expect(output).toEqual([{ type: "response.created", label: "é🙂" }]);
	}
});

test.each(["my_request_too_large", "request_too_large_but_retryable", "xrequest_too_large", "request_too_large9"])(
	"overflow ignores an error code inside %s",
	(code) => {
		expect(isContextOverflow(fauxAssistantMessage([], { stopReason: "error", errorMessage: `400: ${code}` }))).toBe(
			false,
		);
	},
);

test.each(["request_too_large", '"REQUEST_TOO_LARGE"', "[request_too_large]"])(
	"overflow accepts a complete code %s",
	(code) => {
		expect(isContextOverflow(fauxAssistantMessage([], { stopReason: "error", errorMessage: `400: ${code}` }))).toBe(
			true,
		);
	},
);
