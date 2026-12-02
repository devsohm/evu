import { copyJson, type JsonValue } from "@evu/core/json";
import { ExpectedHeadMismatchError } from "./errors.ts";
import {
	asStreamId,
	type EventDraft,
	type EventStore,
	type JsonObject,
	type RunId,
	type StreamId,
	type StreamRecord,
} from "./types.ts";

export type JsonPatchOp =
	| { readonly op: "add"; readonly path: string; readonly value: JsonValue }
	| { readonly op: "replace"; readonly path: string; readonly value: JsonValue }
	| { readonly op: "remove"; readonly path: string }
	| { readonly op: "appendText"; readonly path: string; readonly value: string };

export type DocForkMode = "asOf" | "current" | "initial";

export interface DocCheckpointInfo {
	readonly patchesSinceCheckpoint: number;
	readonly deltasSinceBase: number;
}

export type DocCheckpointPredicate<Value extends JsonValue = JsonValue> = (
	value: Value,
	ops: readonly JsonPatchOp[],
	info: DocCheckpointInfo,
) => boolean;

export interface DocToken<Value extends JsonValue = JsonValue> {
	readonly kind: string;
	readonly family: false;
	readonly version: number;
	readonly checkpointEvery: number;
	readonly checkpointWhen?: DocCheckpointPredicate<Value>;
	readonly fork: DocForkMode;
	readonly initial: () => Value;
	readonly migrate?: (value: JsonValue, fromVersion: number) => Value;
}

export interface DocFamilyToken<Value extends JsonValue = JsonValue, Key extends string = string> {
	readonly kind: string;
	readonly family: true;
	readonly version: number;
	readonly checkpointEvery: number;
	readonly checkpointWhen?: DocCheckpointPredicate<Value>;
	readonly fork: DocForkMode;
	readonly initial: (key: Key) => Value;
	readonly migrate?: (value: JsonValue, fromVersion: number) => Value;
}

export interface DocUpdateResult<Value extends JsonValue = JsonValue> {
	readonly value: Value;
	readonly ops: readonly JsonPatchOp[];
	readonly seq: number;
	readonly checkpointed: boolean;
	readonly retired?: boolean;
}

export type DocWatchEvent<Value extends JsonValue = JsonValue> = DocUpdateResult<Value>;

export interface DocWatchOptions {
	readonly signal?: AbortSignal;
	readonly pollIntervalMs?: number;
}

export type AnyDocToken = Omit<DocToken<JsonValue>, "checkpointWhen"> & {
	readonly checkpointWhen?: (value: never, ops: readonly JsonPatchOp[], info: DocCheckpointInfo) => boolean;
};

export type AnyDocFamilyToken = Omit<DocFamilyToken<JsonValue, string>, "checkpointWhen" | "initial"> & {
	readonly initial: (key: never) => JsonValue;
	readonly checkpointWhen?: (value: never, ops: readonly JsonPatchOp[], info: DocCheckpointInfo) => boolean;
};

export type DocCommitOperation =
	| {
			readonly token: AnyDocToken;
			readonly key?: undefined;
			readonly updater: (current: JsonValue) => JsonValue;
	  }
	| {
			readonly token: AnyDocFamilyToken;
			readonly key: string;
			readonly updater: (current: JsonValue) => JsonValue;
	  };

export interface DocStoreOptions {
	readonly onWatcherError?: (error: unknown) => void;
}

export interface DocStore {
	get<Value extends JsonValue>(streamId: StreamId, token: DocToken<Value>): Promise<Value>;
	get<Value extends JsonValue, Key extends string>(
		streamId: StreamId,
		token: DocFamilyToken<Value, Key>,
		key: Key,
	): Promise<Value>;
	update<Value extends JsonValue>(
		streamId: StreamId,
		token: DocToken<Value>,
		updater: (current: Value) => Value,
	): Promise<DocUpdateResult<Value>>;
	update<Value extends JsonValue, Key extends string>(
		streamId: StreamId,
		token: DocFamilyToken<Value, Key>,
		key: Key,
		updater: (current: Value) => Value,
	): Promise<DocUpdateResult<Value>>;
	mutate<Value extends JsonValue>(
		streamId: StreamId,
		token: DocToken<Value>,
		mutator: (draft: Value) => void,
	): Promise<DocUpdateResult<Value>>;
	mutate<Value extends JsonValue, Key extends string>(
		streamId: StreamId,
		token: DocFamilyToken<Value, Key>,
		key: Key,
		mutator: (draft: Value) => void,
	): Promise<DocUpdateResult<Value>>;
	retire<Value extends JsonValue>(streamId: StreamId, token: DocToken<Value>): Promise<DocUpdateResult<Value>>;
	retire<Value extends JsonValue, Key extends string>(
		streamId: StreamId,
		token: DocFamilyToken<Value, Key>,
		key: Key,
	): Promise<DocUpdateResult<Value>>;
	commitDocs(streamId: StreamId, operations: readonly DocCommitOperation[]): Promise<readonly DocUpdateResult[]>;
	snapshotAsOf<Value extends JsonValue>(streamId: StreamId, token: DocToken<Value>, atSeq: number): Promise<Value>;
	snapshotAsOf<Value extends JsonValue, Key extends string>(
		streamId: StreamId,
		token: DocFamilyToken<Value, Key>,
		key: Key,
		atSeq: number,
	): Promise<Value>;
	watchDoc<Value extends JsonValue>(
		streamId: StreamId,
		token: DocToken<Value>,
		listener: (event: DocWatchEvent<Value>) => void,
		options?: DocWatchOptions,
	): () => void;
	watchDoc<Value extends JsonValue, Key extends string>(
		streamId: StreamId,
		token: DocFamilyToken<Value, Key>,
		key: Key,
		listener: (event: DocWatchEvent<Value>) => void,
		options?: DocWatchOptions,
	): () => void;
}

