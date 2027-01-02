import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { fileLog } from "./file-log.js";

describe("a log kept on disk", () => {
	it("writes each line with its time, in order", async () => {
		const path = join(await mkdtemp(join(tmpdir(), "log-")), "logs", "a.log");
		const log = fileLog(path);
		log("first");
		log("second\nline");
		// Lines are written in the background: wait for both, however busy the
		// computer is.
		const lines = await vi.waitFor(
			async () => {
				const read = (await readFile(path, "utf8")).trim().split("\n");
				expect(read).toHaveLength(2);
				return read;
			},
			{ timeout: 10_000 },
		);
		expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT.* first$/);
		expect(lines[1]).toMatch(/ second line$/);
	});
});
