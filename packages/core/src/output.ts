export type OutputLimits = { readonly maxBytes: number; readonly maxLines: number; readonly retain: "head" | "tail" };
export type BoundedOutput = { readonly text: string; readonly droppedBytes: number; readonly droppedLines: number };
export type OutputSlice = BoundedOutput & { readonly bytes: number };
export interface OutputSkip {
	readonly bytes: number;
	readonly newlines: number;
	readonly endsWithNewline: boolean;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const nativeBuffer = typeof Buffer === "undefined" ? undefined : Buffer;
const nonAscii = /[^\x00-\x7f]/;
const invalidOutput = /[\x00-\x08\x0b-\x1f\x80-\x9f\ufff9-\ufffb]/g;

export function utf8ByteLength(text: string): number {
	if (nativeBuffer) return nativeBuffer.byteLength(text, "utf8");
	const first = text.search(nonAscii);
	if (first === -1) return text.length;
	let size = first;
	for (let i = first; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (code <= 127) size++;
		else if (code <= 2047) size += 2;
		else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
			const next = text.charCodeAt(i + 1);
			if (next >= 0xdc00 && next <= 0xdfff) {
				size += 4;
				i++;
			} else size += 3;
		} else size += 3;
	}
	return size;
}

export function sanitizeOutput(text: string): string {
	let plain = "",
		from = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		const isEsc = code === 0x1b;
		const isC1Csi = code === 0x9b;
		const isC1Str = code === 0x90 || code === 0x98 || code === 0x9d || code === 0x9e || code === 0x9f;
		if (!isEsc && !isC1Csi && !isC1Str) continue;
		plain += text.slice(from, i);
		let end = i + 1;
		if (isC1Str || (isEsc && "]PX^_".includes(text[end] ?? "\0"))) {
			const start = isEsc ? end + 1 : end;
			const bell = text.indexOf("\x07", start),
				st8 = text.indexOf("\u009c", start),
				esc = text.indexOf("\x1b", start);
			const stop = esc !== -1 && text[esc + 1] === "\\" ? esc : -1;
			let best = -1,
				len = 0;
			if (bell !== -1) {
				best = bell;
				len = 1;
			}
			if (st8 !== -1 && (best === -1 || st8 < best)) {
				best = st8;
				len = 1;
			}
			if (stop !== -1 && (best === -1 || stop < best)) {
				best = stop;
				len = 2;
			}
			if (best !== -1) end = best + len;
		}
		if (end === i + 1 && (isC1Csi || (isEsc && text[end] === "["))) {
			let cursor = isEsc ? end + 1 : end;
			while (cursor < text.length && text.charCodeAt(cursor) >= 0x30 && text.charCodeAt(cursor) <= 0x3f) cursor++;
			while (cursor < text.length && text.charCodeAt(cursor) >= 0x20 && text.charCodeAt(cursor) <= 0x2f) cursor++;
			if (text.charCodeAt(cursor) >= 0x40 && text.charCodeAt(cursor) <= 0x7e) end = cursor + 1;
		}
		if (end === i + 1 && isEsc) {
			let cursor = end;
			while (cursor < text.length && text.charCodeAt(cursor) >= 0x20 && text.charCodeAt(cursor) <= 0x2f) cursor++;
			if (text.charCodeAt(cursor) >= 0x30 && text.charCodeAt(cursor) <= 0x7e) end = cursor + 1;
		}
		from = end;
		i = end - 1;
	}
	return (plain + text.slice(from)).replace(invalidOutput, "");
}

function newlines(text: string): number {
	let count = 0;
	for (let at = text.indexOf("\n"); at >= 0; at = text.indexOf("\n", at + 1)) count++;
	return count;
}

function lineCount(bytes: Uint8Array): number {
	if (!bytes.length) return 0;
	let count = 0;
	for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) count++;
	return count + (bytes[bytes.length - 1] === 10 ? 0 : 1);
}

