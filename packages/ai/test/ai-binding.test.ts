import { expect, test } from "vitest";
import { createAiBindingFetch } from "../src/api/cloudflare/ai-binding.ts";

test("an AI binding without fetch fails before any request is constructed", () => {
	expect(() => createAiBindingFetch({ aiGatewayLogId: null })).toThrow(
		"createAiBindingFetch: the AI binding does not expose fetch()",
	);
});

test("AI binding passthrough preserves a streaming body and its request options", async () => {
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new Uint8Array([0, 10, 255]));
			controller.close();
		},
	});
	const init: RequestInit = { method: "PATCH", body, headers: { "x-test": "kept" } };
	const url = new URL("https://workers-binding.ai/gateway?debug=1");
	const response = new Response("streamed", { status: 201 });
	const binding = {
		aiGatewayLogId: "trace",
		async fetch(input: Request | string | URL, options?: RequestInit) {
			expect(this.aiGatewayLogId).toBe("trace");
			expect(input).toBe(url);
			expect(options).toBe(init);
			return response;
		},
	};
	const fetch = createAiBindingFetch(binding);
	expect(await fetch(url, init)).toBe(response);
	expect(body.locked).toBe(false);
	expect(await new Response(body).arrayBuffer()).toEqual(new Uint8Array([0, 10, 255]).buffer);
});
