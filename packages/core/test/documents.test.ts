import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	DEFAULT_ZIP_LIMITS,
	documentKind,
	extractPdfText,
	readDocument,
	ZipArchive,
} from "../src/documents/index.js";
import {
	contentText,
	parseToUnicode,
	readWithPdfKit,
	renderPdf,
} from "../src/documents/pdf.js";
import {
	analyseFormat,
	columnLetters,
	columnNumber,
	formatNumber,
	formatSerial,
	parseRange,
} from "../src/documents/xlsx.js";
import {
	elements,
	find,
	parseTree,
	textOf,
	tokenize,
} from "../src/documents/xml.js";

/* A tiny zip writer and builders for the files the document reader opens. */

const TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

export function crc32(data: Buffer): number {
	let crc = 0xffffffff;
	for (const byte of data)
		crc = (TABLE[(crc ^ byte) & 0xff] as number) ^ (crc >>> 8);
	return (crc ^ 0xffffffff) >>> 0;
}

export type ZipPart = {
	name: string;
	data: string | Buffer;
	method?: "stored" | "deflate";
	/** Overrides for building deliberately odd files. */
	declaredSize?: number;
	flags?: number;
};

export function zip(parts: ZipPart[]): Buffer {
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;
	for (const part of parts) {
		const raw = Buffer.from(part.data);
		const deflated = part.method !== "stored";
		const body = deflated ? deflateRawSync(raw) : raw;
		const name = Buffer.from(part.name);
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(part.flags ?? 0, 6);
		local.writeUInt16LE(deflated ? 8 : 0, 8);
		local.writeUInt16LE(0, 10);
		local.writeUInt16LE(0x21, 12);
		local.writeUInt32LE(crc32(raw), 14);
		local.writeUInt32LE(body.length, 18);
		local.writeUInt32LE(raw.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28);
		locals.push(local, name, body);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02014b50, 0);
		central.writeUInt16LE(20, 4);
		central.writeUInt16LE(20, 6);
		central.writeUInt16LE(part.flags ?? 0, 8);
		central.writeUInt16LE(deflated ? 8 : 0, 10);
		central.writeUInt16LE(0, 12);
		central.writeUInt16LE(0x21, 14);
		central.writeUInt32LE(crc32(raw), 16);
		central.writeUInt32LE(body.length, 20);
		central.writeUInt32LE(part.declaredSize ?? raw.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);
		offset += 30 + name.length + body.length;
	}
	const directory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(parts.length, 8);
	end.writeUInt16LE(parts.length, 10);
	end.writeUInt32LE(directory.length, 12);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, directory, end]);
}

const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
const MAIN = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const REL =
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships";

/* ---------- xlsx ---------- */

export type SheetSpec = {
	name: string;
	xml: string;
	hidden?: boolean;
	extra?: ZipPart[];
};

export function xlsx(options: {
	sheets: SheetSpec[];
	sharedStrings?: string[];
	styles?: string;
	date1904?: boolean;
	extra?: ZipPart[];
}): Buffer {
	const parts: ZipPart[] = [
		{
			name: "[Content_Types].xml",
			data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
		},
		{
			name: "xl/workbook.xml",
			data: `${XML}<workbook xmlns="${MAIN}" xmlns:r="${REL}"><workbookPr${options.date1904 ? ' date1904="1"' : ""}/><sheets>${options.sheets
				.map(
					(sheet, index) =>
						`<sheet name="${sheet.name}" sheetId="${index + 1}"${sheet.hidden ? ' state="hidden"' : ""} r:id="rId${index + 1}"/>`,
				)
				.join("")}</sheets></workbook>`,
		},
		{
			name: "xl/_rels/workbook.xml.rels",
			data: `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${options.sheets
				.map(
					(_, index) =>
						`<Relationship Id="rId${index + 1}" Type="${REL}/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`,
				)
				.join("")}</Relationships>`,
		},
		...options.sheets.map((sheet, index) => ({
			name: `xl/worksheets/sheet${index + 1}.xml`,
			data: `${XML}<worksheet xmlns="${MAIN}">${sheet.xml}</worksheet>`,
		})),
		...options.sheets.flatMap((sheet) => sheet.extra ?? []),
		...(options.extra ?? []),
	];
	if (options.sharedStrings)
		parts.push({
			name: "xl/sharedStrings.xml",
			data: `${XML}<sst xmlns="${MAIN}">${options.sharedStrings.map((text) => `<si>${text.startsWith("<") ? text : `<t>${text}</t>`}</si>`).join("")}</sst>`,
		});
	if (options.styles)
		parts.push({
			name: "xl/styles.xml",
			data: `${XML}<styleSheet xmlns="${MAIN}">${options.styles}</styleSheet>`,
		});
	return zip(parts);
}

/** A sheet row: cells given as ready-made <c> elements. */
export const row = (number: number, ...cells: string[]) =>
	`<row r="${number}">${cells.join("")}</row>`;

/** Days from 1899-12-30 to a date, the way Excel numbers them. */
export const serial = (year: number, month: number, day: number) =>
	Math.round(
		(Date.UTC(year, month - 1, day) - Date.UTC(1899, 11, 30)) / 86_400_000,
	);

/* ---------- docx ---------- */

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

export function docx(options: {
	body: string;
	styles?: string;
	numbering?: string;
	comments?: string;
}): Buffer {
	const parts: ZipPart[] = [
		{
			name: "[Content_Types].xml",
			data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
		},
		{
			name: "word/document.xml",
			data: `${XML}<w:document xmlns:w="${W}"><w:body>${options.body}</w:body></w:document>`,
		},
	];
	if (options.styles)
		parts.push({
			name: "word/styles.xml",
			data: `${XML}<w:styles xmlns:w="${W}">${options.styles}</w:styles>`,
		});
	if (options.numbering)
		parts.push({
			name: "word/numbering.xml",
			data: `${XML}<w:numbering xmlns:w="${W}">${options.numbering}</w:numbering>`,
		});
	if (options.comments)
		parts.push({
			name: "word/comments.xml",
			data: `${XML}<w:comments xmlns:w="${W}">${options.comments}</w:comments>`,
		});
	return zip(parts);
}

export const run = (text: string) =>
	`<w:r><w:t xml:space="preserve">${text}</w:t></w:r>`;
export const para = (inner: string, properties = "") =>
	`<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ""}${inner}</w:p>`;

/* ---------- pptx ---------- */

const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const P = "http://schemas.openxmlformats.org/presentationml/2006/main";

export const shape = (text: string[], placeholder?: string) =>
	`<p:sp><p:nvSpPr><p:cNvPr id="2" name="s"/><p:cNvSpPr/><p:nvPr>${placeholder ? `<p:ph type="${placeholder}"/>` : ""}</p:nvPr></p:nvSpPr><p:spPr/><p:txBody><a:bodyPr/>${text
		.map((line) => `<a:p><a:r><a:t>${line}</a:t></a:r></a:p>`)
		.join("")}</p:txBody></p:sp>`;

export const slideXml = (inner: string) =>
	`${XML}<p:sld xmlns:a="${A}" xmlns:p="${P}"><p:cSld><p:spTree>${inner}</p:spTree></p:cSld></p:sld>`;

export function pptx(options: {
	/** slide file number → xml, in the order they appear in the deck. */
	slides: Array<{ file: number; xml: string; notes?: string[] }>;
	/** Omit the presentation part, to test the numeric fallback. */
	noPresentation?: boolean;
}): Buffer {
	const parts: ZipPart[] = [
		{
			name: "[Content_Types].xml",
			data: `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`,
		},
	];
	if (!options.noPresentation) {
		parts.push(
			{
				name: "ppt/presentation.xml",
				data: `${XML}<p:presentation xmlns:p="${P}" xmlns:r="${REL}"><p:sldIdLst>${options.slides
					.map(
						(slide, index) =>
							`<p:sldId id="${256 + index}" r:id="rId${slide.file}"/>`,
					)
					.join("")}</p:sldIdLst></p:presentation>`,
			},
			{
				name: "ppt/_rels/presentation.xml.rels",
				data: `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${options.slides
					.map(
						(slide) =>
							`<Relationship Id="rId${slide.file}" Type="${REL}/slide" Target="slides/slide${slide.file}.xml"/>`,
					)
					.join("")}</Relationships>`,
			},
		);
	}
	for (const slide of options.slides) {
		parts.push({ name: `ppt/slides/slide${slide.file}.xml`, data: slide.xml });
		if (slide.notes) {
			parts.push(
				{
					name: `ppt/slides/_rels/slide${slide.file}.xml.rels`,
					data: `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${REL}/notesSlide" Target="../notesSlides/notesSlide${slide.file}.xml"/></Relationships>`,
				},
				{
					name: `ppt/notesSlides/notesSlide${slide.file}.xml`,
					data: slideXml(shape(slide.notes, "body")),
				},
			);
		}
	}
	return zip(parts);
}

