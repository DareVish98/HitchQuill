import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { oneLineName, readFolder } from "../src/documents/folder.js";
import {
	buildDocx,
	extractPdfText,
	readDocument,
	ZipArchive,
} from "../src/documents/index.js";
import { contentRuns } from "../src/documents/pdf-content.js";
import { parseToUnicode } from "../src/documents/pdf-fonts.js";
import { Parser, ReadBudget } from "../src/documents/pdf-parser.js";
import { glyphToUnicode } from "../src/documents/pdf-truetype.js";
import { maxOf, pushAll } from "../src/documents/util.js";
import { analyseFormat, formatSerial } from "../src/documents/xlsx.js";
import { buildXlsx, excelSerial } from "../src/documents/xlsx-write.js";
import { PartTooLarge, parseTree, sideTree } from "../src/documents/xml.js";
import { writeZip } from "../src/documents/zip-write.js";

/* Crafted inputs from a security review of the document readers: each one used
 * to hang, exhaust memory or abort the whole read. They must finish quickly
 * and either read what they can or say clearly that they cannot. */

let dir = "";
beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "doc-limits-"));
});
afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

const timed = <T>(run: () => T): { value: T; ms: number } => {
	const started = Date.now();
	const value = run();
	return { value, ms: Date.now() - started };
};

/** A PDF from object bodies (strings, or [dictionary, stream]). */
function pdf(objects: Record<number, string | [string, Buffer | string]>) {
	let out = "%PDF-1.4\n";
	for (const [id, body] of Object.entries(objects)) {
		if (typeof body === "string") out += `${id} 0 obj\n${body}\nendobj\n`;
		else {
			const data = Buffer.isBuffer(body[1])
				? body[1].toString("latin1")
				: body[1];
			out += `${id} 0 obj\n<< ${body[0]} /Length ${data.length} >>\nstream\n${data}\nendstream\nendobj\n`;
		}
	}
	return Buffer.from(`${out}trailer\n<< /Root 1 0 R >>\n%%EOF\n`, "latin1");
}

describe("PDF parsing is bounded", () => {
	it("does not rescan to the end of the file from every unterminated object", () => {
		const bytes = Buffer.from(`%PDF-1.4\n${"1 0 obj (\n".repeat(20_000)}`);
		const { ms } = timed(() => extractPdfText(bytes));
		// 12 seconds before the fix; milliseconds after.
		expect(ms).toBeLessThan(3000);
	}, 30_000);

	it("does not rescan for a missing endstream from every stream", () => {
		const bytes = Buffer.from(
			`%PDF-1.4\n${"1 0 obj\n<< /Length 5 >>\nstream\nabc".repeat(20_000)}`,
		);
		const { ms } = timed(() => extractPdfText(bytes));
		expect(ms).toBeLessThan(3000);
	}, 30_000);

	it("survives a page tree that loops or shares its children", () => {
		const looping = pdf({
			1: "<< /Type /Catalog /Pages 2 0 R >>",
			2: "<< /Type /Pages /Kids [2 0 R 2 0 R] /Count 2 >>",
		});
		expect(timed(() => extractPdfText(looping)).ms).toBeLessThan(2000);
		// Forty levels, each listing the next twice: 2^40 visits without a memory.
		const objects: Record<number, string> = {
			1: "<< /Type /Catalog /Pages 2 0 R >>",
		};
		for (let level = 2; level < 42; level++)
			objects[level] =
				`<< /Type /Pages /Kids [${level + 1} 0 R ${level + 1} 0 R] >>`;
		objects[42] = "<< /Type /Page >>";
		const shared = pdf(objects);
		const { value, ms } = timed(() => extractPdfText(shared));
		expect(ms).toBeLessThan(2000);
		expect(value.pageCount).toBe(1);
	}, 30_000);

	it("does not blow up on a form that draws itself many times", () => {
		const resources = "/Resources << /XObject << /X1 5 0 R >> >>";
		const bytes = pdf({
			1: "<< /Type /Catalog /Pages 2 0 R >>",
			2: "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
			3: `<< /Type /Page /Parent 2 0 R /Contents 4 0 R ${resources} >>`,
			4: ["", "/X1 Do"],
			5: [`/Type /XObject /Subtype /Form ${resources}`, "/X1 Do ".repeat(80)],
		});
		const { value, ms } = timed(() => extractPdfText(bytes));
		// 28 seconds and then "Maximum call stack size exceeded" before the fix.
		expect(ms).toBeLessThan(2000);
		expect(value.pageCount).toBe(1);
	}, 60_000);

	it("reads pages that share one huge content stream only once", () => {
		const blank = deflateSync(Buffer.alloc(20 * 1024 * 1024, 32));
		const objects: Record<number, string | [string, Buffer | string]> = {
			1: "<< /Type /Catalog /Pages 2 0 R >>",
			2: `<< /Type /Pages /Kids [${Array.from({ length: 100 }, (_, i) => `${10 + i} 0 R`).join(" ")}] >>`,
			4: ["/Filter /FlateDecode", blank],
		};
		for (let i = 0; i < 100; i++)
			objects[10 + i] = "<< /Type /Page /Contents 4 0 R /Resources << >> >>";
		const bytes = pdf(objects);
		const { value, ms } = timed(() => extractPdfText(bytes));
		expect(value.pageCount).toBe(100);
		// Every page used to decode and parse the stream again (0.7 s each).
		expect(ms).toBeLessThan(8000);
	}, 60_000);

	it("does not take quadratic time on a huge run of digits", () => {
		const { ms } = timed(() => new Parser(`${"1".repeat(200_000)}a`).value(0));
		expect(ms).toBeLessThan(500);
	});

	it("stops scanning once a content stream of unterminated strings has cost too much", () => {
		const content = "( ".repeat(50_000);
		const { value, ms } = timed(() =>
			contentRuns(content, { fontFor: () => undefined }),
		);
		expect(ms).toBeLessThan(3000);
		expect(value.lost).toBe(true);
	}, 30_000);

	it("a read budget stays exceeded once a limit is reached", () => {
		const budget = new ReadBudget(10_000, 1000);
		expect(budget.exceeded()).toBe(false);
		budget.charge(2000);
		expect(budget.exceeded()).toBe(true);
		expect(budget.stopped).toMatch(/more data/);
		const late = new ReadBudget(5, 1e9, Date.now() - 1000);
		expect(late.exceeded()).toBe(true);
		expect(late.stopped).toMatch(/stopped after/);
	});

	it("says so when a limit cut the read short", () => {
		const bytes = pdf({
			1: "<< /Type /Catalog /Pages 2 0 R >>",
			2: "<< /Type /Pages /Kids [3 0 R] >>",
			3: "<< /Type /Page /Contents 4 0 R >>",
			4: ["", "BT ET"],
		});
		const read = extractPdfText(bytes, { timeBudgetMs: -1 });
		expect(read.incomplete).toMatch(/stopped after/);
	});
});

