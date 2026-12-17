import { maxOf } from "./util.js";
import { writeZip } from "./zip-write.js";

/** What a Word document is made of. Inline `**bold**` and `*italic*` work in any text. */
export type DocxBlock =
	| { type: "title"; text: string }
	| { type: "heading"; text: string; level?: number }
	| { type: "paragraph"; text: string }
	| { type: "bullets"; items: string[] }
	| { type: "numbered"; items: string[] }
	| { type: "table"; rows: string[][]; header?: boolean }
	| { type: "pageBreak" };

export const MAX_DOCX_BLOCKS = 5000;

const escapeXml = (text: string): string =>
	text
		// biome-ignore lint/suspicious/noControlCharactersInRegex: XML 1.0 forbids these.
		.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f￾￿]/g, "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");

/** Runs for text with **bold**, *italic* and line breaks. */
function runs(text: string, extra = ""): string {
	const out: string[] = [];
	const pattern = /\*\*(.+?)\*\*|\*([^*\s](?:[^*]*[^*\s])?)\*/g;
	let last = 0;
	const push = (value: string, props: string): void => {
		const lines = value.split(/\r?\n/);
		lines.forEach((line, i) => {
			if (i > 0) out.push("<w:r><w:br/></w:r>");
			if (line === "") return;
			const rPr = props || extra ? `<w:rPr>${extra}${props}</w:rPr>` : "";
			out.push(
				`<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(line)}</w:t></w:r>`,
			);
		});
	};
	for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
		push(text.slice(last, match.index), "");
		if (match[1] !== undefined) push(match[1], "<w:b/>");
		else push(match[2] as string, "<w:i/>");
		last = match.index + match[0].length;
	}
	push(text.slice(last), "");
	return out.join("");
}

const paragraph = (
	text: string,
	style?: string,
	props = "",
	extra = "",
): string =>
	`<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ""}${props}</w:pPr>${runs(text, extra)}</w:p>`;

