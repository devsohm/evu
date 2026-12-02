import type { CodemodeError, CodemodeSandboxBaseOptions } from "../types.ts";
import type { CodemodeWasmModule } from "../sandbox/load-wasm.ts";
import { CodemodeSandboxBase, ignoreShutdownError, type VmChannel, type VmLauncher } from "../execution.ts";
import { errorMessage } from "../errors.ts";
import { DEFAULT_INTERRUPT_BUDGET, inlineLauncher } from "./inline.ts";
import {
	isWorkerToHostMessage,
	type HostToWorkerMessage,
	type VmStartData,
	type WorkerToHostMessage,
} from "../protocol.ts";
export interface CodemodeRemoteRequest {
	data: VmStartData;
	interruptBudget?: number;
}
export type CodemodeRemoteMessage = WorkerToHostMessage | { type: "failure"; error: CodemodeError };
export type CodemodeRemoteReply = HostToWorkerMessage | { type: "stop" } | null;
export type CodemodeRemoteExchange = (messages: CodemodeRemoteMessage[]) => Promise<CodemodeRemoteReply>;
export interface CodemodeRemote {
	execute(request: CodemodeRemoteRequest, exchange: CodemodeRemoteExchange): Promise<void>;
}
export interface RemoteCodemodeSandboxOptions extends CodemodeSandboxBaseOptions {
	remote: () => CodemodeRemote;
	interruptBudget?: number;
}
export interface CodemodeServeOptions {
	wasm: CodemodeWasmModule | Promise<CodemodeWasmModule>;
	maxInterruptBudget?: number;
	maxMemoryLimitBytes?: number;
}
export function serveCodemodeRemote(
	request: CodemodeRemoteRequest,
	exchange: CodemodeRemoteExchange,
	options: CodemodeServeOptions,
): Promise<void> {
	const limit = options.maxInterruptBudget ?? DEFAULT_INTERRUPT_BUDGET;
	const reqBudget = request.interruptBudget;
	const validBudget = typeof reqBudget === "number" && Number.isFinite(reqBudget) && reqBudget > 0;
	const budget = validBudget ? Math.min(limit, reqBudget) : limit;
	const requested = request.data.memoryLimitBytes,
		cap = options.maxMemoryLimitBytes;
	const validMemory = typeof requested === "number" && Number.isFinite(requested) && requested > 0;
	const data = {
		...request.data,
		memoryLimitBytes: !validMemory ? cap : cap === undefined ? requested : Math.min(cap, requested),
	};
	return new Promise((resolve) => {
		let channel: VmChannel | undefined,
			ended = false,
			remoteStopped = false,
			buffer: CodemodeRemoteMessage[] = [],
			size = 0,
			sendChain: Promise<void> = Promise.resolve();
		const take = (): CodemodeRemoteMessage[] => {
			const batch = buffer;
			buffer = [];
			size = 0;
			return batch;
		};
		const send = async (batch: CodemodeRemoteMessage[]): Promise<CodemodeRemoteReply> => exchange(batch);
		const finish = (message?: CodemodeRemoteMessage): void => {
			if (ended) return;
			ended = true;
			const batch = take();
			void sendChain
				.then(() => (message && !remoteStopped ? send([...batch, message]).catch(() => null) : undefined))
				.then(() => channel?.stop())
				.catch(ignoreShutdownError)
				.then(() => resolve());
		};
		const accept = (reply: CodemodeRemoteReply): void => {
			if (reply === null) return;
			if (reply.type === "stop") {
				remoteStopped = true;
				finish();
				return;
			}
			if (!ended) channel!.post(reply);
		};
		const sendOutput = (batch: CodemodeRemoteMessage[]): void => {
			sendChain = sendChain.then(() => {
				if (remoteStopped) return;
				return send(batch).then(accept, () => finish());
			});
		};
		const sendCall = (batch: CodemodeRemoteMessage[]): void => {
			sendChain = sendChain.then(() => {
				if (remoteStopped) return;
				// A caller may leave the reply pending until it receives the terminal batch.
				void send(batch).then(accept, () => finish());
			});
		};
		const message = (raw: unknown): void => {
			if (ended) return;
			const value = raw as WorkerToHostMessage;
			switch (value.type) {
				case "output":
					buffer.push(value);
					size += value.item.type === "text" ? value.item.text.length : value.item.data.length;
					if (buffer.length >= 1000 || size >= 1048576) sendOutput(take());
					break;
				case "started":
					buffer.push(value);
					break;
				case "call":
					sendCall([...take(), value]);
					break;
				case "idle":
					sendOutput([...take(), value]);
					break;
				default:
					finish(value);
					break;
			}
		};
		Promise.resolve(
			inlineLauncher(options.wasm, budget)(data, { message, failure: (error) => finish({ type: "failure", error }) }),
		).then(
			(started) => {
				channel = started;
				if (ended) {
					void started.stop().catch(ignoreShutdownError);
				}
			},
			(error) => finish({ type: "failure", error: { kind: "sandbox", message: errorMessage(error) } }),
		);
	});
}
function remoteLauncher(options: Pick<RemoteCodemodeSandboxOptions, "remote" | "interruptBudget">): VmLauncher {
	const { remote, interruptBudget } = options;
	return (data, events) => {
		let stopped = false,
			terminal = false;
		const answers = new Map<number, (reply: CodemodeRemoteReply) => void>();
		const exchange: CodemodeRemoteExchange = (messages) =>
			new Promise((resolve) => {
				if (stopped || events.isFinished?.() || !Array.isArray(messages)) {
					resolve({ type: "stop" });
					return;
				}
				const calls = messages.filter((v) => isWorkerToHostMessage(v) && v.type === "call");
				if (new Set(calls.map((c) => c.id)).size > 1) {
					terminal = true;
					resolve({ type: "stop" });
					events.failure({ kind: "sandbox", message: "Remote sandbox sent multiple calls in one batch" });
					return;
				}
				const call = calls[0];
				if (call?.type === "call") answers.set(call.id, resolve);
				else resolve(null);
				for (const value of messages) {
					if (typeof value === "object" && value !== null && value.type === "failure") {
						terminal = true;
						const err =
							typeof value.error === "object" && value.error !== null && typeof value.error.message === "string"
								? value.error
								: ({ kind: "sandbox", message: "Remote failure" } as const);
						events.failure(err);
						continue;
					}
					events.message(value);
					if (isWorkerToHostMessage(value) && (value.type === "done" || value.type === "crash")) terminal = true;
				}
			});
		let target: CodemodeRemote;
		try {
			target = remote();
		} catch (error) {
			throw new Error(`Failed to reach the remote sandbox: ${errorMessage(error)}`);
		}
		const request: CodemodeRemoteRequest = {
			data,
			...(interruptBudget === undefined ? {} : { interruptBudget }),
		};
		void Promise.resolve()
			.then(() => {
				if (events.isFinished?.()) {
					stopped = true;
					return;
				}
				return target.execute(request, exchange);
			})
			.then(
				() => {
					if (!stopped && !terminal)
						events.failure({ kind: "sandbox", message: "Remote sandbox returned before the script settled" });
				},
				(error) => {
					if (!stopped) events.failure({ kind: "sandbox", message: `Remote sandbox failed: ${errorMessage(error)}` });
				},
			);
		return {
			post(message) {
				const answer = answers.get(message.id);
				answers.delete(message.id);
				answer?.(message);
			},
			async stop() {
				stopped = true;
				for (const answer of answers.values()) answer({ type: "stop" });
				answers.clear();
			},
		};
	};
}
export class RemoteCodemodeSandbox extends CodemodeSandboxBase {
	constructor(options: RemoteCodemodeSandboxOptions) {
		super(options, remoteLauncher(options));
	}
}
