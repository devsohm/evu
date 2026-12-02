# Reviewed coverage exceptions

The full coverage gate reports raw and adjusted coverage separately. Only the
counters listed in `scripts/coverage-proofs.mjs` can be excluded. Their source
and dependency hashes, exact counter locations and proof conditions must agree.
An executed excluded counter fails the gate. Raw coverage is never rewritten.

These are counter exclusions, not passing tests or unimplemented features.
The [testing guide](testing.md) describes the measured code and platform limits.

## shell-private-serialized-write-admission

Source: [packages/env/src/local/shell.ts](../packages/env/src/local/shell.ts).

Counters: statements at 250:44; branches at 250:3, arm 0.

The lexical write helper has only two callers, both inside retain. One follows an explicit spill-defined test; the other follows successful creation and assignment of the native WriteStream before iterating the accumulated prefix. No code resets spill. Thus stream is defined at every write entry. retain is serialized by one promise queue and rejects known output errors before reaching either caller. Native createWriteStream receives no custom fs implementation, and the stream does not escape. An open or write error rejects the awaited write callback, so that retain exits before another prefix write. Its queue catch records outputError, and the next retain returns at its own error guard. File-close errors occur only after finish has awaited the complete retention queue. There is no remaining native error source that can set outputError between two successful writes in one retain. Only this helper's early return and its true if arm are excluded. Native open failures, callback failures, device-write failures, partial saved output, subsequent-command usability, cancellation, thresholds and close errors stay measured. The complete shell module and Node environment bind creation, stream ownership, both callers, the queue and finalization. This proof assumes standard Node filesystem streams and built-ins. Replacing stream methods, injecting unrelated error events or replacing the node:fs module is outside the exclusion argument; boundary fault-injection tests remain separate evidence.

Bound dependencies: [packages/env/src/local/node.ts](../packages/env/src/local/node.ts).

## shell-native-nonempty-output

Source: [packages/env/src/local/shell.ts](../packages/env/src/local/shell.ts).

Counters: branches at 259:3, arm 1.

retain is private and receives only Buffer chunks from the native child's non-object-mode stdout/stderr data events. The implementation does not set an encoding, replace those streams or call receive with a synthetic chunk. Native Readable streams do not deliver a zero-byte buffer as consumable data; pushing an empty buffer adds nothing to the readable queue (https://nodejs.org/api/stream.html#readablepush). The read check in this proof verifies that empty pushes add no data while a following nonempty buffer remains readable. Consequently the false arm of chunk.length in retain cannot execute through the native producer. Only that arm is excluded. Empty process output, newline accounting, split output, spill writes and native process failure remain measured. The whole shell module binds both data listeners and every receive/retain call. Fabricated data events, object-mode streams and a patched child_process implementation are outside this proof.

## shell-native-locator-pid

Source: [packages/env/src/local/shell.ts](../packages/env/src/local/shell.ts).

Counters: branches at 83:3, arm 1.

The five-second shell-locator timeout can run only for a successfully spawned locator with a numeric PID. Native spawn assigns the PID before returning on success. When spawning fails without a PID, Node queues its error notification for the next-tick queue, and this listener clears the timeout. The next-tick queue drains before timers, including when synchronous work delays the event loop. ChildProcess does not clear a successful PID on exit; the close listener also clears this timeout. Thus the undefined-PID arm of this locator timer cannot execute under native spawn/timer semantics. Only that arm is excluded, not the public terminate helper's missing-PID protection. Failed spawns, a hanging locator, normal locator exit and timeout termination remain measured. The complete shell module binds timer creation and both cancellation handlers. Replaced timers, fabricated process events and a patched child_process implementation are outside this proof.

## native-flush-handle-kind

Source: [packages/env/src/local/node.ts](../packages/env/src/local/node.ts).

Counters: branches at 208:4, arm 0; statements at 208:45.

