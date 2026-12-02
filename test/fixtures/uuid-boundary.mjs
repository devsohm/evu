import assert from "node:assert/strict";
import { Session } from "node:inspector";
import { pathToFileURL } from "node:url";

const { uuidv7 } = await import(pathToFileURL(process.argv[2]));
const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, "crypto");
Object.defineProperty(globalThis, "crypto", {
	configurable: true,
	value: {
		getRandomValues(bytes) {
			return bytes.fill(0);
		},
	},
});
const sequence = (id) => {
	const bits = BigInt(`0x${id.replaceAll("-", "")}`);
	return (((bits >> 64n) & 0xfffn) << 29n) | ((bits >> 33n) & ((1n << 29n) - 1n));
};
assert.equal(sequence(uuidv7()), 0n);

// Reaching this valid sequence naturally needs trillions of calls. Seed it only
// in this disposable process; the production generator and its guard still run.
const session = new Session();
session.connect();
const post = (method, params = {}) =>
	new Promise((resolve, reject) => {
		session.post(method, params, (error, result) => (error ? reject(error) : resolve(result)));
	});
await post("Debugger.enable");
globalThis.__uuidBoundary = uuidv7;
const target = await post("Runtime.evaluate", { expression: "globalThis.__uuidBoundary" });
const breakpoint = await post("Debugger.setBreakpointOnFunctionCall", { objectId: target.result.objectId });
let paused = false;
let failure;
session.on("Debugger.paused", ({ params }) => {
	paused = true;
	const frame = params.callFrames[0];
	const candidates = [];
	for (const scope of frame.scopeChain.filter((scope) => ["closure", "module"].includes(scope.type))) {
		session.post("Runtime.getProperties", { objectId: scope.object.objectId, ownProperties: true }, (error, result) => {
			if (error) failure = error;
			else
				candidates.push(
					...result.result.filter(
						(property) => property.value?.type === "bigint" && property.value.unserializableValue === "0n",
					),
				);
		});
	}
	try {
		assert.equal(candidates.length, 1);
		assert.match(candidates[0].name, /^[$A-Z_a-z][$\w]*$/);
		session.post(
			"Debugger.evaluateOnCallFrame",
			{ callFrameId: frame.callFrameId, expression: `${candidates[0].name} = 2199023255549n` },
			(error, result) => {
				if (error || result?.exceptionDetails) failure = error ?? result.exceptionDetails;
			},
		);
	} catch (error) {
		failure = error;
	}
	session.post("Debugger.removeBreakpoint", { breakpointId: breakpoint.breakpointId });
	session.post("Debugger.resume");
});
try {
	const penultimate = uuidv7();
	assert(paused);
	assert.ifError(failure);
	assert.equal(sequence(penultimate), (1n << 41n) - 2n);
	const last = uuidv7();
	assert.equal(sequence(last), (1n << 41n) - 1n);
	assert.notEqual(last, penultimate);
	assert.throws(() => uuidv7(), { name: "RangeError", message: "UUIDv7 generator sequence exhausted" });
	console.log("uuid-boundary: passed");
} finally {
	delete globalThis.__uuidBoundary;
	Object.defineProperty(globalThis, "crypto", originalCrypto);
	session.disconnect();
}
