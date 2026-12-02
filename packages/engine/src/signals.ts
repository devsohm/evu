import { isJsonValue, type JsonValue } from "@evu/core/json";
import type {
	ExecutionDriver,
	MultiSignalWaitOutcome,
	RequestId,
	RunId,
	SignalDeliverResult,
	SignalWaitOutcome,
	StepContext,
	StepKey,
} from "./types.ts";

export interface SignalDefinition<T extends JsonValue> {
	readonly name: string;
	readonly version: number;
	readonly validate: (value: JsonValue) => value is T;
	readonly migrate?: (value: JsonValue, fromVersion: number) => T;
}

export interface SignalToken<T extends JsonValue> {
	readonly name: string;
	readonly version: number;
	encode(value: T): JsonValue;
	decode(raw: JsonValue): T;
	deliver(
		execution: Pick<ExecutionDriver, "signal">,
		runId: RunId,
		requestId: RequestId,
		value: T,
	): Promise<SignalDeliverResult>;
	wait(ctx: StepContext, key: StepKey, timeoutMs?: number): Promise<SignalWaitOutcome<T>>;
}

interface VersionedSignalEnvelope {
	readonly __arkSignalVersion: number;
	readonly payload: JsonValue;
}

function isVersionedEnvelope(value: JsonValue): value is VersionedSignalEnvelope & Record<string, JsonValue> {
	if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
	const ver = (value as Record<string, unknown>).__arkSignalVersion;
	return typeof ver === "number" && Number.isSafeInteger(ver) && ver >= 1 && Object.hasOwn(value, "payload");
}

export function defineSignal<T extends JsonValue>(definition: SignalDefinition<T>): SignalToken<T> {
	const { name, version, validate, migrate } = definition;
	if (!name || name.includes("/")) {
		throw new TypeError(`Signal name ${JSON.stringify(name)} must be non-empty and must not contain "/"`);
	}
	if (!Number.isSafeInteger(version) || version < 1) {
		throw new TypeError(`Signal "${name}" version must be a positive integer`);
	}

	const encode = (value: T): JsonValue => {
		if (!isJsonValue(value) || !validate(value)) {
			throw new TypeError(`Signal "${name}" v${version} rejected invalid payload`);
		}
		return { __arkSignalVersion: version, payload: value };
	};

	const decode = (raw: JsonValue): T => {
		const fromVersion = isVersionedEnvelope(raw) ? raw.__arkSignalVersion : 1;
		const payload = isVersionedEnvelope(raw) ? raw.payload : raw;
		let candidate: JsonValue;
		if (fromVersion === version) {
			candidate = payload;
		} else if (fromVersion > version) {
			throw new Error(`Signal "${name}" value has version ${fromVersion}, newer than ${version}`);
		} else {
			if (!migrate) {
				throw new Error(`Signal "${name}" version mismatch: received v${fromVersion}, expected v${version}`);
			}
			candidate = migrate(payload, fromVersion);
		}
		if (!isJsonValue(candidate) || !validate(candidate)) {
			throw new TypeError(`Signal "${name}" v${version} received invalid payload`);
		}
		return candidate;
	};

	return {
		name,
		version,
		encode,
		decode,
		deliver(execution, runId, requestId, value) {
			return execution.signal(runId, name, requestId, encode(value));
		},
		async wait(ctx, key, timeoutMs) {
			const outcome = await ctx.waitForSignal(key, name, timeoutMs);
			if (outcome.status !== "signaled") return outcome;
			return { status: "signaled", value: decode(outcome.value) };
		},
	};
}

export async function waitForAnySignal<T extends JsonValue = JsonValue>(
	ctx: StepContext,
	key: StepKey,
	names: readonly string[],
	timeoutMs?: number,
): Promise<MultiSignalWaitOutcome<T>> {
	if (names.length === 0) {
		throw new RangeError("waitForAnySignal requires at least one signal name");
	}
	if (ctx.waitForSignals) {
		return ctx.waitForSignals<T>(key, names, timeoutMs);
	}
	if (names.length === 1) {
		const single = await ctx.waitForSignal<T>(key, names[0]!, timeoutMs);
		return single.status === "signaled" ? { status: "signaled", name: names[0]!, value: single.value } : single;
	}
	throw new Error("StepContext does not support multi-signal waitForSignals");
}
