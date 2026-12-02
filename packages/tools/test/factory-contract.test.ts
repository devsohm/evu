import { createRegistry, defineExtension, defineTool } from "@evu/agent";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { coreToolsExtension, createCodingTools } from "../src/index.ts";
import { dummyCall, makeToolApi } from "./helpers.ts";

describe("@evu/tools convenience factory options", () => {
	it.each([
		{ includeToolSearch: false, includePowerShell: false },
		{ includeToolSearch: true, includePowerShell: false },
		{ includeToolSearch: false, includePowerShell: true },
		{ includeToolSearch: true, includePowerShell: true },
	])("honors both optional tools exactly once: %j", (options) => {
		const expected = [
			"read",
			"write",
			"edit",
			"bash",
			...(options.includePowerShell ? ["powershell"] : []),
			...(options.includeToolSearch ? ["tool_search"] : []),
		];
		expect(createCodingTools(options).map((tool) => tool.name)).toEqual(expected);
		expect(coreToolsExtension(options).tools?.map((tool) => tool.name)).toEqual(expected);
	});

	it("keeps optional tools disabled by default", () => {
		expect(createCodingTools().map((tool) => tool.name)).toEqual(["read", "write", "edit", "bash"]);
		expect(coreToolsExtension().tools?.map((tool) => tool.name)).toEqual(["read", "write", "edit", "bash"]);
	});

	it("returns an executable tool search that discovers deferred tools", async () => {
		const registry = createRegistry([
			defineExtension({ name: "coding", tools: createCodingTools({ includeToolSearch: true }) }),
			defineExtension({
				name: "forecast",
				tools: [
					defineTool({
						name: "forecast",
						description: "Find weather forecasts",
						parameters: Type.Object({}),
						deferred: true,
						async execute() {
							return {};
						},
					}),
				],
			}),
		]).reader();
		const search = registry.getTool("tool_search");
		expect(search).toBeDefined();
		if (!search) throw new Error("Coding tools omitted tool_search");
		const result = await search.execute(
			{ query: "weather" },
			{ ...makeToolApi().api, registry },
			dummyCall,
			new AbortController().signal,
		);
		expect(result.details).toEqual({ loaded: ["forecast"] });
		expect(result.control).toEqual({ addTools: ["forecast"] });
	});
});