function table(rows: string[][], header: boolean): string {
	const columns = maxOf(
		rows.map((row) => row.length),
		1,
	);
	const widths = Math.floor(9000 / columns);
	const grid = `<w:tblGrid>${Array.from({ length: columns }, () => `<w:gridCol w:w="${widths}"/>`).join("")}</w:tblGrid>`;
	const body = rows
		.map((row, r) => {
			const isHeader = header && r === 0;
			const cells = Array.from({ length: columns }, (_, c) => {
				const text = row[c] ?? "";
				const shade = isHeader
					? '<w:shd w:val="clear" w:color="auto" w:fill="E7EEF8"/>'
					: "";
				return `<w:tc><w:tcPr><w:tcW w:w="${widths}" w:type="dxa"/>${shade}</w:tcPr>${paragraph(text, "TableText", "", isHeader ? "<w:b/>" : "")}</w:tc>`;
			}).join("");
			return `<w:tr>${isHeader ? "<w:trPr><w:cantSplit/><w:tblHeader/></w:trPr>" : "<w:trPr><w:cantSplit/></w:trPr>"}${cells}</w:tr>`;
		})
		.join("");
	return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="5000" w:type="pct"/><w:tblLook w:val="04A0" w:firstRow="1" w:lastRow="0" w:firstColumn="0" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/></w:tblPr>${grid}${body}</w:tbl><w:p/>`;
}

/** A Word document (.docx) from blocks; zero dependencies. */
export function buildDocx(blocks: DocxBlock[]): Buffer {
	if (blocks.length > MAX_DOCX_BLOCKS)
		throw new Error(`a document holds at most ${MAX_DOCX_BLOCKS} blocks`);
	// Each numbered list is its own numbering instance so every list starts at 1.
	const lists: number[] = [];
	const body: string[] = [];
	for (const block of blocks) {
		switch (block.type) {
			case "title":
				body.push(paragraph(block.text, "Title"));
				break;
			case "heading": {
				const level = Math.min(6, Math.max(1, Math.round(block.level ?? 1)));
				body.push(paragraph(block.text, `Heading${level}`));
				break;
			}
			case "paragraph":
				body.push(paragraph(block.text));
				break;
			case "bullets":
				for (const item of block.items)
					body.push(
						paragraph(
							item,
							"ListParagraph",
							'<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>',
						),
					);
				break;
			case "numbered": {
				const id = 2 + lists.length;
				lists.push(id);
				for (const item of block.items)
					body.push(
						paragraph(
							item,
							"ListParagraph",
							`<w:numPr><w:ilvl w:val="0"/><w:numId w:val="${id}"/></w:numPr>`,
						),
					);
				break;
			}
			case "table":
				if (!block.rows.length)
					throw new Error("a table needs at least one row");
				body.push(table(block.rows, block.header !== false));
				break;
			case "pageBreak":
				body.push('<w:p><w:r><w:br w:type="page"/></w:r></w:p>');
				break;
		}
	}
	const w = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
	const ns = "http://schemas.openxmlformats.org/officeDocument/2006";
	const document = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<w:document xmlns:w="${w}"><w:body>${body.join("")}<w:sectPr><w:pgSz w:w="12240" w:h="15840"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr></w:body></w:document>`;
	const heading = (level: number, size: number): string =>
		`<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${level === 1 ? 360 : 240}" w:after="120"/><w:outlineLvl w:val="${level - 1}"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3864"/><w:sz w:val="${size}"/></w:rPr></w:style>`;
	const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${w}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="en-US"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style><w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="10"/><w:qFormat/><w:pPr><w:spacing w:after="240"/></w:pPr><w:rPr><w:b/><w:color w:val="1F3864"/><w:sz w:val="52"/></w:rPr></w:style>${[40, 32, 28, 26, 24, 22].map((size, i) => heading(i + 1, size)).join("")}<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/><w:pPr><w:spacing w:after="60"/><w:ind w:left="720"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="TableText"><w:name w:val="Table Text"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:spacing w:before="40" w:after="40" w:line="240" w:lineRule="auto"/></w:pPr></w:style><w:style w:type="table" w:default="1" w:styleId="TableNormal"><w:name w:val="Normal Table"/><w:uiPriority w:val="99"/><w:semiHidden/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/><w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0" w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style><w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn w:val="TableNormal"/><w:uiPriority w:val="39"/><w:tblPr><w:tblBorders><w:top w:val="single" w:sz="4" w:space="0" w:color="A6A6A6"/><w:left w:val="single" w:sz="4" w:space="0" w:color="A6A6A6"/><w:bottom w:val="single" w:sz="4" w:space="0" w:color="A6A6A6"/><w:right w:val="single" w:sz="4" w:space="0" w:color="A6A6A6"/><w:insideH w:val="single" w:sz="4" w:space="0" w:color="A6A6A6"/><w:insideV w:val="single" w:sz="4" w:space="0" w:color="A6A6A6"/></w:tblBorders></w:tblPr></w:style></w:styles>`;
	const level = (format: string, text: string, font = ""): string =>
		`<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr>${font}</w:lvl>`;
	const numbering = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="${w}"><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${level("bullet", "\u2022", '<w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:hint="default"/></w:rPr>')}</w:abstractNum>${lists
		.map(
			(id) =>
				`<w:abstractNum w:abstractNumId="${id}"><w:multiLevelType w:val="hybridMultilevel"/>${level("decimal", "%1.")}</w:abstractNum>`,
		)
		.join("")}<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${lists
		.map(
			(id) => `<w:num w:numId="${id}"><w:abstractNumId w:val="${id}"/></w:num>`,
		)
		.join("")}</w:numbering>`;
	const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`;
	const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
	const documentRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${ns}/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="${ns}/relationships/numbering" Target="numbering.xml"/></Relationships>`;
	return writeZip([
		{ name: "[Content_Types].xml", data: contentTypes },
		{ name: "_rels/.rels", data: rootRels },
		{ name: "word/document.xml", data: document },
		{ name: "word/_rels/document.xml.rels", data: documentRels },
		{ name: "word/styles.xml", data: styles },
		{ name: "word/numbering.xml", data: numbering },
	]);
}
