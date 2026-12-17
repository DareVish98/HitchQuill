import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	READ_FILE_DEFAULT_LINES,
	READ_FILE_MAX_TOKENS,
	readFileWindow,
	ToolRuntime,
} from "../src/index.js";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "hitchquill-read-window-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const numbered = (count: number) =>
	Array.from({ length: count }, (_, index) => `line ${index + 1}`).join("\n");

describe("read_file windows", () => {
	it("returns a small file unchanged so edit tools see exact text", async () => {
		const path = join(root, "small.ts");
		await writeFile(path, "export const a = 1;\n");
		expect(await readFileWindow(path, {}, "small.ts")).toBe(
			"export const a = 1;\n",
		);
	});

	it("pages a long file at 2000 lines under an explicit header", async () => {
		const path = join(root, "big.txt");
		await writeFile(path, `${numbered(5_000)}\n`);
		const first = await readFileWindow(path, {}, "big.txt");
		const [header, ...lines] = first.split("\n");
		expect(header).toBe(
			"[big.txt · showing lines 1–2,000 of 5,000 · continue with offset 2001]",
		);
		expect(lines).toHaveLength(READ_FILE_DEFAULT_LINES);
		expect(lines.at(-1)).toBe("line 2000");
		const tail = await readFileWindow(
			path,
			{ offset: 4_990, limit: 50 },
			"big.txt",
		);
		expect(tail.split("\n")[0]).toBe(
			"[big.txt · showing lines 4,990–5,000 of 5,000 · end of file]",
		);
		expect(tail.split("\n").at(-1)).toBe("line 5000");
		await expect(
			readFileWindow(path, { offset: 6_000 }, "big.txt"),
		).rejects.toThrow(/past the end/);
	});

	it("shortens very long lines with a marker", async () => {
		const path = join(root, "bundle.min.js");
		await writeFile(path, `${"x".repeat(5_000)}\nshort`);
		const result = await readFileWindow(path, {}, "bundle.min.js");
		expect(result).toContain("1 long line shortened");
		expect(result).toContain("[line shortened: 5,000 characters]");
		expect(result.split("\n").at(-1)).toBe("short");
	});

	it("refuses an over-cap read with guidance instead of truncating", async () => {
		const path = join(root, "wide.csv");
		await writeFile(path, Array(1_500).fill("y".repeat(1_900)).join("\n"));
		const result = await readFileWindow(path, {}, "wide.csv");
		expect(result).toMatch(/^\[File too large for one read: wide\.csv/);
		expect(result).toContain("grep_search");
		expect(result).toContain("offset/limit");
		expect(result.length).toBeLessThan(READ_FILE_MAX_TOKENS);
	});

	it("selects PDF/DOCX pages from extracted text markers", async () => {
		const path = join(root, "report.pdf.txt");
		const pages = Array.from(
			{ length: 30 },
			(_, index) => `[Page ${index + 1}]\nText of page ${index + 1}`,
		).join("\n\n");
		await writeFile(path, pages);
		const result = await readFileWindow(path, { pages: "3-4" }, "report");
		expect(result.split("\n")[0]).toContain("pages 3–4 of 30");
		expect(result).toContain("Text of page 3");
		expect(result).toContain("Text of page 4");
		expect(result).not.toContain("Text of page 5");
		await expect(
			readFileWindow(path, { pages: "1-25" }, "report"),
		).rejects.toThrow(/at most 20/);
		const plain = join(root, "plain.txt");
		await writeFile(plain, "no markers");
		await expect(readFileWindow(plain, { pages: "1" })).rejects.toThrow(
			/no \[Page N\]/,
		);
	});

	it("ToolRuntime passes offset and limit through", async () => {
		await writeFile(join(root, "a.txt"), numbered(10));
		const runtime = new ToolRuntime(
			{ workspaceRoot: root, allowedEffects: ["read"], allowedHosts: [] },
			async () => false,
			// The checkpoint store is unused by reads.
			undefined as never,
		);
		const result = await runtime.execute({
			tool: "readFile",
			path: "a.txt",
			offset: 3,
			limit: 2,
		});
		expect(result).toBe(
			"[a.txt · showing lines 3–4 of 10 · continue with offset 5]\nline 3\nline 4",
		);
	});
});