describe("font maps are capped", () => {
	it("does not expand a few kilobytes of ranges into millions of entries", () => {
		const hex = (n: number) => n.toString(16).padStart(8, "0");
		let cmap = "beginbfrange\n";
		for (let n = 0; n < 200; n++)
			cmap += `<${hex(n * 65_536)}> <${hex(n * 65_536 + 65_535)}> <0041>\n`;
		cmap += "endbfrange";
		const { value, ms } = timed(() => parseToUnicode(cmap));
		// 533 MB for a hundred ranges, a RangeError for more, before the fix.
		expect(value.map.size).toBeLessThanOrEqual(200_000);
		expect(ms).toBeLessThan(3000);
	}, 30_000);

	it("does not expand a TrueType cmap of huge groups", () => {
		const groups = 200;
		const cmap = Buffer.alloc(12 + 16 + groups * 12);
		cmap.writeUInt16BE(0, 0);
		cmap.writeUInt16BE(1, 2);
		cmap.writeUInt16BE(3, 4);
		cmap.writeUInt16BE(10, 6);
		cmap.writeUInt32BE(12, 8);
		cmap.writeUInt16BE(12, 12);
		cmap.writeUInt32BE(16 + groups * 12, 16);
		cmap.writeUInt32BE(groups, 24);
		for (let g = 0; g < groups; g++) {
			const at = 28 + g * 12;
			cmap.writeUInt32BE(0x20 + g * 0x10000, at);
			cmap.writeUInt32BE(0x20 + g * 0x10000 + 0xffff, at + 4);
			cmap.writeUInt32BE(1 + g * 0x10000, at + 8);
		}
		const header = Buffer.alloc(12 + 16);
		header.writeUInt32BE(0x00010000, 0);
		header.writeUInt16BE(1, 4);
		header.write("cmap", 12, "latin1");
		header.writeUInt32BE(28, 20);
		header.writeUInt32BE(cmap.length, 24);
		const { ms } = timed(() => glyphToUnicode(Buffer.concat([header, cmap])));
		// 2 GB of memory before the fix.
		expect(ms).toBeLessThan(5000);
	}, 30_000);

	it("max and push helpers take any number of items", () => {
		const big = Array.from({ length: 1_000_000 }, (_, i) => i);
		expect(maxOf(big)).toBe(999_999);
		expect(maxOf([], 7)).toBe(7);
		const target: number[] = [];
		pushAll(target, big);
		expect(target.length).toBe(1_000_000);
	});
});

