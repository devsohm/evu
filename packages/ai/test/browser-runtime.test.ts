import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { expect, it } from "vitest";
import { bundleCoverage } from "../../../scripts/coverage-instrument.ts";

const chromium = [process.env.CHROMIUM_BIN, "/usr/bin/chromium", "/usr/bin/chromium-browser"].find(
	(path): path is string => path !== undefined && existsSync(path),
);

it.skipIf(chromium === undefined)(
	"streams without Node credentials and preserves cached validation when browser policy blocks compilation",
	async () => {
		const directory = await mkdtemp(join(tmpdir(), "evu-ai-browser-"));
		const coverage = bundleCoverage(process.env.EVU_COVERAGE_DIRECTORY);
		try {
			await build({
				entryPoints: [join(dirname(fileURLToPath(import.meta.url)), "fixtures/browser-runtime.ts")],
				outfile: join(directory, "run.js"),
				bundle: true,
				platform: "browser",
				plugins: [coverage.plugin],
			});
			const page = join(directory, "index.html");
			await writeFile(page, '<pre id="result">pending</pre><script src="run.js"></script>');
			const { stdout } = await promisify(execFile)(
				chromium!,
				[
					"--headless",
					"--no-sandbox",
					"--no-zygote",
					"--disable-gpu",
					"--disable-dev-shm-usage",
					"--disable-background-networking",
					"--no-first-run",
					"--password-store=basic",
					"--use-mock-keychain",
					`--user-data-dir=${join(directory, "profile")}`,
					"--dump-dom",
					"--virtual-time-budget=5000",
					pathToFileURL(page).href,
				],
				{ timeout: 30_000, maxBuffer: 32 * 1024 * 1024 },
			);
			const encoded = /<pre id="result">([A-Za-z0-9+/=]+)<\/pre>/.exec(stdout)?.[1];
			expect(encoded, stdout.slice(-3000)).toBeDefined();
			const result = JSON.parse(Buffer.from(encoded!, "base64").toString("utf8"));
			if (result.coverage) coverage.write(result.coverage);
			expect(result.value).toEqual({
				vertex: [null, null, null],
				identity: "evu/browser-test (browser)",
				compressed: false,
				model: "browser-model",
				input: [{ role: "user", content: [{ type: "input_text", text: "Hello" }] }],
				stopReason: "stop",
				text: "Browser accepted",
				validation: { before: { count: 7 }, blocked: "EvalError", after: { count: 7 }, arguments: { count: "7" } },
			});
		} finally {
			await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
		}
	},
	40_000,
);