flushFile opens its handle with native fs.promises.open(target, "r+"), which requests read/write access. Native writable opens reject directory inodes with EISDIR (or the corresponding Windows directory-open failure); only successful handles reach handle.stat(). An open descriptor keeps its original inode and file kind across path replacement, renaming and unlinking. Thus a successful writable handle cannot report isDirectory() true. Only that true branch and its throw statement are exempt. Directory rejection by open, missing files, permissions, sync failures, cancellation and handle cleanup remain measured. The complete Node environment module binds the writable open and fstat. Native-handle mocks, replaced filesystem methods and nonconforming filesystems are outside this argument.

## line-scanner-private-selected-range

Source: [packages/env/src/line-scan.ts](../packages/env/src/line-scan.ts).

Counters: branches at 58:3, arm 1.

Construction initializes decodedLine to the validated inclusive start line. It only increments for LF characters in the private count helper. push selects bytes beginning after the LF that reaches the start line and ending before the LF that would reach the exclusive end line. The bound UTF-8 decoder emits LF only for a selected byte 0x0a; malformed sequences and decoder flushing cannot synthesize LF from other bytes. Consequently the selected decoded stream contains at most end-start-1 LF characters for a finite end, and decodedLine stays at least start and below end for every loop iteration, including empty finish output and later chunks beyond the saved end. With an infinite end it remains finite and below Infinity. Only the false arm of this repeated bounds guard is exempt. Invalid ranges, byte offsets, chunk boundaries, BOMs, invalid UTF-8 and EOF stay measured. The complete scanner and decoder factory are hash-bound. Input chunks must remain stable during each synchronous push, with standard Uint8Array and TextDecoder behavior; concurrent shared-buffer mutation and replaced native methods are outside this argument.

Bound dependencies: [packages/env/src/decode.ts](../packages/env/src/decode.ts).

## completions-single-grammar-close

Source: [packages/ai/src/api/openai/completions.ts](../packages/ai/src/api/openai/completions.ts).

Counters: branches at 360:6, arm 1.

Each custom-input state creates a private grammar buffer with closed false. Streaming only appends input; the Chat Completions adapter has one closer call, in finalization. The state is removed from the private map before calling that closer, with no callback or await between lookup, deletion and closing. The helper returns a string whenever its buffer is not already closed; finalInput is undefined, so no other successful return is possible. A duplicated public ToolCall object now fails at its second state lookup before it can close the buffer again. That exposed-partial case is exercised through the public stream API; it is not excluded. Only the finalizer test arm for an undefined closing delta is exempt. The complete adapter and grammar helper bind all buffer construction, writes, appends, consumers and close calls. Public partial replacement, malformed input, duplicate blocks and actual closing events remain measured. The argument assumes the declared content variants and standard collection, string and JSON intrinsics; no private state or buffer is exposed to callers.

Bound dependencies: [packages/ai/src/api/shared/constrained-sampling.ts](../packages/ai/src/api/shared/constrained-sampling.ts).

## anthropic-strict-error-inheritance

Source: [packages/ai/src/api/anthropic/messages.ts](../packages/ai/src/api/anthropic/messages.ts).

Counters: branches at 147:24, arm 1.

The strict-tool fallback is admitted only by mayDowngrade after error instanceof Anthropic.APIError succeeds. The bound SDK package maps its ESM entry to index.mjs, which exports Anthropic from client.mjs. That class inherits BaseAnthropic.APIError, assigned from core/error.mjs; APIError extends AnthropicError, which extends the native Error. With standard instanceof and unchanged Error and SDK prototypes/exports, a value admitted by APIError must also be an Error. No error reassignment or prototype change occurs between the admission and diagnostic. Only the non-Error formatting arm is exempt. Actual request rejection, strict-limit detection, downgrade retries and diagnostic emission remain measured. The complete owner and the four SDK entry, binding, class and package files are hash-bound. A dependency update invalidates the proof rather than relying on a remembered SDK hierarchy. Cross-realm plain errors do not satisfy this exact same-realm APIError check; altered intrinsics, custom Symbol.hasInstance or patched SDK class exports are outside the argument.

