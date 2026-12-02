import { test, expect } from "vitest";
import { createModels as publicFactory } from "@evu/ai";
import { createModels as sourceFactory } from "../packages/ai/src/model-registry.ts";
test("workspace imports use source modules", () => {
	expect(publicFactory().getProviders()).toEqual([]);
	expect(publicFactory).toBe(sourceFactory);
});
