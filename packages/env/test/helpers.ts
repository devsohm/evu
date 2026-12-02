import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";

export function useTempDir(): (prefix: string) => Promise<string> {
	const tempDirs: string[] = [];
	afterEach(async () => {
		while (tempDirs.length > 0) {
			await rm(tempDirs.pop()!, { recursive: true, force: true });
		}
	});
	return async (prefix: string) => {
		const dir = await mkdtemp(join(tmpdir(), prefix));
		tempDirs.push(dir);
		return dir;
	};
}
