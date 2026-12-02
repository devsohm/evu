import { expect, test } from "vitest";
import { cancellationSource, forwardAbort } from "../src/context/cancellation-source.ts";

test("linked cancellation resolves to its originating signal even for equal reasons", () => {
	const first = new AbortController(),
		second = new AbortController(),
		third = new AbortController(),
		independent = new AbortController();
	first.abort("same");
	independent.abort("same");
	forwardAbort(second, first.signal);
	forwardAbort(third, second.signal);
	expect(third.signal.reason).toBe("same");
	expect(cancellationSource(third.signal)).toBe(first.signal);
	expect(cancellationSource(first.signal)).toBe(first.signal);
	expect(cancellationSource(independent.signal)).toBe(independent.signal);

	// Already-aborted target keeps its first cancelling source and ignores subsequent forwards.
	forwardAbort(second, independent.signal);
	expect(cancellationSource(second.signal)).toBe(first.signal);

	// Mutual forward cycles terminate cleanly instead of hanging.
	const a = new AbortController(),
		b = new AbortController();
	forwardAbort(a, b.signal);
	forwardAbort(b, a.signal);
	expect([a.signal, b.signal]).toContain(cancellationSource(a.signal));
});
