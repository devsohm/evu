import { execFile, spawnSync } from "node:child_process";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import {
	mkdtemp as mkdtempAsync,
	readFile as readFileAsync,
	rm as rmAsync,
	symlink as symlinkAsync,
	writeFile as writeFileAsync,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { MessageChannel, Worker } from "node:worker_threads";
import { PhotonImage } from "@silvia-odwyer/photon/photon_rs.js";
import { build } from "esbuild";
import { expect, test, vi } from "vitest";
import { bundleCoverage } from "../../../scripts/coverage-instrument.ts";
import { DEFAULT_IMAGE_LIMITS } from "../src/fit.ts";
import { createNodePhotonImages } from "../src/node.ts";
import type { PrepareReply, PrepareRequest } from "../src/node-worker.ts";

const palette = [
	[255, 0, 0],
	[0, 255, 0],
	[0, 0, 255],
	[255, 255, 255],
];
const names = ["red", "green", "blue", "white"];

function fixture(): PhotonImage {
	const width = 24;
	const height = 16;
	const pixels = new Uint8Array(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const color = palette[(y < height / 2 ? 0 : 2) + (x < width / 2 ? 0 : 1)]!;
			pixels.set([...color, 255], (y * width + x) * 4);
		}
	}
	return new PhotonImage(pixels, width, height);
}

function corners(image: PhotonImage): string[] {
	const width = image.get_width();
	const height = image.get_height();
	const pixels = image.get_raw_pixels();
	const xs = [Math.floor(width / 4), width - 1 - Math.floor(width / 4)];
	const ys = [Math.floor(height / 4), height - 1 - Math.floor(height / 4)];
	return ys.flatMap((y) =>
		xs.map((x) => {
			const at = (y * width + x) * 4;
			const distances = palette.map((color) =>
				color.reduce((sum, value, channel) => sum + (value - pixels[at + channel]!) ** 2, 0),
			);
			return names[distances.indexOf(Math.min(...distances))]!;
		}),
	);
}

function oriented(jpeg: Uint8Array, orientation: number, little: boolean): Uint8Array {
	const payload = Buffer.alloc(32);
	payload.write("Exif\0\0", 0, "ascii");
	payload.write(little ? "II" : "MM", 6, "ascii");
	const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	view.setUint16(8, 42, little);
	view.setUint32(10, 8, little);
	view.setUint16(14, 1, little);
	view.setUint16(16, 0x112, little);
	view.setUint16(18, 3, little);
	view.setUint32(20, 1, little);
	view.setUint16(24, orientation, little);
	const header = Buffer.from([255, 225, 0, payload.length + 2]);
	return Uint8Array.from(Buffer.concat([jpeg.subarray(0, 2), header, payload, jpeg.subarray(2)]));
}

test.each([false, true])(
	"JPEG orientation preserves pixel positions for all 8 orientations (worker=%s)",
	async (worker) => {
		const processor = await createNodePhotonImages({ worker, idleMs: 0 });
		const source = fixture();
		try {
			const bytes = source.get_bytes_jpeg(95);
			const expected = [
				["red", "green", "blue", "white"],
				["green", "red", "white", "blue"],
				["white", "blue", "green", "red"],
				["blue", "white", "red", "green"],
				["red", "blue", "green", "white"],
				["blue", "red", "white", "green"],
				["white", "green", "blue", "red"],
				["green", "white", "red", "blue"],
			];
			for (const little of [false, true]) {
				for (let orientation = 1; orientation <= 8; orientation++) {
					const prepared = await processor.prepare(oriented(bytes, orientation, little), "image/jpeg", {
						maxWidth: 100,
						maxHeight: 100,
						maxBytes: 100_000,
					});
					if (!prepared) throw new Error(`Orientation ${orientation} failed`);
					const decoded = PhotonImage.new_from_byteslice(Buffer.from(prepared.data, "base64"));
					try {
						expect([decoded.get_width(), decoded.get_height()]).toEqual(orientation < 5 ? [24, 16] : [16, 24]);
						expect(corners(decoded)).toEqual(expected[orientation - 1]);
					} finally {
						decoded.free();
					}
				}
			}
		} finally {
			source.free();
		}
	},
);

