const cancelledBy = new WeakMap<AbortSignal, AbortSignal>();

export function forwardAbort(target: AbortController, source: AbortSignal): void {
	if (target.signal.aborted) return;
	cancelledBy.set(target.signal, source);
	target.abort(source.reason);
}

export function cancellationSource(signal: AbortSignal): AbortSignal {
	const seen = new Set<AbortSignal>();
	let current = signal;
	while (true) {
		seen.add(current);
		const next = cancelledBy.get(current);
		if (!next || seen.has(next)) return current;
		current = next;
	}
}
