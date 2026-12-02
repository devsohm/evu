import { expect, test } from "vitest";
import { openLocalTerminal } from "../src/remote/interactive.ts";

const command = [process.execPath, "-e", "process.stdin.on('data', data => process.stdout.write(data));"];

test.each([
	{ cols: 65536, rows: 24 },
	{ cols: 80, rows: 65536 },
])("terminal acquisition rejects dimensions outside the PTY range: $cols x $rows", async (dimensions) => {
	const opened = await openLocalTerminal({ ...dimensions, command }).then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);
	try {
		expect(opened).toMatchObject({ ok: false, error: expect.any(RangeError) });
	} finally {
		if (opened.ok) await opened.value.close();
	}
});

test.skipIf(process.platform === "win32")(
	"invalid PTY resize preserves the active terminal and valid resize still works",
	async () => {
		const terminal = await openLocalTerminal({ cols: 80, rows: 24, command });
		try {
			expect(terminal.mode).toBe("pty");
			await expect(terminal.resize(65536, 24)).rejects.toThrow(RangeError);
			await expect(terminal.resize(80, 65536)).rejects.toThrow(RangeError);
			expect([terminal.cols, terminal.rows]).toEqual([80, 24]);
			await terminal.resize(65535, 65535);
			expect([terminal.cols, terminal.rows]).toEqual([65535, 65535]);
			expect((await terminal.foreground())?.pid).toBeTypeOf("number");
			await terminal.resize(100, 30);
			expect([terminal.cols, terminal.rows]).toEqual([100, 30]);
			await terminal.write("valid input\n");
		} finally {
			await terminal.close();
		}
	},
);