/* ---------- pdf ---------- */

type PdfBody = string | { dict: string; data: Buffer };

/** A small valid PDF: objects numbered from 1, with a cross-reference table. */
export function pdf(objects: PdfBody[], trailerExtra = ""): Buffer {
	const chunks: Buffer[] = [Buffer.from("%PDF-1.4\n")];
	const offsets: number[] = [];
	let length = chunks[0]?.length ?? 0;
	objects.forEach((body, index) => {
		offsets.push(length);
		const text =
			typeof body === "string"
				? `${index + 1} 0 obj\n${body}\nendobj\n`
				: `${index + 1} 0 obj\n<< ${body.dict} /Length ${body.data.length} >>\nstream\n`;
		const head = Buffer.from(text, "latin1");
		chunks.push(head);
		length += head.length;
		if (typeof body !== "string") {
			const tail = Buffer.from("\nendstream\nendobj\n");
			chunks.push(body.data, tail);
			length += body.data.length + tail.length;
		}
	});
	const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets
		.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
		.join(
			"",
		)}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R ${trailerExtra}>>\nstartxref\n${length}\n%%EOF\n`;
	chunks.push(Buffer.from(xref));
	return Buffer.concat(chunks);
}

export const flate = (text: string) => deflateSync(Buffer.from(text, "latin1"));

/* ======================================================================== */

describe("which files are documents", () => {
	it("goes by extension, ignoring case", () => {
		expect(documentKind("/a/b.XLSX")).toBe("xlsx");
		expect(documentKind("report.xlsm")).toBe("xlsx");
		expect(documentKind("notes.docx")).toBe("docx");
		expect(documentKind("deck.PPTX")).toBe("pptx");
		expect(documentKind("paper.pdf")).toBe("pdf");
		expect(documentKind("data.csv")).toBeUndefined();
		expect(documentKind("legacy.doc")).toBeUndefined();
	});
});

/* ---------- spreadsheets ---------- */

const STYLES = `<numFmts count="2"><numFmt numFmtId="164" formatCode="yyyy\\-mm\\-dd\\ hh:mm"/><numFmt numFmtId="165" formatCode="0.00&quot;d&quot;"/></numFmts><cellXfs count="5"><xf numFmtId="0"/><xf numFmtId="2"/><xf numFmtId="14"/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs>`;
const DAY = serial(2026, 11, 7);

function workbook() {
	const data = `<dimension ref="A1:D4"/><sheetData>${[
		row(
			1,
			'<c r="A1" t="s"><v>0</v></c>',
			'<c r="B1" t="s"><v>1</v></c>',
			'<c r="C1" t="s"><v>2</v></c>',
			'<c r="D1" t="s"><v>3</v></c>',
		),
		row(
			2,
			'<c r="A2" t="inlineStr"><is><t>Widget</t></is></c>',
			'<c r="B2" s="1"><v>0.30000000000000004</v></c>',
			`<c r="C2" s="2"><v>${DAY}</v></c>`,
			`<c r="D2" s="3"><v>${DAY}.5</v></c>`,
		),
		row(
			3,
			'<c r="A3" t="b"><v>1</v></c>',
			'<c r="B3" t="e"><v>#DIV/0!</v></c>',
			`<c r="C3"><v>${DAY}</v></c>`,
			'<c r="D3" s="4"><v>3</v></c>',
		),
		row(
			4,
			'<c r="A4"><f>SUM(B2:B3)</f><v>0.3</v></c>',
			'<c r="B4" t="str"><f>CONCAT(A1,"x")</f><v>Namex</v></c>',
		),
	].join(
		"",
	)}</sheetData><mergeCells count="2"><mergeCell ref="A5:B5"/><mergeCell ref="C5:D5"/></mergeCells>`;
	const secret = `<sheetData>${row(1, '<c r="A1" t="inlineStr"><is><t>TOPSECRET</t></is></c>')}</sheetData>`;
	const radarRows = Array.from({ length: 300 }, (_, index) =>
		row(
			index + 1,
			`<c r="A${index + 1}" t="inlineStr"><is><t>line ${index + 1} ${"x".repeat(60)}</t></is></c>`,
			`<c r="B${index + 1}"><v>${index}</v></c>`,
		),
	).join("");
	return xlsx({
		sheets: [
			{ name: "Data", xml: data },
			{ name: "Secret", xml: secret, hidden: true },
			{ name: "Radar", xml: `<sheetData>${radarRows}</sheetData>` },
		],
		sharedStrings: [
			"Name",
			"Amount",
			"When",
			`<r><t>Rich </t></r><r><t>text</t></r><rPh sb="0" eb="1"><t>PHONETIC</t></rPh>`,
		],
		styles: STYLES,
	});
}

let folder: string;
async function save(name: string, bytes: Buffer): Promise<string> {
	const path = join(folder, name);
	await writeFile(path, bytes);
	return path;
}

beforeAll(async () => {
	folder = await mkdtemp(join(tmpdir(), "hitchquill-documents-"));
});
afterAll(async () => {
	await rm(folder, { recursive: true, force: true });
});

describe("reading a spreadsheet", () => {
	it("shows every visible sheet as a grid, with values in the form Excel shows them", async () => {
		const result = await readDocument(await save("book.xlsx", workbook()), {
			maxChars: 100_000,
		});
		expect(result.kind).toBe("xlsx");
		expect(result.text).toContain("## Sheet: Data (A1:D4, 4 rows)");
		expect(result.text).toContain("row | A | B | C | D");
		// Shared strings (with rich text runs, ignoring phonetic text), inline strings.
		expect(result.text).toContain("1 | Name | Amount | When | Rich text");
		expect(result.text).not.toContain("PHONETIC");
		expect(result.text).toContain(
			"2 | Widget | 0.3 | 2026-11-07 | 2026-11-07T12:00:00",
		);
		// A plain number in a General cell is not turned into a date.
		expect(result.text).toContain(`3 | TRUE | #DIV/0! | ${DAY} | 3`);
		expect(result.text).toContain(
			'4 | =SUM(B2:B3) → 0.3 | =CONCAT(A1,"x") → Namex',
		);
		expect(result.text).toContain("## Sheet: Radar");
		expect(result.text).not.toContain("TOPSECRET");
		expect(result.sheets?.map((s) => s.name)).toEqual(["Data", "Radar"]);
		expect(result.sheets?.[0]).toMatchObject({ rows: 4, dimension: "A1:D4" });
		expect(result.notes.join("\n")).toContain("Secret (hidden)");
		expect(result.notes.join("\n")).toContain("2 merged cell ranges");
	});

	it("picks a sheet by name (any case) or by number, even a hidden one", async () => {
		const path = await save("book.xlsx", workbook());
		const byName = await readDocument(path, {
			sheet: "radar",
			maxChars: 2_000,
		});
		expect(byName.sheets?.map((s) => s.name)).toEqual(["Radar"]);
		expect(byName.text).not.toContain("## Sheet: Data");
		const byNumber = await readDocument(path, { sheet: "2" });
		expect(byNumber.text).toContain("TOPSECRET");
		await expect(readDocument(path, { sheet: "Nope" })).rejects.toThrow(
			/no sheet "Nope".*Data, Secret, Radar/,
		);
	});

	it("shows only a requested range, with just its columns", async () => {
		const path = await save("book.xlsx", workbook());
		const result = await readDocument(path, { range: "B2:C3" });
		expect(result.text).toContain(
			"## Sheet: Data (A1:D4, 4 rows) — showing B2:C3",
		);
		expect(result.text).toContain("row | B | C");
		expect(result.text).toContain("2 | 0.3 | 2026-11-07");
		expect(result.text).not.toContain("Widget");
		expect(result.text).not.toContain("Namex");
		// A range without a sheet reads the first visible sheet only.
		expect(result.text).not.toContain("Radar");
		await expect(readDocument(path, { range: "B2-C3" })).rejects.toThrow(
			/not a range/,
		);
		await expect(readDocument(path, { range: "ZZZZ1:A2" })).rejects.toThrow(
			/not a range/,
		);
	});

	it("cuts long sheets at a row and tells the model how to read the rest", async () => {
		const path = await save("book.xlsx", workbook());
		const result = await readDocument(path, { sheet: "Radar", maxChars: 800 });
		expect(result.truncated).toBe(true);
		expect(result.text.length).toBeLessThanOrEqual(800);
		const notes = result.notes.join("\n");
		expect(notes).toMatch(
			/Sheet 'Radar' has [\d,]+ more rows; ask for a range such as A\d+:B\d+/,
		);
		expect(notes).toContain("cut at 800 characters");
		// Reading the later part by range works.
		const later = await readDocument(path, {
			sheet: "Radar",
			range: "A250:B252",
		});
		expect(later.text).toContain("250 | line 250");
		expect(later.truncated).toBe(false);
	});

	it("reads comments attached to a sheet", async () => {
		const sheet = `<sheetData>${row(1, '<c r="A1" t="inlineStr"><is><t>Cost</t></is></c>')}</sheetData>`;
		const bytes = xlsx({
			sheets: [
				{
					name: "Notes",
					xml: sheet,
					extra: [
						{
							name: "xl/worksheets/_rels/sheet1.xml.rels",
							data: `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${"http://schemas.openxmlformats.org/officeDocument/2006/relationships"}/comments" Target="../comments1.xml"/></Relationships>`,
						},
						{
							name: "xl/comments1.xml",
							data: `<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>Dana</author></authors><commentList><comment ref="A1" authorId="0"><text><r><t>Check this figure</t></r></text></comment></commentList></comments>`,
						},
					],
				},
			],
		});
		const result = await readDocument(await save("comments.xlsx", bytes));
		expect(result.text).toContain("Comments:");
		expect(result.text).toContain("- A1 (Dana): Check this figure");
	});

	it("uses the 1904 date system when the workbook says so", async () => {
		const sheet = `<sheetData>${row(1, '<c r="A1" s="1"><v>1</v></c>')}</sheetData>`;
		const bytes = xlsx({
			sheets: [{ name: "S", xml: sheet }],
			styles: `<cellXfs count="2"><xf numFmtId="0"/><xf numFmtId="14"/></cellXfs>`,
			date1904: true,
		});
		expect(
			(await readDocument(await save("d1904.xlsx", bytes))).text,
		).toContain("1 | 1904-01-02");
	});
});

