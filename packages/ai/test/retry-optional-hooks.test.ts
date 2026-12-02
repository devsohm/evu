import { expect, test } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import { retryAssistantCall } from "../src/utils/retry.ts";

test.each(["stop", "aborted", "error"] as const)(
	"retry returns a second %s result when completion callbacks are omitted",
	async (stopReason) => {
		const final = fauxAssistantMessage([{ type: "text", text: "Final response" }], {
			stopReason,
			...(stopReason === "error" ? { errorMessage: "Billing account unavailable" } : {}),
		});
		let calls = 0;
		const scheduled: { attempt: number; maximum: number; delay: number; error: string }[] = [];
		const result = await retryAssistantCall(
			async () =>
				++calls === 1
					? fauxAssistantMessage([], { stopReason: "error", errorMessage: "HTTP 503 temporarily unavailable" })
					: final,
			{ enabled: true, maxRetries: 2, baseDelayMs: 0 },
			undefined,
			{
				onRetryScheduled: (attempt, maximum, delay, error) => {
					scheduled.push({ attempt, maximum, delay, error });
				},
			},
		);
		expect(result).toBe(final);
		expect(calls).toBe(2);
		expect(scheduled).toEqual([{ attempt: 1, maximum: 2, delay: 0, error: "HTTP 503 temporarily unavailable" }]);
	},
);

test("disabling retries returns the first transient failure without scheduling another request", async () => {
	const response = fauxAssistantMessage([], { stopReason: "error", errorMessage: "HTTP 503 temporarily unavailable" });
	let requests = 0,
		scheduled = 0;
	const result = await retryAssistantCall(
		async () => {
			requests++;
			return response;
		},
		{ enabled: false, maxRetries: 3, baseDelayMs: 0 },
		undefined,
		{
			onRetryScheduled: () => {
				scheduled++;
			},
		},
	);
	expect(result).toBe(response);
	expect(requests).toBe(1);
	expect(scheduled).toBe(0);
});
