import type { ProviderRequestOptions } from "../types.ts";
import { raceWithAbortSignal } from "../utils/abort.ts";
import { headersToRecord } from "../utils/headers.ts";

export async function observeProviderResponse<TModel>(
	response: Response,
	model: TModel,
	options: Pick<ProviderRequestOptions<TModel>, "onResponse" | "signal"> | undefined,
	signal = options?.signal,
): Promise<void> {
	if (!options?.onResponse) return;
	try {
		const observation = options.onResponse(
			{ status: response.status, headers: headersToRecord(response.headers) },
			model,
		);
		await raceWithAbortSignal(Promise.resolve(observation), signal);
		signal?.throwIfAborted();
	} catch (error) {
		void response.body?.cancel().catch(() => {});
		throw error;
	}
}
