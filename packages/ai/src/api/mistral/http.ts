import { SseDecoder } from "../../utils/sse.ts";
import type { Model, ProviderHeaders } from "../../types.ts";
import { observeProviderResponse } from "../../internal/response.ts";
import { getIdentityHeaders } from "../../utils/identity.ts";
import { retryProviderRequest } from "../../utils/provider-retry.ts";
import type { MistralOptions } from "../shared/options.ts";
import { type MistralPayload, mistralWirePayload } from "./request.ts";
export interface MistralChunk {
	id?: string;
	usage?: Record<string, unknown> & { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
	choices: {
		finish_reason?: string | null;
		delta: {
			content?: string | { type: string; text?: string; thinking?: { text?: string }[] }[] | null;
			tool_calls?:
				| { id?: string; index?: number; function: { name: string; arguments: string | Record<string, unknown> } }[]
				| null;
		};
	}[];
}
class HttpError extends Error {
	readonly status: number;
	readonly headers: Headers;
	readonly body: string;
	constructor(response: Response, body: string) {
		super(response.statusText || `Request failed with status ${response.status}`);
		this.name = "MistralHttpError";
		this.status = response.status;
		this.headers = response.headers;
		this.body = body;
	}
}
export function mistralError(error: unknown): string {
	if (error instanceof Error) {
		const status =
			error instanceof HttpError
				? error.status
				: "statusCode" in error && typeof error.statusCode === "number"
					? error.statusCode
					: undefined;
		const body = "body" in error && typeof error.body === "string" ? error.body.trim() : undefined;
		return status !== undefined
			? `Mistral API error (${status}): ${body ? (body.length <= 4000 ? body : `${body.slice(0, 4000)}... [truncated ${body.length - 4000} chars]`) : error.message}`
			: error.message;
	}
	try {
		return JSON.stringify(error) ?? String(error);
	} catch {
		return String(error);
	}
}
function apply(headers: Headers, values?: ProviderHeaders): void {
	for (const [name, value] of Object.entries(values ?? {})) {
		if (value === null) headers.delete(name);
		else headers.set(name, value);
	}
}
export async function mistralHttp(
	model: Model<"mistral-conversations">,
	payload: MistralPayload,
	apiKey: string,
	options: MistralOptions,
): Promise<{ source: AsyncIterable<MistralChunk>; signal: AbortSignal; abortReason: () => unknown }> {
	const base = new URL(model.baseUrl);
	base.pathname = base.pathname.replace(/\/+$/u, "") + "/";
	const headers = new Headers({
		...getIdentityHeaders(model, options.identity),
		accept: "text/event-stream",
		authorization: `Bearer ${apiKey}`,
		"content-type": "application/json",
	});
	apply(headers, model.headers);
	apply(headers, options.headers);
	const affinity = [model.headers, options.headers].some((values) =>
		Object.keys(values ?? {}).some((name) => name.toLowerCase() === "x-affinity"),
	);
	if (options.sessionId && options.cacheRetention !== "none" && !affinity) headers.set("x-affinity", options.sessionId);
	const timeoutMs = options.timeoutMs ?? 60000,
		timeout = AbortSignal.timeout(timeoutMs),
		signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
	const fetch = options.fetch ?? globalThis.fetch;
	const url = new URL("v1/chat/completions", base);
	const body = JSON.stringify(mistralWirePayload(payload));
	let response: Response;
	try {
		response = await retryProviderRequest(
			async () => {
				signal.throwIfAborted();
				const result = await fetch(url, { method: "POST", headers, body, signal });
				try {
					await observeProviderResponse(result, model, options, signal);
				} catch (error) {
					throw new Error(mistralError(error), { cause: error });
				}
				if (signal.aborted) {
					void result.body?.cancel().catch(() => {});
					signal.throwIfAborted();
				}
				if (!result.ok) throw new HttpError(result, await result.text());
				return result;
			},
			{ maxRetries: options.maxRetries, maxRetryDelayMs: options.maxRetryDelayMs, signal },
		);
	} catch (error) {
		if (timeout.aborted && signal.reason === timeout.reason)
			throw new Error(`Mistral response headers timed out after ${timeoutMs}ms`);
		if (signal.aborted) throw signal.reason;
		throw error;
	}
	if (!response.body) throw new Error("Mistral response has no body");
	const abortReason = () =>
		timeout.aborted && signal.reason === timeout.reason
			? new Error(`Mistral response body timed out after ${timeoutMs}ms`)
			: signal.reason;
	return { source: events(response.body, signal, abortReason), signal, abortReason };
}
const doneFrame = Symbol();
function parseFrame(data: string): MistralChunk | typeof doneFrame | undefined {
	data = data.trim();
	if (!data) return undefined;
	if (data === "[DONE]") return doneFrame;
	const parsed: unknown = JSON.parse(data);
	if (!parsed || typeof parsed !== "object" || !("choices" in parsed) || !Array.isArray(parsed.choices))
		throw new Error("Invalid Mistral streaming event");
	return parsed as MistralChunk;
}
async function* events(
	body: ReadableStream<Uint8Array>,
	signal: AbortSignal,
	abortReason: () => unknown,
): AsyncGenerator<MistralChunk> {
	const reader = body.getReader(),
		decoder = new SseDecoder();
	const cancel = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		for (;;) {
			signal.throwIfAborted();
			const chunk = await reader.read();
			signal.throwIfAborted();
			for (const frame of chunk.done ? decoder.end() : decoder.push(chunk.value)) {
				const event = parseFrame(frame.data);
				if (event === doneFrame) return;
				if (event) yield event;
			}
			if (chunk.done) return;
		}
	} catch (error) {
		throw signal.aborted ? abortReason() : error;
	} finally {
		signal.removeEventListener("abort", cancel);
		try {
			await reader.cancel();
		} catch {}
		try {
			reader.releaseLock();
		} catch {}
	}
}
