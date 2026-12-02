import { getIdentityHeaders } from "../utils/identity.ts";
import type { AnyModel, ProviderRequestOptions } from "../types.ts";
import { observeProviderResponse } from "./response.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { providerHeadersToRecord } from "../utils/headers.ts";
import { retryProviderRequest } from "../utils/provider-retry.ts";

async function responseText(response: Response, signal: AbortSignal | undefined): Promise<string> {
	if (!signal || !response.body) return response.text();
	const reader = response.body.getReader(),
		decoder = new TextDecoder();
	let text = "";
	try {
		for (;;) {
			const { done, value } = await raceWithAbortSignal(reader.read(), signal);
			if (done) return text + decoder.decode();
			text += decoder.decode(value, { stream: true });
		}
	} finally {
		reader.releaseLock();
	}
}

export async function postProviderJson<T extends AnyModel>({
	label,
	url,
	model,
	body,
	options,
	apiKey,
	observe,
	noRetryStatuses,
}: {
	label: string;
	url: URL | string;
	model: T;
	body: unknown;
	options?: ProviderRequestOptions<T>;
	apiKey?: string;
	observe: boolean;
	noRetryStatuses?: readonly number[];
}): Promise<unknown> {
	const caller = options?.signal;
	const onPayload = observe ? options?.onPayload : undefined;
	let replacement: unknown;
	if (observe) {
		try {
			if (onPayload) caller?.throwIfAborted();
			const observed = Promise.resolve(onPayload?.call(options, body, model));
			replacement = await (caller && onPayload ? raceWithAbortSignal(observed, caller) : observed);
		} catch (error) {
			if (caller?.aborted) throw new DOMException("Request aborted", "AbortError");
			throw error;
		}
	}
	const payload = replacement === undefined ? body : replacement;
	const fetch = options?.fetch ?? globalThis.fetch;
	const key = apiKey ?? options?.apiKey;
	const requestHeaders = () =>
		providerHeadersToRecord(
			getIdentityHeaders(model, options?.identity),
			{ "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}) },
			model.headers,
			options?.headers,
		) ?? {};
	// A llama.cpp retry must retain the headers selected for its first attempt.
	const headers = model.api === "llama-cpp-classify" ? requestHeaders() : undefined;
	return retryProviderRequest(
		async () => {
			const timeout = options?.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined;
			const signal =
				timeout && options?.signal ? AbortSignal.any([options.signal, timeout]) : (options?.signal ?? timeout);
			let response: Response | undefined;
			try {
				const dispatchSignal = onPayload ? signal : undefined;
				dispatchSignal?.throwIfAborted();
				const request: RequestInit = {
					method: "POST",
					headers: headers ?? requestHeaders(),
					body: JSON.stringify(payload),
					signal,
				};
				dispatchSignal?.throwIfAborted();
				const pending = fetch(url, request);
				response = signal
					? await raceWithAbortSignal<Response>(
							pending.then((received) => {
								if (signal.aborted) void received.body?.cancel().catch(() => {});
								return received;
							}),
							signal,
						)
					: await pending;
				signal?.throwIfAborted();
				// Report receipt even if reading the response body fails.
				if (observe) await observeProviderResponse(response, model, options, signal);
				signal?.throwIfAborted();
				const text = await responseText(response, signal);
				signal?.throwIfAborted();
				if (!response.ok)
					throw Object.assign(new Error(`${label} returned ${response.status}`), {
						status: response.status,
						headers: response.headers,
						body: text,
					});
				return JSON.parse(text) as unknown;
			} catch (error) {
				if (signal?.aborted) void response?.body?.cancel().catch(() => {});
				if (timeout?.aborted && !options?.signal?.aborted)
					throw Object.assign(new Error(`Request timed out after ${options!.timeoutMs}ms`), {
						name: "TimeoutError",
						status: undefined,
						headers: undefined,
						body: "",
					});
				throw error;
			}
		},
		{
			maxRetries: options?.maxRetries ?? 2,
			maxRetryDelayMs: options?.maxRetryDelayMs,
			signal: options?.signal,
			noRetryStatuses,
		},
	);
}