describe("number formats", () => {
	it("tells dates and times from numbers", () => {
		expect(analyseFormat("yyyy-mm-dd")).toMatchObject({
			date: true,
			time: false,
		});
		expect(analyseFormat('dd/mm/yyyy "at" hh:mm')).toMatchObject({
			date: true,
			time: true,
		});
		expect(analyseFormat("h:mm:ss AM/PM")).toMatchObject({
			date: false,
			time: true,
		});
		expect(analyseFormat("[h]:mm")).toMatchObject({
			time: true,
			elapsed: true,
		});
		expect(analyseFormat("mmm-yy")).toMatchObject({ date: true });
		for (const code of [
			"General",
			"#,##0.00",
			"0.00E+00",
			"0%",
			'"Q"0',
			"@",
			'0.0" days"',
			"[Red]0.00",
		])
			expect(analyseFormat(code), code).toBeUndefined();
	});

	it("writes serial numbers as dates, with Excel's 1900 quirk", () => {
		const date = { date: true, time: false, elapsed: false };
		const both = { date: true, time: true, elapsed: false };
		expect(formatSerial(46333, date, false)).toBe("2026-11-07");
		expect(formatSerial(46333.75, both, false)).toBe("2026-11-07T18:00:00");
		expect(formatSerial(1, date, false)).toBe("1900-01-01");
		expect(formatSerial(61, date, false)).toBe("1900-03-01");
		expect(
			formatSerial(0.5, { date: false, time: true, elapsed: false }, false),
		).toBe("12:00:00");
		expect(
			formatSerial(1.5, { date: false, time: true, elapsed: true }, false),
		).toBe("36:00:00");
	});

	it("prints numbers without floating-point noise", () => {
		expect(formatNumber("0.30000000000000004")).toBe("0.3");
		expect(formatNumber("1234567")).toBe("1234567");
		expect(formatNumber("1E-07")).toBe("1e-7");
		expect(formatNumber("not a number")).toBe("not a number");
	});

	it("converts column letters both ways", () => {
		expect(columnNumber("A")).toBe(1);
		expect(columnNumber("AB")).toBe(28);
		expect(columnNumber("1")).toBe(0);
		expect(columnLetters(28)).toBe("AB");
		expect(columnLetters(16384)).toBe("XFD");
		expect(parseRange("D4:B2")).toEqual({
			minColumn: 2,
			minRow: 2,
			maxColumn: 4,
			maxRow: 4,
		});
		expect(parseRange("C3")).toEqual({
			minColumn: 3,
			minRow: 3,
			maxColumn: 3,
			maxRow: 3,
		});
	});
});