export const DOC_CHECKPOINT_EVENT = "doc.checkpoint";
export const DOC_PATCH_EVENT = "doc.patch";
export const DOC_RETIRE_EVENT = "doc.retire";

const DOC_EVENT_TYPES = [DOC_CHECKPOINT_EVENT, DOC_PATCH_EVENT, DOC_RETIRE_EVENT] as const;

export function sessionDocStreamId(sessionId: string): StreamId {
	if (!sessionId) throw new RangeError("sessionId must be a non-empty string");
	return asStreamId(`doc:session:${sessionId}`);
}

export function taskDocStreamId(runId: RunId | string): StreamId {
	if (!runId) throw new RangeError("runId must be a non-empty string");
	return asStreamId(`doc:task:${runId}`);
}

const DEFAULT_CHECKPOINT_EVERY = 32;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function validateCommon(kind: string, version: number, checkpointEvery: number): void {
	if (typeof kind !== "string" || kind.length === 0) {
		throw new RangeError("Document kind must be a non-empty string");
	}
	if (!Number.isSafeInteger(version) || version < 1) {
		throw new RangeError("Document version must be a positive integer");
	}
	if (!Number.isSafeInteger(checkpointEvery) || checkpointEvery < 1) {
		throw new RangeError("Document checkpointEvery must be a positive integer");
	}
}

export function defineDoc<Value extends JsonValue>(definition: {
	readonly kind: string;
	readonly version: number;
	readonly initial: () => Value;
	readonly checkpointEvery?: number;
	readonly checkpointWhen?: DocCheckpointPredicate<Value>;
	readonly fork?: DocForkMode;
	readonly migrate?: (value: JsonValue, fromVersion: number) => Value;
}): DocToken<Value> {
	const checkpointEvery = definition.checkpointEvery ?? DEFAULT_CHECKPOINT_EVERY;
	validateCommon(definition.kind, definition.version, checkpointEvery);
	return {
		kind: definition.kind,
		family: false,
		version: definition.version,
		checkpointEvery,
		...(definition.checkpointWhen ? { checkpointWhen: definition.checkpointWhen } : {}),
		fork: definition.fork ?? "asOf",
		initial: definition.initial,
		...(definition.migrate ? { migrate: definition.migrate } : {}),
	};
}

export function defineDocFamily<Value extends JsonValue, Key extends string = string>(definition: {
	readonly kind: string;
	readonly version: number;
	readonly initial: (key: Key) => Value;
	readonly checkpointEvery?: number;
	readonly checkpointWhen?: DocCheckpointPredicate<Value>;
	readonly fork?: DocForkMode;
	readonly migrate?: (value: JsonValue, fromVersion: number) => Value;
}): DocFamilyToken<Value, Key> {
	const checkpointEvery = definition.checkpointEvery ?? DEFAULT_CHECKPOINT_EVERY;
	validateCommon(definition.kind, definition.version, checkpointEvery);
	return {
		kind: definition.kind,
		family: true,
		version: definition.version,
		checkpointEvery,
		...(definition.checkpointWhen ? { checkpointWhen: definition.checkpointWhen } : {}),
		fork: definition.fork ?? "asOf",
		initial: definition.initial,
		...(definition.migrate ? { migrate: definition.migrate } : {}),
	};
}

function escapePointerSegment(segment: string): string {
	return segment.replaceAll("~", "~0").replaceAll("/", "~1");
}

function unescapePointerSegment(segment: string): string {
	return segment.replaceAll("~1", "/").replaceAll("~0", "~");
}

function parsePointer(path: string): readonly string[] {
	if (path === "") return [];
	if (!path.startsWith("/")) {
		throw new RangeError(`Invalid JSON Pointer "${path}"`);
	}
	const segments = path.slice(1).split("/").map(unescapePointerSegment);
	for (const segment of segments) {
		if (FORBIDDEN_SEGMENTS.has(segment)) {
			throw new RangeError(`Forbidden JSON Pointer segment "${segment}"`);
		}
	}
	return segments;
}

