import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";

export const coverageProofs = [
	{
		id: "shell-private-serialized-write-admission",
		file: "packages/env/src/local/shell.ts",
		sha256: "f991da1fa60ffb579c4a87012cd5ecc3dd425083aacea3ba2ba4a26334777b6a",
		dependencies: [
			{
				file: "packages/env/src/local/node.ts",
				sha256: "f19940196c953e2d64b563967d61355c37d629bfb08974ee158fc33d756ccf60",
			},
		],
		reason:
			"The lexical write helper has only two callers, both inside retain. One follows an explicit spill-defined test; the other follows successful creation and assignment of the native WriteStream before iterating the accumulated prefix. No code resets spill. Thus stream is defined at every write entry. retain is serialized by one promise queue and rejects known output errors before reaching either caller. Native createWriteStream receives no custom fs implementation, and the stream does not escape. An open or write error rejects the awaited write callback, so that retain exits before another prefix write. Its queue catch records outputError, and the next retain returns at its own error guard. File-close errors occur only after finish has awaited the complete retention queue. There is no remaining native error source that can set outputError between two successful writes in one retain. Only this helper's early return and its true if arm are excluded. Native open failures, callback failures, device-write failures, partial saved output, subsequent-command usability, cancellation, thresholds and close errors stay measured. The complete shell module and Node environment bind creation, stream ownership, both callers, the queue and finalization. This proof assumes standard Node filesystem streams and built-ins. Replacing stream methods, injecting unrelated error events or replacing the node:fs module is outside the exclusion argument; boundary fault-injection tests remain separate evidence.",
		counters: [
			{
				metric: "statements",
				name: "statements 120",
				start: {
					line: 250,
					column: 44,
				},
				end: {
					line: 250,
					column: null,
				},
			},
			{
				metric: "branches",
				name: "branches 35 arm 0",
				start: {
					line: 250,
					column: 3,
				},
				end: {
					line: 250,
					column: null,
				},
				arm: 0,
			},
		],
	},
	{
		id: "shell-native-nonempty-output",
		file: "packages/env/src/local/shell.ts",
		sha256: "f991da1fa60ffb579c4a87012cd5ecc3dd425083aacea3ba2ba4a26334777b6a",
		reason:
			"retain is private and receives only Buffer chunks from the native child's non-object-mode stdout/stderr data events. The implementation does not set an encoding, replace those streams or call receive with a synthetic chunk. Native Readable streams do not deliver a zero-byte buffer as consumable data; pushing an empty buffer adds nothing to the readable queue (https://nodejs.org/api/stream.html#readablepush). The read check in this proof verifies that empty pushes add no data while a following nonempty buffer remains readable. Consequently the false arm of chunk.length in retain cannot execute through the native producer. Only that arm is excluded. Empty process output, newline accounting, split output, spill writes and native process failure remain measured. The whole shell module binds both data listeners and every receive/retain call. Fabricated data events, object-mode streams and a patched child_process implementation are outside this proof.",
		counters: [
			{
				metric: "branches",
				name: "shell-native-nonempty-output:41",
				start: {
					line: 259,
					column: 3,
				},
				end: {
					line: 259,
					column: null,
				},
				arm: 1,
			},
		],
	},
	{
		id: "shell-native-locator-pid",
		file: "packages/env/src/local/shell.ts",
		sha256: "f991da1fa60ffb579c4a87012cd5ecc3dd425083aacea3ba2ba4a26334777b6a",
		reason:
			"The five-second shell-locator timeout can run only for a successfully spawned locator with a numeric PID. Native spawn assigns the PID before returning on success. When spawning fails without a PID, Node queues its error notification for the next-tick queue, and this listener clears the timeout. The next-tick queue drains before timers, including when synchronous work delays the event loop. ChildProcess does not clear a successful PID on exit; the close listener also clears this timeout. Thus the undefined-PID arm of this locator timer cannot execute under native spawn/timer semantics. Only that arm is excluded, not the public terminate helper's missing-PID protection. Failed spawns, a hanging locator, normal locator exit and timeout termination remain measured. The complete shell module binds timer creation and both cancellation handlers. Replaced timers, fabricated process events and a patched child_process implementation are outside this proof.",
		counters: [
			{
				metric: "branches",
				name: "shell-native-locator-pid:12",
				start: {
					line: 83,
					column: 3,
				},
				end: {
					line: 83,
					column: null,
				},
				arm: 1,
			},
		],
	},
	{
		id: "native-flush-handle-kind",
		file: "packages/env/src/local/node.ts",
		sha256: "f19940196c953e2d64b563967d61355c37d629bfb08974ee158fc33d756ccf60",
		reason:
			'flushFile opens its handle with native fs.promises.open(target, "r+"), which requests read/write access. Native writable opens reject directory inodes with EISDIR (or the corresponding Windows directory-open failure); only successful handles reach handle.stat(). An open descriptor keeps its original inode and file kind across path replacement, renaming and unlinking. Thus a successful writable handle cannot report isDirectory() true. Only that true branch and its throw statement are exempt. Directory rejection by open, missing files, permissions, sync failures, cancellation and handle cleanup remain measured. The complete Node environment module binds the writable open and fstat. Native-handle mocks, replaced filesystem methods and nonconforming filesystems are outside this argument.',
		counters: [
			{
				metric: "branches",
				name: "native-flush-handle-kind branches 13",
				start: {
					line: 208,
					column: 4,
				},
				end: {
					line: 208,
					column: null,
				},
				arm: 0,
			},
			{
				metric: "statements",
				name: "native-flush-handle-kind statements 66",
				start: {
					line: 208,
					column: 45,
				},
				end: {
					line: 208,
					column: null,
				},
			},
		],
	},
	{
		id: "line-scanner-private-selected-range",
		file: "packages/env/src/line-scan.ts",
		sha256: "a0a30b970f6cbd17e90de463fb982ee575b45816a2ba5bea7af879dc3c759db7",
		dependencies: [
			{
				file: "packages/env/src/decode.ts",
				sha256: "00d9d590d0098ba2482352d95acd6a978573f7044ffdc291d085e3713d6eb25f",
			},
		],
		reason:
			"Construction initializes decodedLine to the validated inclusive start line. It only increments for LF characters in the private count helper. push selects bytes beginning after the LF that reaches the start line and ending before the LF that would reach the exclusive end line. The bound UTF-8 decoder emits LF only for a selected byte 0x0a; malformed sequences and decoder flushing cannot synthesize LF from other bytes. Consequently the selected decoded stream contains at most end-start-1 LF characters for a finite end, and decodedLine stays at least start and below end for every loop iteration, including empty finish output and later chunks beyond the saved end. With an infinite end it remains finite and below Infinity. Only the false arm of this repeated bounds guard is exempt. Invalid ranges, byte offsets, chunk boundaries, BOMs, invalid UTF-8 and EOF stay measured. The complete scanner and decoder factory are hash-bound. Input chunks must remain stable during each synchronous push, with standard Uint8Array and TextDecoder behavior; concurrent shared-buffer mutation and replaced native methods are outside this argument.",
		counters: [
			{
				metric: "branches",
				name: "private selected decoder advances outside its admitted line range",
				start: {
					line: 58,
					column: 3,
				},
				end: {
					line: 63,
					column: null,
				},
				arm: 1,
			},
		],
	},
	{
		id: "completions-single-grammar-close",
		file: "packages/ai/src/api/openai/completions.ts",
		sha256: "ab0b13a77488e33edb89d011aedc58d248fa1d5ec4b6d60e7898db15c97a94f7",
		dependencies: [
			{
				file: "packages/ai/src/api/shared/constrained-sampling.ts",
				sha256: "bbdf0d1295ddb5a772e11912d934d2efc8f9e6e9e9c79fac0c7fc040b303ad82",
			},
		],
		reason:
			"Each custom-input state creates a private grammar buffer with closed false. Streaming only appends input; the Chat Completions adapter has one closer call, in finalization. The state is removed from the private map before calling that closer, with no callback or await between lookup, deletion and closing. The helper returns a string whenever its buffer is not already closed; finalInput is undefined, so no other successful return is possible. A duplicated public ToolCall object now fails at its second state lookup before it can close the buffer again. That exposed-partial case is exercised through the public stream API; it is not excluded. Only the finalizer test arm for an undefined closing delta is exempt. The complete adapter and grammar helper bind all buffer construction, writes, appends, consumers and close calls. Public partial replacement, malformed input, duplicate blocks and actual closing events remain measured. The argument assumes the declared content variants and standard collection, string and JSON intrinsics; no private state or buffer is exposed to callers.",
		counters: [
			{
				metric: "branches",
				name: "the single grammar finalizer returns no closing delta",
				arm: 1,
				start: {
					line: 360,
					column: 6,
				},
				end: {
					line: 361,
					column: null,
				},
			},
		],
	},
	{
		id: "anthropic-strict-error-inheritance",
		file: "packages/ai/src/api/anthropic/messages.ts",
		sha256: "5252b407e702c767518aaf671062d62884e39cb183ce0d092cb637c1f9f391c7",
		dependencies: [
			{
				file: "node_modules/@anthropic-ai/sdk/package.json",
				sha256: "c3394c90ff560d37c1b3f4570f0e363c77569be481cf2862829af410f6b4ad70",
			},
			{
				file: "node_modules/@anthropic-ai/sdk/index.mjs",
				sha256: "04d36a885d084b2e8fbe5bd05b8cd79b41077749be7b066d7756da8df1ad7601",
			},
			{
				file: "node_modules/@anthropic-ai/sdk/client.mjs",
				sha256: "d33d569f640c442d78629f9b22de7ee5343afc83f7a5ede0abcb39f49213a804",
			},
			{
				file: "node_modules/@anthropic-ai/sdk/core/error.mjs",
				sha256: "d5d759e66815e4806f0418d1ee493724e3dd2949f76604e90f60cccef0fef0b9",
			},
		],
		reason:
			"The strict-tool fallback is admitted only by mayDowngrade after error instanceof Anthropic.APIError succeeds. The bound SDK package maps its ESM entry to index.mjs, which exports Anthropic from client.mjs. That class inherits BaseAnthropic.APIError, assigned from core/error.mjs; APIError extends AnthropicError, which extends the native Error. With standard instanceof and unchanged Error and SDK prototypes/exports, a value admitted by APIError must also be an Error. No error reassignment or prototype change occurs between the admission and diagnostic. Only the non-Error formatting arm is exempt. Actual request rejection, strict-limit detection, downgrade retries and diagnostic emission remain measured. The complete owner and the four SDK entry, binding, class and package files are hash-bound. A dependency update invalidates the proof rather than relying on a remembered SDK hierarchy. Cross-realm plain errors do not satisfy this exact same-realm APIError check; altered intrinsics, custom Symbol.hasInstance or patched SDK class exports are outside the argument.",
		counters: [
			{
				metric: "branches",
				name: "an admitted strict-limit SDK error is not an Error",
				arm: 1,
				start: {
					line: 147,
					column: 24,
				},
				end: {
					line: 147,
					column: 79,
				},
			},
		],
	},
	{
		id: "completions-private-cache-content",
		file: "packages/ai/src/api/openai/completions-request.ts",
		sha256: "d7416e0908101db3b63b3e3a9684c69bd4cdac5d6fcbb25ee63bc20e5411cac8",
		dependencies: [
			{
				file: "packages/ai/src/api/openai/completions-messages.ts",
				sha256: "127325aaaca4300228ea7bc08803f7719b6a5012abc7d6f020070cb49497b4e8",
			},
			{
				file: "packages/ai/src/api/shared/transform-messages.ts",
				sha256: "52d704b91a23cfb61057c69e4a0dce8a5bb1e7ddd8b77f1f22861f5bafff065a",
			},
		],
		reason:
			"The cache marker is private and receives only newly converted messages before the request body escapes. System, developer, user and tool content is a string or native array. A converted assistant is retained only with nonempty text/array content or tool calls. An assistant with null content therefore has tool calls; transformMessages ensures that every such call has a later real or synthetic tool result before the next user/assistant boundary and at the transcript end. convertMessages makes every tool result a nonempty text string, using an explicit placeholder for empty or image-only results. During the reverse scan, that later result is cache-marked successfully and stops the scan before the null assistant. Neither the instruction lookup nor the reverse scan can pass null/undefined/nonarray content to markCache. Only the false array-check arm after the string case is exempt. Image-only user arrays can fail to supply a text marker and remain measured. All producer, grouping, placeholder and caller code is hash-bound. This argument covers ordinary declared transcript records and JSON arguments with standard collection intrinsics; changing getters, proxies and user-defined serialization callbacks are outside its scope.",
		counters: [
			{
				metric: "branches",
				name: "completions private cache content",
				arm: 1,
				start: {
					line: 55,
					column: 1,
				},
				end: {
					line: 63,
					column: null,
				},
			},
		],
	},
	{
		id: "oauth-native-request-target",
		file: "packages/ai/src/auth/oauth/callback-server.ts",
		sha256: "64081a3562f084005982329ee73f30975d9877725b068e778bd4121dd099c5af",
		dependencies: [],
		reason:
			"The private callback handler is called only by the Node HTTP server created in this module. Its IncomingMessage is constructed by the native HTTP/1 parser, which provides a string request target before emitting the request event. An absent or invalid target is rejected by that parser instead of becoming a callback request. Neither the handler nor its caller changes request.url before reading it, and the server/request objects are not exposed to the application. The nullish route fallback therefore has no request produced by supported Node HTTP parsing. Only that arm is exempt. Wrong routes, methods, state, duplicate callbacks, provider errors, exchanges and server shutdown remain measured. The proof assumes the supported native Node server and unchanged HTTP/Object intrinsics; fabricated IncomingMessage objects are outside its scope.",
		counters: [
			{
				metric: "branches",
				name: "oauth native request target",
				arm: 1,
				start: {
					line: 48,
					column: 17,
				},
				end: {
					line: 48,
					column: 37,
				},
			},
		],
	},
	{
		id: "repaired-streaming-json-null-result",
		file: "packages/ai/src/utils/json-parse.ts",
		sha256: "bf8d1daedf82d9721dab35e4ef262ef64145fc757cae031eb7056a3257fcefab",
		dependencies: [
			{
				file: "node_modules/partial-json/dist/index.js",
				sha256: "23f750aa1170c830b7ef180135852317886cc58ce7d2597e5eeee044539072c7",
			},
			{
				file: "node_modules/partial-json/dist/options.js",
				sha256: "779b2aded6d4e2ec6171ea9d5d5d97551e8c3258b6e78a01d2e9fc6235865b36",
			},
			{
				file: "node_modules/partial-json/package.json",
				sha256: "42b3ae6c99ec959249f8eb4d3da7fdb44ec1f96ec627fa7f9ca5487a4e80963f",
			},
		],
		reason:
			"The third parser call runs only after partial-json rejects the original string. In the bound partial-json implementation, top-level objects and arrays return objects/arrays, quoted values return strings, literal/number paths return their native primitive, and no successful path returns undefined. A null result requires a leading null token or prefix, or a native JSON.parse result of null. repairJson changes only escapes and control characters within quoted strings; it cannot change the first non-whitespace token outside a string. Any repaired input that can return top-level null therefore already has that same leading null token/prefix in the original, for which the preceding partial-json call would return null rather than throw. The third-call nullish fallback is contradictory. Only that arm is exempt. First-call nullish partial results, repaired strings, malformed input and parser failures remain measured. The argument binds the complete repair code, dependency parser, options and package entry mapping, and assumes standard JSON/string intrinsics and unchanged module exports.",
		counters: [
			{
				metric: "branches",
				name: "repaired streaming json null result",
				arm: 1,
				start: {
					line: 82,
					column: 11,
				},
				end: {
					line: 82,
					column: null,
				},
			},
		],
	},
	{
		id: "anthropic-final-block-variants",
		file: "packages/ai/src/api/anthropic/messages.ts",
		sha256: "5252b407e702c767518aaf671062d62884e39cb183ce0d092cb637c1f9f391c7",
		dependencies: [
			{
				file: "packages/ai/src/types.ts",
				sha256: "a4603311d5de0ca78889d3d57acc476c69fb9fc9e34b31c4c71655005bf237a5",
			},
		],
		reason:
			"The content-block-stop handler obtains a nonempty private slot and tests its block for text, then thinking, then toolCall. The declared StreamingBlock and public AssistantMessage content union contain exactly those three variants, and slot creation constructs only those variants. With ordinary supported union values, failing the first two discriminants implies the third. No callback or await occurs between these else-if checks. Only the false third-variant arm is exempt. Unknown provider wire block kinds, missing slots and all three real block kinds remain measured. The complete slot creation/handler and public content union are hash-bound. Public edits that retain a declared variant are covered by the argument; setting an undeclared type or replacing shared class/intrinsic behavior is outside it.",
		counters: [
			{
				metric: "branches",
				name: "anthropic final block variants",
				arm: 1,
				start: {
					line: 260,
					column: 99,
				},
				end: {
					line: 264,
					column: null,
				},
			},
		],
	},
	{
		id: "completions-final-block-variants",
		file: "packages/ai/src/api/openai/completions.ts",
		sha256: "ab0b13a77488e33edb89d011aedc58d248fa1d5ec4b6d60e7898db15c97a94f7",
		dependencies: [
			{
				file: "packages/ai/src/types.ts",
				sha256: "a4603311d5de0ca78889d3d57acc476c69fb9fc9e34b31c4c71655005bf237a5",
			},
		],
		reason:
			"The final content loop checks each block for text, then thinking, then toolCall. The declared public AssistantMessage content union and the local blocks array contain exactly those variants, so the final conditional cannot be false after the first two are false. No callback or await occurs between the else-if checks. Only the false third-variant arm is exempt. Public replacement with any declared content variant, partial mutation, empty streams, text, thinking and both tool-input forms remain measured. The complete producer/finalizer and public union are hash-bound. Undeclared discriminants supplied by bypassing the content contract and replaced class/intrinsic behavior are outside this proof.",
		counters: [
			{
				metric: "branches",
				name: "completions final block variants",
				arm: 1,
				start: {
					line: 354,
					column: 4,
				},
				end: {
					line: 364,
					column: null,
				},
			},
		],
	},
	{
		id: "anthropic-result-loop-discriminator",
		file: "packages/ai/src/api/anthropic/request.ts",
		sha256: "de1e8a2b121809100992db2f0546cf4ce614f2a8d946a7eadd728bad16e7db0f",
		reason:
			"The first grouped-result iteration is entered by the enclosing switch only after the same ordinary message record has role toolResult. Every later iteration is entered only after the immediately preceding do-while condition verifies that the next in-range record has that role. Between either discriminator check and the repeated check at the top of the body there is no await, callback, array write or role write. The inner non-tool-result break and its branch therefore have no supported ordinary transcript input. Processing may call helpers or maps later in the body; the next iteration still rechecks the next record before entry. Both the break statement and its taken arm are exempt. Empty histories, adjacent and separated tool results, images, errors and neighboring roles remain measured. The complete loop and all its callers in this module are hash-bound. This proof assumes ordinary native transcript arrays and data properties with stable reads during synchronous checks; it does not cover proxies or accessors that change the role on consecutive reads.",
		counters: [
			{
				metric: "statements",
				name: "a grouped tool-result body breaks on a role already verified before entry",
				start: {
					line: 215,
					column: 39,
				},
				end: {
					line: 215,
					column: null,
				},
			},
			{
				metric: "branches",
				name: "a grouped tool-result body receives a different role with no intervening write or callback",
				arm: 0,
				start: {
					line: 215,
					column: 5,
				},
				end: {
					line: 215,
					column: null,
				},
			},
		],
	},
	{
		id: "completions-result-loop-discriminator",
		file: "packages/ai/src/api/openai/completions-messages.ts",
		sha256: "127325aaaca4300228ea7bc08803f7719b6a5012abc7d6f020070cb49497b4e8",
		reason:
			"The first grouped-result iteration is entered by the enclosing switch only after the same ordinary message record has role toolResult. Every later iteration is entered only after the immediately preceding do-while condition verifies that the next in-range record has that role. Between either discriminator check and the repeated check at the top of the body there is no await, callback, array write or role write. The inner non-tool-result break and its branch therefore have no supported ordinary transcript input. Processing may call helpers or maps later in the body; the next iteration still rechecks the next record before entry. Both the break statement and its taken arm are exempt. Empty histories, adjacent and separated tool results, images, errors and neighboring roles remain measured. The complete loop and all its callers in this module are hash-bound. This proof assumes ordinary native transcript arrays and data properties with stable reads during synchronous checks; it does not cover proxies or accessors that change the role on consecutive reads.",
		counters: [
			{
				metric: "statements",
				name: "a grouped tool-result body breaks on a role already verified before entry",
				start: {
					line: 270,
					column: 39,
				},
				end: {
					line: 270,
					column: null,
				},
			},
			{
				metric: "branches",
				name: "a grouped tool-result body receives a different role with no intervening write or callback",
				arm: 0,
				start: {
					line: 270,
					column: 5,
				},
				end: {
					line: 270,
					column: null,
				},
			},
		],
	},
	{
		id: "anthropic-private-cache-content",
		file: "packages/ai/src/api/anthropic/request.ts",
		sha256: "de1e8a2b121809100992db2f0546cf4ce614f2a8d946a7eadd728bad16e7db0f",
		reason:
			"conversation constructs its output messages privately and applies the cache marker before returning them. Every user message it appends has either a string or a nonempty native array: filtered user content contributes only text and image blocks, while grouped tool results start with at least one tool_result and can append only text and images. Every appended system message has a nonempty locally created array containing only text, tool_addition and tool_removal blocks. The cache block is entered only for one of those user or system messages. Thus its nonstring content must be an array, and the last block must exist with one of the five allowed types. The nonarray arm and the disallowed-or-absent-final-block arm cannot execute. Only those two branch arms are exempt. Empty transcripts, filtered user content, assistant endings, text-only messages, image/tool blocks, tool changes and disabled caching remain measured. No caller receives these private output arrays before the checks. The whole constructor and every output write are hash-bound; the proof assumes supported transcript data and standard array and string intrinsics, without replaced collection methods.",
		counters: [
			{
				metric: "branches",
				name: "private nonstring cached content is not an array",
				arm: 1,
				start: {
					line: 238,
					column: 114,
				},
				end: {
					line: 243,
					column: null,
				},
			},
			{
				metric: "branches",
				name: "private cached content has no permitted final block",
				arm: 1,
				start: {
					line: 241,
					column: 3,
				},
				end: {
					line: 242,
					column: null,
				},
			},
		],
	},
	{
		id: "binary-reader-regular-file-kind",
		file: "packages/env/src/local/files.ts",
		sha256: "735b2a9f03fe3fd2031be20948ef38a48a12b6479589dbe5ffc5c75667799ab6",
		reason:
			"FileBytes is private and is constructed only by openBytes after openRegular has required handle.stat().isFile(). Its handle is private and never returned or replaced. FileBytes.info stats that same open native file, whose file kind cannot change when its pathname is renamed, replaced or unlinked. Concurrent close makes stat reject; it does not return a different file kind. Consequently describeFile always returns a file description on a successful stat, and the absent-description guard and throw cannot execute for this reader. Only those two counters are exempt; rejecting special files during acquisition, read errors, metadata, cancellation and closure stay measured. The complete file binds both construction and inspection. A native FileHandle probe verifies that renaming, replacing and unlinking the pathname retain the opened file's identity and kind. This argument assumes native regular-file semantics and unmodified Node filesystem intrinsics, not fabricated FileHandle or Stats objects.",
		counters: [
			{
				metric: "branches",
				name: "a successfully stated regular binary reader has no file kind",
				arm: 0,
				start: {
					line: 153,
					column: 3,
				},
				end: {
					line: 153,
					column: null,
				},
			},
			{
				metric: "statements",
				name: "a regular binary reader rejects an absent file description",
				start: {
					line: 153,
					column: 27,
				},
				end: {
					line: 153,
					column: null,
				},
			},
		],
	},
	{
		id: "catalog-generation-timestamp",
		file: "packages/ai/src/providers/all.ts",
		sha256: "86f9f46438a93df56d947f009dc600d2af1351ba36bf6ca85827ab96a6e93b2b",
		dependencies: [
			{
				file: "packages/ai/src/providers/data/.manifest.json",
				sha256: "ea28d42d60d69d9a4af96940ee8a2e72972aa9f79633b815b75b96492f633ad8",
			},
		],
		reason:
			"The generation timestamp reader parses the generatedAt string in its statically imported private JSON manifest. The current hash-bound manifest contains a valid ISO timestamp; no caller receives or mutates that manifest. Native Date.parse therefore returns a finite number, and the NaN branch cannot execute with this shipped data. The verifier parses the bound manifest and checks the value rather than accepting the source argument alone. Only the invalid-date arm is exempt; model catalog lookup and the returned generation date remain measured. A manifest or reader edit invalidates the proof, including an ordinary future catalog regeneration. Replacing Date.parse is outside this argument.",
		counters: [
			{
				metric: "branches",
				name: "the shipped catalog generation timestamp is invalid",
				arm: 0,
				start: {
					line: 61,
					column: 8,
				},
				end: {
					line: 61,
					column: null,
				},
			},
		],
	},
	{
		id: "kimi-native-json-credential-errors",
		file: "packages/ai/src/auth/oauth/kimi-coding.ts",
		sha256: "77f90f0c5663dd71cd35dd8d868af57c49167be1e59c7e3d465c0655c202f88b",
		dependencies: [
			{
				file: "packages/ai/src/auth/oauth/device-http.ts",
				sha256: "d8c2695e5738c17ed61577516c0e3745d401eca239faf2706f017deda9de1c48",
			},
		],
		reason:
			"The private OAuth credential decoder receives a native Response.json result, which oauthJson restricts to a JSON object or null. Such values have no accessors, functions, cycles, BigInts or executable toJSON hooks. Missing or invalid fields cause the decoder's explicit Error, while its remaining operations are native finite-number checks, arithmetic, object construction, Date.now and JSON.stringify on that parsed value. All possible decoder throws are Error instances with standard intrinsics, so its non-Error diagnostic arm is unreachable. Refresh serializes the same object-or-null result; native JSON.stringify always returns a nonempty string, including null and empty objects, so the empty-serialized-text suffix arm is also unreachable. Actual malformed token responses, denied refreshes and retries stay measured. These two arms are exempt only for the native HTTP response contract; replacing the global fetch with a nonconforming response object or replacing JSON/Date intrinsics is outside the proof.",
		counters: [
			{
				metric: "branches",
				name: "a native Kimi JSON credential decode throws a non-Error",
				arm: 1,
				start: {
					line: 68,
					column: 41,
				},
				end: {
					line: 68,
					column: 96,
				},
			},
			{
				metric: "branches",
				name: "a parsed Kimi response serializes to empty text",
				arm: 1,
				start: {
					line: 120,
					column: 82,
				},
				end: {
					line: 120,
					column: 105,
				},
			},
		],
	},
	{
		id: "json-parser-native-error",
		file: "packages/ai/src/utils/json-parse.ts",
		sha256: "bf8d1daedf82d9721dab35e4ef262ef64145fc757cae031eb7056a3257fcefab",
		reason:
			"For the supported string input and standard JavaScript intrinsics, the guarded call chain consists of JSON.parse, string operations in repairJson, and an explicit new Error for a non-object result. There is no reviver or user callback. JSON.parse failures are Error instances in the current realm, and the explicit domain error is also an Error. Consequently the non-Error diagnostic arm cannot execute. Invalid JSON, repaired JSON, rejected scalars and their diagnostics remain measured. Replacing built-in parsing functions or supplying non-string objects is outside this argument.",
		counters: [
			{
				metric: "branches",
				name: "native tool argument parsing throws a non-Error value",
				arm: 1,
				start: {
					line: 69,
					column: 22,
				},
				end: {
					line: 69,
					column: 76,
				},
			},
		],
	},
	{
		id: "proxy-url-native-error",
		file: "packages/ai/src/utils/node-http-proxy.ts",
		sha256: "c50a7142795099b4c4a8f3f97883bf678a6e1567139c40f2de99418041a55c73",
		reason:
			"The try block contains only the native URL constructor applied to the selected proxy string. For supported string settings and standard JavaScript intrinsics, a rejected URL throws an Error instance in the current realm. No callback or custom coercion is involved. Only the non-Error diagnostic arm is exempt; invalid proxy strings, target parsing, exclusions and protocol refusals remain measured. A replacement global URL constructor or an object supplied in place of a string is outside this argument.",
		counters: [
			{
				metric: "branches",
				name: "native proxy URL parsing throws a non-Error value",
				arm: 1,
				start: {
					line: 63,
					column: 50,
				},
				end: {
					line: 63,
					column: 104,
				},
			},
		],
	},
	{
		id: "refresh-loop-error",
		file: "packages/ai/src/auth/oauth/kimi-coding.ts",
		sha256: "77f90f0c5663dd71cd35dd8d868af57c49167be1e59c7e3d465c0655c202f88b",
		reason:
			"The private refresh loop has exactly four attempts. Every continuation stores an Error in last. The last attempt can leave the loop only through its catch, which also stores an Error; the retry-status continuation explicitly requires an earlier attempt. Every other last-attempt path returns or throws. With standard Error construction, last cannot be nullish at the final throw. Only that fallback arm is exempt; request, retry, cancellation and terminal errors remain measured.",
		counters: [
			{
				metric: "branches",
				name: "exhausted refresh has no recorded error",
				arm: 1,
				start: {
					line: 122,
					column: 7,
				},
				end: {
					line: 122,
					column: null,
				},
			},
		],
	},
	{
		id: "streaming-json-private-root",
		file: "packages/ai/src/utils/streaming-json.ts",
		sha256: "b70ee0f8960a2ed942c4ea16f23f9bc92fd835585f81e71593442d022861dc29",
		reason:
			"The private level stack starts with a root location. Nested levels are created while a parent exists and therefore have a field, item or absent location. A completed root stops append before another root can begin. Thus the outer level projects to root, a parentless location request can only start an absent root, and the private put helper receives only field or item locations. Its root return is retained for the broad Location type but has no caller. The argument covers malformed text as well as valid JSON; no internal stack or helper is exposed.",
		counters: [
			{
				metric: "branches",
				name: "outer JSON snapshot cannot lose its root",
				arm: 1,
				start: {
					line: 111,
					column: 20,
				},
				end: {
					line: 111,
					column: null,
				},
			},
			{
				metric: "branches",
				name: "completed JSON roots do not request another location",
				arm: 1,
				start: {
					line: 117,
					column: 35,
				},
				end: {
					line: 117,
					column: null,
				},
			},
			{
				metric: "branches",
				name: "private container write does not receive root",
				arm: 0,
				start: {
					line: 266,
					column: 1,
				},
				end: {
					line: 266,
					column: null,
				},
			},
			{
				metric: "statements",
				name: "private container root return",
				start: {
					line: 266,
					column: 31,
				},
				end: {
					line: 266,
					column: null,
				},
			},
		],
	},
	{
		id: "json-control-character",
		file: "packages/ai/src/utils/json-parse.ts",
		sha256: "bf8d1daedf82d9721dab35e4ef262ef64145fc757cae031eb7056a3257fcefab",
		reason:
			"For supported string inputs, the only caller of the private escapeControl helper passes an indexed string code unit from the bounded repairJson loop, after codePointAt(0) has identified a control character between 0 and 31. That nonempty one-unit string cannot produce an undefined code point with standard JavaScript intrinsics. The helper is not exported and has no other caller. Its nullish 0000 fallback therefore cannot execute.",
		counters: [
			{
				metric: "branches",
				name: "control character has no code point",
				arm: 1,
				start: {
					line: 17,
					column: 16,
				},
				end: {
					line: 17,
					column: 76,
				},
			},
		],
	},
	{
		id: "response-id-splits",
		file: "packages/ai/src/api/openai/responses-shared.ts",
		sha256: "12353b37efeff20e1d54d616e375b44d694f47a22ea178b30b7010b1b33d717a",
		dependencies: [
			{
				file: "packages/ai/src/types.ts",
				sha256: "a4603311d5de0ca78889d3d57acc476c69fb9fc9e34b31c4c71655005bf237a5",
			},
		],
		reason:
			"For supported string IDs and standard JavaScript intrinsics, split with the nonempty separator | always returns at least one string, even for an empty ID. The two first-element destructuring defaults and first-element nullish fallback therefore cannot execute. The second-element default is reached only after includes(|) succeeds, which guarantees a second string. The helper source and the string-ID contracts are hash-bound together. Blank strings remain measured; falsy-string fallbacks elsewhere remain measured.",
		counters: [
			{
				metric: "branches",
				name: "normalized call ID has no first split part",
				arm: 0,
				start: {
					line: 184,
					column: 9,
				},
				end: {
					line: 184,
					column: 20,
				},
			},
			{
				metric: "branches",
				name: "delimited ID has no second split part",
				arm: 0,
				start: {
					line: 184,
					column: 20,
				},
				end: {
					line: 184,
					column: 29,
				},
			},
			{
				metric: "branches",
				name: "tool call ID has no first split part",
				arm: 0,
				start: {
					line: 310,
					column: 13,
				},
				end: {
					line: 310,
					column: 27,
				},
			},
			{
				metric: "branches",
				name: "tool result ID has no first split part",
				arm: 1,
				start: {
					line: 350,
					column: 14,
				},
				end: {
					line: 350,
					column: null,
				},
			},
		],
	},
];