/* ---------- Word documents ---------- */

const STYLES_XML = `<w:style w:styleId="Heading1"><w:name w:val="heading 1"/></w:style><w:style w:styleId="Titel"><w:name w:val="Title"/></w:style><w:style w:styleId="Heading2"><w:name w:val="heading 2"/></w:style>`;
const NUMBERING_XML = `<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/></w:lvl></w:abstractNum><w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:numFmt w:val="decimal"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="decimal"/></w:lvl></w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num>`;
const list = (numId: number, level = 0) =>
	`<w:numPr><w:ilvl w:val="${level}"/><w:numId w:val="${numId}"/></w:numPr>`;

describe("reading a Word document", () => {
	const body = [
		para(run("Quarterly plan"), '<w:pStyle w:val="Titel"/>'),
		para(run("Goals"), '<w:pStyle w:val="Heading1"/>'),
		para(
			run("Ship the reader. ") +
				`<w:hyperlink r:id="x"><w:r><w:t>See docs</w:t></w:r></w:hyperlink>` +
				`<w:r><w:tab/><w:t>after tab</w:t><w:br/><w:t>next line</w:t></w:r>`,
		),
		para(run("First bullet"), list(1)),
		para(run("Second bullet"), list(1)),
		para(run("Step one"), list(2)),
		para(run("Sub step"), list(2, 1)),
		para(run("Step two"), list(2)),
		para(run("Cost "), ""),
		`<w:tbl><w:tr><w:tc><w:p><w:r><w:t>Item</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Cost | each</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:tcPr><w:gridSpan w:val="2"/></w:tcPr><w:p><w:r><w:t>Spans both</w:t></w:r></w:p></w:tc></w:tr></w:tbl>`,
		para(
			run("Keep this. ") +
				`<w:del w:id="9"><w:r><w:delText>Removed words. </w:delText></w:r></w:del>` +
				`<w:ins w:id="10"><w:r><w:t>Added words. </w:t></w:r></w:ins>` +
				`<w:commentRangeStart w:id="0"/>` +
				run("Anchored text") +
				`<w:commentRangeEnd w:id="0"/>` +
				`<w:r><w:commentReference w:id="0"/></w:r>`,
		),
	].join("");
	const comments = `<w:comment w:id="0" w:author="Priya" w:date="2026-11-05T10:00:00Z"><w:p><w:r><w:t>Is this the final wording?</w:t></w:r></w:p></w:comment>`;
	const file = () =>
		docx({ body, styles: STYLES_XML, numbering: NUMBERING_XML, comments });

	it("keeps headings, lists, tables and the text of tracked insertions", async () => {
		const result = await readDocument(await save("plan.docx", file()));
		expect(result.kind).toBe("docx");
		expect(result.text).toContain("# Quarterly plan");
		expect(result.text).toContain("# Goals");
		expect(result.text).toContain(
			"Ship the reader. See docs\tafter tab\nnext line",
		);
		expect(result.text).toContain("- First bullet\n- Second bullet");
		expect(result.text).toContain("1. Step one\n  1. Sub step\n2. Step two");
		expect(result.text).toContain(
			"| Item | Cost \\| each |\n| --- | --- |\n| Spans both |  |",
		);
		expect(result.text).toContain("Keep this. Added words. Anchored text");
		expect(result.text).not.toContain("Removed words");
		expect(result.notes.join("\n")).toContain("tracked changes");
	});

	it("lists the comments with who wrote them and the text they are on", async () => {
		const result = await readDocument(await save("plan.docx", file()));
		expect(result.text).toContain("## Comments");
		expect(result.text).toContain(
			'- Priya, 2026-11-05: "Is this the final wording?" — on: "Anchored text"',
		);
	});

	it("is cut at the limit with a note", async () => {
		const long = docx({
			body: Array.from({ length: 200 }, (_, i) =>
				para(run(`Paragraph number ${i} ${"word ".repeat(20)}`)),
			).join(""),
		});
		const result = await readDocument(await save("long.docx", long), {
			maxChars: 1_000,
		});
		expect(result.truncated).toBe(true);
		expect(result.text.length).toBeLessThanOrEqual(1_000);
		expect(result.notes.join("\n")).toContain("cut at 1,000 characters");
	});

	it("reads text that contains XML entities and character references", async () => {
		const result = await readDocument(
			await save(
				"entities.docx",
				docx({
					body: para(run("Tom &amp; Jerry &lt;3 &#65;&#x42; &unknown;")),
				}),
			),
		);
		expect(result.text).toBe("Tom & Jerry <3 AB &unknown;");
	});

	it("never expands entities declared in a DOCTYPE", async () => {
		const evil = zip([
			{ name: "[Content_Types].xml", data: "<Types/>" },
			{
				name: "word/document.xml",
				data: `<?xml version="1.0"?><!DOCTYPE d [<!ENTITY secret SYSTEM "file:///etc/passwd"><!ENTITY big "AAAA">]><w:document xmlns:w="${W}"><w:body><w:p><w:r><w:t>&secret;&big;</w:t></w:r></w:p></w:body></w:document>`,
			},
		]);
		const result = await readDocument(await save("evil.docx", evil));
		expect(result.text).toBe("&secret;&big;");
		expect(result.text).not.toContain("root:");
	});
});

