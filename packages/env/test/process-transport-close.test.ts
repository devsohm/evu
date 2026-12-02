import { type EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { createProcessTransport, createStreamTransport } from "../src/remote/transports.ts";

test.skipIf(process.platform === "win32").each(["explicit", "already signaled", "output ended"])(
	"process transport close reaps its child after %s shutdown",
	async (shutdown) => {
		const transport = createProcessTransport(process.execPath, [
			"-e",
			`process.on("SIGTERM", () => {}); process.stdout.write("ready\\n"); ${shutdown === "output ended" ? "process.stdout.end();" : ""} setInterval(() => {}, 1000);`,
		]);
		const child = transport.process;
		let childClosed = false;
		const closed = once(child, "close").then(() => {
			childClosed = true;
		});
		const transportClosed = new Promise<void>((resolve) => transport.onClose(() => resolve()));
		try {
			await once(child.stdout!, "data");
			if (shutdown === "already signaled") expect(child.kill("SIGTERM")).toBe(true);
			if (shutdown === "output ended") await transportClosed;
			await Promise.all([transport.close(), transport.close()]);
			expect(childClosed).toBe(true);
			expect(child.signalCode).toBe("SIGKILL");
			expect(() => process.kill(child.pid!, 0)).toThrow();
			await closed;
		} finally {
			if (!childClosed) {
				child.kill("SIGKILL");
				await closed;
			}
			await transport.close();
		}
	},
);

test("process transport close preserves a child's completed exit and is idempotent", async () => {
	const transport = createProcessTransport(process.execPath, ["-e", "process.exitCode = 7"]);
	await once(transport.process, "close");
	await transport.close();
	await transport.close();
	expect(transport.process.exitCode).toBe(7);
	expect(transport.process.signalCode).toBeNull();
});

test.skipIf(process.platform === "win32")("process transport waits for close after its child has exited", async () => {
	const transport = createProcessTransport(process.execPath, [
		"-e",
		'process.on("SIGTERM", () => process.exit(0)); process.stdout.write("ready\\n"); setInterval(() => {}, 1000);',
	]);
	const child = transport.process;
	const emitter: EventEmitter = child;
	const closeReached = Promise.withResolvers<void>();
	const emit = emitter.emit.bind(emitter);
	let releaseClose: (() => void) | undefined;
	const delayedClose = vi.spyOn(emitter, "emit").mockImplementation((event, ...args) => {
		if (event === "close") {
			releaseClose = () => {
				emit(event, ...args);
			};
			closeReached.resolve();
			return true;
		}
		return emit(event, ...args);
	});
	const kill = vi.spyOn(child, "kill");
	try {
		await once(child.stdout!, "data");
		let settled = false;
		const stopping = transport.close().then(() => {
			settled = true;
		});
		await closeReached.promise;
		await new Promise<void>((resolve) => setTimeout(resolve, 150));
		expect(child.exitCode).toBe(0);
		expect(settled).toBe(false);
		expect(kill).toHaveBeenCalledExactlyOnceWith("SIGTERM");
		releaseClose?.();
		releaseClose = undefined;
		await stopping;
		expect(settled).toBe(true);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		await closeReached.promise;
		releaseClose?.();
		delayedClose.mockRestore();
		kill.mockRestore();
		await transport.close();
	}
});

test("stream transport close leaves caller-owned streams open", async () => {
	const input = new PassThrough();
	const output = new PassThrough();
	const transport = createStreamTransport(input, output);
	try {
		await transport.close();
		expect(input.destroyed).toBe(false);
		expect(output.destroyed).toBe(false);
	} finally {
		input.destroy();
		output.destroy();
	}
});
