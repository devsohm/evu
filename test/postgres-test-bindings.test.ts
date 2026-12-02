import { describe, expect, it } from "vitest";
import { makeFakePostgresPool } from "../packages/agent/test/helpers/fakes.ts";
import { createPgTestPool } from "../packages/engine/test/helpers/fakes.ts";

describe.each([
	{
		name: "engine",
		open() {
			const { pool, closeRaw } = createPgTestPool();
			return { pool, close: async () => closeRaw() };
		},
	},
	{ name: "agent", open: makeFakePostgresPool },
])("$name PostgreSQL test bindings", ({ open }) => {
	it("preserves repeated and reordered parameter references in reads and writes", async () => {
		const { pool, close } = open();
		try {
			await pool.query("CREATE TABLE bindings (first TEXT, second TEXT, repeated TEXT)");
			expect(await pool.query("SELECT $2 AS second, $1 AS first, $2 AS repeated", ["one", "two"])).toEqual({
				rows: [{ first: "one", second: "two", repeated: "two" }],
				rowCount: 1,
			});
			expect(await pool.query("INSERT INTO bindings VALUES ($2, $1, $2)", ["one", "two"])).toEqual({
				rows: [],
				rowCount: 1,
			});
			expect(
				await pool.query("UPDATE bindings SET first = $2, second = $1 WHERE repeated = $2", ["three", "two"]),
			).toEqual({
				rows: [],
				rowCount: 1,
			});
			expect(await pool.query("SELECT * FROM bindings WHERE second = $1", ["three"])).toEqual({
				rows: [{ first: "two", second: "three", repeated: "two" }],
				rowCount: 1,
			});
		} finally {
			await close();
		}
	});

	it("rejects extra parameters instead of discarding them", async () => {
		const { pool, close } = open();
		try {
			await expect(pool.query("SELECT $1 AS value", ["one", "unexpected"])).rejects.toThrow();
		} finally {
			await close();
		}
	});
});