/* ---------- slide decks ---------- */

describe("reading a slide deck", () => {
	const table = `<p:graphicFrame><a:graphic><a:graphicData><a:tbl><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Q</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>Sales</a:t></a:r></a:p></a:txBody></a:tc></a:tr><a:tr><a:tc><a:txBody><a:p><a:r><a:t>Q1</a:t></a:r></a:p></a:txBody></a:tc><a:tc><a:txBody><a:p><a:r><a:t>10</a:t></a:r></a:p></a:txBody></a:tc></a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>`;
	const deck = () =>
		pptx({
			// slide2.xml is first in the deck, slide1.xml second.
			slides: [
				{
					file: 2,
					xml: slideXml(
						shape(["Opening"], "title") + shape(["Point A", "Point B"]) + table,
					),
					notes: ["Say hello first"],
				},
				{
					file: 1,
					xml: slideXml(
						shape(["Second slide"], "title") + shape(["Only text"], "subTitle"),
					),
				},
				{ file: 3, xml: slideXml(shape(["Third"], "title")) },
			],
		});

	it("follows the deck's order, with notes and tables", async () => {
		const result = await readDocument(await save("deck.pptx", deck()));
		expect(result.kind).toBe("pptx");
		expect(result.pageCount).toBe(3);
		const first = result.text.indexOf("## Slide 1: Opening");
		const second = result.text.indexOf("## Slide 2: Second slide");
		expect(first).toBeGreaterThanOrEqual(0);
		expect(second).toBeGreaterThan(first);
		expect(result.text).toContain("- Point A\n- Point B");
		expect(result.text).toContain("| Q | Sales |\n| --- | --- |\n| Q1 | 10 |");
		expect(result.text).toContain("Notes: Say hello first");
		expect(result.text).toContain("Only text");
	});

	it("reads just the slides asked for, and says when one is missing", async () => {
		const path = await save("deck.pptx", deck());
		const result = await readDocument(path, { pages: "2-3,9" });
		expect(result.text).not.toContain("Opening");
		expect(result.text).toContain("## Slide 2: Second slide");
		expect(result.text).toContain("## Slide 3: Third");
		expect(result.notes.join("\n")).toContain("no slide 9");
		await expect(readDocument(path, { pages: "two" })).rejects.toThrow(
			/not a page list/,
		);
	});

	it("falls back to the numbered files when there is no slide list", async () => {
		const bytes = pptx({
			noPresentation: true,
			slides: [
				{ file: 10, xml: slideXml(shape(["Tenth"], "title")) },
				{ file: 2, xml: slideXml(shape(["Second"], "title")) },
			],
		});
		const result = await readDocument(await save("nolist.pptx", bytes));
		expect(result.text.indexOf("Second")).toBeLessThan(
			result.text.indexOf("Tenth"),
		);
	});
});

/* ---------- things that go wrong ---------- */

describe("files that cannot be read", () => {
	it("says so for an unsupported type and a missing file", async () => {
		await expect(readDocument(join(folder, "data.csv"))).rejects.toThrow(
			/cannot be read here/,
		);
		await expect(readDocument(join(folder, "missing.xlsx"))).rejects.toThrow(
			/file not found/,
		);
		await expect(readDocument(folder + "/")).rejects.toThrow();
	});

	it("says so for a file that is not a real spreadsheet", async () => {
		await expect(
			readDocument(
				await save("fake.xlsx", Buffer.from("just text, not a zip")),
			),
		).rejects.toThrow(/not a valid \.xlsx/);
		await expect(
			readDocument(
				await save(
					"cut.docx",
					Buffer.concat([Buffer.from("PK\x03\x04"), Buffer.alloc(40, 7)]),
				),
			),
		).rejects.toThrow(/not a valid \.docx/);
		// A zip with no workbook inside.
		await expect(
			readDocument(
				await save("empty.xlsx", zip([{ name: "hello.txt", data: "hi" }])),
			),
		).rejects.toThrow(/does not look like a spreadsheet/);
		await expect(
			readDocument(
				await save("empty.docx", zip([{ name: "hello.txt", data: "hi" }])),
			),
		).rejects.toThrow(/does not look like a Word document/);
		await expect(
			readDocument(
				await save("empty.pptx", zip([{ name: "hello.txt", data: "hi" }])),
			),
		).rejects.toThrow(/does not look like a presentation/);
	});

	it("says a password-protected file is password protected", async () => {
		const ole = Buffer.concat([
			Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]),
			Buffer.alloc(512),
		]);
		await expect(readDocument(await save("locked.xlsx", ole))).rejects.toThrow(
			/password protected/,
		);
		const encryptedEntry = zip([
			{ name: "xl/workbook.xml", data: "x", flags: 1 },
		]);
		await expect(
			readDocument(await save("locked2.xlsx", encryptedEntry)),
		).rejects.toThrow(/password protected/);
	});

	it("refuses a file over 50 MB without reading it", async () => {
		const path = join(folder, "huge.xlsx");
		await writeFile(path, "x");
		await truncate(path, 51 * 1024 * 1024);
		await expect(readDocument(path)).rejects.toThrow(
			/too large to read \(51 MB/,
		);
	});

	it("refuses a zip that claims to expand to far too much", async () => {
		const bomb = zip([
			{
				name: "xl/workbook.xml",
				data: "<workbook/>",
				declaredSize: 400 * 1024 * 1024,
			},
		]);
		await expect(readDocument(await save("bomb.xlsx", bomb))).rejects.toThrow(
			/too large|too much/,
		);
	});

	it("applies the limits it is given", () => {
		const many = zip([
			{ name: "a", data: "1" },
			{ name: "b", data: "2" },
		]);
		expect(
			() => new ZipArchive(many, { ...DEFAULT_ZIP_LIMITS, maxEntries: 1 }),
		).toThrow(/too many parts/);
		expect(
			() => new ZipArchive(many, { ...DEFAULT_ZIP_LIMITS, maxTotalBytes: 1 }),
		).toThrow(/too much data/);
		expect(
			() => new ZipArchive(many, { ...DEFAULT_ZIP_LIMITS, maxEntryBytes: 0 }),
		).toThrow(/too large/);
		const archive = new ZipArchive(many);
		expect(archive.names()).toEqual(["a", "b"]);
		expect(archive.text("a")).toBe("1");
		expect(archive.read("zzz")).toBeUndefined();
	});

	it("reads stored and deflated parts alike, and notices a damaged one", () => {
		const archive = new ZipArchive(
			zip([
				{ name: "stored.txt", data: "plain", method: "stored" },
				{ name: "deflated.txt", data: "squeezed ".repeat(100) },
			]),
		);
		expect(archive.text("stored.txt")).toBe("plain");
		expect(archive.text("deflated.txt")).toBe("squeezed ".repeat(100));
		const damaged = zip([{ name: "x.txt", data: "hello world ".repeat(50) }]);
		damaged[0] = 0; // the first local header no longer says what it is
		expect(() => new ZipArchive(damaged).read("x.txt")).toThrow(/damaged/);
	});
});