Bound dependencies: [node_modules/@anthropic-ai/sdk/package.json](../node_modules/@anthropic-ai/sdk/package.json), [node_modules/@anthropic-ai/sdk/index.mjs](../node_modules/@anthropic-ai/sdk/index.mjs), [node_modules/@anthropic-ai/sdk/client.mjs](../node_modules/@anthropic-ai/sdk/client.mjs), [node_modules/@anthropic-ai/sdk/core/error.mjs](../node_modules/@anthropic-ai/sdk/core/error.mjs).

## completions-private-cache-content

Source: [packages/ai/src/api/openai/completions-request.ts](../packages/ai/src/api/openai/completions-request.ts).

Counters: branches at 55:1, arm 1.

The cache marker is private and receives only newly converted messages before the request body escapes. System, developer, user and tool content is a string or native array. A converted assistant is retained only with nonempty text/array content or tool calls. An assistant with null content therefore has tool calls; transformMessages ensures that every such call has a later real or synthetic tool result before the next user/assistant boundary and at the transcript end. convertMessages makes every tool result a nonempty text string, using an explicit placeholder for empty or image-only results. During the reverse scan, that later result is cache-marked successfully and stops the scan before the null assistant. Neither the instruction lookup nor the reverse scan can pass null/undefined/nonarray content to markCache. Only the false array-check arm after the string case is exempt. Image-only user arrays can fail to supply a text marker and remain measured. All producer, grouping, placeholder and caller code is hash-bound. This argument covers ordinary declared transcript records and JSON arguments with standard collection intrinsics; changing getters, proxies and user-defined serialization callbacks are outside its scope.

Bound dependencies: [packages/ai/src/api/openai/completions-messages.ts](../packages/ai/src/api/openai/completions-messages.ts), [packages/ai/src/api/shared/transform-messages.ts](../packages/ai/src/api/shared/transform-messages.ts).

## oauth-native-request-target

Source: [packages/ai/src/auth/oauth/callback-server.ts](../packages/ai/src/auth/oauth/callback-server.ts).

Counters: branches at 48:17, arm 1.

The private callback handler is called only by the Node HTTP server created in this module. Its IncomingMessage is constructed by the native HTTP/1 parser, which provides a string request target before emitting the request event. An absent or invalid target is rejected by that parser instead of becoming a callback request. Neither the handler nor its caller changes request.url before reading it, and the server/request objects are not exposed to the application. The nullish route fallback therefore has no request produced by supported Node HTTP parsing. Only that arm is exempt. Wrong routes, methods, state, duplicate callbacks, provider errors, exchanges and server shutdown remain measured. The proof assumes the supported native Node server and unchanged HTTP/Object intrinsics; fabricated IncomingMessage objects are outside its scope.

## repaired-streaming-json-null-result

Source: [packages/ai/src/utils/json-parse.ts](../packages/ai/src/utils/json-parse.ts).

Counters: branches at 82:11, arm 1.

The third parser call runs only after partial-json rejects the original string. In the bound partial-json implementation, top-level objects and arrays return objects/arrays, quoted values return strings, literal/number paths return their native primitive, and no successful path returns undefined. A null result requires a leading null token or prefix, or a native JSON.parse result of null. repairJson changes only escapes and control characters within quoted strings; it cannot change the first non-whitespace token outside a string. Any repaired input that can return top-level null therefore already has that same leading null token/prefix in the original, for which the preceding partial-json call would return null rather than throw. The third-call nullish fallback is contradictory. Only that arm is exempt. First-call nullish partial results, repaired strings, malformed input and parser failures remain measured. The argument binds the complete repair code, dependency parser, options and package entry mapping, and assumes standard JSON/string intrinsics and unchanged module exports.