test.each([false, true])(
	"handles dimension, byte limits, conversion, and corrupt bytes (worker=%s)",
	async (worker) => {
		const processor = await createNodePhotonImages({ worker, idleMs: 0 });
		const source = fixture();
		try {
			const bytes = source.get_bytes();
			expect(await processor.prepare(bytes, "image/png", { maxWidth: 24, maxHeight: 16, maxBytes: 100_000 })).toEqual({
				data: Buffer.from(bytes).toString("base64"),
				mimeType: "image/png",
			});
			const resized = await processor.prepare(bytes, "image/png", { maxWidth: 12, maxHeight: 8, maxBytes: 100_000 });
			expect(resized?.resized).toEqual({ from: { width: 24, height: 16 }, to: { width: 12, height: 8 } });
			const converted = await processor.prepare(bytes, "image/x-fixture", {
				maxWidth: 24,
				maxHeight: 16,
				maxBytes: 100_000,
			});
			expect(converted).toMatchObject({ mimeType: "image/png", convertedFrom: "image/x-fixture" });
			expect(await processor.prepare(bytes, "image/png", { maxWidth: 24, maxHeight: 16, maxBytes: 1 })).toBeUndefined();
			expect(
				await processor.prepare(new Uint8Array(), "image/png", { maxWidth: 24, maxHeight: 16, maxBytes: 100_000 }),
			).toBeUndefined();
		} finally {
			source.free();
		}
	},
);

test("a throw during EXIF transpose still frees the original PhotonImage", async () => {
	const processor = await createNodePhotonImages({ worker: false });
	const base = fixture();
	let jpeg: Uint8Array;
	try {
		jpeg = base.get_bytes_jpeg(80);
	} finally {
		base.free();
	}
	const rotatedJpeg = oriented(jpeg, 6, false);
	const rawSpy = vi.spyOn(PhotonImage.prototype, "get_raw_pixels").mockImplementationOnce(() => {
		throw new Error("pixel copy failed");
	});
	try {
		expect(await processor.prepare(rotatedJpeg, "image/jpeg", DEFAULT_IMAGE_LIMITS)).toBeUndefined();
	} finally {
		rawSpy.mockRestore();
	}
});

test("the native image worker handles concurrent requests, native cleanup failures, and missing parentPort", async () => {
	await createNodePhotonImages({ worker: false });
	const image = new PhotonImage(new Uint8Array(24 * 16 * 4).fill(255), 24, 16);
	const bytes = image.get_bytes();
	image.free();

	const channel = new MessageChannel();
	const script = `
import { parentPort, workerData } from 'node:worker_threads';
await import(workerData.module);
workerData.control.on('message', () => {
  parentPort.close();
  workerData.control.close();
});
`;
	const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(script)}`), {
		workerData: { module: new URL("../src/node-worker.ts", import.meta.url).href, control: channel.port1 },
		transferList: [channel.port1],
	});
	try {
		expect(await once(worker, "message", { signal: AbortSignal.timeout(3000) })).toEqual([{ kind: "ready" }]);
		const replies = new Map<number, PrepareReply>();
		const done = Promise.withResolvers<void>();
		worker.on("message", (reply: PrepareReply) => {
			if (reply.kind === "ready") return;
			replies.set(reply.id, reply);
			if (replies.size === 2) done.resolve();
		});
		worker.postMessage({
			id: 1,
			bytes,
			mimeType: "image/png",
			limits: { maxWidth: 24, maxHeight: 100, maxBytes: 100_000 },
		} satisfies PrepareRequest);
		worker.postMessage({
			id: 2,
			bytes,
			mimeType: "image/png",
			limits: { maxWidth: 6, maxHeight: 100, maxBytes: 100_000 },
		} satisfies PrepareRequest);
		await done.promise;
		expect(replies.get(1)?.kind).toBe("prepared");
		expect(replies.get(2)?.kind).toBe("prepared");
		const exited = once(worker, "exit", { signal: AbortSignal.timeout(3000) });
		channel.port2.postMessage("stop");
		expect(await exited).toEqual([0]);
	} finally {
		channel.port2.close();
		await worker.terminate();
	}

	for (const kind of ["error", "text"] as const) {
		const entry = realpathSync(fileURLToPath(new URL("../src/node-worker.ts", import.meta.url)));
		const setup = `
import { parentPort, workerData } from "node:worker_threads";
import { pathToFileURL } from "node:url";
const { PhotonImage } = await import(workerData.native);
const release = PhotonImage.prototype.free;
PhotonImage.prototype.free = function () {
  release.call(this);
  throw workerData.kind === "error" ? new Error("Native cleanup failed") : "Native cleanup failed";
};
await import(pathToFileURL(workerData.entry).href);
workerData.control.on("message", () => {
  parentPort.close();
  workerData.control.close();
});
`;
		const ctrl = new MessageChannel();
		const w = new Worker(new URL(`data:text/javascript,${encodeURIComponent(setup)}`), {
			workerData: {
				entry,
				native: import.meta.resolve("@silvia-odwyer/photon/photon_rs.js"),
				kind,
				control: ctrl.port1,
			},
			transferList: [ctrl.port1],
		});
		try {
			expect(await once(w, "message", { signal: AbortSignal.timeout(3000) })).toEqual([{ kind: "ready" }]);
			const reply = once(w, "message", { signal: AbortSignal.timeout(3000) });
			w.postMessage({
				id: 9,
				bytes,
				mimeType: "image/png",
				limits: { maxWidth: 4, maxHeight: 4, maxBytes: 10_000 },
			} satisfies PrepareRequest);
			expect(await reply).toEqual([{ kind: "failed", id: 9, error: "Native cleanup failed" }]);
			const exited = once(w, "exit", { signal: AbortSignal.timeout(3000) });
			ctrl.port2.postMessage("stop");
			expect(await exited).toEqual([0]);
		} finally {
			ctrl.port2.close();
			await w.terminate();
		}
	}

	const file = new URL("../src/node-worker.ts", import.meta.url).href;
	const result = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(file)});`], {
		encoding: "utf8",
		timeout: 5000,
	});
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("The Photon image worker needs a parent thread");
});

