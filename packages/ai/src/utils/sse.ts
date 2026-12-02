export interface ServerSentEvent {
	event: string | null;
	data: string;
	raw: string[];
}

/** Incrementally decode UTF-8 and scan each incoming character once. */
export class SseDecoder {
	readonly #decoder = new TextDecoder();
	#line: string[] = [];
	#afterCr = false;
	#event: string | null = null;
	#data: string[] = [];
	#raw: string[] = [];

	push(bytes: Uint8Array): ServerSentEvent[] {
		return this.#read(this.#decoder.decode(bytes, { stream: true }));
	}

	end(): ServerSentEvent[] {
		const events = this.#read(this.#decoder.decode());
		if (this.#line.length) this.#consume(this.#line.join(""), events);
		this.#line = [];
		this.#afterCr = false;
		this.#flush(events);
		return events;
	}

	#read(text: string): ServerSentEvent[] {
		const events: ServerSentEvent[] = [];
		if (!text) return events;
		let start = this.#afterCr && text.startsWith("\n") ? 1 : 0;
		this.#afterCr = false;
		const endings = /\r\n|\r|\n/g;
		endings.lastIndex = start;
		for (let match = endings.exec(text); match; match = endings.exec(text)) {
			this.#line.push(text.slice(start, match.index));
			this.#consume(this.#line.join(""), events);
			this.#line = [];
			start = endings.lastIndex;
			this.#afterCr = match[0] === "\r" && start === text.length;
		}
		if (start < text.length) this.#line.push(text.slice(start));
		return events;
	}

	#consume(line: string, events: ServerSentEvent[]): void {
		if (!line) {
			this.#flush(events);
			return;
		}
		this.#raw.push(line);
		if (line.startsWith(":")) return;
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		const offset = colon + (line[colon + 1] === " " ? 2 : 1);
		const value = colon < 0 ? "" : line.slice(offset);
		if (field === "data") this.#data.push(value);
		else if (field === "event") this.#event = value;
	}

	#flush(events: ServerSentEvent[]): void {
		if (this.#event || this.#data.length)
			events.push({ event: this.#event, data: this.#data.join("\n"), raw: this.#raw });
		this.#event = null;
		this.#data = [];
		this.#raw = [];
	}
}