export function characterEnd(bytes: Uint8Array, offset: number): number {
	while (offset > 0 && (bytes[offset] & 192) === 128) offset--;
	return offset;
}

function characterStart(bytes: Uint8Array, offset: number): number {
	while (offset < bytes.length && ((bytes[offset] ?? 0) & 192) === 128) offset++;
	return offset;
}

function headRange(bytes: Uint8Array, limits: OutputLimits): [number, number] {
	if (limits.maxLines === 0 || limits.maxBytes === 0) return [0, 0];
	let end = bytes.length;
	let count = 0;
	for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) {
		if (++count === limits.maxLines) {
			end = at + 1;
			break;
		}
	}
	if (end > limits.maxBytes) {
		const lastBreak = bytes.lastIndexOf(10, limits.maxBytes - 1);
		end = lastBreak < 0 ? characterEnd(bytes, limits.maxBytes) : lastBreak + 1;
	}
	return [0, end];
}

function tailRange(bytes: Uint8Array, limits: OutputLimits): [number, number] {
	if (limits.maxLines === 0 || limits.maxBytes === 0) return [bytes.length, bytes.length];
	const last = bytes[bytes.length - 1] === 10 ? bytes.length - 2 : bytes.length - 1;
	let start = 0,
		count = 1;
	for (let at = last < 0 ? -1 : bytes.lastIndexOf(10, last); at !== -1; ) {
		if (count === limits.maxLines) {
			start = at + 1;
			break;
		}
		count++;
		at = at === 0 ? -1 : bytes.lastIndexOf(10, at - 1);
	}
	if (bytes.length - start > limits.maxBytes) {
		const from = bytes.length - limits.maxBytes;
		const firstBreak = bytes.indexOf(10, from - 1);
		start = firstBreak >= 0 && firstBreak + 1 < bytes.length ? firstBreak + 1 : characterStart(bytes, from);
	}
	return [start, bytes.length];
}

export function boundOutput(text: string, limits: OutputLimits): OutputSlice {
	const bytes = encoder.encode(text);
	const [start, end] = limits.retain === "head" ? headRange(bytes, limits) : tailRange(bytes, limits);
	const retained = bytes.subarray(start, end);
	const size = retained.length;
	const kept = size === bytes.length ? text : decoder.decode(retained);
	return {
		text: kept,
		bytes: size,
		droppedBytes: bytes.length - size,
		droppedLines: lineCount(bytes) - lineCount(retained),
	};
}

type Chunk = { text: string; bytes: number; newlines: number };

function retainTailWithBoundary(text: string, limits: OutputLimits): string {
	const bytes = encoder.encode(text);
	const byteEdge = bytes.length > limits.maxBytes ? characterEnd(bytes, bytes.length - limits.maxBytes - 1) : 0;
	let lineEdge = 0;
	let count = 0;
	for (let i = bytes.lastIndexOf(10); i !== -1; i = bytes.lastIndexOf(10, i - 1)) {
		if (++count > limits.maxLines) {
			lineEdge = i;
			break;
		}
		if (i === 0) break;
	}
	const cut = Math.max(byteEdge, lineEdge);
	return cut === 0 ? text : decoder.decode(bytes.subarray(cut));
}

export class OutputBuffer {
	readonly #limits: OutputLimits;
	readonly #decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	#started = false;
	#pendingHighSurrogate = "";
	#chunks: Chunk[] = [];
	#head = 0;
	#bytes = 0;
	#newlines = 0;
	#totalBytes = 0;
	#totalNewlines = 0;
	#terminated = true;
	#headComplete = false;

	constructor(limits: OutputLimits) {
		this.#limits = limits;
	}

	get storedBytes(): number {
		return this.#bytes;
	}

