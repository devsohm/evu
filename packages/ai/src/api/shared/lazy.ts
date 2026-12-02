import type { Api, AssistantMessage, AssistantMessageEvent, Model, ProviderStreams } from "../../types.ts";
import { raceWithAbortSignal } from "../../utils/abort.ts";
import { AssistantMessageEventStream } from "../../utils/event-stream.ts";
export interface LazyStreamObserver {
	onEvent?(event: AssistantMessageEvent): void;
	onResult?(result: AssistantMessage | undefined): void;
}
export function lazyStream(
	model: Model<Api>,
	setup: () => Promise<AsyncIterable<AssistantMessageEvent>>,
	observer?: LazyStreamObserver,
	signal?: AbortSignal,
): AssistantMessageEventStream {
	const timestamp = Date.now(),
		output = new AssistantMessageEventStream();
	let result: AssistantMessage | undefined;
	let eventObserverFailed = false;
	const complete = (message: AssistantMessage): void => {
		output.end(message);
		try {
			observer?.onResult?.(message);
		} catch {}
	};
	const prepare = async () => {
		signal?.throwIfAborted();
		const pending = setup();
		return signal ? raceWithAbortSignal(pending, signal) : pending;
	};
	void prepare()
		.then(async (source) => {
			for await (const event of source) {
				output.push(event);
				if (event.type === "done") result ??= event.message;
				else if (event.type === "error") result ??= event.error;
				try {
					observer?.onEvent?.(event);
				} catch (error) {
					eventObserverFailed = true;
					throw error;
				}
			}
			const hasResult = (
				value: AsyncIterable<AssistantMessageEvent>,
			): value is AsyncIterable<AssistantMessageEvent> & { result(): Promise<AssistantMessage> } =>
				typeof (value as { result?: unknown }).result === "function";
			if (result === undefined && hasResult(source)) result = await source.result();
			if (result === undefined) throw new Error("Provider stream ended without a result");
			complete(result);
		})
		.catch((error) => {
			if (result !== undefined) return complete(result);
			const reason = signal?.aborted ? "aborted" : "error";
			const message: AssistantMessage = {
				role: "assistant",
				content: [],
				api: model.api,
				provider: model.provider,
				model: model.id,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
				stopReason: reason,
				errorMessage: error instanceof Error ? error.message : String(error),
				timestamp,
			};
			const event: AssistantMessageEvent = { type: "error", reason, error: message };
			output.push(event);
			if (!eventObserverFailed)
				try {
					observer?.onEvent?.(event);
				} catch {}
			complete(message);
		});
	return output;
}
export interface LazyApiCapabilities {
	fetchDeferred?: boolean;
	cancelDeferred?: boolean;
}
export function lazyApi(load: () => Promise<ProviderStreams>, capabilities?: LazyApiCapabilities): ProviderStreams {
	const prepare = async (signal?: AbortSignal): Promise<ProviderStreams> => {
		signal?.throwIfAborted();
		const pending = load();
		return signal ? raceWithAbortSignal(pending, signal) : pending;
	};
	const result: ProviderStreams = {
		stream: (model, context, options) =>
			lazyStream(
				model,
				async () => {
					const api = await prepare(options?.signal);
					options?.signal?.throwIfAborted();
					return api.stream(model, context, options);
				},
				undefined,
				options?.signal,
			),
		streamSimple: (model, context, options) =>
			lazyStream(
				model,
				async () => {
					const api = await prepare(options?.signal);
					options?.signal?.throwIfAborted();
					return api.streamSimple(model, context, options);
				},
				undefined,
				options?.signal,
			),
	};
	if (capabilities?.fetchDeferred)
		result.fetchDeferred = (model, handle, options) =>
			lazyStream(
				model,
				async () => {
					const api = await prepare(options?.signal);
					options?.signal?.throwIfAborted();
					if (!api.fetchDeferred) throw new Error("API does not support deferred responses");
					return api.fetchDeferred(model, handle, options);
				},
				undefined,
				options?.signal,
			);
	if (capabilities?.cancelDeferred)
		result.cancelDeferred = async (model, handle, options) => {
			const api = await prepare(options?.signal);
			options?.signal?.throwIfAborted();
			if (!api.cancelDeferred) throw new Error("API cannot cancel deferred responses");
			await api.cancelDeferred(model, handle, options);
		};
	return result;
}