Bound dependencies: [node_modules/partial-json/dist/index.js](../node_modules/partial-json/dist/index.js), [node_modules/partial-json/dist/options.js](../node_modules/partial-json/dist/options.js), [node_modules/partial-json/package.json](../node_modules/partial-json/package.json).

## anthropic-final-block-variants

Source: [packages/ai/src/api/anthropic/messages.ts](../packages/ai/src/api/anthropic/messages.ts).

Counters: branches at 260:99, arm 1.

The content-block-stop handler obtains a nonempty private slot and tests its block for text, then thinking, then toolCall. The declared StreamingBlock and public AssistantMessage content union contain exactly those three variants, and slot creation constructs only those variants. With ordinary supported union values, failing the first two discriminants implies the third. No callback or await occurs between these else-if checks. Only the false third-variant arm is exempt. Unknown provider wire block kinds, missing slots and all three real block kinds remain measured. The complete slot creation/handler and public content union are hash-bound. Public edits that retain a declared variant are covered by the argument; setting an undeclared type or replacing shared class/intrinsic behavior is outside it.

Bound dependencies: [packages/ai/src/types.ts](../packages/ai/src/types.ts).

## completions-final-block-variants

Source: [packages/ai/src/api/openai/completions.ts](../packages/ai/src/api/openai/completions.ts).

Counters: branches at 354:4, arm 1.

The final content loop checks each block for text, then thinking, then toolCall. The declared public AssistantMessage content union and the local blocks array contain exactly those variants, so the final conditional cannot be false after the first two are false. No callback or await occurs between the else-if checks. Only the false third-variant arm is exempt. Public replacement with any declared content variant, partial mutation, empty streams, text, thinking and both tool-input forms remain measured. The complete producer/finalizer and public union are hash-bound. Undeclared discriminants supplied by bypassing the content contract and replaced class/intrinsic behavior are outside this proof.

Bound dependencies: [packages/ai/src/types.ts](../packages/ai/src/types.ts).

## anthropic-result-loop-discriminator

Source: [packages/ai/src/api/anthropic/request.ts](../packages/ai/src/api/anthropic/request.ts).

Counters: statements at 215:39; branches at 215:5, arm 0.

The first grouped-result iteration is entered by the enclosing switch only after the same ordinary message record has role toolResult. Every later iteration is entered only after the immediately preceding do-while condition verifies that the next in-range record has that role. Between either discriminator check and the repeated check at the top of the body there is no await, callback, array write or role write. The inner non-tool-result break and its branch therefore have no supported ordinary transcript input. Processing may call helpers or maps later in the body; the next iteration still rechecks the next record before entry. Both the break statement and its taken arm are exempt. Empty histories, adjacent and separated tool results, images, errors and neighboring roles remain measured. The complete loop and all its callers in this module are hash-bound. This proof assumes ordinary native transcript arrays and data properties with stable reads during synchronous checks; it does not cover proxies or accessors that change the role on consecutive reads.

## completions-result-loop-discriminator

Source: [packages/ai/src/api/openai/completions-messages.ts](../packages/ai/src/api/openai/completions-messages.ts).

Counters: statements at 270:39; branches at 270:5, arm 0.

The first grouped-result iteration is entered by the enclosing switch only after the same ordinary message record has role toolResult. Every later iteration is entered only after the immediately preceding do-while condition verifies that the next in-range record has that role. Between either discriminator check and the repeated check at the top of the body there is no await, callback, array write or role write. The inner non-tool-result break and its branch therefore have no supported ordinary transcript input. Processing may call helpers or maps later in the body; the next iteration still rechecks the next record before entry. Both the break statement and its taken arm are exempt. Empty histories, adjacent and separated tool results, images, errors and neighboring roles remain measured. The complete loop and all its callers in this module are hash-bound. This proof assumes ordinary native transcript arrays and data properties with stable reads during synchronous checks; it does not cover proxies or accessors that change the role on consecutive reads.

## anthropic-private-cache-content