	push(chunk: string | Uint8Array, skipped?: OutputSkip): boolean {
		if (skipped !== undefined && this.#limits.retain !== "tail") {
			throw new Error("Skipped output requires tail retention");
		}
		const pending = typeof chunk === "string" || skipped !== undefined ? this.#decoder.decode() : "";
		let text = typeof chunk === "string" ? chunk : this.#decoder.decode(chunk, { stream: true });
		const atStart = !this.#started && pending === "" && skipped === undefined;
		if (pending !== "" || text !== "" || skipped !== undefined) this.#started = true;
		if (atStart && typeof chunk !== "string" && text.startsWith("\ufeff")) text = text.slice(1);
		if (skipped === undefined || skipped.bytes === 0) return this.#pushText(pending + text);
		this.#flushText(pending);
		this.#totalBytes += skipped.bytes;
		this.#totalNewlines += skipped.newlines;
		this.#terminated = skipped.endsWithNewline;
		this.#replaceRetainedText("", 0);
		this.#pushText(text);
		return true;
	}

	end(): void {
		this.#flushText(this.#decoder.decode());
	}

	#pushText(text: string): boolean {
		if (text === "") return false;
		const pending = this.#pendingHighSurrogate;
		const last = text.charCodeAt(text.length - 1);
		const incomplete = last >= 0xd800 && last <= 0xdbff;
		this.#pendingHighSurrogate = incomplete ? text.slice(-1) : "";
		this.#append(pending + (incomplete ? text.slice(0, -1) : text));
		return true;
	}

	#flushText(text: string): void {
		const pending = this.#pendingHighSurrogate;
		this.#pendingHighSurrogate = "";
		this.#append(pending + text);
	}

	#replaceRetainedText(text: string, bytes: number): void {
		const breaks = newlines(text);
		this.#chunks = text === "" ? [] : [{ text, bytes, newlines: breaks }];
		this.#head = 0;
		this.#bytes = bytes;
		this.#newlines = breaks;
	}

	#append(text: string): void {
		if (text === "") return;
		const chunk = { text, bytes: utf8ByteLength(text), newlines: newlines(text) };
		this.#totalBytes += chunk.bytes;
		this.#totalNewlines += chunk.newlines;
		this.#terminated = text.endsWith("\n");
		if (this.#headComplete) return;
		this.#chunks.push(chunk);
		this.#bytes += chunk.bytes;
		this.#newlines += chunk.newlines;
		if (this.#limits.retain === "head") {
			this.#headComplete = this.#bytes > this.#limits.maxBytes || this.#newlines >= this.#limits.maxLines;
			if (this.#headComplete) {
				const retained = boundOutput(this.#chunks.map((entry) => entry.text).join(""), this.#limits);
				this.#replaceRetainedText(retained.text, retained.bytes);
			}
		} else {
			while (this.#chunks.length - this.#head > 1) {
				const first = this.#chunks[this.#head]!;
				if (
					this.#bytes - first.bytes <= this.#limits.maxBytes + 1 &&
					this.#newlines - first.newlines <= this.#limits.maxLines + 1
				)
					break;
				this.#head++;
				this.#bytes -= first.bytes;
				this.#newlines -= first.newlines;
			}
			if (this.#head >= 64 && this.#head * 2 >= this.#chunks.length) {
				this.#chunks = this.#chunks.slice(this.#head);
				this.#head = 0;
			}
		}
	}

	snapshot(): BoundedOutput {
		const active = this.#head === 0 ? this.#chunks : this.#chunks.slice(this.#head);
		const text = active.length === 1 ? active[0]!.text : active.map((chunk) => chunk.text).join("");
		const visible = this.#headComplete ? text : text + this.#pendingHighSurrogate;
		const kept = boundOutput(visible, this.#limits);
		const keptLines = this.#newlines + (visible === "" || visible.endsWith("\n") ? 0 : 1) - kept.droppedLines;
		const pendingBytes = this.#pendingHighSurrogate === "" ? 0 : 3;
		if (this.#limits.retain === "tail") {
			const retained = retainTailWithBoundary(text, this.#limits);
			this.#replaceRetainedText(retained, utf8ByteLength(retained));
		} else if (active.length > 1) {
			this.#replaceRetainedText(text, this.#bytes);
		}
		return {
			text: sanitizeOutput(kept.text),
			droppedBytes: this.#totalBytes + pendingBytes - kept.bytes,
			droppedLines: this.#totalNewlines + (this.#terminated && pendingBytes === 0 ? 0 : 1) - keptLines,
		};
	}
}

export const PROGRESS_BYTES_PER_SECOND = 100 * 1024;

export type ProgressClock = {
	readonly now: () => number;
	readonly setTimer: (callback: () => void, delayMs: number) => () => void;
};
const wallClock: ProgressClock = {
	now: () => Date.now(),
	setTimer: (callback, delayMs) => {
		const handle = setTimeout(callback, delayMs);
		return () => clearTimeout(handle);
	},
};

type ProgressTimer = { cancel?: () => void };

export class Progress {
	readonly #write: () => Promise<number>;
	readonly #report: (error: unknown) => void;
	readonly #interval: number;
	readonly #clock: ProgressClock;
	#timer: ProgressTimer | undefined;
	#writing: Promise<void> | undefined;
	#waiters: PromiseWithResolvers<void>[] = [];
	#changed = false;
	#closed = false;
	#readyAt = 0;

	constructor(
		write: () => Promise<number>,
		onError: (error: unknown) => void,
		minIntervalMs: number,
		clock: ProgressClock = wallClock,
	) {
		this.#write = write;
		this.#report = onError;
		this.#interval = minIntervalMs;
		this.#clock = clock;
	}

	mark(): void {
		this.#changed = true;
		this.#schedule();
	}

	markAndWait(): Promise<void> {
		if (this.#closed) return Promise.resolve();
		const waiter = Promise.withResolvers<void>();
		this.#waiters.push(waiter);
		try {
			this.mark();
		} catch (error) {
			this.#waiters = this.#waiters.filter((pending) => pending !== waiter);
			waiter.reject(error);
		}
		return waiter.promise;
	}

	async stop(): Promise<PromiseWithResolvers<void>[]> {
		this.#closed = true;
		const timer = this.#timer;
		this.#timer = undefined;
		timer?.cancel?.();
		await this.#writing;
		return this.#waiters.splice(0);
	}

	#schedule(): void {
		if (this.#closed || this.#timer !== undefined || this.#writing !== undefined) return;
		const delay = this.#readyAt - this.#clock.now();
		if (this.#closed || this.#timer !== undefined || this.#writing !== undefined) return;
		if (delay <= 0) this.#flush();
		else {
			// The clock can report another change while it registers the timer.
			const timer: ProgressTimer = {};
			this.#timer = timer;
			let cancel: () => void;
			try {
				cancel = this.#clock.setTimer(() => {
					if (this.#timer !== timer) return;
					this.#timer = undefined;
					this.#schedule();
				}, delay);
			} catch (error) {
				if (this.#timer === timer) this.#timer = undefined;
				throw error;
			}
			if (this.#closed) cancel();
			else timer.cancel = cancel;
		}
	}

	#flush(): void {
		const started = this.#clock.now();
		if (this.#closed || !this.#changed || this.#timer !== undefined || this.#writing !== undefined) return;
		this.#changed = false;
		const batch = this.#waiters.splice(0);
		const done = Promise.withResolvers<void>();
		this.#writing = done.promise;
		let attempt: Promise<number>;
		try {
			attempt = Promise.resolve(this.#write());
		} catch (error) {
			attempt = Promise.reject(error);
		}
		void attempt
			.then(
				(bytes) => {
					this.#readyAt = started + Math.max(this.#interval, (bytes * 1000) / PROGRESS_BYTES_PER_SECOND);
					for (const waiter of batch) waiter.resolve();
				},
				(error: unknown) => {
					this.#readyAt = started + this.#interval;
					for (const waiter of batch) waiter.reject(error);
					try {
						this.#report(error);
					} catch {}
				},
			)
			.finally(() => {
				this.#writing = undefined;
				done.resolve();
				if (this.#changed) this.#schedule();
			});
	}
}
