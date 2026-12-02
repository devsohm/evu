import { expect, it } from "vitest";
import { retryProviderRequest } from "../src/utils/provider-retry.ts";

it("does not retry a failed request when retry options are omitted", async () => {
	const failure = Object.assign(new Error("Unavailable"), { status: 503, headers: new Headers() });
	let calls = 0;
	await expect(
		retryProviderRequest(async () => {
			calls++;
			throw failure;
		}),
	).rejects.toBe(failure);
	expect(calls).toBe(1);
});

it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
	"does not retry with a nonfinite retry limit %s",
	async (maxRetries) => {
		const failure = Object.assign(new Error("Busy"), {
			status: 429,
			headers: new Headers({ "retry-after-ms": "0" }),
		});
		let calls = 0;
		await expect(
			retryProviderRequest(
				async () => {
					if (++calls === 1) throw failure;
					return "retried";
				},
				{ maxRetries },
			),
		).rejects.toBe(failure);
		expect(calls).toBe(1);
	},
);

it("cancelling a scheduled provider retry rejects without starting another request", async () => {
	const controller = new AbortController();
	let calls = 0;
	const pending = retryProviderRequest(
		async () => {
			calls++;
			throw Object.assign(new Error("Busy"), { status: 429, headers: new Headers({ "retry-after-ms": "10000" }) });
		},
		{ maxRetries: 1, signal: controller.signal },
	);
	const rejected = expect(pending).rejects.toMatchObject({ name: "AbortError" });
	await new Promise<void>((resolve) => setImmediate(resolve));
	controller.abort();
	await rejected;
	expect(calls).toBe(1);
});

it("awaits the failed-response observer before retrying", async () => {
	let calls = 0;
	const order: string[] = [];
	const error = Object.assign(new Error("Busy"), { status: 429, headers: new Headers({ "retry-after-ms": "0" }) });
	const result = await retryProviderRequest(
		async () => {
			order.push("request");
			if (++calls === 1) throw error;
			return "completed";
		},
		{
			maxRetries: 1,
			async onErrorResponse(response) {
				expect(response).toEqual({ status: 429, headers: { "retry-after-ms": "0" } });
				await Promise.resolve();
				order.push("observed");
			},
		},
	);
	expect({ result, calls }).toEqual({ result: "completed", calls: 2 });
	expect(order).toEqual(["request", "observed", "request"]);
});

it("preserves a failed-response observer rejection and skips retries", async () => {
	const failure = Object.assign(new Error("Busy"), { status: 429, headers: new Headers({ "retry-after-ms": "0" }) });
	const observerFailure = new Error("Observer failed");
	let calls = 0;
	await expect(
		retryProviderRequest(
			async () => {
				calls++;
				throw failure;
			},
			{
				maxRetries: 1,
				signal: new AbortController().signal,
				async onErrorResponse() {
					throw observerFailure;
				},
			},
		),
	).rejects.toBe(observerFailure);
	expect(calls).toBe(1);
});

it("uses the millisecond retry header without reading the fallback header", async () => {
	class RetryHeaders extends Headers {
		get(name: string): string | null {
			if (name === "retry-after") throw new Error("Fallback header must not be read");
			return super.get(name);
		}
	}
	let calls = 0;
	const value = await retryProviderRequest(
		async () => {
			if (++calls === 1)
				throw Object.assign(new Error("Try again"), {
					status: 429,
					headers: new RetryHeaders({ "retry-after-ms": "0" }),
				});
			return "completed";
		},
		{ maxRetries: 1 },
	);
	expect(value).toBe("completed");
	expect(calls).toBe(2);
});