describe("the XML reader", () => {
	it("decodes entities and skips comments, processing instructions and CDATA safely", () => {
		const text: string[] = [];
		const names: string[] = [];
		tokenize(
			'<?xml version="1.0"?><!-- c --><a:r x="1 &amp; 2"><b/>one &lt; two<![CDATA[<raw>]]></a:r>',
			{
				open: (name, attributes) => names.push(`${name}:${attributes.x ?? ""}`),
				text: (value) => text.push(value),
			},
		);
		expect(names).toEqual(["r:1 & 2", "b:"]);
		expect(text.join("")).toBe("one < two<raw>");
	});

	it("builds a tree and finds things in it", () => {
		const tree = parseTree("<a><b id='1'>x</b><b id='2'><c>y</c></b></a>");
		expect(
			elements(find(tree, "a") as never, "b").map((n) => n.attributes.id),
		).toEqual(["1", "2"]);
		expect(textOf(tree)).toBe("xy");
		expect(find(tree, "c")?.children).toEqual(["y"]);
	});

	it("is not slow on adversarial input", () => {
		const nasty = `<a b="${"&".repeat(200_000)}">${"<".repeat(1)}${"x".repeat(1_000_000)}</a>`;
		const started = Date.now();
		try {
			tokenize(nasty, {});
		} catch {
			/* a malformed document may throw; it must not hang */
		}
		tokenize(`${"<a>".repeat(100)}${"</a>".repeat(100)}`, {});
		expect(() => tokenize("<a>".repeat(400), {})).toThrow(/nested too deeply/);
		expect(Date.now() - started).toBeLessThan(2_000);
	});
});

/* ---------- PDF ---------- */

const HELV = "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>";
const CMAP =
	"/CIDInit /ProcSet findresource begin 12 dict begin begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 2 beginbfchar <0001> <0048> <0002> <0069> endbfchar 1 beginbfrange <0003> <0005> <0041> endbfrange endcmap end end";

/** Two plain pages, one deflated page, a hex-string page, and a CID-font page. */
function samplePdf(): Buffer {
	return pdf([
		"<< /Type /Catalog /Pages 2 0 R >>",
		"<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R 6 0 R] /Count 4 >>",
		"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 7 0 R >> >> /Contents 8 0 R >>",
		"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 7 0 R >> >> /Contents 9 0 R >>",
		"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 7 0 R /F2 10 0 R >> >> /Contents [11 0 R 12 0 R] >>",
		"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F3 13 0 R >> >> /Contents 14 0 R >>",
		HELV,
		{
			dict: "",
			data: Buffer.from(
				"BT /F1 12 Tf 72 700 Td (Hello World) Tj 0 -14 Td (Second \\(line\\) \\101\\102) Tj ET",
			),
		},
		{
			dict: "/Filter /FlateDecode",
			data: flate("BT /F1 12 Tf 72 700 Td [(Flate) -300 (page)] TJ ET"),
		},
		"<< /Type /Font /Subtype /Type0 /BaseFont /X /Encoding /Identity-H /DescendantFonts [15 0 R] /ToUnicode 16 0 R >>",
		{
			dict: "",
			data: Buffer.from("BT /F1 12 Tf 72 700 Td <48656C6C6F> Tj ET"),
		},
		{
			dict: "/Filter /FlateDecode",
			data: flate("BT /F2 12 Tf 72 680 Td <00010002> Tj <000300040005> Tj ET"),
		},
		"<< /Type /Font /Subtype /Type0 /BaseFont /Y /Encoding /Identity-H /DescendantFonts [15 0 R] >>",
		{
			dict: "",
			data: Buffer.from("BT /F3 12 Tf 72 700 Td <0001000200030004> Tj ET"),
		},
		"<< /Type /Font /Subtype /CIDFontType2 /BaseFont /X >>",
		{ dict: "", data: Buffer.from(CMAP) },
	]);
}