Source: [packages/ai/src/api/anthropic/request.ts](../packages/ai/src/api/anthropic/request.ts).

Counters: branches at 238:114, arm 1; branches at 241:3, arm 1.

conversation constructs its output messages privately and applies the cache marker before returning them. Every user message it appends has either a string or a nonempty native array: filtered user content contributes only text and image blocks, while grouped tool results start with at least one tool_result and can append only text and images. Every appended system message has a nonempty locally created array containing only text, tool_addition and tool_removal blocks. The cache block is entered only for one of those user or system messages. Thus its nonstring content must be an array, and the last block must exist with one of the five allowed types. The nonarray arm and the disallowed-or-absent-final-block arm cannot execute. Only those two branch arms are exempt. Empty transcripts, filtered user content, assistant endings, text-only messages, image/tool blocks, tool changes and disabled caching remain measured. No caller receives these private output arrays before the checks. The whole constructor and every output write are hash-bound; the proof assumes supported transcript data and standard array and string intrinsics, without replaced collection methods.

## binary-reader-regular-file-kind

Source: [packages/env/src/local/files.ts](../packages/env/src/local/files.ts).

Counters: branches at 147:3, arm 0; statements at 147:27.

FileBytes is private and is constructed only by openBytes after openRegular has required handle.stat().isFile(). Its handle is private and never returned or replaced. FileBytes.info stats that same open native file, whose file kind cannot change when its pathname is renamed, replaced or unlinked. Concurrent close makes stat reject; it does not return a different file kind. Consequently describeFile always returns a file description on a successful stat, and the absent-description guard and throw cannot execute for this reader. Only those two counters are exempt; rejecting special files during acquisition, read errors, metadata, cancellation and closure stay measured. The complete file binds both construction and inspection. A native FileHandle probe verifies that renaming, replacing and unlinking the pathname retain the opened file's identity and kind. This argument assumes native regular-file semantics and unmodified Node filesystem intrinsics, not fabricated FileHandle or Stats objects.

## catalog-generation-timestamp

Source: [packages/ai/src/providers/all.ts](../packages/ai/src/providers/all.ts).

Counters: branches at 61:8, arm 0.

The generation timestamp reader parses the generatedAt string in its statically imported private JSON manifest. The current hash-bound manifest contains a valid ISO timestamp; no caller receives or mutates that manifest. Native Date.parse therefore returns a finite number, and the NaN branch cannot execute with this shipped data. The verifier parses the bound manifest and checks the value rather than accepting the source argument alone. Only the invalid-date arm is exempt; model catalog lookup and the returned generation date remain measured. A manifest or reader edit invalidates the proof, including an ordinary future catalog regeneration. Replacing Date.parse is outside this argument.

Bound dependencies: [packages/ai/src/providers/data/.manifest.json](../packages/ai/src/providers/data/.manifest.json).

## kimi-native-json-credential-errors

Source: [packages/ai/src/auth/oauth/kimi-coding.ts](../packages/ai/src/auth/oauth/kimi-coding.ts).

Counters: branches at 68:41, arm 1; branches at 120:82, arm 1.

The private OAuth credential decoder receives a native Response.json result, which oauthJson restricts to a JSON object or null. Such values have no accessors, functions, cycles, BigInts or executable toJSON hooks. Missing or invalid fields cause the decoder's explicit Error, while its remaining operations are native finite-number checks, arithmetic, object construction, Date.now and JSON.stringify on that parsed value. All possible decoder throws are Error instances with standard intrinsics, so its non-Error diagnostic arm is unreachable. Refresh serializes the same object-or-null result; native JSON.stringify always returns a nonempty string, including null and empty objects, so the empty-serialized-text suffix arm is also unreachable. Actual malformed token responses, denied refreshes and retries stay measured. These two arms are exempt only for the native HTTP response contract; replacing the global fetch with a nonconforming response object or replacing JSON/Date intrinsics is outside the proof.

