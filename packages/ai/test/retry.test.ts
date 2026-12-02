import { getEventListeners } from "node:events";
import { expect, it } from "vitest";
import { fauxAssistantMessage } from "../src/providers/faux.ts";
import { isRetryableAssistantError, retryAssistantCall } from "../src/utils/retry.ts";

it.each([
	["HTTP 503 temporarily unavailable", true],
	["Your request rate increased too quickly", true],
	["Request rate increased too quickly. To ensure system stability, wait before retrying.", true],
	["Request rate increased too quickly; billing quota exceeded", false],
	["stream disconnected before completion", true],
	["Connection closed.", true],
	["websocket_connection_limit_reached", true],
	["Responses websocket connection limit reached (60 minutes). Create a new connection.", true],
	["connection limit reached", false],
	['{"error":{"type":"api_error","message":"Connection closed."}}', true],
	["Connection closed by proxy server before the response completed", true],
	["Connection closed. Billing account unavailable", false],
	["Provider stopped with: error", true],
	["Provider finish_reason: error", true],
	["Provider finish_reason: content_filter", false],
	["Provider stopped with: unmapped_error", false],
	["The upstream stream was cut short after the reply had begun", true],
	["Request id a503b failed", false],
	["Input has 150000 bytes", false],
	["429 subscription_sharing_workplace_individual_usage_limit_exceeded", false],
	['HTTP 429: {"error":{"code":"1308","message":"Usage exhausted"}}', false],
	['HTTP 429: {"error":{"code": 1308}}', false],
	['HTTP 429: {"error":{"code":"13080"}}', true],
	['HTTP 429: {"message":"Request 1308 was throttled"}', true],
] as const)("classifies retries for %s", (errorMessage, expected) => {
	expect(isRetryableAssistantError(fauxAssistantMessage([], { stopReason: "error", errorMessage }))).toBe(expected);
});

it("releases a completed backoff cancellation listener before the operation aborts", async () => {
	const controller = new AbortController();
	const response = fauxAssistantMessage([]);
	let calls = 0;
	try {
		const result = await retryAssistantCall(
			async () =>
				++calls === 1 ? fauxAssistantMessage([], { stopReason: "error", errorMessage: "server_busy" }) : response,
			{ enabled: true, maxRetries: 1, baseDelayMs: 0 },
			controller.signal,
		);
		expect(result).toBe(response);
		expect(calls).toBe(2);
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	} finally {
		controller.abort();
	}
	expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
});

it.each([Number.NaN, Number.POSITIVE_INFINITY])(
	"disables retries for a non-finite retry limit (%s)",
	async (maximum) => {
		const failure = fauxAssistantMessage([], { stopReason: "error", errorMessage: "server_busy" });
		let calls = 0;
		const result = await retryAssistantCall(
			async () => (++calls === 1 ? failure : fauxAssistantMessage([])),
			{ enabled: true, maxRetries: maximum, baseDelayMs: 0 },
			undefined,
		);
		expect(result).toBe(failure);
		expect(calls).toBe(1);
	},
);