describe("the PDF fallback reader", () => {
	it("reads plain, deflated, hex-string and ToUnicode text, page by page", () => {
		const extraction = extractPdfText(samplePdf());
		expect(extraction.pageCount).toBe(4);
		const [one, two, three, four] = extraction.pages.map((page) => page.text);
		// Two lines at ordinary leading read as one paragraph.
		expect(one).toBe("Hello World Second (line) AB");
		expect(two).toBe("Flate page");
		// Page 3 joins a hex string (Latin-1) and a ToUnicode CID font: "Hello" then "HiABC".
		expect(three).toContain("Hello");
		expect(three).toContain("HiABC");
		// Page 4 uses a CID font with no map, so its text cannot be decoded.
		expect(four).toBe("");
		expect(extraction.unreadablePages).toBe(1);
	});

	it("reads only the pages asked for", () => {
		const extraction = extractPdfText(samplePdf(), { pages: [2] });
		expect(extraction.pages.map((page) => page.number)).toEqual([2]);
		expect(extraction.pageCount).toBe(4);
	});

	it("finds pages packed inside an object stream", () => {
		const packed = [
			"<< /Type /Catalog /Pages 2 0 R >>",
			"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
			"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
		];
		let offset = 0;
		const header = packed
			.map((object, index) => {
				const entry = `${index + 1} ${offset} `;
				offset += object.length + 1;
				return entry;
			})
			.join("");
		const objectStream = flate(`${header}${packed.join("\n")}`);
		const content = Buffer.from("BT /F1 12 Tf 72 700 Td (Packed page) Tj ET");
		// Only the font, the content and the object stream are top-level objects.
		const file = Buffer.concat([
			Buffer.from(`%PDF-1.5\n4 0 obj\n${HELV}\nendobj\n`),
			Buffer.from(`5 0 obj\n<< /Length ${content.length} >>\nstream\n`),
			content,
			Buffer.from(
				`\nendstream\nendobj\n6 0 obj\n<< /Type /ObjStm /N 3 /First ${header.length} /Filter /FlateDecode /Length ${objectStream.length} >>\nstream\n`,
			),
			objectStream,
			Buffer.from("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"),
		]);
		expect(extractPdfText(file).pages[0]?.text).toBe("Packed page");
	});

	it("uses the font's own widths to decide where words break", () => {
		const page = (font: string) =>
			pdf([
				"<< /Type /Catalog /Pages 2 0 R >>",
				"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
				"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
				font,
				{
					dict: "",
					data: Buffer.from("BT /F1 10 Tf 100 700 Td (A) Tj 14 0 Td (B) Tj ET"),
				},
			]);
		// A is 1.4 em wide, so B starts exactly where A ends: one word.
		const wide = page(
			"<< /Type /Font /Subtype /Type1 /BaseFont /Foo /FirstChar 65 /LastChar 66 /Widths [1400 1400] >>",
		);
		expect(extractPdfText(wide).pages[0]?.text).toBe("AB");
		// With no widths A is estimated narrower, leaving a gap: two words.
		expect(extractPdfText(page(HELV)).pages[0]?.text).toBe("A B");
	});

	it("turns a rotated page's text upright, and reads text drawn inside a form", () => {
		const rotated = (rotate: number) =>
			pdf([
				"<< /Type /Catalog /Pages 2 0 R >>",
				`<< /Type /Pages /Kids [3 0 R] /Count 1 /Rotate ${rotate} >>`,
				"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
				HELV,
				{
					dict: "",
					data: Buffer.from(
						"BT /F1 12 Tf 0 1 -1 0 300 100 Tm (Sideways text) Tj ET",
					),
				},
			]);
		// Drawn sideways on a page rotated a quarter turn: upright to a reader.
		expect(extractPdfText(rotated(90)).pages[0]?.text).toBe("Sideways text");
		expect(extractPdfText(rotated(0)).pages[0]?.text).toBe("");
		const withForm = pdf([
			"<< /Type /Catalog /Pages 2 0 R >>",
			"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
			"<< /Type /Page /Parent 2 0 R /Resources << /XObject << /Fm1 6 0 R >> >> /Contents 5 0 R >>",
			HELV,
			{ dict: "", data: Buffer.from("q 1 0 0 1 0 -20 cm /Fm1 Do Q") },
			{
				dict: "/Type /XObject /Subtype /Form /BBox [0 0 600 800] /Resources << /Font << /F1 4 0 R >> >>",
				data: Buffer.from("BT /F1 12 Tf 72 700 Td (Inside the form) Tj ET"),
			},
		]);
		expect(extractPdfText(withForm).pages[0]?.text).toBe("Inside the form");
	});

	it("reads content written with filter chains, RunLength and predictors", () => {
		const hexFlate = (text: string) =>
			Buffer.from(`${flate(text).toString("hex")}>`);
		const runLength = (text: string) => {
			const bytes = Buffer.from(text, "latin1");
			return Buffer.concat([
				Buffer.from([bytes.length - 1]),
				bytes,
				Buffer.from([128]),
			]);
		};
		const predicted = Buffer.from(
			"BT /F1 12 Tf 72 700 Td (Predicted text) Tj ET",
		);
		const file = pdf([
			"<< /Type /Catalog /Pages 2 0 R >>",
			"<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
			"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents [6 0 R 7 0 R] >>",
			"<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 5 0 R >> >> /Contents 8 0 R >>",
			HELV,
			{
				dict: "/Filter [/ASCIIHexDecode /FlateDecode]",
				data: hexFlate("BT /F1 12 Tf 72 700 Td (Hex then flate) Tj ET"),
			},
			{
				dict: "/Filter /RunLengthDecode",
				data: runLength("BT /F1 12 Tf 72 680 Td (Run length) Tj ET"),
			},
			// A Flate stream with a PNG "up" predictor: one row of the whole stream.
			{
				dict: `/Filter /FlateDecode /DecodeParms << /Predictor 12 /Columns ${predicted.length} >>`,
				data: deflateSync(Buffer.concat([Buffer.from([2]), predicted])),
			},
		]);
		const pages = extractPdfText(file).pages.map((page) => page.text);
		expect(pages[0]).toBe("Hex then flate Run length");
		expect(pages[1]).toBe("Predicted text");
	});

	it("refuses an encrypted PDF", () => {
		const encrypted = pdf(
			[
				"<< /Type /Catalog /Pages 2 0 R >>",
				"<< /Type /Pages /Kids [] /Count 0 >>",
			],
			"/Encrypt 3 0 R ",
		);
		expect(() => extractPdfText(encrypted)).toThrow(/password protected/);
	});

	it("decodes ToUnicode maps: single codes, ranges and range lists", () => {
		const { map, codeBytes } = parseToUnicode(
			"1 begincodespacerange <00> <FF> endcodespacerange 1 beginbfchar <41> <0061> endbfchar 2 beginbfrange <61> <63> <0041> <70> <71> [<0058> <0059>] endbfrange",
		);
		expect(codeBytes).toBe(1);
		expect(map.get(0x41)).toBe("a");
		expect(map.get(0x62)).toBe("B");
		expect(map.get(0x71)).toBe("Y");
	});

	it("handles escapes, positioning and kerning in a content stream", () => {
		const { text } = contentText(
			"BT /F1 12 Tf 14 TL 72 700 Td (A\\nB) Tj T* (C) Tj 0 0 Td ( D) Tj [(E) 10 (F) -400 (G)] TJ ET",
			() => undefined,
		);
		// A control character in a string is dropped; T* moves down a line (joined
		// into the paragraph); a large negative kern is a space.
		expect(text).toBe("AB C DEF G");
	});
});

describe("the PDF result for a model", () => {
	it("renders pages, and says when nothing could be read", () => {
		const none = renderPdf(
			{
				pageCount: 2,
				pages: [
					{ number: 1, text: "" },
					{ number: 2, text: "" },
				],
				unreadablePages: 0,
			},
			undefined,
			1000,
			"fallback",
		);
		expect(none.text).toBe("## Page 1\n(no text)\n\n## Page 2\n(no text)");
		expect(none.notes.join("\n")).toContain(
			"No text found: this PDF may be scanned images",
		);
		const some = renderPdf(
			{
				pageCount: 3,
				pages: [
					{ number: 1, text: "Hi" },
					{ number: 3, text: "" },
				],
				unreadablePages: 1,
			},
			{ outOfRange: [9] },
			1000,
			"fallback",
		);
		expect(some.notes.join("\n")).toContain("no page 9");
		expect(some.notes.join("\n")).toContain("Pages 3 had no readable text");
		expect(some.notes.join("\n")).toContain(
			"fonts whose text could not be decoded",
		);
	});

	it("cuts at the limit and suggests page ranges", () => {
		const pages = Array.from({ length: 50 }, (_, i) => ({
			number: i + 1,
			text: `text of page ${i + 1} `.repeat(10),
		}));
		const result = renderPdf(
			{ pageCount: 50, pages, unreadablePages: 0 },
			undefined,
			600,
			"pdfkit",
		);
		expect(result.truncated).toBe(true);
		expect(result.text.length).toBeLessThanOrEqual(600);
		expect(result.notes.join("\n")).toContain("pages, like 5-8");
	});

	it("refuses a file that is not a PDF", async () => {
		await expect(
			readDocument(await save("fake.pdf", Buffer.from("hello"))),
		).rejects.toThrow(/not a valid PDF/);
	});
});

