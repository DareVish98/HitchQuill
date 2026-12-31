import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fileLog } from "./file-log.js";

describe("a log kept on disk", () => {
	it("writes each line with its time, in order", async () => {
		const path = join(await mkdtemp(join(tmpdir(), "log-")), "logs", "a.log");
		const log = fileLog(path);
		log("first");
		log("second\nline");
		await new Promise((resolve) => setTimeout(resolve, 50));
		const lines = (await readFile(path, "utf8")).trim().split("\n");
		expect(lines).toHaveLength(2);
		expect(lines[0]).toMatch(/^\d{4}-\d\d-\d\dT.* first$/);
		expect(lines[1]).toMatch(/ second line$/);
	});
});