function isPlainObject(value: JsonValue): value is JsonObject {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function deepEqualJson(left: JsonValue, right: JsonValue): boolean {
	if (left === right) return true;
	if (typeof left !== typeof right || left === null || right === null) return false;
	if (Array.isArray(left)) {
		if (!Array.isArray(right) || left.length !== right.length) return false;
		for (let i = 0; i < left.length; i++) {
			if (!deepEqualJson(left[i]!, right[i]!)) return false;
		}
		return true;
	}
	if (Array.isArray(right) || typeof left !== "object" || typeof right !== "object") return false;
	const leftKeys = Object.keys(left);
	const rightKeys = Object.keys(right);
	if (leftKeys.length !== rightKeys.length) return false;
	for (const key of leftKeys) {
		if (!Object.hasOwn(right, key)) return false;
		if (!deepEqualJson((left as JsonObject)[key]!, (right as JsonObject)[key]!)) return false;
	}
	return true;
}

function diffInto(before: JsonValue, after: JsonValue, prefix: string, out: JsonPatchOp[]): void {
	if (deepEqualJson(before, after)) return;

	if (isPlainObject(before) && isPlainObject(after)) {
		const hasForbidden =
			Object.keys(before).some((k) => FORBIDDEN_SEGMENTS.has(k)) ||
			Object.keys(after).some((k) => FORBIDDEN_SEGMENTS.has(k));
		if (hasForbidden) {
			out.push({ op: "replace", path: prefix, value: copyJson(after) });
			return;
		}
		for (const key of Object.keys(before)) {
			if (!Object.hasOwn(after, key)) {
				out.push({ op: "remove", path: `${prefix}/${escapePointerSegment(key)}` });
			}
		}
		for (const key of Object.keys(after)) {
			const childPath = `${prefix}/${escapePointerSegment(key)}`;
			if (!Object.hasOwn(before, key)) {
				out.push({ op: "add", path: childPath, value: copyJson(after[key]!) });
			} else {
				diffInto(before[key]!, after[key]!, childPath, out);
			}
		}
		return;
	}

	if (Array.isArray(before) && Array.isArray(after)) {
		const common = Math.min(before.length, after.length);
		for (let i = 0; i < common; i++) {
			diffInto(before[i]!, after[i]!, `${prefix}/${i}`, out);
		}
		for (let i = before.length - 1; i >= after.length; i--) {
			out.push({ op: "remove", path: `${prefix}/${i}` });
		}
		for (let i = before.length; i < after.length; i++) {
			out.push({ op: "add", path: `${prefix}/${i}`, value: copyJson(after[i]!) });
		}
		return;
	}

	if (typeof before === "string" && typeof after === "string" && before.length > 0 && after.startsWith(before)) {
		out.push({ op: "appendText", path: prefix, value: after.slice(before.length) });
		return;
	}

	out.push({ op: "replace", path: prefix, value: copyJson(after) });
}

export function diffJsonPatch(before: JsonValue, after: JsonValue): readonly JsonPatchOp[] {
	const ops: JsonPatchOp[] = [];
	diffInto(before, after, "", ops);
	return ops;
}

function parseArrayIndex(segment: string, length: number, allowEnd: boolean): number {
	if (allowEnd && segment === "-") return length;
	if (!/^(?:0|[1-9]\d*)$/.test(segment)) {
		throw new RangeError(`Invalid array index "${segment}"`);
	}
	const index = Number(segment);
	const max = allowEnd ? length : length - 1;
	if (index > max) {
		throw new RangeError(`Array index ${index} out of bounds for length ${length}`);
	}
	return index;
}

function applySingleOp(root: JsonValue, op: JsonPatchOp): JsonValue {
	if (op.op !== "add" && op.op !== "replace" && op.op !== "remove" && op.op !== "appendText") {
		throw new RangeError(`Unsupported JSON patch op "${String((op as { op?: unknown }).op)}"`);
	}
	const segments = parsePointer(op.path);
	if (segments.length === 0) {
		if (op.op === "remove") {
			throw new RangeError("Cannot remove root document value");
		}
		if (op.op === "appendText") {
			if (typeof root !== "string") {
				throw new RangeError('Cannot apply "appendText" to non-string root value');
			}
			return root + op.value;
		}
		return copyJson(op.value);
	}

	let container: JsonValue = root;
	for (let i = 0; i < segments.length - 1; i++) {
		const segment = segments[i]!;
		if (Array.isArray(container)) {
			const idx = parseArrayIndex(segment, container.length, false);
			container = container[idx]!;
		} else if (isPlainObject(container) && Object.hasOwn(container, segment)) {
			container = container[segment]!;
		} else {
			throw new RangeError(`Missing container at path "${op.path}"`);
		}
	}

	const leaf = segments[segments.length - 1]!;
	if (Array.isArray(container)) {
		if (op.op === "add") {
			const idx = parseArrayIndex(leaf, container.length, true);
			container.splice(idx, 0, copyJson(op.value));
		} else if (op.op === "replace") {
			const idx = parseArrayIndex(leaf, container.length, false);
			container[idx] = copyJson(op.value);
		} else if (op.op === "appendText") {
			const idx = parseArrayIndex(leaf, container.length, false);
			if (typeof container[idx] !== "string") {
				throw new RangeError(`Cannot apply "appendText" to non-string element at "${op.path}"`);
			}
			container[idx] = (container[idx] as string) + op.value;
		} else {
			const idx = parseArrayIndex(leaf, container.length, false);
			container.splice(idx, 1);
		}
		return root;
	}

	if (!isPlainObject(container)) {
		throw new RangeError(`Cannot apply "${op.op}" to primitive container at "${op.path}"`);
	}
	if (op.op === "add") {
		container[leaf] = copyJson(op.value);
	} else if (op.op === "replace") {
		if (!Object.hasOwn(container, leaf)) {
			throw new RangeError(`Cannot replace missing property "${leaf}" at "${op.path}"`);
		}
		container[leaf] = copyJson(op.value);
	} else if (op.op === "appendText") {
		if (!Object.hasOwn(container, leaf) || typeof container[leaf] !== "string") {
			throw new RangeError(`Cannot apply "appendText" to non-string property "${leaf}" at "${op.path}"`);
		}
		container[leaf] = (container[leaf] as string) + op.value;
	} else {
		if (!Object.hasOwn(container, leaf)) {
			throw new RangeError(`Cannot remove missing property "${leaf}" at "${op.path}"`);
		}
		delete container[leaf];
	}
	return root;
}

export function applyJsonPatch(base: JsonValue, ops: readonly JsonPatchOp[]): JsonValue {
	let current = copyJson(base);
	for (const op of ops) {
		current = applySingleOp(current, op);
	}
	return current;
}

interface StoredDocSnapshot {
	readonly version: number;
	readonly value: JsonValue;
	readonly patchesSinceCheckpoint: number;
	readonly retired?: boolean;
}

interface DocCheckpointPayload {
	readonly docKey: string;
	readonly version: number;
	readonly value: JsonValue;
}

interface DocPatchPayload {
	readonly docKey: string;
	readonly version: number;
	readonly ops: readonly JsonPatchOp[];
}

interface DocRetirePayload {
	readonly docKey: string;
	readonly version: number;
}

function docKeyFor(kind: string, key?: string): string {
	return key === undefined ? `s:${kind}` : `f:${JSON.stringify([kind, key])}`;
}

function snapshotKindFor(docKey: string): string {
	return `doc:${docKey}`;
}

function migrateValue<Value extends JsonValue>(
	token: Pick<DocToken<Value>, "kind" | "version" | "migrate">,
	value: JsonValue,
	fromVersion: number,
): Value {
	if (fromVersion === token.version) return copyJson(value) as Value;
	if (fromVersion > token.version) {
		throw new Error(
			`Document "${token.kind}" stored at version ${fromVersion} is newer than declared version ${token.version}`,
		);
	}
	if (!token.migrate) {
		throw new Error(
			`Document "${token.kind}" stored at version ${fromVersion} requires migrate() to upgrade to version ${token.version}`,
		);
	}
	return copyJson(token.migrate(copyJson(value), fromVersion)) as Value;
}

export function createDocStore(events: EventStore, options: DocStoreOptions = {}): DocStore {
	const watchers = new Map<string, Set<(event: DocWatchEvent<JsonValue>) => void>>();
	const updateQueues = new Map<string, Promise<unknown>>();

	function watchKey(streamId: StreamId, docKey: string): string {
		return `${streamId}\0${docKey}`;
	}

	function serializeDocUpdate<T>(streamId: StreamId, task: () => Promise<T>): Promise<T> {
		const prev = updateQueues.get(streamId) ?? Promise.resolve();
		const next = prev.then(task, task);
		const tracked = next.then(
			() => undefined,
			() => undefined,
		);
		updateQueues.set(streamId, tracked);
		void tracked.then(() => {
			if (updateQueues.get(streamId) === tracked) updateQueues.delete(streamId);
		});
		return next;
	}

	interface LoadedDoc<Value extends JsonValue> {
		readonly value: Value;
		readonly patchesSinceCheckpoint: number;
		readonly exists: boolean;
		readonly forceCheckpoint: boolean;
		readonly headSeq: number;
		readonly lastDocSeq: number;
		readonly retired: boolean;
	}

	function initialValue<Value extends JsonValue>(
		token: DocToken<Value> | DocFamilyToken<Value, string>,
		key?: string,
	): Value {
		const raw = token.family ? token.initial(key!) : token.initial();
		return copyJson(raw) as Value;
	}

	function shouldCheckpoint<Value extends JsonValue>(
		token: DocToken<Value> | DocFamilyToken<Value, string>,
		exists: boolean,
		forceCheckpoint: boolean,
		value: Value,
		ops: readonly JsonPatchOp[],
		currentPatches: number,
	): boolean {
		if (!exists || forceCheckpoint) return true;
		const nextPatches = currentPatches + 1;
		if (token.checkpointWhen) {
			return token.checkpointWhen(value, ops, {
				patchesSinceCheckpoint: nextPatches,
				deltasSinceBase: nextPatches,
			});
		}
		return nextPatches >= token.checkpointEvery;
	}

	interface FoldedDocEvents {
		readonly seen: boolean;
		readonly current: JsonValue | undefined;
		readonly version: number;
		readonly patchesSinceCheckpoint: number;
		readonly lastDocSeq: number;
		readonly retired: boolean;
	}

	function foldDocEvents(
		history: readonly { readonly seq: number; readonly type: string; readonly payload: JsonValue }[],
		docKey: string,
		defaultVersion: number,
		initial?: {
			readonly current: JsonValue | undefined;
			readonly version: number;
			readonly patchesSinceCheckpoint: number;
			readonly lastDocSeq: number;
			readonly retired: boolean;
		},
	): FoldedDocEvents {
		let seen = false;
		let current = initial?.current;
		let version = initial?.version ?? defaultVersion;
		let patchesSinceCheckpoint = initial?.patchesSinceCheckpoint ?? 0;
		let lastDocSeq = initial?.lastDocSeq ?? 0;
		let retired = initial?.retired ?? false;
		for (const ev of history) {
			const payload = ev.payload as unknown as DocCheckpointPayload | DocPatchPayload | DocRetirePayload;
			if (payload.docKey !== docKey) continue;
			seen = true;
			lastDocSeq = ev.seq;
			if (ev.type === DOC_CHECKPOINT_EVENT) {
				const cp = payload as DocCheckpointPayload;
				current = copyJson(cp.value);
				version = cp.version;
				patchesSinceCheckpoint = 0;
				retired = false;
			} else if (ev.type === DOC_RETIRE_EVENT) {
				current = undefined;
				patchesSinceCheckpoint = 0;
				retired = true;
			} else if (current !== undefined) {
				const patch = payload as DocPatchPayload;
				current = applyJsonPatch(current, patch.ops);
				version = patch.version;
				patchesSinceCheckpoint += 1;
			}
		}
		return { seen, current, version, patchesSinceCheckpoint, lastDocSeq, retired };
	}

	async function resolveForkCurrentBase<Value extends JsonValue>(
		targetStreamId: StreamId,
		token: DocToken<Value> | DocFamilyToken<Value, string>,
		key: string | undefined,
		capSeq: number,
	): Promise<{ readonly value: Value; readonly retired: boolean }> {
		const docKey = docKeyFor(token.kind, key);
		const targetStream = await events.getStream(targetStreamId);
		if (targetStream?.parentStreamId !== undefined) {
			const localHistory = await events.read(targetStreamId, {
				afterSeq: targetStream.forkSeq!,
				upToSeq: capSeq,
				types: DOC_EVENT_TYPES,
			});
			const folded = foldDocEvents(localHistory, docKey, token.version);
			if (folded.seen) {
				if (folded.retired || folded.current === undefined) {
					return { value: initialValue(token, key), retired: folded.retired };
				}
				return { value: migrateValue(token, folded.current, folded.version), retired: false };
			}
			return resolveForkCurrentBase(
				targetStream.parentStreamId,
				token,
				key,
				targetStream.forkParentHeadSeq ?? targetStream.forkSeq!,
			);
		}
		const rootHistory = await events.read(targetStreamId, {
			upToSeq: capSeq,
			types: DOC_EVENT_TYPES,
		});
		const folded = foldDocEvents(rootHistory, docKey, token.version);
		if (!folded.seen || folded.retired || folded.current === undefined) {
			return { value: initialValue(token, key), retired: folded.retired };
		}
		return { value: migrateValue(token, folded.current, folded.version), retired: false };
	}

	function notifyWatchers<Value extends JsonValue>(
		streamId: StreamId,
		docKey: string,
		event: DocWatchEvent<Value>,
	): void {
		const set = watchers.get(watchKey(streamId, docKey));
		if (!set) return;
		for (const listener of [...set]) {
			try {
				listener({
					value: copyJson(event.value),
					ops: copyJson(event.ops as unknown as JsonValue) as unknown as readonly JsonPatchOp[],
					seq: event.seq,
					checkpointed: event.checkpointed,
					...(event.retired ? { retired: true } : {}),
				});
			} catch (error) {
				try {
					options.onWatcherError?.(error);
				} catch {}
			}
		}
	}

	async function loadCurrent<Value extends JsonValue>(
		streamId: StreamId,
		token: DocToken<Value> | DocFamilyToken<Value, string>,
		key?: string,
		batch?: { readonly stream: StreamRecord | undefined },
	): Promise<LoadedDoc<Value>> {
		const docKey = docKeyFor(token.kind, key);
		const stream = batch ? batch.stream : await events.getStream(streamId);
		const headSeq = stream ? Math.max(0, stream.nextSeq - 1) : 0;
		const isIsolatedFork = stream?.parentStreamId !== undefined && token.fork !== "asOf";
		const forkFloor = isIsolatedFork ? stream.forkSeq! : undefined;

		const rawSnap = await events.getSnapshot<JsonObject>(streamId, snapshotKindFor(docKey), headSeq);
		const snap = rawSnap && (forkFloor === undefined || rawSnap.seq > forkFloor) ? rawSnap : undefined;
		let initCurrent: JsonValue | undefined;
		let initVersion = token.version;
		let initPatches = 0;
		let initLastSeq = 0;
		let initRetired = false;
		if (snap) {
			const data = snap.value as unknown as StoredDocSnapshot;
			initLastSeq = snap.seq;
			if (data.retired) {
				initRetired = true;
			} else {
				initCurrent = copyJson(data.value);
				initVersion = data.version;
				initPatches = data.patchesSinceCheckpoint;
			}
		}
		const readAfterSeq = snap ? snap.seq : forkFloor;
		const trailing = await events.read(streamId, {
			...(readAfterSeq !== undefined ? { afterSeq: readAfterSeq } : {}),
			upToSeq: headSeq,
			types: DOC_EVENT_TYPES,
		});
		const folded = foldDocEvents(trailing, docKey, token.version, {
			current: initCurrent,
			version: initVersion,
			patchesSinceCheckpoint: initPatches,
			lastDocSeq: initLastSeq,
			retired: initRetired,
		});

		if (isIsolatedFork && !snap && !folded.seen) {
			if (token.fork === "current") {
				const inherited = await resolveForkCurrentBase(
					stream.parentStreamId!,
					token,
					key,
					stream.forkParentHeadSeq ?? stream.forkSeq!,
				);
				return {
					value: inherited.value,
					patchesSinceCheckpoint: 0,
					exists: false,
					forceCheckpoint: true,
					headSeq,
					lastDocSeq: 0,
					retired: inherited.retired,
				};
			}
			return {
				value: initialValue(token, key),
				patchesSinceCheckpoint: 0,
				exists: false,
				forceCheckpoint: true,
				headSeq,
				lastDocSeq: 0,
				retired: false,
			};
		}

		if (folded.current === undefined) {
			return {
				value: initialValue(token, key),
				patchesSinceCheckpoint: 0,
				exists: false,
				forceCheckpoint: true,
				headSeq,
				lastDocSeq: folded.lastDocSeq,
				retired: folded.retired,
			};
		}

		const migrated = migrateValue(token, folded.current, folded.version);
		return {
			value: migrated,
			patchesSinceCheckpoint: folded.version === token.version ? folded.patchesSinceCheckpoint : token.checkpointEvery,
			exists: true,
			forceCheckpoint: folded.version !== token.version,
			headSeq,
			lastDocSeq: folded.lastDocSeq,
			retired: false,
		};
	}

	async function snapshotAsOfImpl<Value extends JsonValue>(
		streamId: StreamId,
		token: DocToken<Value> | DocFamilyToken<Value, string>,
		atSeq: number,
		key?: string,
	): Promise<Value> {
		if (!Number.isSafeInteger(atSeq) || atSeq < 0) {
			throw new RangeError("Document snapshotAsOf sequence must be a non-negative integer");
		}
		const docKey = docKeyFor(token.kind, key);
		const stream = await events.getStream(streamId);
		if (stream?.parentStreamId !== undefined && token.fork !== "asOf") {
			const forkSeq = stream.forkSeq!;
			if (atSeq > forkSeq) {
				const localHistory = await events.read(streamId, {
					afterSeq: forkSeq,
					upToSeq: atSeq,
					types: DOC_EVENT_TYPES,
				});
				const folded = foldDocEvents(localHistory, docKey, token.version);
				if (folded.seen) {
					if (folded.current === undefined) return initialValue(token, key);
					return migrateValue(token, folded.current, folded.version);
				}
			}
			if (token.fork === "current") {
				return (await resolveForkCurrentBase(stream.parentStreamId, token, key, stream.forkParentHeadSeq ?? forkSeq))
					.value;
			}
			return initialValue(token, key);
		}
		const history = await events.read(streamId, {
			upToSeq: atSeq,
			types: DOC_EVENT_TYPES,
		});
		const folded = foldDocEvents(history, docKey, token.version);
		if (folded.current === undefined) {
			return initialValue(token, key);
		}
		return migrateValue(token, folded.current, folded.version);
	}

	async function updateImpl<Value extends JsonValue>(
		streamId: StreamId,
		token: DocToken<Value> | DocFamilyToken<Value, string>,
		key: string | undefined,
		updater: (current: Value) => Value,
	): Promise<DocUpdateResult<Value>> {
		const docKey = docKeyFor(token.kind, key);
		return serializeDocUpdate(streamId, async () => {
			for (let attempt = 0; ; attempt++) {
				const loaded = await loadCurrent(streamId, token, key);
				const next = copyJson(updater(copyJson(loaded.value) as Value)) as Value;
				const ops = diffJsonPatch(loaded.value, next);
				if (loaded.exists && ops.length === 0 && !loaded.forceCheckpoint) {
					return {
						value: copyJson(next) as Value,
						ops: [],
						seq: loaded.headSeq,
						checkpointed: false,
					};
				}

				const needsCheckpoint = shouldCheckpoint(
					token,
					loaded.exists,
					loaded.forceCheckpoint,
					next,
					ops,
					loaded.patchesSinceCheckpoint,
				);
				const eventDraft: EventDraft = needsCheckpoint
					? {
							type: DOC_CHECKPOINT_EVENT,
							schemaVersion: 1,
							payload: { docKey, version: token.version, value: next } as unknown as JsonObject,
						}
					: {
							type: DOC_PATCH_EVENT,
							schemaVersion: 1,
							payload: { docKey, version: token.version, ops } as unknown as JsonObject,
						};
				let appended: { readonly firstSeq: number; readonly lastSeq: number; readonly headSeq: number };
				try {
					appended = await events.append(streamId, [eventDraft], { expectedHeadSeq: loaded.headSeq });
				} catch (error) {
					if (error instanceof ExpectedHeadMismatchError && attempt < 15) continue;
					throw error;
				}
				const patchesSinceCheckpoint = needsCheckpoint ? 0 : loaded.patchesSinceCheckpoint + 1;
				try {
					await events.putSnapshot(streamId, snapshotKindFor(docKey), appended.lastSeq, {
						version: token.version,
						value: next,
						patchesSinceCheckpoint,
					} as unknown as JsonObject);
				} catch {}

				const result: DocUpdateResult<Value> = {
					value: copyJson(next) as Value,
					ops,
					seq: appended.lastSeq,
					checkpointed: needsCheckpoint,
				};
				notifyWatchers(streamId, docKey, result);
				return result;
			}
		});
	}

	async function retireImpl<Value extends JsonValue>(
		streamId: StreamId,
		token: DocToken<Value> | DocFamilyToken<Value, string>,
		key: string | undefined,
	): Promise<DocUpdateResult<Value>> {
		const docKey = docKeyFor(token.kind, key);
		return serializeDocUpdate(streamId, async () => {
			for (let attempt = 0; ; attempt++) {
				const stream = await events.getStream(streamId);
				const headSeq = stream ? Math.max(0, stream.nextSeq - 1) : 0;
				const initial = copyJson(token.family ? token.initial(key!) : token.initial()) as Value;
				let appended: { readonly firstSeq: number; readonly lastSeq: number; readonly headSeq: number };
				try {
					appended = await events.append(
						streamId,
						[
							{
								type: DOC_RETIRE_EVENT,
								schemaVersion: 1,
								payload: { docKey, version: token.version } as unknown as JsonObject,
							},
						],
						{ expectedHeadSeq: headSeq },
					);
				} catch (error) {
					if (error instanceof ExpectedHeadMismatchError && attempt < 15) continue;
					throw error;
				}
				try {
					await events.putSnapshot(streamId, snapshotKindFor(docKey), appended.lastSeq, {
						version: token.version,
						value: null,
						patchesSinceCheckpoint: 0,
						retired: true,
					} as unknown as JsonObject);
				} catch {}
				const result: DocUpdateResult<Value> = {
					value: initial,
					ops: [],
					seq: appended.lastSeq,
					checkpointed: false,
					retired: true,
				};
				notifyWatchers(streamId, docKey, result);
				return result;
			}
		});
	}

	async function commitDocsImpl(
		streamId: StreamId,
		operations: readonly DocCommitOperation[],
	): Promise<readonly DocUpdateResult[]> {
		if (operations.length === 0) return [];
		return serializeDocUpdate(streamId, async () => {
			for (let attempt = 0; ; attempt++) {
				const stream = await events.getStream(streamId);
				const headSeq = stream ? Math.max(0, stream.nextSeq - 1) : 0;
				const stateByKey = new Map<
					string,
					{
						value: JsonValue;
						patchesSinceCheckpoint: number;
						exists: boolean;
						forceCheckpoint: boolean;
						version: number;
						lastDraftIndex?: number;
					}
				>();
				const drafts: EventDraft[] = [];
				const planned: {
					readonly docKey: string;
					readonly version: number;
					readonly value: JsonValue;
					readonly ops: readonly JsonPatchOp[];
					readonly checkpointed: boolean;
					readonly patchesSinceCheckpoint: number;
					readonly draftIndex?: number;
					readonly seqDraftIndex?: number;
				}[] = [];

				for (const op of operations) {
					const opToken = op.token as unknown as DocToken<JsonValue> | DocFamilyToken<JsonValue, string>;
					const docKey = docKeyFor(opToken.kind, op.key);
					let current = stateByKey.get(docKey);
					if (!current) {
						const loaded = await loadCurrent(streamId, opToken, op.key, { stream });
						current = {
							value: loaded.value,
							patchesSinceCheckpoint: loaded.patchesSinceCheckpoint,
							exists: loaded.exists,
							forceCheckpoint: loaded.forceCheckpoint,
							version: opToken.version,
						};
					} else if (current.version !== opToken.version) {
						current = {
							...current,
							value: migrateValue(opToken, current.value, current.version),
							forceCheckpoint: true,
							version: opToken.version,
						};
					}
					const next = copyJson(op.updater(copyJson(current.value)));
					const ops = diffJsonPatch(current.value, next);
					if (current.exists && ops.length === 0 && !current.forceCheckpoint) {
						planned.push({
							docKey,
							version: opToken.version,
							value: next,
							ops: [],
							checkpointed: false,
							patchesSinceCheckpoint: current.patchesSinceCheckpoint,
							...(current.lastDraftIndex === undefined ? {} : { seqDraftIndex: current.lastDraftIndex }),
						});
						continue;
					}
					const needsCheckpoint = shouldCheckpoint(
						opToken,
						current.exists,
						current.forceCheckpoint,
						next,
						ops,
						current.patchesSinceCheckpoint,
					);
					const patchesSinceCheckpoint = needsCheckpoint ? 0 : current.patchesSinceCheckpoint + 1;
					const draftIndex = drafts.length;
					drafts.push(
						needsCheckpoint
							? {
									type: DOC_CHECKPOINT_EVENT,
									schemaVersion: 1,
									payload: { docKey, version: op.token.version, value: next } as unknown as JsonObject,
								}
							: {
									type: DOC_PATCH_EVENT,
									schemaVersion: 1,
									payload: { docKey, version: op.token.version, ops } as unknown as JsonObject,
								},
					);
					stateByKey.set(docKey, {
						value: next,
						patchesSinceCheckpoint,
						exists: true,
						forceCheckpoint: false,
						version: op.token.version,
						lastDraftIndex: draftIndex,
					});
					planned.push({
						docKey,
						version: op.token.version,
						value: next,
						ops,
						checkpointed: needsCheckpoint,
						patchesSinceCheckpoint,
						draftIndex,
						seqDraftIndex: draftIndex,
					});
				}

				if (drafts.length === 0) {
					return planned.map((item) => ({
						value: copyJson(item.value),
						ops: [],
						seq: headSeq,
						checkpointed: false,
					}));
				}

				let appended: { readonly firstSeq: number; readonly lastSeq: number; readonly headSeq: number };
				try {
					appended = await events.append(streamId, drafts, { expectedHeadSeq: headSeq });
				} catch (error) {
					if (error instanceof ExpectedHeadMismatchError && attempt < 15) continue;
					throw error;
				}

				const results: DocUpdateResult[] = [];
				for (const item of planned) {
					const seq = item.seqDraftIndex === undefined ? headSeq : appended.firstSeq + item.seqDraftIndex;
					if (item.draftIndex !== undefined) {
						try {
							await events.putSnapshot(streamId, snapshotKindFor(item.docKey), seq, {
								version: item.version,
								value: item.value,
								patchesSinceCheckpoint: item.patchesSinceCheckpoint,
							} as unknown as JsonObject);
						} catch {}
					}
					const res: DocUpdateResult = {
						value: copyJson(item.value),
						ops: item.ops,
						seq,
						checkpointed: item.checkpointed,
					};
					results.push(res);
					if (item.draftIndex !== undefined) {
						notifyWatchers(streamId, item.docKey, res);
					}
				}
				return results;
			}
		});
	}

	return {
		async get<Value extends JsonValue>(
			streamId: StreamId,
			token: DocToken<Value> | DocFamilyToken<Value, string>,
			key?: string,
		): Promise<Value> {
			const loaded = await loadCurrent(streamId, token, key);
			return loaded.value;
		},

		update<Value extends JsonValue>(
			streamId: StreamId,
			token: DocToken<Value> | DocFamilyToken<Value, string>,
			keyOrUpdater: string | ((current: Value) => Value),
			maybeUpdater?: (current: Value) => Value,
		): Promise<DocUpdateResult<Value>> {
			const key = token.family ? (keyOrUpdater as string) : undefined;
			const updater = (token.family ? maybeUpdater! : keyOrUpdater) as (current: Value) => Value;
			return updateImpl(streamId, token, key, updater);
		},

		mutate<Value extends JsonValue>(
			streamId: StreamId,
			token: DocToken<Value> | DocFamilyToken<Value, string>,
			keyOrMutator: string | ((draft: Value) => void),
			maybeMutator?: (draft: Value) => void,
		): Promise<DocUpdateResult<Value>> {
			const key = token.family ? (keyOrMutator as string) : undefined;
			const mutator = (token.family ? maybeMutator! : keyOrMutator) as (draft: Value) => void;
			return updateImpl(streamId, token, key, (draft) => {
				mutator(draft);
				return draft;
			});
		},

		retire<Value extends JsonValue>(
			streamId: StreamId,
			token: DocToken<Value> | DocFamilyToken<Value, string>,
			key?: string,
		): Promise<DocUpdateResult<Value>> {
			return retireImpl(streamId, token, token.family ? key : undefined);
		},

		commitDocs(streamId: StreamId, operations: readonly DocCommitOperation[]): Promise<readonly DocUpdateResult[]> {
			return commitDocsImpl(streamId, operations);
		},

		snapshotAsOf<Value extends JsonValue>(
			streamId: StreamId,
			token: DocToken<Value> | DocFamilyToken<Value, string>,
			keyOrSeq: string | number,
			maybeSeq?: number,
		): Promise<Value> {
			const key = token.family ? (keyOrSeq as string) : undefined;
			const atSeq = (token.family ? maybeSeq! : keyOrSeq) as number;
			return snapshotAsOfImpl(streamId, token, atSeq, key);
		},

		watchDoc<Value extends JsonValue>(
			streamId: StreamId,
			token: DocToken<Value> | DocFamilyToken<Value, string>,
			keyOrListener: string | ((event: DocWatchEvent<Value>) => void),
			listenerOrOpts?: ((event: DocWatchEvent<Value>) => void) | DocWatchOptions,
			maybeOpts?: DocWatchOptions,
		): () => void {
			const key = token.family ? (keyOrListener as string) : undefined;
			const listener = (token.family ? listenerOrOpts! : keyOrListener) as (event: DocWatchEvent<JsonValue>) => void;
			const watchOpts = (token.family ? maybeOpts : listenerOrOpts) as DocWatchOptions | undefined;
			const wKey = watchKey(streamId, docKeyFor(token.kind, key));

			if (watchOpts?.signal?.aborted) {
				return () => {};
			}
			if (
				watchOpts?.pollIntervalMs !== undefined &&
				(!Number.isFinite(watchOpts.pollIntervalMs) || watchOpts.pollIntervalMs <= 0)
			) {
				throw new RangeError(
					`watchDoc pollIntervalMs must be a positive finite number; got ${watchOpts.pollIntervalMs}`,
				);
			}

			let lastNotifiedSeq = -1;
			let initialized = false;
			let lastValue: JsonValue | undefined;
			const emitIfNewer = (ev: DocWatchEvent<JsonValue>): void => {
				if (ev.seq <= lastNotifiedSeq) return;
				lastNotifiedSeq = ev.seq;
				initialized = true;
				lastValue = copyJson(ev.value);
				listener(ev);
			};

			let set = watchers.get(wKey);
			if (!set) {
				set = new Set();
				watchers.set(wKey, set);
			}
			set.add(emitIfNewer);

			let pollTimer: ReturnType<typeof setInterval> | undefined;
			let polling = false;
			let detached = false;
			if (watchOpts?.pollIntervalMs !== undefined) {
				const poll = async (): Promise<void> => {
					if (detached || polling) return;
					polling = true;
					try {
						const loaded = await loadCurrent(streamId, token, key);
						if (detached) return;
						if (!initialized) {
							initialized = true;
							lastNotifiedSeq = loaded.lastDocSeq;
							lastValue = copyJson(loaded.value);
							return;
						}
						if (loaded.lastDocSeq <= lastNotifiedSeq) return;
						const ops = lastValue !== undefined && !loaded.retired ? diffJsonPatch(lastValue, loaded.value) : [];
						emitIfNewer({
							value: copyJson(loaded.value),
							ops,
							seq: loaded.lastDocSeq,
							checkpointed: false,
							...(loaded.retired ? { retired: true } : {}),
						});
					} catch (error) {
						try {
							options.onWatcherError?.(error);
						} catch {}
					} finally {
						polling = false;
					}
				};
				void poll();
				pollTimer = setInterval(() => {
					void poll();
				}, watchOpts.pollIntervalMs);
				pollTimer.unref?.();
			}

			const detach = (): void => {
				if (detached) return;
				detached = true;
				if (pollTimer !== undefined) {
					clearInterval(pollTimer);
					pollTimer = undefined;
				}
				const current = watchers.get(wKey)!;
				current.delete(emitIfNewer);
				if (current.size === 0) watchers.delete(wKey);
			};

			if (watchOpts?.signal) {
				watchOpts.signal.addEventListener("abort", detach, { once: true });
			}
			return () => {
				if (watchOpts?.signal) {
					watchOpts.signal.removeEventListener("abort", detach);
				}
				detach();
			};
		},
	};
}