const onMac = process.platform === "darwin" && existsSync("/usr/bin/osascript");

describe("reading a PDF with the system's PDF library", () => {
	it.skipIf(!onMac)(
		"reads text, honours a page list, and reports a missing page",
		async () => {
			const path = await save("sample.pdf", samplePdf());
			const all = await readDocument(path);
			expect(all.kind).toBe("pdf");
			expect(all.pageCount).toBe(4);
			expect(all.text).toContain("## Page 1");
			expect(all.text).toContain("Hello World");
			const second = await readDocument(path, { pages: "2,9" });
			expect(second.text).toContain("## Page 2");
			expect(second.text).toContain("Flate");
			expect(second.text).not.toContain("## Page 1");
			expect(second.notes.join("\n")).toContain("no page 9");
		},
	);

	it.skipIf(!onMac)(
		"really uses PDFKit (it does not silently fall back)",
		async () => {
			const path = await save("pdfkit-direct.pdf", samplePdf());
			const read = await readWithPdfKit(path, undefined, 100_000);
			expect(read).toBeDefined();
			expect(read?.pageCount).toBe(4);
			expect(read?.pages[0]?.text).toContain("Hello World");
		},
	);
});

// An image-only PDF, drawn with AppKit: the path and the lines arrive as
// arguments, never inside the script.
const SCAN_SCRIPT = `
function run(argv) {
	ObjC.import("AppKit"); ObjC.import("PDFKit");
	var pagesOfLines = JSON.parse(argv[1]);
	var doc = $.PDFDocument.alloc.init;
	for (var p = 0; p < pagesOfLines.length; p++) {
		var lines = pagesOfLines[p];
		var width = 1200, height = 800;
		var image = $.NSImage.alloc.initWithSize($.NSMakeSize(width, height));
		image.lockFocus;
		$.NSColor.whiteColor.set;
		$.NSBezierPath.fillRect($.NSMakeRect(0, 0, width, height));
		var attrs = $.NSMutableDictionary.alloc.init;
		attrs.setObjectForKey($.NSFont.systemFontOfSize(56), $.NSFontAttributeName);
		attrs.setObjectForKey($.NSColor.blackColor, $.NSForegroundColorAttributeName);
		for (var i = 0; i < lines.length; i++)
			$(lines[i]).drawAtPointWithAttributes($.NSMakePoint(60, height - 130 - i * 110), attrs);
		image.unlockFocus;
		doc.insertPageAtIndex($.PDFPage.alloc.initWithImage(image), p);
	}
	return JSON.stringify({ ok: !!doc.writeToFile(argv[0]) });
}`;

function scannedPdf(path: string, pages: string[][]): void {
	execFileSync("/usr/bin/osascript", [
		"-l",
		"JavaScript",
		"-e",
		SCAN_SCRIPT,
		path,
		JSON.stringify(pages),
	]);
}

describe("reading a scanned PDF by OCR", () => {
	it.skipIf(!onMac)(
		"reads pages that have no text layer and says so in a note",
		async () => {
			const path = join(folder, "scan.pdf");
			scannedPdf(path, [
				["Quarterly revenue report", "Net income rose 12 percent"],
			]);
			const result = await readDocument(path);
			expect(result.text).toContain("## Page 1");
			expect(result.text).toMatch(/Quarterly revenue report/i);
			expect(result.text).toMatch(/Net income rose 12 percent/i);
			// the OCR is flagged in a note, not inline
			expect(result.text).not.toMatch(/OCR/);
			expect(result.notes.join("\n")).toMatch(
				/1 page had no text and was read by OCR/,
			);
		},
		90_000,
	);

	it.skipIf(!onMac)(
		"reads at most ten pages by OCR and tells the model how to get the rest",
		async () => {
			const path = join(folder, "scan-many.pdf");
			scannedPdf(
				path,
				Array.from({ length: 12 }, (_, i) => [`Sheet number ${i + 1}`]),
			);
			const result = await readDocument(path);
			expect(result.pageCount).toBe(12);
			expect(result.text).toMatch(/Sheet number 10/i);
			expect(result.text).not.toMatch(/Sheet number 11/i);
			const notes = result.notes.join("\n");
			expect(notes).toMatch(/10 pages had no text and were read by OCR/);
			expect(notes).toMatch(/2 more pages had no text and were not OCR'd/);
			const rest = await readDocument(path, { pages: "11-12" });
			expect(rest.text).toMatch(/Sheet number 12/i);
		},
		150_000,
	);

	it("keeps the scanned-pages note where there is no OCR", () => {
		const result = renderPdf(
			{ pageCount: 1, pages: [{ number: 1, text: "" }], unreadablePages: 0 },
			undefined,
			1000,
			"fallback",
		);
		expect(result.notes.join("\n")).toContain("scanned images");
	});
});

// The shape of what the daemon tool receives.
describe("readDocument result shape", () => {
	it("returns the documented fields", async () => {
		const result = await readDocument(await save("shape.xlsx", workbook()));
		expect(Object.keys(result).sort()).toEqual([
			"kind",
			"notes",
			"sheets",
			"text",
			"truncated",
		]);
		const deck = await readDocument(
			await save(
				"shape.pptx",
				pptx({ slides: [{ file: 1, xml: slideXml(shape(["Hi"], "title")) }] }),
			),
		);
		expect(Object.keys(deck).sort()).toEqual([
			"kind",
			"notes",
			"pageCount",
			"text",
			"truncated",
		]);
	});
});

describe("a sheet whose rows are wider than the limit", () => {
	it("still shows the first row, clipped, rather than a header with nothing under it", async () => {
		const wide = `<sheetData>${row(1, ...Array.from({ length: 8 }, (_, i) => `<c r="${String.fromCharCode(65 + i)}1" t="inlineStr"><is><t>${"w".repeat(400)}</t></is></c>`))}${row(2, '<c r="A2"><v>1</v></c>')}</sheetData>`;
		const path = await save(
			"wide.xlsx",
			xlsx({ sheets: [{ name: "Wide", xml: wide }] }),
		);
		const result = await readDocument(path, { maxChars: 700 });
		expect(result.truncated).toBe(true);
		expect(result.text).toMatch(/1 \| w{20,}/);
		expect(result.text.length).toBeLessThanOrEqual(760);
		expect(result.notes.join("\n")).toContain("more rows");
	});
});
