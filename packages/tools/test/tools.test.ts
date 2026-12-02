import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCodingAgent, type StreamEvent } from "@evu/agent";
import { createModels, fauxAssistantMessage, fauxProvider, fauxToolCall } from "@evu/ai";
import { BACKGROUND_CONTEXT } from "@evu/core/context";
import { NodeExecutionEnv } from "@evu/env/node";
import { createNodePhotonImages } from "@evu/images/node";
import { PhotonImage } from "@silvia-odwyer/photon/photon_rs.js";
import { afterEach, describe, expect, it } from "vitest";
import {
	coreToolsExtension,
	createBashTool,
	createEditTool,
	createPowerShellTool,
	createReadTool,
	createWriteTool,
	withFileMutationQueue,
} from "../src/index.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop()!;
		await rm(dir, { recursive: true, force: true });
	}
});

describe("@evu/tools", () => {
	it("runs write, read, edit (with BOM/CRLF & diff), and bash end-to-end inside createCodingAgent", async () => {
		const dir = await makeTempDir("evu-tools-e2e-");
		const models = createModels();
		const faux = fauxProvider({
			provider: "faux",
			models: [{ id: "faux-1", contextWindow: 16_000, maxTokens: 2000, input: ["text", "image"] }],
		});
		models.setProvider(faux.provider);

		faux.setResponses([
			fauxAssistantMessage(
				[
					fauxToolCall(
						"write",
						{ path: "hello.txt", content: "\ufeffline one\r\nline two\r\nline three\r\n" },
						{ id: "t1" },
					),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[fauxToolCall("edit", { path: "hello.txt", oldText: "line two", newText: "line TWO updated" }, { id: "t2" })],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage(
				[
					fauxToolCall("read", { path: "hello.txt", offset: 1, limit: 2 }, { id: "t3" }),
					fauxToolCall("bash", { command: "echo hello-from-bash && cat hello.txt" }, { id: "t4" }),
				],
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("All file and bash operations succeeded."),
		]);

		const streamed: StreamEvent[] = [];
		const agent = await createCodingAgent({
			cwd: dir,
			storage: path.join(dir, ".evu-sessions"),
			models,
			model: { provider: "faux", modelId: "faux-1" },
			extensions: [coreToolsExtension({ includeToolSearch: true })],
			stream: {
				emit(_streamId, ev) {
					streamed.push(ev);
				},
			},
		});

		try {
			const conv = await agent.createConversation();
			const res = await agent.prompt(conv, "Create, edit, read, and inspect hello.txt");
			expect(res.text).toBe("All file and bash operations succeeded.");

			const raw = await readFile(path.join(dir, "hello.txt"), "utf8");
			expect(raw).toBe("\ufeffline one\r\nline TWO updated\r\nline three\r\n");

			const toolResults = res.view.messages.filter((m) => m.role === "toolResult");
			expect(toolResults).toHaveLength(4);
			expect(toolResults.every((m) => !m.isError)).toBe(true);
			expect(streamed.some((ev) => ev.type === "tool_output" && ev.text.includes("hello-from-bash"))).toBe(true);
		} finally {
			await agent.close();
		}
	});

	it("reads images cleanly through @evu/images/fit and optional Photon resizing", async () => {
		const dir = await makeTempDir("evu-tools-img-");
		const processor = await createNodePhotonImages({ worker: false });
		const pixels = new Uint8Array(4 * 4 * 4).fill(128);
		const img = new PhotonImage(pixels, 4, 4);
		await writeFile(path.join(dir, "sample.png"), img.get_bytes());
		img.free();

		const models = createModels();
		const faux = fauxProvider({
			provider: "faux",
			models: [
				{
					id: "faux-1",
					contextWindow: 16_000,
					maxTokens: 2000,
					input: ["text", "image"],
					inputLimits: { images: { resize: { maxWidth: 2, maxHeight: 2, maxBytes: 100_000 } } },
				},
			],
		});
		models.setProvider(faux.provider);
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("read", { path: "sample.png" }, { id: "r1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("Image read ok."),
		]);

		const agent = await createCodingAgent({
			cwd: dir,
			storage: ":memory:",
			models,
			model: { provider: "faux", modelId: "faux-1" },
			extensions: [coreToolsExtension({ images: processor })],
		});
		try {
			const conv = await agent.createConversation();
			const res = await agent.prompt(conv, "Read sample.png");
			expect(res.text).toBe("Image read ok.");
			const tr = res.view.messages.find((m) => m.role === "toolResult");
			expect(tr && tr.role === "toolResult" && tr.content.some((b) => b.type === "image")).toBe(true);
		} finally {
			await agent.close();
		}
	});

	it("serializes concurrent mutations through symlink aliases using canonical file paths", async () => {
		const dir = await makeTempDir("evu-tools-queue-");
		const target = path.join(dir, "real.txt");
		const alias = path.join(dir, "link.txt");
		await writeFile(target, "init");
		await symlink(target, alias);

		const env = new NodeExecutionEnv({ cwd: dir });
		const order: string[] = [];
		const realStarted = Promise.withResolvers<void>();
		const releaseReal = Promise.withResolvers<void>();
		const first = withFileMutationQueue(
			env,
			target,
			async () => {
				order.push("start:real");
				realStarted.resolve();
				await releaseReal.promise;
				order.push("end:real");
			},
			BACKGROUND_CONTEXT,
		);
		await realStarted.promise;
		const second = withFileMutationQueue(
			env,
			alias,
			async () => {
				order.push("start:link");
				order.push("end:link");
			},
			BACKGROUND_CONTEXT,
		);
		await new Promise((r) => setTimeout(r, 15));
		expect(order).toEqual(["start:real"]);
		releaseReal.resolve();
		await Promise.all([first, second]);
		expect(order).toEqual(["start:real", "end:real", "start:link", "end:link"]);
	});

	it("declares sequential executionMode on bash/powershell and normalizes @/Unicode-space paths in reads/mutates", () => {
		expect(createBashTool().executionMode).toBe("sequential");
		expect(createPowerShellTool().executionMode).toBe("sequential");
		expect(createReadTool().reads?.({ path: "@foo\u00a0bar.ts" })).toEqual(["foo bar.ts"]);
		expect(createWriteTool().mutates?.({ path: "@foo\u2002bar.ts", content: "" })).toEqual(["foo bar.ts"]);
		expect(createEditTool().mutates?.({ path: "@foo\u202fbar.ts", edits: [] })).toEqual(["foo bar.ts"]);
	});
});
