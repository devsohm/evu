# Output reference

`@evu/core/output` bounds text streams and schedules progress writes. It does not store a session or make an external process durable.

## Text windows

`boundOutput(text, { maxBytes, maxLines, retain })` returns a head or tail slice, its UTF-8 byte count and the dropped byte and line counts. It keeps complete lines when possible. A line longer than the byte window is cut at a character boundary. A trailing newline ends its line. Empty text has no lines.

`boundOutput()` preserves the selected text. `sanitizeOutput()` separately removes complete terminal escape sequences, C0 controls other than tabs and newlines, and C1 controls. DEL (U+007F) remains. `utf8ByteLength()` counts bytes without requiring Node's Buffer global. An unpaired surrogate counts as a three-byte replacement character.

## Stream buffers

`new OutputBuffer(limits)` accepts string or byte chunks through `push()`. Byte chunks share a streaming UTF-8 decoder, so a character can cross deliveries. A string chunk ends any incomplete preceding byte character. Call `end()` to flush an incomplete final character. Only a byte-order mark at the beginning of the byte stream is removed. A later U+FEFF remains text.

`snapshot()` returns retained, sanitized text and the dropped raw-stream counts. Byte input is counted as decoded UTF-8 text, including any replacement characters. Sanitization happens after selecting the window, so removing control characters does not reduce the recorded raw size. Taking a snapshot does not reset the whole-stream totals.

`storedBytes` reports buffered raw bytes. Head retention stops keeping later text once its window is full. Tail retention drops unneeded chunks and compacts them during snapshots. It can keep a small margin before the visible tail because the next snapshot still needs the previous line boundary.

An optional `OutputSkip` passed to `push()` describes omitted text before that chunk. It supplies its UTF-8 `bytes`, `newlines` and `endsWithNewline` flag. Only tail retention accepts skips. The producer must ensure that omitted text cannot belong to the visible tail. Skipped counts contribute to the whole-stream totals. A zero-byte skip keeps earlier buffered text.

## Progress writes

`new Progress(write, onError, minIntervalMs, clock?)` serializes progress writes. Its first dirty change after an idle period writes immediately. Later changes coalesce until both the minimum interval and the size-based pause have elapsed. `PROGRESS_BYTES_PER_SECOND` is 100 KiB per second.

`mark()` schedules a change. `markAndWait()` also returns a promise that settles with the write covering that change. A failed write rejects its covered waiters, reports the failure and permits a later batch.

`stop()` cancels delayed scheduling, waits for the write already running and returns the waiters that no write covered. The owner must settle those waiters with its final persistence operation. Stopping does not perform that final write.

A custom clock supplies `now()` and `setTimer(callback, delayMs)`. The latter returns a cancellation function. Progress checks the clock again after a timer fires, so an early timer does not write before its deadline.
