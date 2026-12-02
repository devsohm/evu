import { DurableObject } from "cloudflare:workers";
import { Buffer } from "node:buffer";
import { asStreamId, createEngine } from "@evu/engine";
import { createDocStore, defineDoc } from "@evu/engine/docs";
import { DurableObjectSqliteDatabase, openDurableObjectSqliteJournalBackend } from "@evu/engine/sqlite/cloudflare";
import { createEvu, defineTool, ToolResultEntry } from "@evu/agent";
import { createModels, fauxProvider, fauxAssistantMessage, fauxToolCall, fauxText, Type } from "@evu/ai";
import { createInlineCodemodeSandbox, CodemodeSandboxDurableObject } from "@evu/codemode/cloudflare";
import { RemoteCodemodeSandbox } from "@evu/codemode/portable";
import { createCloudflarePhotonImages } from "@evu/images/cloudflare";
import { PhotonImage } from "@silvia-odwyer/photon/photon_rs.js";
const coverage = () => ({
	context: (globalThis.__EVU_COVERAGE_CONTEXT__ ??= crypto.randomUUID()),
	data: globalThis.__VITEST_COVERAGE__ ?? {},
});
export class Sandbox extends CodemodeSandboxDurableObject {
	fetch() {
		return Response.json(coverage());
	}
}
const Counter = defineDoc({
	kind: "runtime.counter",
	version: 1,
	initial: () => ({ count: 0 }),
});
export class State extends DurableObject {
	async fetch(request) {
		if (new URL(request.url).pathname === "/coverage") return Response.json(coverage());
		const processor = createCloudflarePhotonImages();
		const original = new PhotonImage(new Uint8Array(32 * 16 * 4).fill(255), 32, 16);
		let images;
		try {
			const bytes = original.get_bytes();
			const unchanged = await processor.prepare(bytes, "image/png", { maxWidth: 32, maxHeight: 16, maxBytes: 10000 });
			const resized = await processor.prepare(bytes, "image/png", { maxWidth: 8, maxHeight: 8, maxBytes: 10000 });
			const decoded = PhotonImage.new_from_byteslice(Buffer.from(resized.data, "base64"));
			try {
				images = {
					unchanged: unchanged.data === Buffer.from(bytes).toString("base64"),
					width: decoded.get_width(),
					height: decoded.get_height(),
					mimeType: resized.mimeType,
				};
			} finally {
				decoded.free();
			}
		} finally {
			original.free();
		}
		const db = new DurableObjectSqliteDatabase(this.ctx.storage);
		await db.exec("CREATE TABLE IF NOT EXISTS checks (id INTEGER PRIMARY KEY, value TEXT)");
		await db.run("DELETE FROM checks");
		let expired;
		let inserted;
		await db.transaction(async (tx) => {
			expired = tx;
			inserted = await tx.runCounted("INSERT INTO checks VALUES (?,?)", 1, "committed");
		});
		let rejected = false;
		try {
			await expired.get("SELECT * FROM checks");
		} catch {
			rejected = true;
		}
		try {
			await db.transaction(async (tx) => {
				await tx.run("INSERT INTO checks VALUES (?,?)", 2, "rolled back");
				throw new Error("rollback");
			});
		} catch {}
		const rows = await db.all("SELECT * FROM checks ORDER BY id");
		const changed = await db.runCounted("UPDATE checks SET value = ? WHERE id = ?", "committed", 1);
		const bytes = Buffer.alloc(8);
		bytes.set([9, 8, 1, 2, 3, 7, 6, 5]);
		const binary = await db.get(
			"SELECT hex(?) AS typed, hex(?) AS buffer",
			new Uint8Array(bytes).subarray(2, 5),
			bytes.subarray(2, 5),
		);
		const binaryRead = await db.get("SELECT ? AS bytes", new Uint8Array([1, 2, 3]));
		const integers = await db.get(
			"SELECT ? AS lower, ? AS upper",
			BigInt(Number.MIN_SAFE_INTEGER),
			BigInt(Number.MAX_SAFE_INTEGER),
		);
		let precisionErrors = 0;
		for (const value of [BigInt(Number.MIN_SAFE_INTEGER) - 1n, BigInt(Number.MAX_SAFE_INTEGER) + 1n]) {
			try {
				await db.get("SELECT ? AS value", value);
			} catch (error) {
				if (!(error instanceof RangeError)) throw error;
				precisionErrors++;
			}
		}
		const docStream = asStreamId("runtime-docs");
		const defaultEngine = await createEngine(await openDurableObjectSqliteJournalBackend(this.ctx.storage));
		if (!(await defaultEngine.events.getStream(docStream))) await defaultEngine.events.createStream(docStream);
		const defaultCount = (
			await createDocStore(defaultEngine.events).mutate(docStream, Counter, (draft) => {
				draft.count += 1;
			})
		).value.count;
		await defaultEngine.close();
		const reopenedDefault = await createEngine(await openDurableObjectSqliteJournalBackend(this.ctx.storage));
		const defaultRestored = (await createDocStore(reopenedDefault.events).get(docStream, Counter)).count;
		await reopenedDefault.close();

		let runtimeEngine = await createEngine(
			await openDurableObjectSqliteJournalBackend(this.ctx.storage, { prefix: "runtime" }),
		);
		if (!(await runtimeEngine.events.getStream(docStream))) await runtimeEngine.events.createStream(docStream);
		const count = (
			await createDocStore(runtimeEngine.events).mutate(docStream, Counter, (draft) => {
				draft.count += 1;
			})
		).value.count;
		await runtimeEngine.close();
		runtimeEngine = await createEngine(
			await openDurableObjectSqliteJournalBackend(this.ctx.storage, { prefix: "runtime" }),
		);
		const restored = (await createDocStore(runtimeEngine.events).get(docStream, Counter)).count;
		await runtimeEngine.close();

		const vm = createInlineCodemodeSandbox({ tools: [{ name: "twice", execute: (args) => args * 2 }] });
		let script;
		try {
			script = await vm.execute('const x=await tools.twice(21);text(x);store("done",true);return x;');
		} finally {
			await vm.close();
		}
		const defaultVm = createInlineCodemodeSandbox();
		let defaultScript;
		try {
			defaultScript = await defaultVm.execute("return 41;");
		} finally {
			await defaultVm.close();
		}
		const remote = new RemoteCodemodeSandbox({
			remote: () => this.env.SANDBOX.getByName("test"),
			tools: [{ name: "twice", execute: (args) => args * 2 }],
		});
		let remoteScript;
		try {
			remoteScript = await remote.execute("return await tools.twice(21);");
		} finally {
			await remote.close();
		}
		const models = createModels(),
			faux = fauxProvider(),
			reports = [];
		models.setProvider(faux.provider);
		const mathExtension = {
			name: "math",
			tools: [
				defineTool({
					name: "answer",
					description: "Return an answer",
					parameters: Type.Object({ value: Type.Number() }),
					execute: async (args) => ({ output: [{ type: "text", text: String(args.value) }] }),
				}),
			],
		};
		const open = async () => {
			const backend = await openDurableObjectSqliteJournalBackend(this.ctx.storage, { prefix: "agent" });
			const engine = await createEngine(backend);
			const evu = await createEvu({ engine, models, extensions: [mathExtension] });
			return {
				evu,
				close: async () => {
					await evu.close();
					await engine.close();
				},
			};
		};
		let handle = await open();
		let agent;
		try {
			const convId = asStreamId("root");
			if (!(await handle.evu.events.getStream(convId))) {
				await handle.evu.createConversation({
					id: convId,
					config: { model: { provider: "faux", modelId: "faux-1" } },
				});
			}
			faux.setResponses([
				fauxAssistantMessage([fauxToolCall("answer", { value: 42 }, { id: "a-" + count })], { stopReason: "toolUse" }),
				fauxAssistantMessage([fauxText("done")]),
			]);
			const status = (await (await handle.evu.submit(convId, "answer")).wait()).state;
			await handle.close();
			handle = await open();
			const entries = await handle.evu.events.read(convId);
			agent = {
				status,
				toolResults: entries.filter(ToolResultEntry.is).map((entry) => entry.payload.model[0].content),
				reports,
			};
		} finally {
			await handle.close();
		}
		await db.close();
		const afterClose = await db.all("SELECT * FROM checks ORDER BY id");
		return Response.json({
			images,
			rows,
			binary,
			binaryRead: Array.from(binaryRead.bytes),
			integers,
			precisionErrors,
			defaultStorage: { count: defaultCount, restored: defaultRestored },
			defaultScript,
			afterClose,
			rejected,
			count,
			restored,
			script,
			remoteScript,
			agent,
			changedRows: [inserted, changed],
		});
	}
}
export default { fetch: (request, env) => env.STATE.get(env.STATE.idFromName("check")).fetch(request) };
