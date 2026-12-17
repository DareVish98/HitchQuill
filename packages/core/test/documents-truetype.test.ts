import { describe, expect, it } from "vitest";
import { extractPdfText } from "../src/documents/index.js";
import { glyphToUnicode } from "../src/documents/pdf-truetype.js";

/* Minimal sfnt files: a table directory and a cmap, which is all the reader
 * looks at. */

const u16 = (...values: number[]) => {
	const out = Buffer.alloc(values.length * 2);
	values.forEach((value, i) => {
		out.writeUInt16BE(value & 0xffff, i * 2);
	});
	return out;
};
const u32 = (...values: number[]) => {
	const out = Buffer.alloc(values.length * 4);
	values.forEach((value, i) => {
		out.writeUInt32BE(value >>> 0, i * 4);
	});
	return out;
};

function sfnt(cmap: Buffer): Buffer {
	return Buffer.concat([
		u32(0x00010000),
		u16(1, 16, 0, 0),
		Buffer.from("cmap"),
		u32(0, 28, cmap.length),
		cmap,
	]);
}

/** cmap with one (3, 1) subtable in format 4: 'H'..'I' → glyphs 3..4 by delta,
 * 'a'..'c' → glyphs 10..12 through the glyph array. */
function format4Font(): Buffer {
	const subtable = Buffer.concat([
		u16(4, 14 + 6 * 4 + 2 + 6, 0, 6, 4, 1, 2),
		u16(0x49, 0x63, 0xffff), // end codes
		u16(0), // reserved pad
		u16(0x48, 0x61, 0xffff), // start codes
		u16(3 - 0x48, 0, 1), // deltas
		u16(0, 4, 0), // range offsets
		u16(10, 11, 12), // glyph ids
	]);
	return sfnt(Buffer.concat([u16(0, 1), u16(3, 1), u32(12), subtable]));
}

/** cmap with one (3, 10) subtable in format 12. */
function format12Font(): Buffer {
	const subtable = Buffer.concat([
		u16(12, 0),
		u32(16 + 3 * 12, 0, 3),
		u32(0x4e2d, 0x4e2d, 5),
		u32(0x6587, 0x6587, 6),
		u32(0x1f600, 0x1f600, 7),
	]);
	return sfnt(Buffer.concat([u16(0, 1), u16(3, 10), u32(12), subtable]));
}

describe("glyphToUnicode", () => {
	it("inverts a format 4 cmap, with deltas and a glyph array", () => {
		const map = glyphToUnicode(format4Font());
		expect(map?.get(3)).toBe("H");
		expect(map?.get(4)).toBe("I");
		expect(map?.get(10)).toBe("a");
		expect(map?.get(11)).toBe("b");
		expect(map?.get(12)).toBe("c");
		expect(map?.has(0)).toBe(false);
	});

	it("inverts a format 12 cmap, including characters outside the BMP", () => {
		const map = glyphToUnicode(format12Font());
		expect(map?.get(5)).toBe("中");
		expect(map?.get(6)).toBe("文");
		expect(map?.get(7)).toBe("😀");
	});

	it("gives up on data that is not a font with a Unicode cmap", () => {
		expect(glyphToUnicode(Buffer.from("not a font at all"))).toBeUndefined();
		expect(glyphToUnicode(sfnt(u16(0, 0)))).toBeUndefined();
		const macOnly = sfnt(
			Buffer.concat([u16(0, 1), u16(1, 0), u32(12), u16(0, 6, 0)]),
		);
		expect(glyphToUnicode(macOnly)).toBeUndefined();
	});
});

/* A one-page PDF that shows <codes> in a Type0 font with no /ToUnicode. */
function type0Pdf(options: {
	font?: Buffer;
	codes: string;
	cidToGid?: Buffer;
	subtype?: string;
}): Buffer {
	const objects: Array<Buffer | string> = [];
	const stream = (dict: string, data: Buffer) =>
		Buffer.concat([
			Buffer.from(`<< ${dict} /Length ${data.length} >>\nstream\n`),
			data,
			Buffer.from("\nendstream"),
		]);
	const content = Buffer.from(
		`BT /F1 12 Tf 72 700 Td <${options.codes}> Tj ET`,
	);
	objects.push("<< /Type /Catalog /Pages 2 0 R >>");
	objects.push("<< /Type /Pages /Kids [3 0 R] /Count 1 >>");
	objects.push(
		"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
	);
	objects.push(stream("", content));
	objects.push(
		"<< /Type /Font /Subtype /Type0 /BaseFont /Sub /Encoding /Identity-H /DescendantFonts [6 0 R] >>",
	);
	objects.push(
		`<< /Type /Font /Subtype /${options.subtype ?? "CIDFontType2"} /BaseFont /Sub /FontDescriptor 7 0 R /DW 600${options.cidToGid ? " /CIDToGIDMap 9 0 R" : " /CIDToGIDMap /Identity"} >>`,
	);
	objects.push(
		`<< /Type /FontDescriptor /FontName /Sub ${options.font ? "/FontFile2 8 0 R" : ""} >>`,
	);
	objects.push(stream("", options.font ?? Buffer.alloc(0)));
	if (options.cidToGid) objects.push(stream("", options.cidToGid));
	const parts: Buffer[] = [Buffer.from("%PDF-1.5\n")];
	objects.forEach((object, index) => {
		parts.push(
			Buffer.from(`${index + 1} 0 obj\n`),
			typeof object === "string" ? Buffer.from(object) : object,
			Buffer.from("\nendobj\n"),
		);
	});
	parts.push(Buffer.from("trailer\n<< /Root 1 0 R >>\n%%EOF\n"));
	return Buffer.concat(parts);
}

const text = (pdf: Buffer) => extractPdfText(pdf).pages[0]?.text.trim();

describe("a CID font without /ToUnicode", () => {
	it("reads text through the embedded TrueType cmap (Identity CIDToGIDMap)", () => {
		// glyphs 3, 4, 10, 11 are H, I, a, b
		const result = extractPdfText(
			type0Pdf({ font: format4Font(), codes: "00030004000A000B" }),
		);
		expect(result.pages[0]?.text.trim()).toBe("HIab");
		expect(result.unreadablePages).toBe(0);
	});

	it("reads format 12 characters", () => {
		expect(text(type0Pdf({ font: format12Font(), codes: "00050006" }))).toBe(
			"中文",
		);
	});

	it("follows a CIDToGIDMap stream", () => {
		// cid 1 → glyph 3 (H), cid 2 → glyph 4 (I)
		const map = u16(0, 3, 4);
		expect(
			text(type0Pdf({ font: format4Font(), codes: "00010002", cidToGid: map })),
		).toBe("HI");
	});

	it("still reports an unreadable font when there is no usable cmap", () => {
		const result = extractPdfText(type0Pdf({ codes: "00030004" }));
		expect(result.pages[0]?.text.trim()).toBe("");
		expect(result.unreadablePages).toBe(1);
		const noUnicode = extractPdfText(
			type0Pdf({ font: sfnt(u16(0, 0)), codes: "00030004" }),
		);
		expect(noUnicode.unreadablePages).toBe(1);
	});

	it("does not guess for CFF-flavoured fonts (CIDFontType0)", () => {
		const result = extractPdfText(
			type0Pdf({
				font: format4Font(),
				codes: "00030004",
				subtype: "CIDFontType0",
			}),
		);
		expect(result.unreadablePages).toBe(1);
	});
});
