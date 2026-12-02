import type { BetaRawMessageStreamEvent } from "@anthropic-ai/sdk/resources/beta/messages/messages.js";
import { parseJsonWithRepair } from "../../utils/json-parse.ts";
import { SseDecoder, type ServerSentEvent } from "../../utils/sse.ts";

const eventTypes = new Set([
	"message_start",
	"message_delta",
	"message_stop",
	"content_block_start",
	"content_block_delta",
	"content_block_stop",
]);
async function* frames(body: ReadableStream<Uint8Array>, signal?: AbortSignal): AsyncGenerator<ServerSentEvent> {
	const reader = body.getReader(),
		decoder = new SseDecoder();
	let finished = false;
	try {
		for (;;) {
			if (signal?.aborted) throw new Error("Request was aborted");
			const chunk = await reader.read();
			finished = chunk.done;
			yield* chunk.done ? decoder.end() : decoder.push(chunk.value);
			if (chunk.done) return;
		}
	} finally {
		if (!finished) void reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}
export async function* anthropicEvents(
	response: Response,
	signal?: AbortSignal,
): AsyncGenerator<BetaRawMessageStreamEvent> {
	if (!response.body) throw new Error("Attempted to iterate over an Anthropic response with no body");
	let started = false;
	for await (const frame of frames(response.body, signal)) {
		if (frame.event === "error") throw new Error(frame.data);
		if (!eventTypes.has(frame.event ?? "")) continue;
		try {
			const parsed = parseJsonWithRepair<BetaRawMessageStreamEvent>(frame.data);
			if (parsed.type === "message_start") started = true;
			const stopped = parsed.type === "message_stop";
			yield parsed;
			if (stopped) return;
		} catch (error) {
			throw new Error(
				`Could not parse Anthropic SSE event ${frame.event}: ${error instanceof Error ? error.message : String(error)}; data=${frame.data}; raw=${frame.raw.join("\\n")}`,
			);
		}
	}
	if (started) throw new Error("Anthropic stream ended before message_stop");
}