export function verifyCoverageProof(proof, sources, hashOf) {
	for (const expected of [proof, ...(proof.dependencies ?? [])]) {
		const digest = hashOf ? hashOf(expected.file) : createHash("sha256").update(sources[expected.file]).digest("hex");
		assert.equal(digest, expected.sha256, `${proof.id}: source changed; review the proof again`);
	}

	if (proof.id === "shell-native-nonempty-output") {
		const stream = new Readable({ read() {} });
		try {
			for (const empty of [Buffer.alloc(0), new Uint8Array(0), ""]) {
				stream.push(empty);
				assert.equal(stream.read(), null);
			}
			stream.push(Buffer.from("visible"));
			assert.deepEqual(stream.read(), Buffer.from("visible"));
		} finally {
			stream.destroy();
		}
		return;
	}
	if (proof.id === "json-parser-native-error") {
		for (const input of ["{", "[", "not-json", '"\\uZZZZ"', '"unterminated'])
			assert.throws(
				() => JSON.parse(input),
				(error) => error instanceof Error,
			);
		return;
	}
	if (proof.id === "catalog-generation-timestamp") {
		const manifest = JSON.parse(sources[proof.dependencies[0].file]);
		assert.equal(typeof manifest.generatedAt, "string");
		assert.equal(Number.isFinite(Date.parse(manifest.generatedAt)), true);
		return;
	}
	if (proof.id === "proxy-url-native-error") {
		for (const input of ["http://[invalid", "http:// ", "https://:%", "http://host.invalid:wrong"])
			assert.throws(
				() => new URL(input),
				(error) => error instanceof Error,
			);
		return;
	}
	if (proof.id === "response-id-splits") {
		for (const id of ["", "call", "|", "call|", "|item", "a||b", "🙂|界", "a\0|\n"]) {
			const parts = id.split("|");
			assert(parts.length >= 1);
			assert.equal(typeof parts[0], "string");
			if (id.includes("|")) {
				assert(parts.length >= 2);
				assert.equal(typeof parts[1], "string");
			}
		}
		return;
	}
	if (proof.id === "json-control-character") {
		for (let unit = 0; unit < 32; unit++) {
			const char = String.fromCharCode(unit);
			assert.equal(char.length, 1);
			assert.equal(char.codePointAt(0), unit);
		}
		return;
	}

	if (
		[
			"shell-private-serialized-write-admission",
			"shell-native-locator-pid",
			"native-flush-handle-kind",
			"line-scanner-private-selected-range",
			"completions-single-grammar-close",
			"anthropic-strict-error-inheritance",
			"completions-private-cache-content",
			"oauth-native-request-target",
			"repaired-streaming-json-null-result",
			"anthropic-final-block-variants",
			"completions-final-block-variants",
			"anthropic-result-loop-discriminator",
			"completions-result-loop-discriminator",
			"anthropic-private-cache-content",
			"binary-reader-regular-file-kind",
			"kimi-native-json-credential-errors",
			"refresh-loop-error",
			"streaming-json-private-root",
		].includes(proof.id)
	)
		return;
	assert.fail(`Unknown coverage proof: ${proof.id}`);
}
