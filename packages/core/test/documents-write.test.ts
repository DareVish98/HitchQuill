import {
	mkdir,
	mkdtemp,
	rm,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { excelSerial } from "../src/documents/xlsx-write.js";
import { crc32, writeZip } from "../src/documents/zip-write.js";
import {
	buildDocx,
	buildXlsx,
	readDocument,
	readFolder,
	ZipArchive,
} from "../src/index.js";

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "docs-write-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

async function roundTrip(name: string, bytes: Buffer, options = {}) {
	const path = join(dir, name);
	await writeFile(path, bytes);
	return readDocument(path, options);
}

describe("zip writer", () => {
	it("round-trips entries through our own reader", () => {
		const zip = new ZipArchive(
			writeZip([
				{ name: "a.txt", data: "hello hello hello hello" },
				{ name: "dir/b.txt", data: Buffer.from([1, 2, 3]) },
				{ name: "ünï.txt", data: "unicode name" },
			]),
		);
		expect(zip.text("a.txt")).toBe("hello hello hello hello");
		expect(zip.has("dir/b.txt")).toBe(true);
		expect(zip.text("ünï.txt")).toBe("unicode name");
	});

	it("matches the known CRC-32 of 123456789", () => {
		expect(crc32(Buffer.from("123456789"))).toBe(0xcbf43926);
	});

	it("refuses a repeated name and is reproducible", () => {
		expect(() =>
			writeZip([
				{ name: "a", data: "1" },
				{ name: "a", data: "2" },
			]),
		).toThrow(/duplicate/);
		const make = () => writeZip([{ name: "a", data: "same" }]);
		expect(make().equals(make())).toBe(true);
	});
});

describe("buildXlsx", () => {
	it("is read back with values, dates, booleans and formulas", async () => {
		const read = await roundTrip(
			"t.xlsx",
			buildXlsx([
				{
					name: "Budget",
					rows: [
						["Item", "Cost", "Paid", "Due"],
						["Rent & utilities", 1200.5, true, { date: "2026-07-15" }],
						["Coffee <beans>", 40, false, { date: "2026-08-01T09:30:00Z" }],
						["Total", { formula: "SUM(B2:B3)", value: 1240.5 }, null, null],
					],
				},
				{
					name: "Notes",
					rows: [["  padded  "], ["line one\nline two"]],
					header: false,
				},
			]),
		);
		expect(read.kind).toBe("xlsx");
		expect(read.sheets?.map((s) => s.name)).toEqual(["Budget", "Notes"]);
		expect(read.text).toContain("Rent & utilities");
		expect(read.text).toContain("Coffee <beans>");
		expect(read.text).toContain("1200.5");
		expect(read.text).toMatch(/2026-07-15/);
		expect(read.text).toMatch(/SUM\(B2:B3\)/);
		expect(read.text).toMatch(/TRUE/i);
		expect(read.text).toContain("line one");
	});

	it("round-trips a large sheet and a requested range", async () => {
		const rows: Array<Array<string | number>> = [["n", "square"]];
		for (let i = 1; i <= 2000; i++) rows.push([i, i * i]);
		const read = await roundTrip(
			"big.xlsx",
			buildXlsx([{ name: "Squares", rows }]),
			{
				sheet: "Squares",
				range: "A1999:B2001",
			},
		);
		expect(read.text).toContain("1998");
		expect(read.text).toContain(String(2000 * 2000));
	});

	it("converts dates to Excel serial numbers", () => {
		expect(excelSerial("1900-03-01").serial).toBe(61);
		expect(excelSerial("2026-07-15").serial).toBe(46218);
		expect(excelSerial("2026-07-15T12:00:00Z")).toEqual({
			serial: 46218.5,
			time: true,
		});
		expect(excelSerial("2026-07-15T12:00:00+02:00").serial).toBeCloseTo(
			46218.4167,
			3,
		);
		expect(() => excelSerial("2026-02-30")).toThrow(/real date/);
		expect(() => excelSerial("July 4")).toThrow(/not a date/);
	});

	it("refuses bad sheet names, bad numbers and bad formulas, saying where", () => {
		expect(() => buildXlsx([])).toThrow(/at least one sheet/);
		expect(() => buildXlsx([{ name: "a/b", rows: [] }])).toThrow(
			/cannot contain/,
		);
		expect(() => buildXlsx([{ name: "x".repeat(32), rows: [] }])).toThrow(
			/1 to 31/,
		);
		expect(() =>
			buildXlsx([
				{ name: "Same", rows: [] },
				{ name: "same", rows: [] },
			]),
		).toThrow(/two sheets/);
		expect(() => buildXlsx([{ name: "S", rows: [[1, Number.NaN]] }])).toThrow(
			/B1.*finite/,
		);
		expect(() =>
			buildXlsx([{ name: "S", rows: [[{ formula: " " }]] }]),
		).toThrow(/A1.*empty formula/);
		expect(() =>
			buildXlsx([{ name: "S", rows: [[{ date: "tomorrow" }]] }]),
		).toThrow(/A1/);
		expect(() =>
			buildXlsx([{ name: "S", rows: [["x".repeat(40_000)]] }]),
		).toThrow(/32767/);
	});

	it("strips characters XML cannot hold", async () => {
		const read = await roundTrip(
			"c.xlsx",
			buildXlsx([{ name: "S", rows: [["a\u0000b\u0007c"]] }]),
		);
		expect(read.text).toContain("abc");
	});

	it("handles empty sheets", async () => {
		const read = await roundTrip(
			"e.xlsx",
			buildXlsx([{ name: "Empty", rows: [] }]),
		);
		expect(read.sheets?.[0]?.name).toBe("Empty");
	});
});

describe("buildDocx", () => {
	it("is read back with headings, lists, a table and formatting marks", async () => {
		const read = await roundTrip(
			"t.docx",
			buildDocx([
				{ type: "title", text: "Quarterly update" },
				{ type: "heading", text: "Summary", level: 1 },
				{
					type: "paragraph",
					text: "Revenue grew **12%** & costs fell.\nSecond line.",
				},
				{ type: "bullets", items: ["First point", "Second <point>"] },
				{ type: "numbered", items: ["Alpha", "Beta"] },
				{ type: "numbered", items: ["Again one"] },
				{
					type: "table",
					rows: [["Region", "Sales"], ["EMEA", "10"], ["APAC"]],
				},
				{ type: "pageBreak" },
				{ type: "heading", text: "Details", level: 2 },
			]),
		);
		expect(read.kind).toBe("docx");
		for (const text of [
			"Quarterly update",
			"Summary",
			"Revenue grew",
			"12%",
			"Second line.",
			"First point",
			"Second <point>",
			"Alpha",
			"Again one",
			"EMEA",
			"Details",
		])
			expect(read.text).toContain(text);
		expect(read.text).not.toContain("**");
	});

	it("rejects an empty table and too many blocks", () => {
		expect(() => buildDocx([{ type: "table", rows: [] }])).toThrow(
			/at least one row/,
		);
		expect(() =>
			buildDocx(
				Array.from({ length: 5001 }, () => ({
					type: "paragraph" as const,
					text: "x",
				})),
			),
		).toThrow(/at most/);
	});

	it("numbers each list from 1", () => {
		const bytes = buildDocx([
			{ type: "numbered", items: ["a"] },
			{ type: "numbered", items: ["b"] },
		]);
		const numbering = new ZipArchive(bytes).text("word/numbering.xml") ?? "";
		expect((numbering.match(/<w:num w:numId/g) ?? []).length).toBe(3);
	});
});

describe("readFolder", () => {
	async function fixtures() {
		await writeFile(
			join(dir, "old.docx"),
			buildDocx([{ type: "paragraph", text: "Old memo about hiring" }]),
		);
		await writeFile(
			join(dir, "sales.xlsx"),
			buildXlsx([
				{
					name: "Q1",
					rows: [
						["Region", "Total"],
						["EMEA", 5],
					],
				},
			]),
		);
		await writeFile(join(dir, "notes.txt"), "not a document");
		await writeFile(join(dir, "broken.pdf"), "this is not a pdf");
		await writeFile(join(dir, "~$lock.docx"), "office lock file");
		await mkdir(join(dir, "sub"));
		await writeFile(
			join(dir, "sub", "deep.docx"),
			buildDocx([{ type: "paragraph", text: "Deep file" }]),
		);
		const past = new Date(Date.now() - 86_400_000 * 30);
		await utimes(join(dir, "old.docx"), past, past);
	}

	it("reads each document, newest first, and counts other files", async () => {
		await fixtures();
		const result = await readFolder(dir);
		const names = result.files.map((f) => f.path);
		expect(names).not.toContain("sub/deep.docx");
		expect(names).not.toContain("~$lock.docx");
		expect(names.indexOf("old.docx")).toBe(names.length - 1);
		expect(result.text).toContain("Old memo about hiring");
		expect(result.text).toContain("EMEA");
		expect(result.text).toMatch(/Q1 \(\d+ rows\)/);
		expect(result.files.find((f) => f.path === "broken.pdf")?.status).toBe(
			"failed",
		);
		expect(result.text).toContain("could not be read");
		expect(result.notes.join(" ")).toMatch(
			/1 other file not read \(\.txt ×1\)/,
		);
	});

	it("looks in sub-folders only when asked", async () => {
		await fixtures();
		expect(
			(await readFolder(dir, { recursive: true })).files.map((f) => f.path),
		).toContain("sub/deep.docx");
	});

	it("stays inside the character budget and says what it left out", async () => {
		for (let i = 0; i < 12; i++)
			await writeFile(
				join(dir, `d${i}.docx`),
				buildDocx([
					{ type: "paragraph", text: `Doc ${i} ${"lorem ipsum ".repeat(400)}` },
				]),
			);
		const result = await readFolder(dir, { maxChars: 3000, maxFiles: 10 });
		expect(result.files).toHaveLength(10);
		expect(result.text.length).toBeLessThan(3000 + 10 * 400);
		expect(result.notes.join(" ")).toMatch(/2 older documents were not read/);
		expect(result.text).toContain("excerpt only");
	});

	it("lists without reading text in list mode", async () => {
		await fixtures();
		const result = await readFolder(dir, { detail: "list" });
		expect(result.text).toContain("sales.xlsx");
		expect(result.text).not.toContain("EMEA");
		expect(result.text).toContain("Q1 (");
	});

	it("does not follow symbolic links", async () => {
		await fixtures();
		const outside = await mkdtemp(join(tmpdir(), "outside-"));
		try {
			await writeFile(
				join(outside, "secret.docx"),
				buildDocx([{ type: "paragraph", text: "secret" }]),
			);
			await symlink(outside, join(dir, "link"));
			await symlink(join(outside, "secret.docx"), join(dir, "linked.docx"));
			const result = await readFolder(dir, { recursive: true });
			expect(result.text).not.toContain("secret");
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	it("explains an empty folder and refuses a file or missing path", async () => {
		expect((await readFolder(dir)).notes[0]).toMatch(/No spreadsheets/);
		await writeFile(
			join(dir, "f.docx"),
			buildDocx([{ type: "paragraph", text: "x" }]),
		);
		await expect(readFolder(join(dir, "f.docx"))).rejects.toThrow(
			/not a folder/,
		);
		await expect(readFolder(join(dir, "nope"))).rejects.toThrow(
			/folder not found/,
		);
	});
});