describe("zip and XML limits", () => {
	/** A copy of `zip` with `change` called on each central directory entry. */
	function patched(
		zip: Buffer,
		change: (copy: Buffer, entry: number, index: number) => void,
	): Buffer {
		const copy = Buffer.from(zip);
		const end = copy.length - 22;
		let at = copy.readUInt32LE(end + 16);
		const count = copy.readUInt16LE(end + 10);
		for (let index = 0; index < count; index++) {
			change(copy, at, index);
			at +=
				46 +
				copy.readUInt16LE(at + 28) +
				copy.readUInt16LE(at + 30) +
				copy.readUInt16LE(at + 32);
		}
		return copy;
	}

	it("refuses parts that start at the same place", () => {
		const zip = writeZip(
			Array.from({ length: 4 }, (_, i) => ({
				name: `xl/worksheets/sheet${i}.xml`,
				data: "x".repeat(1000),
			})),
		);
		const first = zip.readUInt32LE(zip.readUInt32LE(zip.length - 22 + 16) + 42);
		const lying = patched(zip, (copy, entry) =>
			copy.writeUInt32LE(first, entry + 42),
		);
		expect(() => new ZipArchive(lying)).toThrow(/overlapping/);
		expect(() => new ZipArchive(zip)).not.toThrow();
	});

	it("never inflates more than a part says it holds", () => {
		const zip = writeZip([{ name: "a.xml", data: Buffer.alloc(5_000_000) }]);
		const copy = patched(zip, (bytes, entry) =>
			bytes.writeUInt32LE(10, entry + 24),
		);
		const archive = new ZipArchive(copy);
		expect(() => archive.read("a.xml")).toThrow(/damaged|too large|more data/);
		// An honest archive still reads.
		expect(new ZipArchive(zip).read("a.xml")?.length).toBe(5_000_000);
	});

	it("refuses a tree with too many nodes or too many characters", () => {
		expect(() =>
			parseTree("<a/>".repeat(10), { maxChars: 1000, maxNodes: 5 }),
		).toThrow(PartTooLarge);
		expect(() =>
			parseTree("<a/>".repeat(10), { maxChars: 10, maxNodes: 100 }),
		).toThrow(PartTooLarge);
		expect(parseTree("<a><b/></a>").children.length).toBe(1);
		// A side part (styles, comments) too big to read is left out, not fatal.
		expect(sideTree(`<a>${"<b/>".repeat(2_700_000)}</a>`)).toBeUndefined();
		expect(sideTree("<a><b/></a>")).toBeDefined();
	}, 60_000);

	it("reads a Word file whose styles part is far too large, without it", async () => {
		const base = new ZipArchive(buildDocx([{ type: "title", text: "Hello" }]));
		const entries = base
			.names()
			.filter((name) => name !== "word/styles.xml")
			.map((name) => ({ name, data: base.read(name) as Buffer }));
		entries.push({
			name: "word/styles.xml",
			data: Buffer.from(`<w:styles>${"<a/>".repeat(3_000_000)}</w:styles>`),
		});
		const path = join(dir, "big-styles.docx");
		await writeFile(path, writeZip(entries));
		const read = await readDocument(path, { maxChars: 2000 });
		expect(read.text).toContain("Hello");
	}, 60_000);

	it("keeps going when a list level is nonsense or comment ranges never close", async () => {
		const W =
			'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
		const list = (level: string, text: string) =>
			`<w:p><w:pPr><w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="1"/></w:numPr></w:pPr><w:r><w:t>${text}</w:t></w:r></w:p>`;
		const open = Array.from(
			{ length: 30_000 },
			(_, i) =>
				`<w:p><w:commentRangeStart w:id="${i}"/><w:r><w:t>x</w:t></w:r></w:p>`,
		).join("");
		const document = `<w:document ${W}><w:body>${list("-1", "AAA")}${list("4294967295", "BBB")}${open}</w:body></w:document>`;
		const numbering = `<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num></w:numbering>`;
		const base = new ZipArchive(buildDocx([{ type: "title", text: "x" }]));
		const entries = base
			.names()
			.filter(
				(name) => name !== "word/document.xml" && name !== "word/numbering.xml",
			)
			.map((name) => ({ name, data: base.read(name) as Buffer }));
		entries.push({ name: "word/document.xml", data: Buffer.from(document) });
		entries.push({ name: "word/numbering.xml", data: Buffer.from(numbering) });
		const path = join(dir, "lists.docx");
		await writeFile(path, writeZip(entries));
		const started = Date.now();
		const read = await readDocument(path, { maxChars: 4000 });
		expect(read.text).toContain("AAA");
		expect(read.text).toContain("BBB");
		// Four seconds for 20,000 ranges before the fix, hours for a big file.
		expect(Date.now() - started).toBeLessThan(3000);
	}, 60_000);

	it("orders slides by the relationship id even when it is written first", async () => {
		const NS =
			'xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
		const slide = (text: string) =>
			`<p:sld ${NS}><p:cSld><p:spTree><p:sp><p:nvSpPr><p:cNvPr id="1" name="t"/><p:cNvSpPr/><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>${text}</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>`;
		const rel = (id: string, file: string) =>
			`<Relationship Id="${id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/${file}"/>`;
		const path = join(dir, "order.pptx");
		await writeFile(
			path,
			writeZip([
				{
					name: "ppt/presentation.xml",
					data: `<p:presentation ${NS}><p:sldIdLst><p:sldId r:id="rId2" id="256"/><p:sldId r:id="rId1" id="257"/></p:sldIdLst></p:presentation>`,
				},
				{
					name: "ppt/_rels/presentation.xml.rels",
					data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rel("rId1", "slide1.xml")}${rel("rId2", "slide2.xml")}</Relationships>`,
				},
				{ name: "ppt/slides/slide1.xml", data: slide("FIRST FILE") },
				{ name: "ppt/slides/slide2.xml", data: slide("SECOND FILE") },
			]),
		);
		const read = await readDocument(path, { maxChars: 2000 });
		// Slide 1 of the deck is the one rId2 names: slide2.xml.
		expect(read.text.indexOf("SECOND FILE")).toBeGreaterThanOrEqual(0);
		expect(read.text.indexOf("SECOND FILE")).toBeLessThan(
			read.text.indexOf("FIRST FILE"),
		);
	});
});

describe("spreadsheet limits", () => {
	it("shows a date-styled number that is not a date as the number", () => {
		const format = { date: true, time: false, elapsed: false };
		expect(formatSerial(1_000_000_000_000, format, false)).toBe(
			"1000000000000",
		);
		expect(formatSerial(3_000_000, format, false)).toBe("3000000");
		expect(formatSerial(45_000, format, false)).toBe("2023-03-15");
	});

	it("does not spend quadratic time on a long number format", () => {
		const { value, ms } = timed(() => analyseFormat("[".repeat(200_000)));
		expect(value).toBeUndefined();
		// 26 seconds for 200,000 characters before the fix.
		expect(ms).toBeLessThan(300);
	});
});

describe("folder summaries", () => {
	it("writes a file name on one line, whatever it contains", async () => {
		expect(oneLineName("a\nb\r\n## c d")).toBe("a b ## c d");
		const folder = join(dir, "names");
		await rm(folder, { recursive: true, force: true });
		const { mkdir } = await import("node:fs/promises");
		await mkdir(folder);
		await writeFile(
			join(folder, "x\n## injected heading.docx"),
			buildDocx([{ type: "title", text: "Hello" }]),
		);
		const summary = await readFolder(folder);
		const headings = summary.text
			.split("\n")
			.filter((l) => l.startsWith("## "));
		expect(headings).toHaveLength(1);
		expect(headings[0]).not.toContain("\n");
	});
});

describe("workbook writing is checked", () => {
	it("refuses dates that do not exist, with or without a time zone", () => {
		expect(() => excelSerial("2026-02-31T10:00:00Z")).toThrow(/real date/);
		expect(() => excelSerial("2026-02-31")).toThrow(/real date/);
		expect(() => excelSerial("2026-01-01T10:99:00Z")).toThrow(/time/);
		expect(() => excelSerial("2026-01-01T10:00:61")).toThrow(/time/);
		expect(() => excelSerial("2026-01-01T24:00:00")).toThrow(/time/);
	});

	it("counts 1900 the way Excel does", () => {
		expect(excelSerial("1900-01-01").serial).toBe(1);
		expect(excelSerial("1900-02-28").serial).toBe(59);
		expect(excelSerial("1900-03-01").serial).toBe(61);
		expect(excelSerial("2026-07-15").serial).toBe(46_218);
	});

	it("refuses a formula value that is not a number and unusable sheet names", () => {
		const bad =
			(name: string, rows: Parameters<typeof buildXlsx>[0][0]["rows"]) => () =>
				buildXlsx([{ name, rows }]);
		expect(bad("S", [[{ formula: "A1", value: Number.NaN }]])).toThrow(
			/finite/,
		);
		expect(bad("History", [["a"]])).toThrow(/History/);
		expect(bad("history", [["a"]])).toThrow(/History/);
		expect(bad("a\u0001b", [["a"]])).toThrow(/control/);
		expect(bad("Fine", [["a"]])).not.toThrow();
	});
});