Bound dependencies: [packages/ai/src/auth/oauth/device-http.ts](../packages/ai/src/auth/oauth/device-http.ts).

## json-parser-native-error

Source: [packages/ai/src/utils/json-parse.ts](../packages/ai/src/utils/json-parse.ts).

Counters: branches at 69:22, arm 1.

For the supported string input and standard JavaScript intrinsics, the guarded call chain consists of JSON.parse, string operations in repairJson, and an explicit new Error for a non-object result. There is no reviver or user callback. JSON.parse failures are Error instances in the current realm, and the explicit domain error is also an Error. Consequently the non-Error diagnostic arm cannot execute. Invalid JSON, repaired JSON, rejected scalars and their diagnostics remain measured. Replacing built-in parsing functions or supplying non-string objects is outside this argument.

## proxy-url-native-error

Source: [packages/ai/src/utils/node-http-proxy.ts](../packages/ai/src/utils/node-http-proxy.ts).

Counters: branches at 63:50, arm 1.

The try block contains only the native URL constructor applied to the selected proxy string. For supported string settings and standard JavaScript intrinsics, a rejected URL throws an Error instance in the current realm. No callback or custom coercion is involved. Only the non-Error diagnostic arm is exempt; invalid proxy strings, target parsing, exclusions and protocol refusals remain measured. A replacement global URL constructor or an object supplied in place of a string is outside this argument.

## refresh-loop-error

Source: [packages/ai/src/auth/oauth/kimi-coding.ts](../packages/ai/src/auth/oauth/kimi-coding.ts).

Counters: branches at 122:7, arm 1.

The private refresh loop has exactly four attempts. Every continuation stores an Error in last. The last attempt can leave the loop only through its catch, which also stores an Error; the retry-status continuation explicitly requires an earlier attempt. Every other last-attempt path returns or throws. With standard Error construction, last cannot be nullish at the final throw. Only that fallback arm is exempt; request, retry, cancellation and terminal errors remain measured.

## streaming-json-private-root

Source: [packages/ai/src/utils/streaming-json.ts](../packages/ai/src/utils/streaming-json.ts).

Counters: branches at 111:20, arm 1; branches at 117:35, arm 1; branches at 266:1, arm 0; statements at 266:31.

The private level stack starts with a root location. Nested levels are created while a parent exists and therefore have a field, item or absent location. A completed root stops append before another root can begin. Thus the outer level projects to root, a parentless location request can only start an absent root, and the private put helper receives only field or item locations. Its root return is retained for the broad Location type but has no caller. The argument covers malformed text as well as valid JSON; no internal stack or helper is exposed.

## json-control-character

Source: [packages/ai/src/utils/json-parse.ts](../packages/ai/src/utils/json-parse.ts).

Counters: branches at 17:16, arm 1.

For supported string inputs, the only caller of the private escapeControl helper passes an indexed string code unit from the bounded repairJson loop, after codePointAt(0) has identified a control character between 0 and 31. That nonempty one-unit string cannot produce an undefined code point with standard JavaScript intrinsics. The helper is not exported and has no other caller. Its nullish 0000 fallback therefore cannot execute.

## response-id-splits

Source: [packages/ai/src/api/openai/responses-shared.ts](../packages/ai/src/api/openai/responses-shared.ts).

Counters: branches at 184:9, arm 0; branches at 184:20, arm 0; branches at 310:13, arm 0; branches at 350:14, arm 1.

For supported string IDs and standard JavaScript intrinsics, split with the nonempty separator | always returns at least one string, even for an empty ID. The two first-element destructuring defaults and first-element nullish fallback therefore cannot execute. The second-element default is reached only after includes(|) succeeds, which guarantees a second string. The helper source and the string-ID contracts are hash-bound together. Blank strings remain measured; falsy-string fallbacks elsewhere remain measured.

Bound dependencies: [packages/ai/src/types.ts](../packages/ai/src/types.ts).
