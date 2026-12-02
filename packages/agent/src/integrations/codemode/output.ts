import type { Usage } from "@evu/ai";
import type { CodemodeResult } from "@evu/codemode";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@evu/core/context";
import type { JsonValue } from "@evu/core/json";
import { asStepKey, type StepContext } from "@evu/engine";
import type { ToolApi, ToolDiagnostic, ToolResult } from "../../types.ts";

function decodeBase64ToBytes(data: string): Uint8Array {
	const binary = globalThis.atob(data);
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) {
		out[i] = binary.charCodeAt(i);
	}
	return out;
}

function imageExtensionForMime(mimeType: string): string {
	const sub = mimeType.split("/")[1]?.split(";")[0]?.trim().toLowerCase();
	if (sub === "jpeg") return "jpg";
	if (sub && /^[a-z0-9]+$/.test(sub)) return sub;
	return "bin";
}

export async function formatCodemodeResult(
	result: CodemodeResult,
	params: {
		readonly callId: string;
		readonly api: ToolApi;
		readonly stepCtx: StepContext;
		readonly signal: AbortSignal;
		readonly effectiveMaxOutputTokens: number;
		readonly maxOutputLines: number;
		readonly durationMs: number;
		readonly generatedImageCount: number;
		readonly totalUsage: Usage | undefined;
		readonly nestedDiagnostics?: readonly ToolDiagnostic[];
	},
): Promise<ToolResult> {
	const {
		callId,
		api,
		stepCtx,
		signal,
		effectiveMaxOutputTokens,
		maxOutputLines,
		durationMs,
		generatedImageCount,
		totalUsage,
		nestedDiagnostics,
	} = params;
	const blocks: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [];
	const consoleLines: string[] = [];
	const rawImages: { readonly data: string; readonly mimeType: string }[] = [];
	const rawTexts: string[] = [];

	for (const item of result.output) {
		if (item.type === "image") {
			rawImages.push({ data: item.data, mimeType: item.mimeType });
		} else if (item.console) {
			consoleLines.push(item.text.replace(/<\/console_output>/gi, "<\\/console_output>"));
		} else {
			rawTexts.push(item.text);
		}
	}

	let savedImagePaths: readonly (string | null)[] = [];
	if (rawImages.length > 0 && api.env) {
		if (signal.aborted) {
			throw signal.reason;
		}
		const env = api.env;
		const saveStep = await stepCtx.step<JsonValue>(
			asStepKey(`cm:${callId}:images`),
			"safe",
			async (stepSignal) => {
				const imgSignal = AbortSignal.any([stepSignal, signal]);
				const envCtx = withAbortSignal(imgSignal, BACKGROUND_CONTEXT);
				const paths: (string | null)[] = [];
				let createdDir: string | undefined;
				const assertAlive = () => {
					if (imgSignal.aborted) throw imgSignal.reason;
				};
				try {
					const dir = await env.createTempDir("evu-codemode-img-", envCtx);
					if (dir.ok) {
						createdDir = dir.value;
					}
					assertAlive();
					if (createdDir !== undefined) {
						for (let i = 0; i < rawImages.length; i++) {
							const img = rawImages[i]!;
							const ext = imageExtensionForMime(img.mimeType);
							const filePath = await env.joinPath([createdDir, `image-${i + 1}.${ext}`], envCtx);
							assertAlive();
							if (filePath.ok) {
								try {
									const bytes = decodeBase64ToBytes(img.data);
									const saved = await env.writeFile(filePath.value, bytes, envCtx);
									assertAlive();
									paths.push(saved.ok ? filePath.value : null);
								} catch (error) {
									if (imgSignal.aborted) throw error;
									paths.push(null);
								}
							} else {
								paths.push(null);
							}
						}
					}
				} catch (error) {
					if (imgSignal.aborted) {
						if (createdDir !== undefined) {
							try {
								await env.remove(createdDir, { recursive: true }, BACKGROUND_CONTEXT);
							} catch {}
						}
						throw error;
					}
				}
				return paths as unknown as JsonValue;
			},
			{ kind: "custom" },
		);
		if (signal.aborted) {
			throw signal.reason;
		}
		if (saveStep.status !== "completed") {
			throw new Error(saveStep.status === "failed" ? saveStep.error.message : saveStep.reason);
		}
		savedImagePaths = saveStep.value as (string | null)[];
	}

	for (let i = 0; i < rawImages.length; i++) {
		const img = rawImages[i]!;
		blocks.push({ type: "image", data: img.data, mimeType: img.mimeType });
		const savedPath = savedImagePaths[i];
		if (typeof savedPath === "string") {
			blocks.push({ type: "text", text: `[Image saved to ${savedPath}]` });
		}
	}

	if (rawTexts.length > 1) {
		for (let i = 0; i < rawTexts.length; i++) {
			blocks.push({ type: "text", text: `==> text ${i + 1}/${rawTexts.length} <==\n${rawTexts[i]!}` });
		}
	} else if (rawTexts.length === 1) {
		blocks.push({ type: "text", text: rawTexts[0]! });
	}

	if (result.ok && result.value !== undefined) {
		blocks.push({
			type: "text",
			text: typeof result.value === "string" ? result.value : JSON.stringify(result.value),
		});
	}
	if (consoleLines.length > 0) {
		blocks.push({ type: "text", text: `<console_output>\n${consoleLines.join("\n")}\n</console_output>` });
	}
	if (generatedImageCount > 0 && rawImages.length === 0) {
		blocks.push({
			type: "text",
			text: `Note: ${generatedImageCount} image(s) generated via models.generateImages() were not emitted with image().`,
		});
	}
	if (!result.ok) {
		const stackText = result.error.stack ? `\n${result.error.stack}` : "";
		blocks.push({
			type: "text",
			text: `Script error (${result.error.kind}): ${result.error.message}${stackText}`,
		});
		if (result.calls.length > 0) {
			const callSummary = result.calls.map((c) => `- ${c.name} (${c.status}, ${c.durationMs}ms)`).join("\n");
			blocks.push({
				type: "text",
				text: `Calls before error:\n${callSummary}`,
			});
		}
	}

	let fullOutputPath: string | undefined;
	let finalBlocks = blocks;
	const textBlocks = blocks.filter((b): b is { type: "text"; text: string } => b.type === "text");
	const combinedText = textBlocks.map((b) => b.text).join("\n");
	const combinedLines = combinedText.split("\n");
	const maxChars = effectiveMaxOutputTokens * 4;
	const exceedsChars = combinedText.length > maxChars;
	const exceedsLines = combinedLines.length > maxOutputLines;

	if (exceedsChars || exceedsLines) {
		let truncatedBody = combinedText;
		let header: string;
		if (exceedsLines) {
			const headLines = Math.floor(maxOutputLines / 2);
			const tailLines = maxOutputLines - headLines;
			const dropped = combinedLines.length - headLines - tailLines;
			header = `Warning: truncated output (${combinedLines.length} lines exceeded limit of ${maxOutputLines})`;
			truncatedBody = `${combinedLines.slice(0, headLines).join("\n")}\n…${dropped} lines truncated…\n${combinedLines.slice(-tailLines).join("\n")}`;
		} else {
			header = `Warning: truncated output (original token count: ${Math.ceil(combinedText.length / 4)})`;
		}
		if (truncatedBody.length > maxChars) {
			const headChars = Math.floor(maxChars / 2);
			const tailChars = maxChars - headChars;
			const head = truncatedBody.slice(0, headChars);
			const tail = tailChars > 0 ? truncatedBody.slice(-tailChars) : "";
			const droppedTokens = Math.ceil((combinedText.length - head.length - tail.length) / 4);
			header = `Warning: truncated output (original token count: ${Math.ceil(combinedText.length / 4)})`;
			truncatedBody = `${head}…${droppedTokens} tokens truncated…${tail}`;
		}
		let truncatedText = `${header}\n${truncatedBody}`;
		if (api.env) {
			if (signal.aborted) {
				throw signal.reason ?? new Error("Aborted");
			}
			const env = api.env;
			const spillStep = await stepCtx.step<JsonValue>(
				asStepKey(`cm:${callId}:spill`),
				"safe",
				async (stepSignal) => {
					const spillSignal = AbortSignal.any([stepSignal, signal]);
					const envCtx = withAbortSignal(spillSignal, BACKGROUND_CONTEXT);
					let createdDir: string | undefined;
					const assertAlive = () => {
						if (spillSignal.aborted) throw spillSignal.reason;
					};
					try {
						const dir = await env.createTempDir("evu-codemode-", envCtx);
						if (dir.ok) {
							createdDir = dir.value;
						}
						assertAlive();
						if (createdDir !== undefined) {
							const filePath = await env.joinPath([createdDir, "output.txt"], envCtx);
							assertAlive();
							if (filePath.ok) {
								const saved = await env.writeFile(filePath.value, combinedText, envCtx);
								assertAlive();
								if (saved.ok) {
									return filePath.value;
								}
							}
						}
					} catch (error) {
						if (spillSignal.aborted) {
							if (createdDir !== undefined) {
								try {
									await env.remove(createdDir, { recursive: true }, BACKGROUND_CONTEXT);
								} catch {}
							}
							throw error;
						}
					}
					return null;
				},
				{ kind: "custom" },
			);
			if (signal.aborted) {
				throw signal.reason ?? new Error("Aborted");
			}
			if (spillStep.status !== "completed") {
				throw new Error(spillStep.status === "failed" ? spillStep.error.message : spillStep.reason);
			}
			if (typeof spillStep.value === "string") {
				fullOutputPath = spillStep.value;
				truncatedText += `\n\n[Full output: ${fullOutputPath}]`;
			} else {
				truncatedText += "\n\n[Warning: failed to save full output to temporary file]";
			}
		}
		finalBlocks = [{ type: "text", text: truncatedText }, ...blocks.filter((b) => b.type === "image")];
	}

	return {
		isError: !result.ok,
		output: finalBlocks.length > 0 ? finalBlocks : [{ type: "text", text: "OK" }],
		...(totalUsage !== undefined ? { usage: totalUsage } : {}),
		durationMs,
		...(nestedDiagnostics && nestedDiagnostics.length > 0 ? { diagnostics: [...nestedDiagnostics] } : {}),
		details: {
			ok: result.ok,
			calls: result.calls as unknown as JsonValue,
			durationMs,
			...(fullOutputPath !== undefined ? { fullOutputPath } : {}),
		},
	};
}
