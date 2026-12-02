import { execFileSync } from "node:child_process";
import { expect, test } from "vitest";

test("an abandoned wait still observes a rejection after cancellation", () => {
	const result = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
import {awaitWithContext, BACKGROUND_CONTEXT, withAbortSignal} from ${JSON.stringify(new URL("../src/context/index.ts", import.meta.url).href)};
const controller = new AbortController();
controller.abort(new Error("The caller already left"));
const unhandled = [];
process.on("unhandledRejection", error => unhandled.push(error.message));
const work = new Promise((_, reject) => setTimeout(() => reject(new Error("Late failure")), 0));
try { await awaitWithContext(work, withAbortSignal(controller.signal, BACKGROUND_CONTEXT)); } catch {}
await new Promise(resolve => setTimeout(resolve, 30));
console.log(JSON.stringify(unhandled));
`,
		],
		{ encoding: "utf8", timeout: 10000 },
	);
	expect(JSON.parse(result)).toEqual([]);
});
