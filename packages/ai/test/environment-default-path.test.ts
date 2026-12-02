import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";

const directory = vi.hoisted(() => ({ value: "" }));
vi.mock("node:os", async (original) => ({
	...(await original<typeof import("node:os")>()),
	homedir: () => directory.value,
}));

afterEach(() => vi.unstubAllEnvs());

test("Vertex discovers the default credentials file and caches its availability", async () => {
	directory.value = await mkdtemp(join(tmpdir(), "evu-default-credentials-"));
	const folder = join(directory.value, ".config", "gcloud"),
		file = join(folder, "application_default_credentials.json");
	vi.stubEnv("GOOGLE_APPLICATION_CREDENTIALS", "");
	vi.stubEnv("GOOGLE_CLOUD_API_KEY", "");
	vi.resetModules();
	try {
		await mkdir(folder, { recursive: true });
		await writeFile(file, "{}");
		const { getEnvApiKey } = await import("../src/env-api-keys.ts");
		const project = { GOOGLE_CLOUD_PROJECT: "offline-project", GOOGLE_CLOUD_LOCATION: "offline-location" };
		await vi.waitFor(() => expect(getEnvApiKey("google-vertex", project)).toBe("<authenticated>"));
		await rm(file);
		expect(getEnvApiKey("google-vertex", project)).toBe("<authenticated>");
		expect(getEnvApiKey("google-vertex", { ...project, GOOGLE_APPLICATION_CREDENTIALS: file })).toBeUndefined();
	} finally {
		await rm(directory.value, { recursive: true, force: true });
	}
});
