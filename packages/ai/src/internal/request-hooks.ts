import type { Api, Model, ProviderRequestOptions, StreamOptions } from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";

export async function observeProviderPayload<TModel>(
	payload: unknown,
	model: TModel,
	options: Pick<ProviderRequestOptions<TModel>, "onPayload" | "signal">,
): Promise<unknown> {
	if (!options.onPayload) return;
	const signal = options.signal;
	signal?.throwIfAborted();
	const replacement = await raceWithAbortSignal(Promise.resolve(options.onPayload(payload, model)), signal);
	signal?.throwIfAborted();
	return replacement;
}

export async function observeProviderStreamEvent(
	event: unknown,
	model: Model<Api>,
	options: Pick<StreamOptions, "onProviderStreamEvent" | "signal">,
	signal = options.signal,
): Promise<void> {
	if (!options.onProviderStreamEvent) return;
	signal?.throwIfAborted();
	const observation = options.onProviderStreamEvent(event, model);
	if (observation) {
		await raceWithAbortSignal(observation, signal);
		signal?.throwIfAborted();
	}
}