test("compiled JavaScript image preparation finds its sibling worker and cloudflare adapter prepares images", async () => {
	const directory = await mkdtempAsync(join(tmpdir(), "evu-images-compiled-"));
	const collector = bundleCoverage(process.env.EVU_COVERAGE_DIRECTORY);
	try {
		await writeFileAsync(join(directory, "package.json"), JSON.stringify({ type: "module" }));
		await symlinkAsync(
			fileURLToPath(new URL("../../../node_modules", import.meta.url)),
			join(directory, "node_modules"),
			"junction",
		);
		await build({
			entryPoints: [fileURLToPath(new URL("../src/node.ts", import.meta.url))],
			outfile: join(directory, "node.js"),
			bundle: true,
			platform: "node",
			format: "esm",
			packages: "external",
			conditions: ["source"],
			plugins: [collector.plugin],
		});
		await build({
			entryPoints: [fileURLToPath(new URL("../src/node-worker.ts", import.meta.url))],
			outfile: join(directory, "node-worker.js"),
			bundle: true,
			platform: "node",
			format: "esm",
			packages: "external",
			conditions: ["source"],
		});
		await writeFileAsync(
			join(directory, "run.mjs"),
			`
import {writeFileSync} from "node:fs";
import {setTimeout as delay} from "node:timers/promises";
import {PhotonImage} from "@silvia-odwyer/photon/photon_rs.js";
import {createNodePhotonImages} from "./node.js";
await createNodePhotonImages({worker:false});
const pixel=new PhotonImage(new Uint8Array([25,75,125,255]),1,1),bytes=pixel.get_bytes();pixel.free();
const processor=await createNodePhotonImages({idleMs:0});
const result=await processor.prepare(bytes,"image/png",{maxWidth:8,maxHeight:8,maxBytes:10000});
await delay(50);
writeFileSync(process.argv[2],JSON.stringify({result,expected:Buffer.from(bytes).toString("base64"),coverage:globalThis.__VITEST_COVERAGE__}));
`,
		);
		const output = join(directory, "result.json");
		await promisify(execFile)(process.execPath, [join(directory, "run.mjs"), output], { timeout: 15000 });
		const observed = JSON.parse(await readFileAsync(output, "utf8"));
		expect(observed.result).toEqual({ data: observed.expected, mimeType: "image/png" });
		if (observed.coverage) collector.write(observed.coverage);
	} finally {
		await rmAsync(directory, { recursive: true, force: true });
	}

	const wasmBytes = await readFileAsync(
		createRequire(import.meta.url).resolve("@silvia-odwyer/photon/photon_rs_bg.wasm"),
	);
	vi.doMock("@silvia-odwyer/photon/photon_rs_bg.wasm", () => ({ default: wasmBytes }));
	const { createCloudflarePhotonImages } = await import("../src/cloudflare.ts");
	const cf = createCloudflarePhotonImages();
	const px = new PhotonImage(new Uint8Array([10, 20, 30, 255]), 1, 1);
	const pngBytes = px.get_bytes();
	px.free();
	expect((await cf.prepare(pngBytes, "image/png", DEFAULT_IMAGE_LIMITS))?.mimeType).toBe("image/png");
	vi.doUnmock("@silvia-odwyer/photon/photon_rs_bg.wasm");
}, 20000);
