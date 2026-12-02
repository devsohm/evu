import { expect, test } from "vitest";
import { parseStreamingJson, parseToolCallArguments } from "../src/utils/json-parse.ts";
import { StreamingJsonParser } from "../src/utils/streaming-json.ts";

test("an incomplete null uses an empty preview while a complete null is retained", () => {
	for (const prefix of ["n", "nu", "nul"]) expect(parseStreamingJson(prefix)).toEqual({});
	expect(parseStreamingJson("null")).toBeNull();
	expect(parseToolCallArguments("null")).toMatchObject({ arguments: {}, argumentsError: expect.any(String) });
});

test.each(["null", "true", "42", '"text"', "{}", "[]"])(
	"a completed %s root ignores later roots and keeps its published snapshot immutable",
	(text) => {
		const parser = new StreamingJsonParser();
		parser.append(text + " ");
		const value = parser.snapshot();
		expect(value).toEqual(JSON.parse(text));
		expect(parser.append('{"late":1}')).toEqual([]);
		expect(parser.snapshot()).toBe(value);
	},
);
